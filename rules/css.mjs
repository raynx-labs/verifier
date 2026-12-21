// CSS and style rules: one source of truth for colours, spacing and type sizes, selectors that stay
// easy to override, and a layout that follows the task's requirements.
// Stylesheets are read by lib/css.mjs (CSS, SCSS, Sass, Less, and <style> blocks in HTML files).

import { findAll, isLiteral, lineOf, ts, walk } from '../lib/ast.mjs';
import { colorLiterals, cssLangOf, parseCss, rawLengths, selectorDepth, selectorIds, styleBlocksOf, usesVariable } from '../lib/css.mjs';
import { defineRule } from '../lib/engine.mjs';

// ---------------------------------------------------------------------------------------------
// Shared reading of the project's stylesheets
// ---------------------------------------------------------------------------------------------

const VENDOR_NAME = /(^|\/)(normalize|reset|sanitize|modern-normalize|bootstrap|bulma|foundation|materialize|font-?awesome|swiper|tachyons|purecss|uikit|katex|leaflet|nprogress)([.-](min|bundle|dist|all|grid|reboot|utilities|theme|v?\d[\w.]*))*\.(css|scss|sass|less)$/i;
const VENDOR_DIR = /(^|\/)(vendor|vendors|third[-_]party|bower_components)\//i;

/** A stylesheet someone else wrote: a reset, a library, a minified bundle. The rules leave these alone. */
export function isVendorSheet(path, text) {
  if (VENDOR_NAME.test(path) || VENDOR_DIR.test(path)) return true;
  const head = text.slice(0, 700);
  if (/^\s*\/\*!/.test(head)) return true;
  const banner = /^\s*\/\*[\s\S]*?\*\//.exec(head)?.[0] ?? '';
  if (/licen[sc]e|copyright|\(c\)\s*\d{4}/i.test(banner) && /v?\d+\.\d+\.\d+|https?:\/\/|github\.com/i.test(banner)) return true;
  if (text.length > 4000) {
    const lines = text.split('\n');
    if (lines.some((l) => l.length > 5000) || text.length / lines.length > 400) return true;
  }
  return false;
}

const COLOR_NAME = /colou?r|(^|[-_])(bg|background|fg|foreground|border|accent|primary|secondary|brand|surface|ink|muted)([-_]|$)/i;
const SPACING_NAME = /space|spacing|gap|size|gutter/i;
const NOT_SPACING_NAME = /font|text|line|icon|radius|shadow|border|z-?index/i;
const FONT_SIZE_NAME = /font-?size|text|(^|[-_$@])fs([-_]|$)|font/i;
const LENGTH_VALUE = /^(-?(\d+\.?\d*|\.\d+)(px|rem|em|pt|%)|clamp\(.*\)|calc\(.*\))$/i;

function variableRef(definition) {
  return definition.kind === 'custom' ? `var(${definition.name})` : definition.name;
}

/**
 * Everything the CSS rules need to know about the project, computed once per run.
 * Definitions are counted across the whole project; findings are reported per file by each rule.
 */
function cssIndex(ctx) {
  return ctx.memo('css.index', () => {
    const sheets = [];
    for (const file of ctx.project.files()) {
      if (file.isPackageFile || file.isGenerated) continue;
      let text;
      let lang;
      if (file.lang === 'css') {
        text = file.text;
        lang = cssLangOf(file.path);
      } else if (file.lang === 'html') {
        text = styleBlocksOf(file.text);
        lang = 'css';
        if (text.trim() === '') continue;
      } else continue;
      const vendor = isVendorSheet(file.path, text);
      sheets.push({ file, path: file.path, lang, vendor, sheet: parseCss(text, { lang }), embedded: file.lang === 'html' });
    }
    const byPath = new Map(sheets.map((s) => [s.path, s]));
    const definitions = sheets.flatMap((s) => s.sheet.definitions.map((d) => ({ ...d, path: s.path, embedded: s.embedded })));
    // Variables defined in a <style> block belong to that page: other files cannot use them.
    const cache = new Map();
    const visibleTo = (entry) => {
      const key = entry?.embedded ? entry.path : '';
      if (!cache.has(key)) {
        const defs = definitions.filter((d) => !d.embedded || d.path === key);
        const colorByKey = new Map();
        for (const d of defs) {
          const literals = colorLiterals(d.value);
          if (literals.length === 1 && d.value.replace(/\s+/g, ' ').trim().toLowerCase() === literals[0].text.toLowerCase() && !colorByKey.has(literals[0].key)) colorByKey.set(literals[0].key, d);
        }
        cache.set(key, {
          all: defs,
          colorDefs: defs.filter((d) => colorLiterals(d.value).length > 0 || (COLOR_NAME.test(d.name) && d.value !== '')),
          colorByKey,
          spacingDefs: defs.filter((d) => SPACING_NAME.test(d.name) && !NOT_SPACING_NAME.test(d.name) && LENGTH_VALUE.test(d.value.trim())),
          fontSizeDefs: defs.filter((d) => FONT_SIZE_NAME.test(d.name) && LENGTH_VALUE.test(d.value.trim()) && !/family|weight|line/i.test(d.name)),
        });
      }
      return cache.get(key);
    };
    const preprocessorDefs = definitions.filter((d) => d.kind !== 'custom');
    const tailwind = ctx.project.paths.some((p) => /(^|\/)tailwind\.config\.(js|cjs|mjs|ts)$/.test(p))
      || sheets.some((s) => s.sheet.atRules.some((a) => a.name === '@tailwind' || (a.name === '@import' && /tailwindcss/.test(a.params)) || (a.name === '@theme' && a.block)))
      || ctx.project.paths.some((p) => /(^|\/)package\.json$/.test(p) && /"tailwindcss"\s*:/.test(ctx.project.read(p) ?? ''));
    return { sheets, byPath, definitions, visibleTo, preprocessorDefs, tailwind };
  });
}

/** The parsed sheet of the file a file rule is looking at, or null for vendor sheets and HTML without styles. */
function ownSheet(ctx) {
  const entry = cssIndex(ctx).byPath.get(ctx.file.path);
  return entry && !entry.vendor ? entry : null;
}

function inPrint(decl) {
  return decl.at.some((a) => /^@media\b.*\bprint\b/i.test(a));
}

function declText(decl) {
  return `${decl.prop}: ${decl.value}`;
}

function shorten(text, max = 50) {
  return text.length <= max ? text : `${text.slice(0, max - 3)}...`;
}

const PLAIN = new Set(['#ffffff', '#000000', 'white', 'black']);
const PLAIN_WITH_ALPHA = /^(#(000000|ffffff)[0-9a-f]{2}|(rgba?|hsla?)\((0[, ]0[, ]0|255[, ]255[, ]255|0[, ]0%[, ](0|100)%)([,/][\d.]+%?)?\))$/;

/** Plain white or black, with or without transparency: the colours of shadows and overlays. */
function isPlain(key) {
  return PLAIN.has(key) || PLAIN_WITH_ALPHA.test(key);
}

function plainKey(key) {
  return key === 'white' ? '#ffffff' : key === 'black' ? '#000000' : key;
}

/**
 * Declarations of a sheet that hold a literal colour, with the literals found.
 * With `known` (colour to the variable that holds it), plain white and black are only counted when
 * a variable holds exactly that colour: writing #fff by hand is common and harmless until the project names it.
 */
function rawColorDeclarations(entry, known = null) {
  const out = [];
  for (const decl of entry.sheet.declarations) {
    if (decl.definition || decl.prop === 'content' || inPrint(decl)) continue;
    if (/gradient\(/i.test(decl.value) && usesVariable(decl.value, entry.lang)) continue;
    let literals = colorLiterals(decl.value);
    if (known) literals = literals.filter((l) => !isPlain(l.key) || known.has(plainKey(l.key)));
    if (literals.length) out.push({ decl, literals });
  }
  return out;
}

const ROOT_VARS = `:root {
  --color-brand: #2563eb;
  --color-ink: #111827;
  --color-surface: #ffffff;
  --space-1: 4px;
  --space-2: 8px;
  --space-3: 16px;
  --font-size-sm: 0.875rem;
  --font-size-md: 1rem;
}
`;

// ---------------------------------------------------------------------------------------------
// 1. css.raw-color
// ---------------------------------------------------------------------------------------------

const rawColor = defineRule({
  id: 'css.raw-color',
  category: 'css',
  severity: 'minor',
  blocking: false,
  title: 'A colour is written out by hand although the project defines colour variables',
  why: 'When the same colour lives in many places, a change of theme means hunting for every copy, and one is always missed. The project already has variables for its colours, so this value goes around them.',
  fix: 'Replace the literal with the matching variable. If no variable fits, add one next to the others and use it here.',
  langs: ['css', 'html'],
  options: { maxRawColors: 3, minDefinitions: 3 },
  doesNotCatch: 'Colours in a project that defines fewer than three colour variables, plain white and black (also with transparency) unless a variable holds them, colours inside variable definitions, var() fallbacks, print styles, gradients that already use a variable, named colours inside a longer value, and styles written in JavaScript. Variables defined in the style block of one HTML page count for that page only.',
  examples: {
    bad: {
      files: {
        'src/styles/tokens.css': ROOT_VARS,
        'src/styles/card.css': `.card {
  color: #111827;
  background: #ffffff;
  border: 1px solid #e5e7eb;
}
.card a {
  color: #2563eb;
}
.card a:hover {
  color: rgb(29, 78, 216);
}
`,
      },
    },
    good: {
      files: {
        'src/styles/tokens.css': ROOT_VARS,
        'src/styles/card.css': `.card {
  color: var(--color-ink);
  background: var(--color-surface);
  border: 1px solid var(--color-brand);
}
.card a {
  color: var(--color-brand);
}
`,
      },
    },
    more: [
      {
        name: 'three literals are inside the allowance',
        expect: 0,
        files: {
          'src/styles/tokens.css': ROOT_VARS,
          'src/styles/card.css': '.a { color: #111 }\n.b { color: #222 }\n.c { box-shadow: 0 1px 2px rgba(0, 0, 0, 0.1) }\n',
        },
      },
      {
        name: 'a project with no colour variables is not this rule',
        expect: 0,
        files: { 'src/styles/card.css': '.a { color: #111 }\n.b { color: #222 }\n.c { color: #333 }\n.d { color: #444 }\n.e { color: #555 }\n' },
      },
      {
        name: 'definitions, fallbacks, print styles, strings, urls and variable gradients do not count',
        expect: 0,
        files: {
          'src/styles/theme.css': `:root { --a: #111111; --b: #222222; --c: #333333; --d: rgb(1 2 3); }
[data-theme="dark"] { --a: #eeeeee; --b: #dddddd; --c: #cccccc; }
.x { color: var(--a, #111111); border-color: var(--missing, rgb(0 0 0)); }
.y { background: linear-gradient(var(--a), #fff); content: "#fff"; }
.z { background: url("data:image/svg+xml,%3Csvg fill='%23ff0000'%3E") no-repeat; mask: url(#clip); }
.w { color: currentColor; background: transparent; border-color: inherit; fill: rgba(var(--rgb), 0.5); }
@media print { body { background: #fff; color: #000; } a { color: #000; } p { color: black; } }
`,
        },
      },
      {
        name: 'SCSS variables count as colour variables, and a colour built from a variable is not a literal',
        expect: 4,
        files: {
          'src/styles/_vars.scss': '$brand: #336699;\n$ink: #222222;\n$paper: #fafafa;\n',
          'src/styles/page.scss': `@use 'vars';
.page {
  color: #222;
  background: #FAFAFA;
  a { color: #336699; &:hover { color: darken($brand, 10%); } }
  hr { border-color: red; }
}
`,
        },
      },
      {
        name: 'style blocks in an HTML file are read, and style attributes are not',
        expect: 4,
        files: {
          'public/index.html': `<!doctype html>
<html>
<head>
<style>
  :root { --ink: #111111; --paper: #ffffff; --brand: #0055ff; }
  h1 { color: #123456; }
  h2 { color: #234567; }
  h3 { color: #345678; }
  h4 { color: #456789; }
</style>
</head>
<body><h1 style="color: #000">Hello</h1></body>
</html>
`,
        },
      },
      {
        name: 'plain white and black, also as shadow and overlay colours, are left alone until a variable holds them',
        expect: 0,
        files: {
          'src/styles/tokens.css': ':root { --brand: #2563eb; --ink: #111827; --line: #e5e7eb; }\n',
          'src/styles/a.css': '.a { color: #fff; background: #000 }\n.b { color: white; border-color: black }\n.c { fill: #FFFFFF; stroke: #000000 }\n.d { color: #123456 }\n.e { box-shadow: 0 1px 2px rgba(0, 0, 0, 0.1), 0 0 0 1px rgb(255 255 255 / 50%); background: #00000080; outline-color: hsl(0 0% 0% / 0.2) }\n',
        },
      },
      {
        name: 'variables defined in the style block of one HTML page do not count for other files',
        expect: 0,
        files: {
          'docs/wireframe.html': '<style>\n:root { --ink: #111827; --bg: #f3f4f6; --acc: #4338ca; }\nbody { color: var(--ink) }\n</style>\n',
          'src/styles/a.css': '.a { color: #123456 }\n.b { color: #234567 }\n.c { color: #345678 }\n.d { color: #456789 }\n',
        },
      },
      {
        name: 'a vendor reset and a library with a licence banner are left alone',
        expect: 0,
        files: {
          'src/styles/tokens.css': ROOT_VARS,
          'src/styles/normalize.css': '.a { color: #111 }\n.b { color: #222 }\n.c { color: #333 }\n.d { color: #444 }\n.e { color: #555 }\n',
          'src/styles/lib.css': '/*! somelib v2.1.0 | MIT License | github.com/x/somelib */\n.a { color: #111 }\n.b { color: #222 }\n.c { color: #333 }\n.d { color: #444 }\n',
        },
      },
    ],
  },
  check(ctx) {
    const entry = ownSheet(ctx);
    if (!entry) return;
    const visible = cssIndex(ctx).visibleTo(entry);
    if (visible.colorDefs.length < ctx.options.minDefinitions) return;
    const raw = rawColorDeclarations(entry, visible.colorByKey);
    const total = raw.reduce((sum, r) => sum + r.literals.length, 0);
    if (total <= ctx.options.maxRawColors) return;
    for (const { decl, literals } of raw) {
      const known = literals.map((l) => visible.colorByKey.get(plainKey(l.key))).find(Boolean);
      ctx.report({
        line: decl.line,
        evidence: declText(decl),
        title: `The colour ${literals[0].text} is written out instead of using a variable`,
        fix: known ? `Use ${variableRef(known)} here. It is defined in ${known.path} and already holds this colour.` : ctx.rule.fix,
      });
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 2. css.raw-spacing
// ---------------------------------------------------------------------------------------------

const SPACING_PROP = /^(margin|padding)(-(top|right|bottom|left|inline|block)(-(start|end))?)?$|^((row|column|grid)-)?gap$|^inset(-(inline|block)(-(start|end))?)?$|^(top|right|bottom|left)$/;

function rawSpacing(entry) {
  const out = [];
  for (const decl of entry.sheet.declarations) {
    if (decl.definition || !SPACING_PROP.test(decl.prop)) continue;
    const lengths = rawLengths(decl.value, entry.lang).filter((l) => !/^-?(0(\.0+)?|[12])px$|^-?0(\.0+)?(rem|em|pt)$/.test(l));
    if (lengths.length) out.push({ decl, lengths });
  }
  return out;
}

const rawSpacingRule = defineRule({
  id: 'css.raw-spacing',
  category: 'css',
  severity: 'minor',
  blocking: false,
  title: 'Spacing is written as raw numbers although the project defines spacing variables',
  why: 'Spacing that comes from a shared scale keeps the page even. Values typed by hand drift apart by a pixel here and there, and changing the scale later no longer changes the whole page.',
  fix: 'Use the spacing variable closest to this value. If the scale has a gap, add a step to the scale and use that.',
  langs: ['css', 'html'],
  options: { maxRawSpacing: 6, minDefinitions: 3 },
  doesNotCatch: 'Projects with fewer than three spacing variables, width and height values, 0, 1px and 2px, percentages, and calc() expressions built from a variable.',
  examples: {
    bad: {
      files: {
        'src/styles/tokens.css': ROOT_VARS,
        'src/styles/layout.css': `.page { padding: 24px 18px; }
.header { margin-bottom: 14px; }
.list { gap: 10px; }
.item { padding: 6px 12px; margin: 0 0 9px; }
.footer { margin-top: 30px; }
`,
      },
    },
    good: {
      files: {
        'src/styles/tokens.css': ROOT_VARS,
        'src/styles/layout.css': `.page { padding: var(--space-3) var(--space-2); }
.header { margin-bottom: var(--space-2); }
.list { gap: var(--space-1); }
.item { padding: calc(var(--space-1) * 1.5) var(--space-2); margin: 0 0 1px; }
.footer { margin-top: 2px; top: 50%; left: auto; }
`,
      },
    },
    more: [
      {
        name: 'six raw values are inside the allowance, and widths are not spacing',
        expect: 0,
        files: { 'src/styles/tokens.css': ROOT_VARS, 'src/styles/a.css': '.a { padding: 5px 7px 9px 11px; margin: 13px 15px; width: 300px; height: 44px; }\n' },
      },
      {
        name: 'no spacing scale in the project',
        expect: 0,
        files: { 'src/styles/a.css': ':root { --color-a: #111; --radius-size: 4px; --font-size-sm: 12px; --icon-size: 16px; }\n.a { padding: 5px 7px 9px 11px; margin: 13px 15px 17px 19px; }\n' },
      },
      {
        name: 'SCSS spacing variables and raw values beside them',
        expect: 4,
        files: {
          'src/styles/_space.scss': '$space-1: 4px;\n$space-2: 8px;\n$gutter: 16px;\n',
          'src/styles/page.scss': '.a { padding: $space-1 13px 13px 13px; }\n.b { margin: 21px 22px; gap: $gutter; }\n.c { top: 23px; }\n.d { inset: 31px 32px; }\n',
        },
      },
    ],
  },
  check(ctx) {
    const entry = ownSheet(ctx);
    if (!entry) return;
    if (cssIndex(ctx).visibleTo(entry).spacingDefs.length < ctx.options.minDefinitions) return;
    const raw = rawSpacing(entry);
    const total = raw.reduce((sum, r) => sum + r.lengths.length, 0);
    if (total <= ctx.options.maxRawSpacing) return;
    for (const { decl } of raw) {
      ctx.report({ line: decl.line, evidence: declText(decl), title: `The ${decl.prop} value is a raw number instead of a spacing variable` });
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 3. css.raw-font-size
// ---------------------------------------------------------------------------------------------

const rawFontSize = defineRule({
  id: 'css.raw-font-size',
  category: 'css',
  severity: 'minor',
  blocking: false,
  title: 'A font size is written as a raw number although the project defines font size variables',
  why: 'A page reads well when it uses a small set of text sizes. Sizes typed by hand add new ones by accident, and a later change to the type scale misses them.',
  fix: 'Use the font size variable closest to this value, or add a step to the type scale and use that.',
  langs: ['css', 'html'],
  options: { maxRawFontSizes: 3, minDefinitions: 2 },
  doesNotCatch: 'Projects with fewer than two font size variables, the font shorthand, relative keywords such as larger, percentages, and sizes computed from a variable.',
  examples: {
    bad: {
      files: {
        'src/styles/tokens.css': ROOT_VARS,
        'src/styles/type.css': `h1 { font-size: 32px; }
h2 { font-size: 26px; }
h3 { font-size: 1.35rem; }
small { font-size: 11px; }
`,
      },
    },
    good: {
      files: {
        'src/styles/tokens.css': ROOT_VARS,
        'src/styles/type.css': `h1 { font-size: calc(var(--font-size-md) * 2); }
h2 { font-size: var(--font-size-md); }
small { font-size: var(--font-size-sm); }
sup { font-size: 75%; }
sub { font-size: smaller; }
`,
      },
    },
    more: [
      {
        name: 'three raw sizes are inside the allowance',
        expect: 0,
        files: {
          'src/styles/tokens.css': ROOT_VARS,
          'src/styles/a.css': 'h1 { font-size: 32px } h2 { font-size: 26px } h3 { font-size: 20px }\n',
        },
      },
      {
        name: 'no font size variables defined',
        expect: 0,
        files: { 'src/styles/a.css': ':root { --text-color: #111; --font-family: serif; }\nh1 { font-size: 32px } h2 { font-size: 26px } h3 { font-size: 20px } h4 { font-size: 18px }\n' },
      },
      {
        name: 'a Less type scale, with one size taken from it',
        expect: 4,
        files: {
          'src/styles/vars.less': '@font-size-sm: 12px;\n@font-size-lg: 20px;\n',
          'src/styles/a.less': 'h1 { font-size: 32px } h2 { font-size: 26px } h3 { font-size: @font-size-lg } h4 { font-size: 18px } h5 { font-size: clamp(1rem, 2vw, 2rem) }\n',
        },
      },
    ],
  },
  check(ctx) {
    const entry = ownSheet(ctx);
    if (!entry) return;
    if (cssIndex(ctx).visibleTo(entry).fontSizeDefs.length < ctx.options.minDefinitions) return;
    const raw = entry.sheet.declarations.filter((d) => !d.definition && d.prop === 'font-size' && rawLengths(d.value, entry.lang).length > 0);
    if (raw.length <= ctx.options.maxRawFontSizes) return;
    for (const decl of raw) ctx.report({ line: decl.line, evidence: declText(decl), title: `The font size ${shorten(decl.value.replace(/\s*!\s*important/i, ''), 30)} is a raw number instead of a variable` });
  },
});

// ---------------------------------------------------------------------------------------------
// 4. css.no-variables
// ---------------------------------------------------------------------------------------------

const noVariables = defineRule({
  id: 'css.no-variables',
  category: 'css',
  severity: 'suggestion',
  blocking: false,
  title: 'The stylesheets define no variables',
  why: 'Without variables every colour is copied wherever it is used. A second theme, or one change of brand colour, then means editing every rule by hand.',
  fix: 'Define the colours once as custom properties, for example under :root, and use var() in the rules. A second theme then only redefines the variables.',
  scope: 'project',
  options: { minRepeats: 4 },
  doesNotCatch: 'Projects styled with Tailwind, styles written in JavaScript, and, when the task does not ask for themes, stylesheets where no colour repeats four times. When the task asks for a themeable interface this finding is major and blocking; otherwise it is a suggestion.',
  examples: {
    bad: {
      profile: { requires: { themeable: true } },
      files: {
        'src/styles/app.css': `body { color: #1f2937; background: #ffffff; }
.button { background: #2563eb; color: #ffffff; }
`,
      },
    },
    good: {
      profile: { requires: { themeable: true } },
      files: {
        'src/styles/app.css': `:root { --ink: #1f2937; --paper: #ffffff; --brand: #2563eb; }
[data-theme="dark"] { --ink: #f9fafb; --paper: #111827; }
body { color: var(--ink); background: var(--paper); }
.button { background: var(--brand); color: var(--paper); }
`,
      },
    },
    more: [
      {
        name: 'without the theme requirement, a colour repeated four times is a suggestion',
        expect: 1,
        files: { 'src/a.css': '.a { color: #2563eb }\n.b { border-color: #2563EB }\n', 'src/b.css': '.c { background: #2563eb }\n.d { outline-color: #2563eb }\n.e { color: #111; background: #fff; fill: #222 }\n' },
      },
      {
        name: 'without the theme requirement, a small sheet with no repeats is left alone',
        expect: 0,
        files: { 'src/a.css': '.a { color: #2563eb }\n.b { color: #111 }\n.c { color: #2563eb }\n' },
      },
      {
        name: 'SCSS variables count as variables',
        expect: 0,
        profile: { requires: { themeable: true } },
        files: { 'src/a.scss': '$brand: #2563eb;\n.a { color: $brand }\n' },
      },
      {
        name: 'Tailwind keeps its theme in its config',
        expect: 0,
        profile: { requires: { themeable: true } },
        files: { 'tailwind.config.js': 'module.exports = { darkMode: "class" };\n', 'src/index.css': '@tailwind base;\n.a { color: #111; background: #fff }\n' },
      },
      {
        name: 'untouched starter styles are not reported',
        expect: 0,
        profile: { requires: { themeable: true } },
        changed: ['src/app.js'],
        files: { 'src/app.js': 'export const a = 1;\n', 'src/a.css': '.a { color: #2563eb }\n' },
      },
    ],
  },
  check(ctx) {
    const index = cssIndex(ctx);
    const own = index.sheets.filter((s) => !s.vendor && ctx.inScope(s.path));
    if (own.length === 0 || index.tailwind) return;
    if (index.definitions.length > 0) return;
    if (!own.some((s) => ctx.project.isChanged(s.path))) return;
    const themeable = ctx.requires.themeable === true;
    const perSheet = own.map((s) => ({ entry: s, raw: rawColorDeclarations(s) }));
    const counts = new Map();
    for (const { raw } of perSheet) for (const r of raw) for (const l of r.literals) counts.set(l.key, (counts.get(l.key) ?? 0) + 1);
    const most = [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0];
    if (!themeable && (!most || most[1] < ctx.options.minRepeats)) return;
    const changedFirst = (s) => (ctx.project.isChanged(s.entry.path) ? 1 : 0);
    const literalCount = (s) => s.raw.reduce((sum, r) => sum + r.literals.length, 0);
    const target = [...perSheet].sort((a, b) => changedFirst(b) - changedFirst(a) || literalCount(b) - literalCount(a) || (a.entry.path < b.entry.path ? -1 : 1))[0];
    const first = target.raw[0]?.decl;
    ctx.report({
      file: target.entry.path,
      line: first?.line ?? 1,
      evidence: first ? declText(first) : target.entry.file.line(1) || target.entry.path,
      severity: themeable ? 'major' : 'suggestion',
      blocking: themeable,
      title: themeable
        ? 'The task asks for a themeable interface, but the stylesheets define no variables'
        : `The colour ${most[0]} is repeated ${most[1]} times and the stylesheets define no variables`,
    });
  },
});

// ---------------------------------------------------------------------------------------------
// 5. css.important
// ---------------------------------------------------------------------------------------------

const important = defineRule({
  id: 'css.important',
  category: 'css',
  severity: 'minor',
  blocking: false,
  title: 'A declaration uses !important',
  why: 'A declaration marked !important wins over every other rule, so the next person can only override it with another !important. The stylesheet turns into a contest that is hard to reason about.',
  fix: 'Remove !important and make the selector as specific as it needs to be, or move the rule later in the file.',
  langs: ['css', 'html'],
  doesNotCatch: 'Print styles and reduced-motion styles, where overriding everything is the purpose, and !important inside a vendor file.',
  examples: {
    bad: {
      files: { 'src/styles/nav.css': '.nav a {\n  color: var(--ink) !important;\n}\n' },
    },
    good: {
      files: { 'src/styles/nav.css': '.nav .nav-link {\n  color: var(--ink);\n}\n' },
    },
    more: [
      {
        name: 'print and reduced-motion overrides are allowed, as is the word inside a string or comment',
        expect: 0,
        files: {
          'src/styles/a.css': `@media print { nav { display: none !important; } }
@media (prefers-reduced-motion: reduce) { * { animation: none !important; transition: none !important; } }
@media screen and (prefers-reduced-motion: reduce) { .x { scroll-behavior: auto !important } }
/* never use !important here */
.a::after { content: "!important"; }
`,
        },
      },
      {
        name: 'utility classes are not an exception, and SCSS nesting is read',
        expect: 3,
        files: { 'src/styles/a.scss': '.u-hidden { display: none !important; }\n.is-active { color: red ! important; }\n.card { .title { margin: 0!important } }\n' },
      },
    ],
  },
  check(ctx) {
    const entry = ownSheet(ctx);
    if (!entry) return;
    for (const decl of entry.sheet.declarations) {
      if (!decl.important || decl.definition === 'scss' || decl.definition === 'less') continue;
      if (decl.at.some((a) => /^@media\b.*(\bprint\b|prefers-reduced-motion)/i.test(a))) continue;
      ctx.report({ line: decl.line, evidence: declText(decl), title: `The ${decl.prop} declaration${decl.rule ? ` in ${shorten(decl.rule.selectorText)}` : ''} uses !important` });
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 6. css.id-selector
// ---------------------------------------------------------------------------------------------

const idSelector = defineRule({
  id: 'css.id-selector',
  category: 'css',
  severity: 'minor',
  blocking: false,
  title: 'An id is used as a styling hook',
  why: 'An id selector is far stronger than a class, so later rules cannot override it without another id or !important. An id can also appear only once on a page, so the style cannot be reused.',
  fix: 'Style a class instead, and keep the id for links, labels and scripts.',
  langs: ['css', 'html'],
  options: { allow: ['root', 'app', '__next', '__nuxt', 'svelte', 'storybook-root'] },
  doesNotCatch: 'The mount point ids that frameworks create (root, app, __next and similar), ids inside attribute selectors, and ids referenced from JavaScript.',
  examples: {
    bad: {
      files: { 'src/styles/page.css': '#sidebar .title {\n  font-weight: 600;\n}\n' },
    },
    good: {
      files: { 'src/styles/page.css': '.sidebar .title {\n  font-weight: 600;\n}\n' },
    },
    more: [
      {
        name: 'hex colours, attribute values, interpolation, hacks, keyframes and mount points are not ids',
        expect: 0,
        files: {
          'src/styles/a.scss': `a[href="#top"] { color: #abcdef; }
.x:not(#\\9) { top: 0; }
.icon-#{$name} { fill: #fff; }
#root, #app { min-height: 100vh; }
@keyframes spin { from { color: #000 } to { color: #fff } }
.b { background: url(#gradient); }
`,
        },
      },
      {
        name: 'one finding per rule, also for nested rules and selector lists',
        expect: 2,
        files: { 'src/styles/a.scss': '.page { #hero, #hero-2 { margin: 0 } }\nmain > #content.wide { padding: 0 }\n' },
      },
    ],
  },
  check(ctx) {
    const entry = ownSheet(ctx);
    if (!entry) return;
    for (const rule of entry.sheet.rules) {
      if (rule.inKeyframes || rule.inFontFace) continue;
      if (entry.lang === 'less' && /\)\s*$/.test(rule.selectorText)) continue;
      const ids = rule.selectors.flatMap(selectorIds).filter((id) => !ctx.options.allow.includes(id));
      if (ids.length === 0) continue;
      ctx.report({ line: rule.line, evidence: rule.selectorText, title: `The id #${ids[0]} is used as a styling hook` });
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 7. css.deep-selector
// ---------------------------------------------------------------------------------------------

/** Parts a nested selector adds to its parent: "&:hover" adds none, "& .x" and ".x" add one. */
function ownParts(selector) {
  const depth = selectorDepth(selector);
  return /^&[^\s>+~,]/.test(selector.trim()) ? Math.max(0, depth - 1) : depth;
}

function effectiveDepth(rule, cache) {
  if (cache.has(rule)) return cache.get(rule);
  const own = Math.max(0, ...rule.selectors.map(ownParts));
  const total = (rule.parent ? effectiveDepth(rule.parent, cache) : 0) + own;
  cache.set(rule, total);
  return total;
}

const deepSelector = defineRule({
  id: 'css.deep-selector',
  category: 'css',
  severity: 'minor',
  blocking: false,
  title: 'A selector is very deep',
  why: 'A long selector only matches one exact arrangement of the HTML, so a small change to the markup silently drops the style. It is also hard to override without writing an even longer one.',
  fix: 'Give the element its own class and select that, with at most one or two ancestors in front.',
  langs: ['css', 'html'],
  options: { maxDepth: 4, maxNesting: 4 },
  doesNotCatch: 'Selectors of four parts or fewer, the arguments of :is(), :not() and :where(), and markup that is deep without the stylesheet saying so.',
  examples: {
    bad: {
      files: { 'src/styles/table.css': '.page .content .table tbody tr td {\n  padding: 0;\n}\n' },
    },
    good: {
      files: { 'src/styles/table.css': '.table-cell {\n  padding: 0;\n}\n.table .table-cell:hover > a {\n  color: inherit;\n}\n' },
    },
    more: [
      {
        name: 'four parts is the limit, pseudo-class arguments do not add depth, keyframes are skipped',
        expect: 0,
        files: {
          'src/styles/a.scss': `.a > .b + .c ~ .d { top: 0 }
.a:not(.x .y .z .w .v) .b { top: 0 }
.card { &__title { &--big { &:hover { color: red } } } }
@keyframes k { from { top: 0 } to { top: 1px } }
`,
        },
      },
      {
        name: 'nesting five levels deep is reported even when each level only extends the parent',
        expect: 1,
        files: { 'src/styles/a.scss': '.card { &__title { &--big { &:hover { &::after { content: ""; &:focus { top: 0 } } } } } }\n' },
      },
      {
        name: 'nesting that builds a deep selector is reported once, at the level that crosses the limit',
        expect: 1,
        files: { 'src/styles/a.scss': '.a { .b { .c { .d { .e { top: 0; .f { top: 1px } } } } } }\n' },
      },
      {
        name: 'a selector list is as deep as its deepest member',
        expect: 1,
        files: { 'src/styles/a.css': '.x, nav ul li a span b { top: 0 }\n' },
      },
    ],
  },
  check(ctx) {
    const entry = ownSheet(ctx);
    if (!entry) return;
    const cache = new Map();
    for (const rule of entry.sheet.rules) {
      if (rule.inKeyframes || rule.inFontFace) continue;
      const depth = effectiveDepth(rule, cache);
      const parentDepth = rule.parent ? effectiveDepth(rule.parent, cache) : 0;
      if (depth > ctx.options.maxDepth && parentDepth <= ctx.options.maxDepth) {
        ctx.report({ line: rule.line, evidence: rule.selectorText, title: `This selector is ${depth} levels deep (limit ${ctx.options.maxDepth})` });
      } else if (rule.depth > ctx.options.maxNesting && (rule.parent?.depth ?? 0) <= ctx.options.maxNesting && depth <= ctx.options.maxDepth) {
        ctx.report({
          line: rule.line,
          evidence: rule.selectorText,
          title: `This rule is nested ${rule.depth} levels deep (limit ${ctx.options.maxNesting})`,
          fix: 'Move the inner rules out to the top level with their own class names, so each block can be read without scrolling back through its parents.',
        });
      }
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 8. css.duplicate-declarations
// ---------------------------------------------------------------------------------------------

const duplicateDeclarations = defineRule({
  id: 'css.duplicate-declarations',
  category: 'css',
  severity: 'minor',
  blocking: false,
  title: 'Two rule blocks hold the same declarations',
  why: 'When the same block of declarations is written twice, the two copies have to be changed together forever. Sooner or later one is changed and the other is forgotten.',
  fix: 'Write the block once: put both selectors on one rule, or move the shared declarations into one class or mixin and use it in both places.',
  scope: 'project',
  options: { minDeclarations: 4 },
  doesNotCatch: 'Blocks with fewer than four declarations, blocks that differ in one value, blocks that only define custom properties (a dark theme often has to repeat them), keyframes, and the same style block repeated across separate HTML pages.',
  examples: {
    bad: {
      files: {
        'src/styles/buttons.css': `.button-primary {
  display: inline-flex;
  padding: 8px 16px;
  border-radius: 6px;
  font-weight: 600;
}
`,
        'src/styles/forms.css': `.submit {
  font-weight: 600;
  display: inline-flex;
  border-radius: 6px;
  padding:  8px 16px;
}
`,
      },
    },
    good: {
      files: {
        'src/styles/buttons.css': `.button-primary,
.submit {
  display: inline-flex;
  padding: 8px 16px;
  border-radius: 6px;
  font-weight: 600;
}
`,
        'src/styles/forms.css': `.submit {
  margin-top: 8px;
}
`,
      },
    },
    more: [
      {
        name: 'three declarations, a differing value, theme variable blocks, keyframes and font faces are left alone',
        expect: 0,
        files: {
          'src/styles/a.css': `.a { top: 0; left: 0; right: 0; }
.b { top: 0; left: 0; right: 0; }
.c { top: 0; left: 0; right: 0; bottom: 0; }
.d { top: 0; left: 0; right: 0; bottom: 1px; }
@media (prefers-color-scheme: dark) { :root { --a: #000; --b: #111; --c: #222; --d: #333; } }
[data-theme="dark"] { --a: #000; --b: #111; --c: #222; --d: #333; }
@keyframes one { from { top: 0; left: 0; right: 0; bottom: 0 } to { top: 0; left: 0; right: 0; bottom: 0 } }
@font-face { font-family: A; src: url(a.woff2); font-weight: 400; font-style: normal; }
@font-face { font-family: A; src: url(a.woff2); font-weight: 400; font-style: normal; }
`,
        },
      },
      {
        name: 'a copy inside one file is found, and three copies give two findings',
        expect: 2,
        files: { 'src/styles/a.scss': '.a { top: 0; left: 0; right: 0; bottom: 0; }\n.b { .inner { bottom: 0; right: 0; left: 0; top: 0 } }\n.c { TOP: 0; left: 0; right: 0; bottom: 0; }\n' },
      },
      {
        name: 'standalone HTML pages that share a base style are not compared with each other, only with themselves',
        expect: 1,
        files: {
          'pages/one.html': '<style>\nbody { margin: 0; padding: 0; color: #111; background: #fff }\n</style>\n',
          'pages/two.html': '<style>\nbody { margin: 0; padding: 0; color: #111; background: #fff }\n.a { top: 0; left: 0; right: 0; bottom: 0 }\n.b { top: 0; left: 0; right: 0; bottom: 0 }\n</style>\n',
        },
      },
      {
        name: 'a new block that repeats untouched starter code is reported on the new block only',
        expect: 1,
        changed: ['src/styles/new.css'],
        files: {
          'src/styles/a.css': '.a { top: 0; left: 0; right: 0; bottom: 0; }\n',
          'src/styles/new.css': '.mine { top: 0; left: 0; right: 0; bottom: 0; }\n',
          'src/styles/z.css': '.z { top: 0; left: 0; right: 0; bottom: 0; }\n',
        },
      },
    ],
  },
  check(ctx) {
    const groups = new Map();
    for (const entry of cssIndex(ctx).sheets) {
      if (entry.vendor || !ctx.inScope(entry.path)) continue;
      for (const rule of entry.sheet.rules) {
        if (rule.inKeyframes || rule.inFontFace || rule.inMixin) continue;
        if (rule.declarations.length < ctx.options.minDeclarations) continue;
        if (rule.declarations.every((d) => d.definition)) continue;
        const set = [...new Set(rule.declarations.map((d) => `${d.prop.toLowerCase()}:${d.value.replace(/\s+/g, ' ').trim().toLowerCase()}`))].sort();
        if (set.length < ctx.options.minDeclarations) continue;
        // The style block of an HTML page is compared with itself only: standalone pages often repeat a shared base on purpose.
        const key = `${entry.embedded ? entry.path : ''}|${set.join(';')}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push({ entry, rule, count: set.length });
      }
    }
    for (const blocks of groups.values()) {
      if (blocks.length < 2) continue;
      const changed = blocks.filter((b) => ctx.project.isChanged(b.entry.path));
      if (changed.length === 0) continue;
      // The first block is the original, unless it is the only one the student touched.
      const toReport = changed.length === 1 && changed[0] === blocks[0] ? [blocks[0]] : changed.filter((b) => b !== blocks[0]);
      for (const block of toReport) {
        const other = blocks.find((b) => b !== block);
        ctx.report({
          file: block.entry.path,
          line: block.rule.line,
          endLine: block.rule.endLine,
          evidence: `${block.rule.selectorText} { ${block.rule.declarations.map(declText).join('; ')} }`,
          title: `${shorten(block.rule.selectorText, 40)} repeats the ${block.count} declarations of ${shorten(other.rule.selectorText, 40)} at ${other.entry.path}:${other.rule.line}`,
        });
      }
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 9. css.inline-styles
// ---------------------------------------------------------------------------------------------

const INLINE_REQUIRED = /from\s+['"](@react-email\/[\w-]+|react-email|next\/og|@vercel\/og|satori|@react-pdf\/renderer|react-native|react-native-web|mjml-react)['"]/;
const INLINE_PATH = /(^|\/)(emails?|mailers?|mail|pdf)\/|opengraph-image|twitter-image|\.email\./i;

function staticStyleObjects(sf) {
  return findAll(sf, (n) => ts.isJsxAttribute(n) && ts.isIdentifier(n.name) && n.name.text === 'style' && n.initializer && ts.isJsxExpression(n.initializer)
    && n.initializer.expression && ts.isObjectLiteralExpression(n.initializer.expression)).filter((attr) => {
    const object = attr.initializer.expression;
    if (object.properties.length === 0) return false;
    return object.properties.every((p) => ts.isPropertyAssignment(p) && isLiteral(p.initializer));
  });
}

const inlineStyles = defineRule({
  id: 'css.inline-styles',
  category: 'css',
  severity: 'minor',
  blocking: false,
  title: 'A component carries fixed styles inline',
  why: 'Inline styles cannot use media queries, hover states or the theme, and they override the stylesheet without anyone seeing why. Fixed values spread over many elements also cannot be changed in one place.',
  fix: 'Move the fixed values into a class in the stylesheet, or into the utility classes the project uses, and keep the style attribute for values computed at run time.',
  langs: ['js'],
  options: { maxStatic: 3 },
  doesNotCatch: 'Style objects with any value computed at run time, style objects kept in a variable, and email, PDF, image and React Native code, where inline styles are the only way.',
  examples: {
    bad: {
      files: {
        'src/components/Card.tsx': `export function Card({ title, body }) {
  return (
    <div style={{ padding: 16, borderRadius: 8 }}>
      <h2 style={{ fontSize: 18, margin: 0 }}>{title}</h2>
      <p style={{ color: '#555' }}>{body}</p>
      <hr style={{ border: 'none', height: 1 }} />
    </div>
  );
}
`,
      },
    },
    good: {
      files: {
        'src/components/Card.tsx': `export function Card({ title, body, progress }) {
  return (
    <div className="card">
      <h2 className="card-title">{title}</h2>
      <p className="card-body">{body}</p>
      <div className="bar" style={{ width: \`\${progress}%\` }} />
    </div>
  );
}
`,
      },
    },
    more: [
      {
        name: 'three static objects are inside the allowance, computed ones are never counted',
        expect: 0,
        files: {
          'src/components/Chart.tsx': `export function Chart({ w, h, x, tone, extra }) {
  const box = { padding: 4 };
  return (
    <div style={{ position: 'relative' }}>
      <canvas style={{ width: w, height: h }} />
      <span style={{ left: x * 2, top: 0 }} />
      <i style={{ color: tone }} />
      <b style={{ ...extra, margin: 0 }} />
      <u style={box} />
      <em style={{}} />
      <s style={{ margin: -4, opacity: 0.5 }} />
      <q style={{ display: 'none' }} />
    </div>
  );
}
`,
        },
      },
      {
        name: 'email templates and generated images need inline styles',
        expect: 0,
        files: {
          'src/emails/Welcome.tsx': "import { Html } from '@react-email/components';\nexport const Welcome = () => <Html><p style={{ margin: 0 }} /><p style={{ margin: 1 }} /><p style={{ margin: 2 }} /><p style={{ margin: 3 }} /><p style={{ margin: 4 }} /></Html>;\n",
          'src/app/opengraph-image.tsx': 'export default () => <div style={{ display: "flex" }}><p style={{ margin: 0 }} /><p style={{ margin: 1 }} /><p style={{ margin: 2 }} /><p style={{ margin: 3 }} /></div>;\n',
        },
      },
    ],
  },
  check(ctx) {
    if (INLINE_PATH.test(ctx.file.path) || INLINE_REQUIRED.test(ctx.file.text)) return;
    const found = staticStyleObjects(ctx.sf);
    if (found.length <= ctx.options.maxStatic) return;
    for (const attr of found) ctx.report({ node: attr, title: `A fixed inline style (${found.length} in this file, allowance ${ctx.options.maxStatic})` });
  },
});

// ---------------------------------------------------------------------------------------------
// 10. css.framework-bypassed
// ---------------------------------------------------------------------------------------------

const ARBITRARY = /(?<![\w-])((?:[a-z0-9-]+:)*)-?([a-z][a-z0-9]*(?:-[a-z0-9]+)*)-\[([^\]\s]+)\]/g;
const RAW_COLOR_VALUE = /^(#[0-9a-fA-F]{3,8}|(?:rgb|hsl)a?\([^)]*\))$/;
const RAW_LENGTH_VALUE = /^-?(?:\d+\.?\d*|\.\d+)(?:px|rem|em|pt)$/;
/** Utilities that Tailwind backs with a scale: type size, spacing, letter and line spacing, corner radius. */
const SCALE_UTILITY = /^(text|p[xytrblse]?|m[xytrblse]?|gap(-[xy])?|space-[xy]|tracking|leading|rounded(-[a-z]{1,2})?)$/;

/**
 * Tailwind classes that type a value by hand where the theme has a scale: a colour on any utility
 * (text-[#ff0000]), or a length on a type or spacing utility (text-[13px], p-[13px]).
 * One-off sizes and positions such as w-[137px] or top-[3px] are what bracket values are for and are not counted.
 */
export function rawArbitraryClasses(text) {
  const out = [];
  for (const m of String(text).matchAll(ARBITRARY)) {
    const inner = m[3];
    if (/var\(|--|calc\(|theme\(/.test(inner)) continue;
    if (RAW_COLOR_VALUE.test(inner) || (RAW_LENGTH_VALUE.test(inner) && SCALE_UTILITY.test(m[2]))) out.push(m[0]);
  }
  return out;
}

const frameworkBypassed = defineRule({
  id: 'css.framework-bypassed',
  category: 'css',
  severity: 'minor',
  blocking: false,
  title: 'The styling system of the project is set up and then bypassed with raw values',
  why: 'The project configures a design scale so that sizes and colours come from one list. Raw values typed next to it do not follow that list, so the interface drifts and a change to the scale misses them.',
  fix: 'Use the classes or variables the project already defines. If a value is missing from the scale, add it to the configuration once and use its name.',
  langs: ['js', 'css'],
  options: { maxArbitrary: 4, maxRawDeclarations: 10 },
  doesNotCatch: 'One-off sizes and positions such as w-[137px] or top-[3px], bracket values that hold a CSS variable, calc() or a grid template, files with four or fewer raw bracket values, and projects without Tailwind or preprocessor variables.',
  examples: {
    bad: {
      files: {
        'tailwind.config.js': 'module.exports = { content: ["./src/**/*.tsx"], theme: { extend: {} } };\n',
        'src/components/Hero.tsx': `export function Hero() {
  return (
    <section className="p-[13px] bg-[#123456]">
      <h1 className="text-[#ff0000] text-[31px]">Hello</h1>
      <p className="mt-[7px] w-[137px] rounded-[5px]">World</p>
    </section>
  );
}
`,
      },
    },
    good: {
      files: {
        'tailwind.config.js': 'module.exports = { content: ["./src/**/*.tsx"], theme: { extend: { colors: { brand: "#123456" } } } };\n',
        'src/components/Hero.tsx': `export function Hero() {
  return (
    <section className="p-3 bg-brand">
      <h1 className="text-red-600 text-3xl">Hello</h1>
      <p className="mt-2 w-36 max-w-[calc(100%-2rem)] grid-cols-[1fr_auto] bg-[var(--panel)]">World</p>
    </section>
  );
}
`,
      },
    },
    more: [
      {
        name: 'four raw scale values are inside the allowance, and one-off sizes and positions are never counted',
        expect: 0,
        files: {
          'tailwind.config.ts': 'export default {};\n',
          'src/components/A.tsx': 'export const A = () => <div className="text-[13px] p-[5px] mt-[3px] bg-[#101010] w-[137px] h-[42px] top-[3px] min-h-[64px] rotate-[-8deg] content-[\'x\'] [&>*]:p-2 aspect-[4/3]" />;\n',
        },
      },
      {
        name: 'the same classes in a project without Tailwind are not this rule',
        expect: 0,
        files: { 'src/components/A.tsx': 'export const A = () => <div className="text-[11px] text-[13px] p-[5px] m-[6px] gap-[7px] bg-[#123]" />;\n' },
      },
      {
        name: 'class helpers, variants and @apply in a stylesheet are read too, one finding per file',
        expect: 2,
        files: {
          'src/index.css': '@tailwind base;\n.card { @apply p-[13px] m-[7px] text-[11px] gap-[5px] leading-[17px] w-[201px]; }\n',
          'src/components/B.tsx': "import { cn } from '../lib/cn';\nexport const B = ({ on }) => (\n  <div className={cn('md:p-[11px] hover:bg-[#abcdef]', on && 'text-[15px] -mt-[3px]')}>\n    <i className={`gap-[9px] ${on ? 'x' : 'y'}`} />\n  </div>\n);\n",
        },
      },
      {
        name: 'a preprocessor stylesheet that ignores the project variables',
        expect: 1,
        files: {
          'src/styles/_vars.scss': '$brand: #336699;\n$ink: #222;\n',
          'src/styles/ok.scss': '.a { color: $brand; border-color: #111; }\n',
          'src/styles/page.scss': '.a{color:#111}.b{color:#222}.c{color:#333}.d{color:#444}.e{color:#555}.f{color:#666}.g{color:#777}.h{color:#888}.i{color:#999}.j{color:#aaa}.k{color:#bbb}\n',
        },
      },
    ],
  },
  check(ctx) {
    const index = cssIndex(ctx);
    if (ctx.file.lang === 'js') {
      if (!index.tailwind) return;
      const hits = [];
      walk(ctx.sf, (node) => {
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
          const text = ts.isTemplateExpression(node) ? node.head.text + node.templateSpans.map((s) => ` ${s.literal.text}`).join('') : node.text;
          const classes = rawArbitraryClasses(text);
          if (classes.length) hits.push({ node, classes });
        }
      });
      const total = hits.reduce((sum, h) => sum + h.classes.length, 0);
      if (total <= ctx.options.maxArbitrary) return;
      // One finding per file: the pattern is the point, and a list of every class would bury the other findings.
      const all = [...new Set(hits.flatMap((h) => h.classes))];
      const last = hits[hits.length - 1].node;
      ctx.report({ node: hits[0].node, endLine: lineOf(ctx.sf, last), title: `Tailwind is configured, but this file types ${total} raw values such as ${all.slice(0, 3).join(', ')}` });
      return;
    }
    const entry = index.byPath.get(ctx.file.path);
    if (!entry || entry.vendor) return;
    if (index.tailwind) {
      const applies = entry.sheet.atRules.filter((a) => a.name === '@apply').map((a) => ({ at: a, classes: rawArbitraryClasses(a.params) })).filter((a) => a.classes.length);
      const total = applies.reduce((sum, a) => sum + a.classes.length, 0);
      if (total > ctx.options.maxArbitrary) {
        const all = [...new Set(applies.flatMap((a) => a.classes))];
        ctx.report({ line: applies[0].at.line, endLine: applies[applies.length - 1].at.line, evidence: `@apply ${applies[0].at.params}`, title: `Tailwind is configured, but this stylesheet types ${total} raw values such as ${all.slice(0, 3).join(', ')}` });
      }
    }
    if (entry.lang !== 'css' && index.preprocessorDefs.length > 0) {
      const usesAny = entry.sheet.uses.some((u) => u.kind !== 'custom') || entry.sheet.definitions.some((d) => d.kind !== 'custom');
      if (usesAny) return;
      const raw = rawColorDeclarations(entry);
      if (raw.length > ctx.options.maxRawDeclarations) {
        ctx.report({
          line: raw[0].decl.line,
          evidence: declText(raw[0].decl),
          title: `This stylesheet uses none of the project's ${index.preprocessorDefs.length} preprocessor variables and writes ${raw.length} colours by hand`,
        });
      }
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 11. css.missing-responsive
// ---------------------------------------------------------------------------------------------

const WIDTH_QUERY = /(min|max)-(device-)?(width|inline-size)|\bwidth\s*[<>]|[<>]=?\s*width\b|orientation/i;
const RESPONSIVE_MIXIN = /break|media|respond|screen|\bmq\b|tablet|mobile|desktop|phone|viewport|\b(up|down|between)\(/i;
const FLUID = /\bclamp\(|\bminmax\(|auto-fit|auto-fill|\d(vw|vmin|vmax|cqw|cqi)\b/i;

function isResponsiveSheet(entry) {
  const s = entry.sheet;
  if (s.atRules.some((a) => (a.name === '@media' && WIDTH_QUERY.test(a.params)) || a.name === '@container' || (a.name === '@include' && RESPONSIVE_MIXIN.test(a.params)) || a.name === '@screen')) return true;
  if (s.atRules.some((a) => a.name === '@apply' && /(^|\s)(sm|md|lg|xl|2xl):/.test(a.params))) return true;
  return s.declarations.some((d) => FLUID.test(d.value));
}

const missingResponsive = defineRule({
  id: 'css.missing-responsive',
  category: 'css',
  severity: 'major',
  blocking: true,
  title: 'The task asks for a responsive layout, but nothing in the styles adapts to the screen width',
  why: 'A layout with one fixed arrangement is cut off or shrunk on a phone, and the task lists a responsive layout as a requirement. Nothing in the styles changes with the width of the screen.',
  fix: 'Add at least one width rule that rearranges the layout for small screens: a media or container query, or a fluid grid built with minmax() and auto-fit.',
  scope: 'project',
  doesNotCatch: 'Whether the responsive rules are good enough: one width query anywhere satisfies it. It runs only when the task profile sets requires.responsive, and it stays silent when the project has no stylesheet to point at.',
  examples: {
    bad: {
      profile: { requires: { responsive: true } },
      files: {
        'src/styles/app.css': `.layout {
  display: grid;
  grid-template-columns: 240px 1fr;
}
@media print { .sidebar { display: none } }
`,
      },
    },
    good: {
      profile: { requires: { responsive: true } },
      files: {
        'src/styles/app.css': `.layout {
  display: grid;
  grid-template-columns: 240px 1fr;
}
@media (max-width: 640px) {
  .layout { grid-template-columns: 1fr; }
}
`,
      },
    },
    more: [
      {
        name: 'not asked for by the task',
        expect: 0,
        files: { 'src/styles/app.css': '.layout { display: grid }\n' },
      },
      {
        name: 'a fluid grid counts',
        expect: 0,
        profile: { requires: { responsive: true } },
        files: { 'src/styles/app.css': '.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); }\n' },
      },
      {
        name: 'a container query counts',
        expect: 0,
        profile: { requires: { responsive: true } },
        files: { 'src/styles/app.css': '.card { container-type: inline-size }\n@container (min-width: 400px) { .card h2 { font-size: 2rem } }\n' },
      },
      {
        name: 'a breakpoint mixin counts',
        expect: 0,
        profile: { requires: { responsive: true } },
        files: { 'src/styles/app.scss': '.layout { display: grid; @include breakpoint(md) { display: block } }\n' },
      },
      {
        name: 'range syntax counts',
        expect: 0,
        profile: { requires: { responsive: true } },
        files: { 'src/styles/app.css': '@media (width <= 600px) { .layout { display: block } }\n' },
      },
      {
        name: 'Tailwind breakpoints in components count',
        expect: 0,
        profile: { requires: { responsive: true } },
        files: { 'tailwind.config.js': 'module.exports = {};\n', 'src/index.css': '@tailwind base;\n@tailwind utilities;\n', 'src/App.tsx': 'export const App = () => <div className="grid grid-cols-1 md:grid-cols-3" />;\n' },
      },
      {
        name: 'Tailwind without any breakpoint class is reported',
        expect: 1,
        profile: { requires: { responsive: true } },
        files: { 'tailwind.config.js': 'module.exports = {};\n', 'src/index.css': '@tailwind base;\n@tailwind utilities;\n', 'src/App.tsx': 'export const App = () => <div className="grid grid-cols-3" />;\n' },
      },
      {
        name: 'media queries written in JavaScript count',
        expect: 0,
        profile: { requires: { responsive: true } },
        files: { 'src/styles/app.css': '.layout { display: grid }\n', 'src/Layout.jsx': "import styled from 'styled-components';\nexport const Box = styled.div`\n  @media (max-width: 600px) { display: block; }\n`;\n" },
      },
      {
        name: 'starter styles the contributor has not touched are not reported',
        expect: 0,
        profile: { requires: { responsive: true } },
        changed: ['README.md'],
        files: { 'README.md': 'hello\n', 'src/styles/app.css': '.layout { display: grid }\n' },
      },
    ],
  },
  check(ctx) {
    if (ctx.requires.responsive !== true) return;
    const index = cssIndex(ctx);
    const own = index.sheets.filter((s) => !s.vendor);
    if (own.length === 0) return;
    if (own.some(isResponsiveSheet)) return;
    const interfaceFiles = ctx.project.sourceFiles((f) => f.lang === 'js' && !f.isTest);
    // Responsive behaviour written outside stylesheets: utility classes, CSS in JS, and width checks in code.
    for (const file of interfaceFiles) {
      if (index.tailwind && /["'`\s](sm|md|lg|xl|2xl|max-(sm|md|lg|xl)):[a-z[-]/.test(file.text)) return;
      if (/@media[^{;]*(min|max)-width|@container\b|useMediaQuery|matchMedia\(|\bclamp\(|minmax\(|auto-fit|auto-fill|\bbreakpoints?\b/i.test(file.text)) return;
    }
    const touched = own.some((s) => ctx.project.isChanged(s.path)) || interfaceFiles.some((f) => ctx.project.isChanged(f.path) && (f.isJsx || f.layer === 'ui'));
    if (!touched) return;
    const size = (s) => s.sheet.declarations.length;
    const changedFirst = (s) => (ctx.project.isChanged(s.path) ? 1 : 0);
    const target = [...own].sort((a, b) => changedFirst(b) - changedFirst(a) || size(b) - size(a) || (a.path < b.path ? -1 : 1))[0];
    const firstLine = Math.max(1, target.file.lines.findIndex((l) => l.trim() !== '') + 1);
    ctx.report({ file: target.path, line: 1, evidence: target.file.line(firstLine) || target.path });
  },
});

// ---------------------------------------------------------------------------------------------
// 12. css.no-preprocessor
// ---------------------------------------------------------------------------------------------

const noPreprocessor = defineRule({
  id: 'css.no-preprocessor',
  category: 'css',
  severity: 'major',
  blocking: false,
  title: 'The task asks for a CSS preprocessor, but the styles are plain CSS',
  why: 'The task asks for a preprocessor so that variables, nesting and shared mixins keep the styles in one system. Plain stylesheets leave that requirement unmet.',
  fix: 'Write the styles in the preprocessor the task names, for example .scss files with shared variables and mixins, and build the CSS from them.',
  scope: 'project',
  doesNotCatch: 'Whether the preprocessor is used well: one .scss, .sass, .less or .styl file satisfies it. Projects built with Tailwind or PostCSS nesting are also accepted. It runs only when the task profile sets requires.preprocessor.',
  examples: {
    bad: {
      profile: { requires: { preprocessor: true } },
      files: {
        'src/styles/app.css': '.card { padding: 16px; }\n.card .title { font-weight: 600; }\n',
        'src/styles/small.css': '.x { top: 0 }\n',
      },
    },
    good: {
      profile: { requires: { preprocessor: true } },
      files: {
        'src/styles/app.scss': '$pad: 16px;\n.card { padding: $pad; .title { font-weight: 600; } }\n',
      },
    },
    more: [
      {
        name: 'not asked for by the task',
        expect: 0,
        files: { 'src/styles/app.css': '.card { padding: 16px; }\n' },
      },
      {
        name: 'PostCSS nesting is accepted as a build step',
        expect: 0,
        profile: { requires: { preprocessor: true } },
        files: { 'postcss.config.js': "module.exports = { plugins: { 'postcss-nesting': {} } };\n", 'src/styles/app.css': '.card { padding: 16px; }\n' },
      },
      {
        name: 'a vendor sheet and a legacy sheet next to SCSS sources are fine',
        expect: 0,
        profile: { requires: { preprocessor: true } },
        files: { 'src/main.scss': '.a { .b { top: 0 } }\n', 'public/legacy.css': '.x { top: 0 }\n', 'public/normalize.css': 'html { line-height: 1.15 }\n' },
      },
      {
        name: 'starter CSS the contributor did not touch is not reported',
        expect: 0,
        profile: { requires: { preprocessor: true } },
        changed: ['src/app.js'],
        files: { 'src/app.js': 'export const a = 1;\n', 'src/styles/app.css': '.card { padding: 16px; }\n' },
      },
    ],
  },
  check(ctx) {
    if (ctx.requires.preprocessor !== true) return;
    const index = cssIndex(ctx);
    const own = index.sheets.filter((s) => !s.vendor && !s.embedded);
    if (own.some((s) => s.lang !== 'css') || ctx.project.paths.some((p) => /\.styl(us)?$/.test(p))) return;
    if (index.tailwind) return;
    const postcss = ctx.project.paths.filter((p) => /(^|\/)(postcss\.config\.(js|cjs|mjs|ts|json)|\.postcssrc(\.\w+)?|package\.json)$/.test(p));
    if (postcss.some((p) => /postcss-nesting|postcss-nested|postcss-preset-env|postcss-scss|tailwindcss\/nesting/.test(ctx.project.read(p) ?? ''))) return;
    const changed = own.filter((s) => ctx.project.isChanged(s.path) && ctx.inScope(s.path));
    if (changed.length === 0) return;
    const target = [...changed].sort((a, b) => b.sheet.declarations.length - a.sheet.declarations.length || (a.path < b.path ? -1 : 1))[0];
    const firstLine = Math.max(1, target.file.lines.findIndex((l) => l.trim() !== '') + 1);
    ctx.report({
      file: target.path,
      line: firstLine,
      evidence: target.file.line(firstLine) || target.path,
      title: `The task asks for a CSS preprocessor, but ${changed.length === 1 ? 'the changed stylesheet is' : `all ${changed.length} changed stylesheets are`} plain CSS`,
    });
  },
});

export default [rawColor, rawSpacingRule, rawFontSize, noVariables, important, idSelector, deepSelector, duplicateDeclarations, inlineStyles, frameworkBypassed, missingResponsive, noPreprocessor];
