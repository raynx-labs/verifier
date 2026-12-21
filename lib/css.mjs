// A small reader for CSS, SCSS, Sass (indented) and Less. It is a scanner, not a full parser:
// it finds rule blocks with their selectors, declarations with their line numbers, the at-rules
// around them, how deep the nesting goes, and where variables are defined and used.
// It never throws: on input it cannot follow it returns what it understood up to that point.

/**
 * @typedef {{ prop: string, value: string, line: number, important: boolean, rule: CssRule|null, at: string[],
 *             definition: null|'custom'|'scss'|'less' }} CssDeclaration
 * @typedef {{ selectors: string[], selectorText: string, line: number, endLine: number, depth: number, at: string[],
 *             parent: CssRule|null, declarations: CssDeclaration[], inKeyframes: boolean, inFontFace: boolean, inMixin: boolean }} CssRule
 * @typedef {{ name: string, params: string, line: number, block: boolean }} CssAtRule
 * @typedef {{ lang: string, rules: CssRule[], declarations: CssDeclaration[], atRules: CssAtRule[],
 *             definitions: { name: string, value: string, line: number, kind: 'custom'|'scss'|'less' }[],
 *             uses: { name: string, line: number, kind: 'custom'|'scss'|'less' }[] }} CssSheet
 */

const LESS_AT_KEYWORDS = new Set(['media', 'import', 'charset', 'namespace', 'supports', 'keyframes', 'font-face', 'page', 'layer', 'container', 'property', 'plugin', 'counter-style', 'document', 'viewport', 'arguments', 'rest', 'tailwind', 'apply', 'use', 'forward', 'include', 'mixin', 'extend', 'if', 'else', 'each', 'for', 'while', 'function', 'return', 'starting-style', 'scope', 'font-feature-values', 'view-transition', 'position-try']);

export function cssLangOf(path) {
  const ext = String(path).split('.').pop().toLowerCase();
  return ['scss', 'sass', 'less'].includes(ext) ? ext : 'css';
}

/** Splits at top-level commas: outside (), [] and strings. */
export function splitTopLevel(text, separator = ',') {
  const parts = [];
  let depth = 0;
  let quote = '';
  let current = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      current += c;
      if (c === '\\') current += text[++i] ?? '';
      else if (c === quote) quote = '';
    } else if (c === '\\') {
      current += c + (text[++i] ?? '');
    } else if (c === '"' || c === "'") {
      quote = c;
      current += c;
    } else if (c === '(' || c === '[') {
      depth++;
      current += c;
    } else if (c === ')' || c === ']') {
      depth = Math.max(0, depth - 1);
      current += c;
    } else if (c === separator && depth === 0) {
      parts.push(current);
      current = '';
    } else current += c;
  }
  if (current.trim() !== '') parts.push(current);
  return parts.map((p) => p.trim()).filter(Boolean);
}

/**
 * Rewrites the indented Sass syntax with braces and semicolons, keeping every statement on its own line,
 * so the brace scanner can read it and line numbers still match.
 */
function sassToScss(text) {
  const rows = text.split(/\r?\n/).map((raw) => ({ raw, body: raw.replace(/\/\/.*$/, '').trimEnd() }));
  const out = rows.map((r) => r.body);
  const stack = [];
  let last = -1;
  const indentOf = (s) => s.length - s.trimStart().length;
  for (let i = 0; i < rows.length; i++) {
    const body = rows[i].body;
    if (body.trim() === '' || body.trim().startsWith('/*') || body.trim().startsWith('*')) {
      if (body.trim().startsWith('/*') || body.trim().startsWith('*')) out[i] = '';
      continue;
    }
    const indent = indentOf(body);
    if (last !== -1) {
      const previous = indentOf(rows[last].body);
      if (rows[last].body.trimEnd().endsWith(',')) {
        // a selector list that continues on the next line
      } else if (indent > previous) {
        out[last] += ' {';
        stack.push(previous);
      } else {
        out[last] += ';';
        while (stack.length && stack[stack.length - 1] >= indent) {
          stack.pop();
          out[last] += ' }';
        }
      }
    }
    last = i;
  }
  if (last !== -1) out[last] += `;${' }'.repeat(stack.length)}`;
  return out.join('\n');
}

function emptySheet(lang) {
  return { lang, rules: [], declarations: [], atRules: [], definitions: [], uses: [] };
}

/** Removes comments and blanks out the inside of strings and url(), keeping length and line breaks. */
export function maskValue(value) {
  let out = '';
  let i = 0;
  const n = value.length;
  while (i < n) {
    const c = value[i];
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && value[j] !== c) {
        if (value[j] === '\\') j++;
        j++;
      }
      out += c + value.slice(i + 1, Math.min(j, n)).replace(/[^\n]/g, ' ') + (j < n ? c : '');
      i = j + 1;
    } else if (/^url\(/i.test(value.slice(i, i + 4))) {
      let j = i + 4;
      let depth = 1;
      while (j < n && depth > 0) {
        if (value[j] === '(') depth++;
        else if (value[j] === ')') depth--;
        j++;
      }
      out += `url(${value.slice(i + 4, Math.max(i + 4, j - 1)).replace(/[^\n]/g, ' ')})`;
      i = j;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/**
 * Reads a stylesheet.
 * @param {string} text
 * @param {{ lang?: 'css'|'scss'|'sass'|'less', path?: string }} options
 * @returns {CssSheet}
 */
export function parseCss(text, options = {}) {
  const lang = options.lang ?? cssLangOf(options.path ?? '');
  const sheet = emptySheet(lang);
  try {
    scan(lang === 'sass' ? sassToScss(String(text ?? '')) : String(text ?? ''), lang, sheet);
  } catch {
    // Keep whatever was read before the scanner lost its place.
  }
  return sheet;
}

function scan(text, lang, sheet) {
  const lineComments = lang !== 'css';
  const n = text.length;
  let i = 0;
  let line = 1;
  let segment = '';
  let segmentLine = 0;
  let parens = 0;
  /** @type {{ type: 'rule'|'at'|'other', rule?: CssRule, name?: string, params?: string, prefix?: string }[]} */
  const stack = [];

  const push = (c) => {
    if (segment === '' && /\s/.test(c)) return;
    if (segment === '') segmentLine = line;
    segment += c;
  };
  const context = () => {
    const at = [];
    let rule = null;
    let inKeyframes = false;
    let inFontFace = false;
    let inMixin = false;
    let prefix = '';
    for (const block of stack) {
      if (block.type === 'other' && block.prefix) prefix += `${block.prefix}-`;
      if (block.type === 'at') {
        at.push(`${block.name} ${block.params}`.trim());
        if (/^@(-\w+-)?keyframes$/i.test(block.name)) inKeyframes = true;
        if (/^@font-face$/i.test(block.name)) inFontFace = true;
        if (/^@(mixin|function)$/i.test(block.name)) inMixin = true;
      } else if (block.type === 'rule') rule = block.rule;
    }
    return { at, rule, inKeyframes, inFontFace, inMixin, prefix };
  };
  const recordUses = (value, atLine) => {
    const masked = maskValue(value);
    for (const m of masked.matchAll(/var\(\s*(--[\w-]+)/g)) sheet.uses.push({ name: m[1], line: atLine + countLines(masked.slice(0, m.index)), kind: 'custom' });
    if (lang === 'scss' || lang === 'sass') for (const m of masked.matchAll(/\$[A-Za-z_][\w-]*/g)) sheet.uses.push({ name: m[0], line: atLine + countLines(masked.slice(0, m.index)), kind: 'scss' });
    if (lang === 'less') {
      for (const m of masked.matchAll(/@\{?([A-Za-z_][\w-]*)\}?/g)) {
        if (!LESS_AT_KEYWORDS.has(m[1].toLowerCase())) sheet.uses.push({ name: `@${m[1]}`, line: atLine + countLines(masked.slice(0, m.index)), kind: 'less' });
      }
    }
  };
  const statement = () => {
    const raw = segment.trim();
    const at = segmentLine;
    segment = '';
    parens = 0;
    if (raw === '') return;
    const ctx = context();
    let m;
    if (lang === 'less' && (m = /^@([A-Za-z_][\w-]*)\s*:\s*([\s\S]*)$/.exec(raw)) && !LESS_AT_KEYWORDS.has(m[1].toLowerCase())) {
      sheet.definitions.push({ name: `@${m[1]}`, value: m[2].trim(), line: at, kind: 'less' });
      sheet.declarations.push({ prop: `@${m[1]}`, value: m[2].trim(), line: at, important: false, rule: ctx.rule, at: ctx.at, definition: 'less' });
      recordUses(m[2], at);
      return;
    }
    if (raw.startsWith('@')) {
      m = /^(@[\w-]+)\s*([\s\S]*)$/.exec(raw);
      if (m) {
        sheet.atRules.push({ name: m[1].toLowerCase(), params: m[2].trim(), line: at, block: false });
        recordUses(m[2], at);
      }
      return;
    }
    if ((m = /^(\$[A-Za-z_][\w-]*)\s*:\s*([\s\S]*)$/.exec(raw))) {
      const value = m[2].replace(/!\s*(default|global)\b/gi, '').trim();
      sheet.definitions.push({ name: m[1], value, line: at, kind: 'scss' });
      sheet.declarations.push({ prop: m[1], value, line: at, important: false, rule: ctx.rule, at: ctx.at, definition: 'scss' });
      recordUses(m[2], at);
      return;
    }
    if ((m = /^(--[\w-]+)\s*:\s*([\s\S]*)$/.exec(raw))) {
      const value = m[2].trim();
      const decl = { prop: m[1], value, line: at, important: /!\s*important\s*$/i.test(value), rule: ctx.rule, at: ctx.at, definition: 'custom' };
      sheet.definitions.push({ name: m[1], value: value.replace(/!\s*important\s*$/i, '').trim(), line: at, kind: 'custom' });
      sheet.declarations.push(decl);
      if (ctx.rule) ctx.rule.declarations.push(decl);
      recordUses(m[2], at);
      return;
    }
    if ((m = /^((?:[*_]?[A-Za-z-][\w-]*|#\{[^}]*\})+)\s*:\s*([\s\S]*)$/.exec(raw))) {
      const value = m[2].trim();
      const decl = { prop: ctx.prefix + m[1].toLowerCase(), value, line: at, important: /!\s*important\b/i.test(maskValue(value)), rule: ctx.rule, at: ctx.at, definition: null };
      sheet.declarations.push(decl);
      if (ctx.rule) ctx.rule.declarations.push(decl);
      recordUses(value, at);
    }
  };
  const open = () => {
    const raw = segment.trim();
    const at = segmentLine || line;
    segment = '';
    parens = 0;
    const ctx = context();
    let m;
    if (raw.startsWith('@') && !(lang === 'less' && /^@[\w-]+\s*:\s*$/.test(raw))) {
      m = /^(@[\w-]+)\s*([\s\S]*)$/.exec(raw) ?? [raw, '@', ''];
      const name = m[1].toLowerCase();
      const params = m[2].replace(/\s+/g, ' ').trim();
      sheet.atRules.push({ name, params, line: at, block: true });
      recordUses(m[2], at);
      stack.push({ type: 'at', name, params });
      return;
    }
    // "font: {" in SCSS is a group of nested properties, and "@x: {" in Less a detached ruleset: neither is a selector.
    if (raw === '' || /:\s*$/.test(raw) || raw.startsWith('@')) {
      const group = /^([A-Za-z-]+)\s*:\s*$/.exec(raw);
      stack.push({ type: 'other', prefix: group ? group[1].toLowerCase() : '' });
      return;
    }
    const selectorText = raw.replace(/\s+/g, ' ');
    /** @type {CssRule} */
    const rule = {
      selectors: splitTopLevel(selectorText), selectorText, line: at, endLine: at,
      depth: (ctx.rule?.depth ?? 0) + 1, at: ctx.at, parent: ctx.rule, declarations: [],
      inKeyframes: ctx.inKeyframes, inFontFace: ctx.inFontFace, inMixin: ctx.inMixin,
    };
    sheet.rules.push(rule);
    stack.push({ type: 'rule', rule });
  };
  const close = () => {
    statement();
    const block = stack.pop();
    if (block?.type === 'rule') block.rule.endLine = line;
  };

  while (i < n) {
    const c = text[i];
    const d = text[i + 1];
    if (c === '\n') {
      line++;
      push(' ');
      i++;
    } else if (c === '/' && d === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      line += countLines(text.slice(i, stop));
      i = stop;
    } else if (lineComments && c === '/' && d === '/' && text[i - 1] !== ':') {
      while (i < n && text[i] !== '\n') i++;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && text[j] !== c && text[j] !== '\n') {
        if (text[j] === '\\') j++;
        j++;
      }
      if (segment === '') segmentLine = line;
      const stop = text[j] === '\n' ? j : Math.min(j + 1, n);
      segment += text.slice(i, stop).replace(/\n/g, ' ');
      line += countLines(text.slice(i, stop));
      i = stop;
    } else if (c === '\\') {
      push(c);
      if (d !== undefined && d !== '\n') {
        segment += d;
        i += 2;
      } else i++;
    } else if (c === '#' && d === '{') {
      // SCSS interpolation: part of the surrounding text, whatever it holds
      let j = i + 2;
      let depth = 1;
      while (j < n && depth > 0) {
        if (text[j] === '{') depth++;
        else if (text[j] === '}') depth--;
        if (text[j] === '\n') line++;
        j++;
      }
      if (segment === '') segmentLine = line;
      segment += text.slice(i, j).replace(/\n/g, ' ');
      i = j;
    } else if (lang === 'less' && c === '@' && d === '{') {
      const end = text.indexOf('}', i);
      const stop = end === -1 ? n : end + 1;
      if (segment === '') segmentLine = line;
      segment += text.slice(i, stop);
      i = stop;
    } else if ((c === 'u' || c === 'U') && /^url\(/i.test(text.slice(i, i + 4))) {
      // url(...) may hold ; : { } and // without quotes (data URLs)
      let j = i + 4;
      while (j < n && /\s/.test(text[j])) j++;
      if (text[j] === '"' || text[j] === "'") {
        push(c);
        i++;
      } else {
        const end = text.indexOf(')', j);
        const stop = end === -1 ? n : end + 1;
        if (segment === '') segmentLine = line;
        segment += text.slice(i, stop).replace(/\n/g, ' ');
        line += countLines(text.slice(i, stop));
        i = stop;
      }
    } else if (c === '(') {
      parens++;
      push(c);
      i++;
    } else if (c === ')') {
      parens = Math.max(0, parens - 1);
      push(c);
      i++;
    } else if (c === ';' && parens === 0) {
      statement();
      i++;
    } else if (c === '{') {
      open();
      i++;
    } else if (c === '}') {
      close();
      i++;
    } else {
      push(c);
      i++;
    }
  }
  statement();
  while (stack.length) {
    const block = stack.pop();
    if (block.type === 'rule') block.rule.endLine = line;
  }
}

function countLines(text) {
  let count = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) count++;
  return count;
}

/**
 * The CSS inside the <style> blocks of an HTML file, with everything else blanked out,
 * so that line numbers in the result are line numbers in the HTML file.
 */
export function styleBlocksOf(html) {
  const text = String(html ?? '');
  let out = '';
  let cursor = 0;
  let found = false;
  const re = /<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const start = m.index + m[0].indexOf('>') + 1;
    const end = start + m[1].length;
    out += text.slice(cursor, start).replace(/[^\n]/g, ' ') + text.slice(start, end);
    cursor = end;
    found = true;
  }
  return found ? out + text.slice(cursor).replace(/[^\n]/g, ' ') : '';
}

const NAMED_COLORS = new Set(['black', 'white', 'red', 'green', 'blue', 'yellow', 'orange', 'purple', 'pink', 'gray', 'grey', 'silver', 'navy', 'teal', 'maroon', 'olive', 'lime', 'aqua', 'cyan', 'magenta', 'fuchsia', 'brown', 'gold', 'indigo', 'violet', 'crimson', 'coral', 'salmon', 'tomato', 'khaki', 'beige', 'ivory', 'lavender', 'turquoise', 'tan', 'orchid', 'plum', 'skyblue', 'steelblue', 'royalblue', 'slategray', 'slategrey', 'darkgray', 'darkgrey', 'lightgray', 'lightgrey', 'dimgray', 'dimgrey', 'whitesmoke', 'gainsboro', 'darkblue', 'darkgreen', 'darkred', 'lightblue', 'lightgreen', 'hotpink', 'firebrick', 'chocolate', 'rebeccapurple', 'aliceblue', 'ghostwhite', 'snow', 'linen', 'seagreen', 'forestgreen', 'limegreen', 'dodgerblue', 'midnightblue', 'darkorange', 'goldenrod', 'sienna', 'peru']);

/** End index (exclusive) of the call whose opening bracket is at `open`. */
function callEnd(text, open) {
  let j = open + 1;
  let depth = 1;
  while (j < text.length && depth > 0) {
    if (text[j] === '(') depth++;
    else if (text[j] === ')') depth--;
    j++;
  }
  return j;
}

/** Blanks out balanced calls to `name(`, such as var(...), keeping the length of the text. */
function blankCalls(text, name) {
  const re = new RegExp(`\\b${name}\\(`, 'gi');
  let out = text;
  let m;
  while ((m = re.exec(out)) !== null) {
    const end = callEnd(out, m.index + m[0].length - 1);
    out = out.slice(0, m.index) + ' '.repeat(end - m.index) + out.slice(end);
    re.lastIndex = end;
  }
  return out;
}

export function normaliseColor(text) {
  let c = text.toLowerCase().replace(/\s*([,/()])\s*/g, '$1').replace(/\s+/g, ' ').trim();
  const m = /^#([0-9a-f]{3,4})$/.exec(c);
  if (m) c = `#${[...m[1]].map((x) => x + x).join('')}`;
  if (/^#[0-9a-f]{8}$/.test(c) && c.endsWith('ff')) c = c.slice(0, 7);
  return c;
}

/**
 * Literal colours written in a declaration value: hex, rgb(), hsl() and friends with plain numbers,
 * and a named colour when it is the whole value. Colours inside var() fallbacks, strings and url() are left out.
 * @returns {{ text: string, key: string }[]}
 */
export function colorLiterals(value) {
  const out = [];
  const masked = maskValue(String(value ?? '')).replace(/!\s*important\b/i, (m) => ' '.repeat(m.length));
  const v = blankCalls(masked, 'var');
  for (const m of v.matchAll(/(?<![\w&-])#([0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])/g)) out.push({ text: m[0], key: normaliseColor(m[0]), index: m.index });
  for (const m of masked.matchAll(/\b(rgba?|hsla?|oklch|oklab|lab|lch|hwb)\(/gi)) {
    const end = callEnd(masked, m.index + m[0].length - 1);
    const inner = masked.slice(m.index + m[0].length, end - 1);
    // a colour built from a variable or from another function is not a literal
    if (/[$@(]|#\{|--/.test(inner) || !/\d/.test(inner)) continue;
    // inside a var() fallback it is a fallback, not a raw colour
    if (v.slice(m.index, end).trim() === '') continue;
    const text = masked.slice(m.index, end);
    out.push({ text: text.replace(/\s+/g, ' '), key: normaliseColor(text), index: m.index });
  }
  const whole = v.trim().toLowerCase();
  if (NAMED_COLORS.has(whole)) out.push({ text: whole, key: whole, index: 0 });
  return out.sort((a, b) => a.index - b.index).map(({ text, key }) => ({ text, key }));
}

/** True when the value reads a variable of any kind: var(--x), $x, @x or #{...}. */
export function usesVariable(value, lang = 'css') {
  const v = maskValue(String(value ?? ''));
  if (/var\(\s*--/.test(v) || /#\{/.test(v)) return true;
  if ((lang === 'scss' || lang === 'sass') && /\$[A-Za-z_]/.test(v)) return true;
  if (lang === 'less' && /@\{?[A-Za-z_]/.test(v)) return true;
  return false;
}

/**
 * Lengths written as plain numbers with a unit (px, rem, em, pt) in a value, after removing var() and
 * any calc() that is built from a variable.
 * @returns {string[]}
 */
export function rawLengths(value, lang = 'css') {
  let v = maskValue(String(value ?? '')).replace(/!\s*important\b/i, '');
  // calc(), min(), max() and clamp() that read a variable are the author using the system: drop them whole.
  for (const fn of ['calc', 'min', 'max', 'clamp']) {
    const re = new RegExp(`\\b${fn}\\(`, 'i');
    let from = 0;
    for (let guard = 0; guard < 50; guard++) {
      const m = re.exec(v.slice(from));
      if (!m) break;
      const start = from + m.index;
      let j = start + m[0].length;
      let depth = 1;
      while (j < v.length && depth > 0) {
        if (v[j] === '(') depth++;
        else if (v[j] === ')') depth--;
        j++;
      }
      if (usesVariable(v.slice(start, j), lang)) v = `${v.slice(0, start)} ${v.slice(j)}`;
      else from = start + m[0].length;
    }
  }
  v = blankCalls(v, 'var');
  if (lang === 'scss' || lang === 'sass') v = v.replace(/\$[\w-]+/g, ' ');
  if (lang === 'less') v = v.replace(/@\{?[\w-]+\}?/g, ' ');
  return [...v.matchAll(/(?<![\w.#-])-?(?:\d+\.?\d*|\.\d+)(?:px|rem|em|pt)\b/gi)].map((m) => m[0].toLowerCase());
}

/** Number of compound parts in a selector: ".a > .b .c:hover" has three. Pseudo-class arguments are not counted. */
export function selectorDepth(selector) {
  let s = String(selector);
  // drop the inside of (...) and [...]
  for (let guard = 0; guard < 20 && /\([^()]*\)|\[[^[\]]*\]/.test(s); guard++) s = s.replace(/\([^()]*\)|\[[^[\]]*\]/g, '');
  s = s.replace(/\\./g, 'x').replace(/\s*([>+~])\s*/g, ' ').trim();
  if (s === '') return 0;
  return s.split(/\s+/).filter((part) => part !== '' && part !== '&').length;
}

/** Ids used in a selector, without interpolation, attribute values, pseudo-class arguments such as :not(#\9) or escapes. */
export function selectorIds(selector) {
  let s = String(selector).replace(/#\{[^}]*\}/g, ' ').replace(/@\{[^}]*\}/g, ' ');
  for (let guard = 0; guard < 20 && /\[[^[\]]*\]/.test(s); guard++) s = s.replace(/\[[^[\]]*\]/g, ' ');
  s = s.replace(/#\\\S*/g, ' ').replace(/\\./g, 'x');
  return [...s.matchAll(/#(-?[A-Za-z_][\w-]*)/g)].map((m) => m[1]);
}
