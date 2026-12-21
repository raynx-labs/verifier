// Maintainability rules: code the next person can read, change and trust.
// None of these block by default. They say where the code will be hard to work on and what to do about it.

import { calleeName, decorators, endLineOf, functionName, hasModifier, isFunctionLike, isLiteral, isLoop, lineOf, methodName, returnsJsx, some, ts, walk } from '../lib/ast.mjs';
import { defineRule } from '../lib/engine.mjs';
import { pyFunctions, pyLines } from '../lib/python.mjs';
import { stripComments } from '../lib/text.mjs';

const SK = ts.SyntaxKind;

// ---------------------------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------------------------

const firstLine = (text) => String(text).split('\n')[0];
const list = (items, max = 6) => items.slice(0, max).join(', ') + (items.length > max ? ` and ${items.length - max} more` : '');

/** Line numbers inside a node that hold code: not blank, not only a comment. Same counting as codeLineCount. */
function codeLineNumbers(sf, node) {
  const first = lineOf(sf, node);
  const out = [];
  let inBlock = false;
  node.getText(sf).split('\n').forEach((raw, index) => {
    const line = raw.trim();
    if (inBlock) {
      if (line.includes('*/')) inBlock = false;
      return;
    }
    if (line === '' || line.startsWith('//')) return;
    if (line.startsWith('/*')) {
      if (!line.includes('*/')) inBlock = true;
      return;
    }
    out.push(first + index);
  });
  return out;
}

const templateCache = new WeakMap();

/**
 * Lines that hold only the text of a template literal that runs over several lines: a page of
 * HTML, an SQL statement, the words of a letter. They are text to read, not steps to follow.
 * Code placed in a ${...} part that itself runs over several lines is still code.
 */
function templateTextLines(sf) {
  if (templateCache.has(sf)) return templateCache.get(sf);
  const out = new Set();
  const visit = (n) => {
    if (!ts.isNoSubstitutionTemplateLiteral(n) && !ts.isTemplateExpression(n)) return undefined;
    const code = (n.templateSpans ?? []).map((span) => span.expression).filter((e) => endLineOf(sf, e) > lineOf(sf, e));
    const last = endLineOf(sf, n);
    for (let l = lineOf(sf, n) + 1; l < last; l++) {
      if (!code.some((e) => l >= lineOf(sf, e) && l <= endLineOf(sf, e))) out.add(l);
    }
    for (const e of code) walk(e, visit);
    return false;
  };
  walk(sf, visit);
  templateCache.set(sf, out);
  return out;
}

/**
 * Code lines of a function that belong to the function itself. Lines inside a nested function
 * of three lines or more are left to that nested function, which is measured on its own, and
 * the text lines of a long template literal are not counted.
 */
function ownCodeLines(sf, fn) {
  const text = templateTextLines(sf);
  const lines = codeLineNumbers(sf, fn.body).filter((l) => !text.has(l));
  const nested = [];
  walk(fn.body, (n) => {
    if (n !== fn.body && isFunctionLike(n)) {
      const a = lineOf(sf, n);
      const b = endLineOf(sf, n);
      if (b - a >= 2) nested.push([a, b]);
      return false;
    }
    return undefined;
  });
  if (nested.length === 0) return lines.length;
  return lines.filter((l) => !nested.some(([a, b]) => l > a && l < b)).length;
}

/** A function handed straight to a call: `items.map((x) => ...)`, `app.get('/x', (req, res) => ...)`. */
function isCallbackArgument(fn) {
  const p = fn.parent;
  return Boolean(p && (ts.isCallExpression(p) || ts.isNewExpression(p)) && p.arguments?.includes(fn));
}

const commentCache = new WeakMap();

/**
 * Every comment of a JS or TS file, found through the syntax tree so that `//` inside a string,
 * a regular expression or JSX text is never taken for a comment.
 * @returns {{ pos: number, line: number, endLine: number, text: string, block: boolean, ownLine: boolean }[]}
 */
function jsComments(sf) {
  if (commentCache.has(sf)) return commentCache.get(sf);
  const text = sf.text;
  const seen = new Set();
  const out = [];
  const add = (ranges) => {
    for (const r of ranges ?? []) {
      if (seen.has(r.pos)) continue;
      seen.add(r.pos);
      const lineStart = text.lastIndexOf('\n', r.pos - 1) + 1;
      out.push({
        pos: r.pos,
        line: sf.getLineAndCharacterOfPosition(r.pos).line + 1,
        endLine: sf.getLineAndCharacterOfPosition(r.end).line + 1,
        text: text.slice(r.pos, r.end),
        block: r.kind === SK.MultiLineCommentTrivia,
        ownLine: text.slice(lineStart, r.pos).trim() === '',
      });
    }
  };
  const visit = (node) => {
    if (node.kind === SK.JsxText) return;
    const children = node.getChildren(sf);
    if (children.length > 0) {
      for (const child of children) visit(child);
      return;
    }
    add(ts.getLeadingCommentRanges(text, node.getFullStart()));
    // After the ">" of a JSX tag comes text, not code: do not read it as a trailing comment.
    const inJsxTag = node.kind === SK.GreaterThanToken && node.parent && (ts.isJsxOpeningElement(node.parent) || ts.isJsxClosingElement(node.parent) || ts.isJsxSelfClosingElement(node.parent) || ts.isJsxOpeningFragment(node.parent) || ts.isJsxClosingFragment(node.parent));
    if (!inJsxTag) add(ts.getTrailingCommentRanges(text, node.getEnd()));
  };
  visit(sf);
  out.sort((a, b) => a.pos - b.pos);
  commentCache.set(sf, out);
  return out;
}

/** The comment part of a line in a language whose comments start with #, or null. */
function hashComment(raw) {
  let quote = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '#' && (i === 0 || /\s/.test(raw[i - 1]))) return raw.slice(i);
  }
  return null;
}

/** Block comments of a stylesheet, and `//` lines for SCSS and Less. */
function cssComments(file) {
  const out = [];
  const text = file.text;
  const lineComments = file.ext === 'scss' || file.ext === 'less' || file.ext === 'sass';
  let line = 1;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '\n') {
      line++;
      i++;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== c && text[j] !== '\n') {
        if (text[j] === '\\') j++;
        j++;
      }
      i = j + 1;
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end === -1 ? text.length : end + 2;
      const body = text.slice(i, stop);
      const lineStart = text.lastIndexOf('\n', i - 1) + 1;
      const rows = body.split('\n').length - 1;
      out.push({ line, endLine: line + rows, text: body, block: true, ownLine: text.slice(lineStart, i).trim() === '' });
      line += rows;
      i = stop;
    } else if (lineComments && c === '/' && text[i + 1] === '/' && text[i - 1] !== ':') {
      const end = text.indexOf('\n', i);
      const stop = end === -1 ? text.length : end;
      const lineStart = text.lastIndexOf('\n', i - 1) + 1;
      out.push({ line, endLine: line, text: text.slice(i, stop), block: false, ownLine: text.slice(lineStart, i).trim() === '' });
      i = stop;
    } else if (c === 'u' && text.startsWith('url(', i)) {
      const end = text.indexOf(')', i);
      const stop = end === -1 ? text.length : end + 1;
      line += text.slice(i, stop).split('\n').length - 1;
      i = stop;
    } else i++;
  }
  return out;
}

/**
 * Comments of a file, one entry per comment line, with the comment markers removed.
 * @returns {{ line: number, text: string, block: boolean, ownLine: boolean, doc: boolean, group: number }[]}
 * `group` is the same for the lines of one block comment.
 */
function commentLines(file) {
  const out = [];
  let group = 0;
  const pushComment = (c) => {
    group++;
    if (!c.block) {
      out.push({ line: c.line, text: c.text.replace(/^\/\/+\s?/, '').replace(/^#+!?\s?/, ''), block: false, ownLine: c.ownLine, doc: /^\/\/\/|^\/\/!/.test(c.text), group });
      return;
    }
    const doc = c.text.startsWith('/**');
    const body = c.text.replace(/^\/\*+!?/, '').replace(/\*+\/$/, '');
    const rows = body.split('\n');
    const starred = rows.length > 1 && rows.slice(1).filter((r) => r.trim() !== '').every((r) => r.trim().startsWith('*'));
    rows.forEach((row, index) => {
      out.push({ line: c.line + index, text: (starred || doc ? row.replace(/^\s*\*\s?/, '') : row).trim(), block: true, ownLine: c.ownLine, doc: doc || starred, group });
    });
  };
  if (file.lang === 'js') {
    if (file.ast) for (const c of jsComments(file.ast)) pushComment(c);
  } else if (file.lang === 'css') {
    for (const c of cssComments(file)) pushComment(c);
  } else if (file.lang === 'python') {
    for (const row of pyLines(file.text)) {
      if (row.inString || /"""|'''/.test(row.raw)) continue;
      const comment = hashComment(row.raw);
      if (comment !== null) pushComment({ line: row.n, text: comment, block: false, ownLine: row.raw.trim().startsWith('#') });
    }
  } else {
    file.lines.forEach((raw, index) => {
      const comment = hashComment(raw);
      if (comment !== null && !(index === 0 && raw.startsWith('#!'))) pushComment({ line: index + 1, text: comment, block: false, ownLine: raw.trim().startsWith('#') });
    });
  }
  return out;
}

const CONFIG_FILE = /(^|\/)(config|configs|settings|env|constants|defaults)(\.|\/)|\.config\.|(^|\/)\.env/i;

// ---------------------------------------------------------------------------------------------
// 1. Long function
// ---------------------------------------------------------------------------------------------

const longFunction = defineRule({
  id: 'maintainability.long-function',
  category: 'maintainability',
  severity: 'minor',
  blocking: false,
  title: 'A function is too long to read in one go',
  why: 'A long function does several jobs at once. A reader has to hold all of them in mind, and a change to one job can break another without anyone noticing.',
  fix: 'Find the steps inside the function, move each step into its own small function with a clear name, and call them in order.',
  langs: ['js', 'python'],
  options: { maxLines: 60, maxComponentLines: 150 },
  doesNotCatch: 'Short functions that are still hard to follow, and long code that sits at the top level of a file outside any function. Lines of a nested function count for that nested function only, and the text lines of a template literal that runs over several lines are not counted.',
  examples: {
    bad: {
      profile: { rules: { 'maintainability.long-function': { options: { maxLines: 6 } } } },
      files: {
        'src/invoice.js': `export function invoiceTotal(items, coupon) {
  let total = 0;
  for (const item of items) {
    total += item.price * item.quantity;
  }
  if (coupon === 'WELCOME') {
    total = total * 0.9;
  }
  const tax = total * 0.18;
  const shipping = total > 500 ? 0 : 40;
  return total + tax + shipping;
}
`,
      },
    },
    good: {
      profile: { rules: { 'maintainability.long-function': { options: { maxLines: 6 } } } },
      files: {
        'src/invoice.js': `function subtotal(items) {
  return items.reduce((sum, item) => sum + item.price * item.quantity, 0);
}

function applyCoupon(amount, coupon) {
  return coupon === 'WELCOME' ? amount * 0.9 : amount;
}

export function invoiceTotal(items, coupon) {
  const amount = applyCoupon(subtotal(items), coupon);
  return amount + amount * 0.18 + (amount > 500 ? 0 : 40);
}
`,
      },
    },
    more: [
      {
        name: 'the text of a long template literal is not counted',
        expect: 0,
        profile: { rules: { 'maintainability.long-function': { options: { maxLines: 6 } } } },
        files: {
          'src/letter.js': [
            'export const welcomeLetter = (person) => `Dear ${person.name},',
            '',
            'Thank you for joining the team.',
            'Your first day is ${person.firstDay}.',
            'Please bring a photo identity card.',
            'Your mentor will meet you at the front desk.',
            'Lunch is on us for the first week.',
            'Write to us if anything is unclear.',
            '',
            'Regards,',
            'The people team`;',
            '',
          ].join('\n'),
        },
      },
      {
        name: 'code placed inside a template literal is still counted',
        expect: 1,
        profile: { rules: { 'maintainability.long-function': { options: { maxLines: 6 } } } },
        files: {
          'src/page.js': [
            'export function page(items) {',
            '  return `<ul>',
            '${items.map((item) => {',
            '  let label = item.name;',
            '  if (item.sold) label += " (sold)";',
            '  if (item.reduced) label += " (reduced)";',
            '  if (item.fresh) label += " (new)";',
            '  if (item.last) label += " (last one)";',
            '  if (item.gift) label += " (gift)";',
            '  const price = item.price.toFixed(2);',
            '  return "<li>" + label + " " + price + "</li>";',
            '}).join("")}',
            '</ul>`;',
            '}',
            '',
          ].join('\n'),
        },
      },
      {
        name: 'a Python function over the limit',
        expect: 1,
        profile: { rules: { 'maintainability.long-function': { options: { maxLines: 4 } } } },
        files: {
          'src/report.py': `def summarise(rows):
    """Adds up the rows."""
    total = 0
    count = 0
    for row in rows:
        total += row["amount"]
        count += 1
    average = total / count if count else 0
    return {"total": total, "average": average}
`,
        },
      },
      {
        name: 'a function that only wires up short callbacks is not long itself',
        expect: 0,
        profile: { rules: { 'maintainability.long-function': { options: { maxLines: 8 } } } },
        files: {
          'src/routes.js': `export function register(app, service) {
  app.get('/a', (req, res) => {
    const value = service.a(req.query.id);
    res.json(value);
  });
  app.get('/b', (req, res) => {
    const value = service.b(req.query.id);
    res.json(value);
  });
  app.get('/c', (req, res) => {
    const value = service.c(req.query.id);
    res.json(value);
  });
}
`,
        },
      },
      {
        name: 'a component gets the larger limit',
        expect: 0,
        profile: { rules: { 'maintainability.long-function': { options: { maxLines: 4, maxComponentLines: 30 } } } },
        files: {
          'src/components/Card.jsx': `export function Card({ title, body, footer }) {
  return (
    <section>
      <h2>{title}</h2>
      <p>{body}</p>
      <footer>{footer}</footer>
    </section>
  );
}
`,
        },
      },
    ],
  },
  check(ctx) {
    const { maxLines, maxComponentLines } = ctx.options;
    if (ctx.file.lang === 'python') {
      const functions = pyFunctions(ctx.file.text);
      for (const fn of functions) {
        const nested = functions.filter((other) => other !== fn && other.line > fn.line && other.endLine <= fn.endLine && other.indent > fn.indent);
        const lines = fn.body.filter((row) => !row.inString && row.code.trim() !== '' && row.code.trim() !== '""' && !nested.some((n) => row.n > n.line && row.n <= n.endLine)).length;
        if (lines > maxLines) {
          ctx.report({ line: fn.line, endLine: fn.endLine, evidence: ctx.file.line(fn.line), title: `The function ${fn.name} is ${lines} lines long (limit ${maxLines})` });
        }
      }
      return;
    }
    walk(ctx.sf, (node) => {
      if (!isFunctionLike(node) || !node.body) return;
      const lines = ownCodeLines(ctx.sf, node);
      const limit = returnsJsx(node) ? maxComponentLines : maxLines;
      if (lines > limit) {
        const name = functionName(node);
        ctx.report({
          line: lineOf(ctx.sf, node),
          endLine: endLineOf(ctx.sf, node),
          evidence: firstLine(node.getText(ctx.sf)),
          title: `${name ? `The function ${name}` : 'This function'} is ${lines} lines long (limit ${limit})`,
        });
      }
    });
  },
});

// ---------------------------------------------------------------------------------------------
// 2. Long file
// ---------------------------------------------------------------------------------------------

/** Lines of top-level constant tables: object and array literals with no functions inside. */
function dataTableLines(sf) {
  let lines = 0;
  for (const statement of sf.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const d of statement.declarationList.declarations) {
      let init = d.initializer;
      while (init && (ts.isAsExpression(init) || ts.isSatisfiesExpression?.(init) || ts.isParenthesizedExpression(init))) init = init.expression;
      if (init && (ts.isObjectLiteralExpression(init) || ts.isArrayLiteralExpression(init)) && !some(init, isFunctionLike)) {
        const text = templateTextLines(sf);
        lines += codeLineNumbers(sf, init).filter((l) => !text.has(l)).length;
      }
    }
  }
  return lines;
}

const longFile = defineRule({
  id: 'maintainability.long-file',
  category: 'maintainability',
  severity: 'minor',
  blocking: false,
  title: 'A file holds too much code',
  why: 'A very long file usually mixes several topics. It is slow to find anything in it, and two people changing it at once run into each other.',
  fix: 'Group the functions by topic and move each group into its own file with a name that says what it holds.',
  langs: ['js', 'python'],
  options: { maxLines: 400 },
  doesNotCatch: 'Files made long by tables of constant data or by the text of long template literals, which are not counted, and many small files that should have been one.',
  examples: {
    bad: {
      profile: { rules: { 'maintainability.long-file': { options: { maxLines: 5 } } } },
      files: {
        'src/util.js': `export function a() {
  return 1;
}
export function b() {
  return 2;
}
export function c() {
  return 3;
}
`,
      },
    },
    good: {
      profile: { rules: { 'maintainability.long-file': { options: { maxLines: 5 } } } },
      files: {
        'src/util.js': `// Small helpers for numbers.

export function a() {
  return 1;
}
`,
      },
    },
    more: [
      {
        name: 'a table of constant data does not count',
        expect: 0,
        profile: { rules: { 'maintainability.long-file': { options: { maxLines: 5 } } } },
        files: {
          'src/countries.js': `export const COUNTRIES = [
  { code: 'IN', name: 'India' },
  { code: 'FR', name: 'France' },
  { code: 'JP', name: 'Japan' },
  { code: 'BR', name: 'Brazil' },
  { code: 'KE', name: 'Kenya' },
  { code: 'NO', name: 'Norway' },
];
`,
        },
      },
      {
        name: 'a long Python file',
        expect: 1,
        profile: { rules: { 'maintainability.long-file': { options: { maxLines: 3 } } } },
        files: { 'src/tools.py': 'import os\n\n\ndef a():\n    return 1\n\n\ndef b():\n    return os.getcwd()\n' },
      },
    ],
  },
  check(ctx) {
    const max = ctx.options.maxLines;
    let lines;
    if (ctx.file.lang === 'python') {
      lines = pyLines(ctx.file.text).filter((row) => !row.inString && row.code.trim() !== '' && row.code.trim() !== '""').length;
    } else {
      const text = templateTextLines(ctx.sf);
      lines = codeLineNumbers(ctx.sf, ctx.sf).filter((l) => !text.has(l)).length - dataTableLines(ctx.sf);
    }
    if (lines > max) {
      const first = Math.max(0, ctx.file.lines.findIndex((l) => l.trim() !== ''));
      ctx.report({ line: first + 1, evidence: ctx.file.lines[first], title: `This file has ${lines} lines of code (limit ${max})` });
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 3. Deep nesting
// ---------------------------------------------------------------------------------------------

const deepNesting = defineRule({
  id: 'maintainability.deep-nesting',
  category: 'maintainability',
  severity: 'minor',
  blocking: false,
  title: 'Code is nested too deeply',
  why: 'Each level of nesting is one more condition the reader has to remember. Deep inside, it is hard to say when the code runs at all.',
  fix: 'Return early when a condition fails, so the main path stays at the left edge, or move the inner block into its own function.',
  langs: ['js'],
  options: { maxDepth: 4 },
  doesNotCatch: 'Nesting in Python files, long chains of conditions joined with && on one line, and code outside any function.',
  examples: {
    bad: {
      profile: { rules: { 'maintainability.deep-nesting': { options: { maxDepth: 3 } } } },
      files: {
        'src/sync.js': `export function sync(users) {
  for (const user of users) {
    if (user.active) {
      for (const device of user.devices) {
        if (device.online) {
          device.push(user.settings);
        }
      }
    }
  }
}
`,
      },
    },
    good: {
      profile: { rules: { 'maintainability.deep-nesting': { options: { maxDepth: 3 } } } },
      files: {
        'src/sync.js': `function pushSettings(user) {
  for (const device of user.devices) {
    if (device.online) device.push(user.settings);
  }
}

export function sync(users) {
  for (const user of users) {
    if (!user.active) continue;
    pushSettings(user);
  }
}
`,
      },
    },
    more: [
      {
        name: 'an else-if chain is one level, however long',
        expect: 0,
        profile: { rules: { 'maintainability.deep-nesting': { options: { maxDepth: 2 } } } },
        files: {
          'src/grade.js': `export function grade(score) {
  if (score > 90) {
    return 'A';
  } else if (score > 80) {
    return 'B';
  } else if (score > 70) {
    return 'C';
  } else if (score > 60) {
    return 'D';
  } else {
    return 'F';
  }
}
`,
        },
      },
      {
        name: 'callbacks with a block body count as a level',
        expect: 1,
        profile: { rules: { 'maintainability.deep-nesting': { options: { maxDepth: 2 } } } },
        files: {
          'src/load.js': `export function load(ids, api) {
  ids.forEach((id) => {
    api.get(id).then((item) => {
      if (item.ok) {
        api.save(item);
      }
    });
  });
}
`,
        },
      },
    ],
  },
  check(ctx) {
    const max = ctx.options.maxDepth;
    walk(ctx.sf, (root) => {
      if (!isFunctionLike(root) || !root.body || isCallbackArgument(root)) return;
      let best = { depth: 0, node: null };
      const visit = (node, depth) => {
        let d = depth;
        if (node !== root && isFunctionLike(node)) {
          if (!isCallbackArgument(node)) return; // measured as its own function
          if (node.body && ts.isBlock(node.body)) d = depth + 1;
        } else if (ts.isIfStatement(node)) {
          const isElseIf = node.parent && ts.isIfStatement(node.parent) && node.parent.elseStatement === node;
          if (!isElseIf) d = depth + 1;
        } else if (isLoop(node) || ts.isSwitchStatement(node) || ts.isTryStatement(node)) {
          d = depth + 1;
        }
        if (d > depth && d > best.depth) best = { depth: d, node };
        ts.forEachChild(node, (child) => visit(child, d));
      };
      visit(root, 0);
      if (best.depth > max) {
        const name = functionName(root);
        ctx.report({
          line: lineOf(ctx.sf, best.node),
          endLine: endLineOf(ctx.sf, best.node),
          evidence: firstLine(best.node.getText(ctx.sf)),
          title: `Code in ${name ? `the function ${name}` : 'this function'} is nested ${best.depth} levels deep (limit ${max})`,
        });
      }
    });
  },
});

// ---------------------------------------------------------------------------------------------
// 4. Too many parameters
// ---------------------------------------------------------------------------------------------

function pyPositionalParameters(params) {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const c of params) {
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    if (c === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else current += c;
  }
  if (current.trim() !== '') parts.push(current);
  const names = [];
  for (const raw of parts) {
    const part = raw.trim();
    if (part === '' || part === '/') continue;
    if (part.startsWith('**')) continue;
    if (part.startsWith('*')) break; // everything after * or *args is passed by name
    const name = part.split(/[:=]/)[0].trim();
    if (name === 'self' || name === 'cls') continue;
    names.push(name);
  }
  return names;
}

const ACCESS_MODIFIERS = [SK.PublicKeyword, SK.PrivateKeyword, SK.ProtectedKeyword, SK.ReadonlyKeyword];

const tooManyParameters = defineRule({
  id: 'maintainability.too-many-parameters',
  category: 'maintainability',
  severity: 'minor',
  blocking: false,
  title: 'A function takes too many parameters',
  why: 'With many values passed in order, a caller can swap two of them and nothing warns about it. The call also says nothing about what each value means.',
  fix: 'Pass one object with named fields, or split the function so that each part needs fewer values.',
  langs: ['js', 'python'],
  options: { maxParameters: 5 },
  doesNotCatch: 'Functions that take one large options object, and constructors that only receive injected dependencies.',
  examples: {
    bad: {
      files: {
        'src/draw.js': `export function drawLabel(ctx, text, x, y, width, height, color) {
  ctx.fillStyle = color;
  ctx.fillText(text, x, y, width);
  ctx.strokeRect(x, y, width, height);
}
`,
      },
    },
    good: {
      files: {
        'src/draw.js': `export function drawLabel(ctx, text, box, color) {
  ctx.fillStyle = color;
  ctx.fillText(text, box.x, box.y, box.width);
  ctx.strokeRect(box.x, box.y, box.width, box.height);
}
`,
      },
    },
    more: [
      {
        name: 'a constructor that only receives injected dependencies',
        expect: 0,
        files: {
          'src/orders/orders.service.ts': `export class OrdersService {
  constructor(
    private readonly orders: OrdersRepository,
    private readonly users: UsersService,
    private readonly mail: MailService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
    private readonly config: ConfigService,
  ) {}
}
`,
        },
      },
      {
        name: 'Python: self does not count and keyword-only arguments are named at the call',
        expect: 0,
        files: { 'src/shape.py': 'class Shape:\n    def resize(self, a, b, c, d, e, *, keep_ratio=False, anchor=None):\n        return a + b + c + d + e\n' },
      },
      {
        name: 'Python: six positional parameters',
        expect: 1,
        files: { 'src/shape.py': 'def resize(a, b, c, d, e, f):\n    return a + b + c + d + e + f\n' },
      },
    ],
  },
  check(ctx) {
    const max = ctx.options.maxParameters;
    if (ctx.file.lang === 'python') {
      for (const fn of pyFunctions(ctx.file.text)) {
        const names = pyPositionalParameters(fn.params);
        if (names.length > max) ctx.report({ line: fn.line, evidence: ctx.file.line(fn.line), title: `The function ${fn.name} takes ${names.length} parameters (limit ${max})` });
      }
      return;
    }
    walk(ctx.sf, (node) => {
      if (!isFunctionLike(node) || !node.body) return;
      const params = node.parameters.filter((p) => !(ts.isIdentifier(p.name) && p.name.text === 'this'));
      if (params.length <= max) return;
      if (ts.isConstructorDeclaration(node) && params.every((p) => decorators(p).length > 0 || ACCESS_MODIFIERS.some((k) => hasModifier(p, k)))) return;
      const name = functionName(node);
      const header = ctx.sf.text.slice(node.getStart(ctx.sf), Math.min(node.parameters.end + 1, node.getEnd()));
      ctx.report({
        line: lineOf(ctx.sf, node),
        endLine: ctx.sf.getLineAndCharacterOfPosition(node.parameters.end).line + 1,
        evidence: header,
        title: `${name ? `The function ${name}` : 'This function'} takes ${params.length} parameters (limit ${max})`,
      });
    });
  },
});

// ---------------------------------------------------------------------------------------------
// 5. Duplicated block
// ---------------------------------------------------------------------------------------------

const BRACKETS_ONLY = /^[\s(){}[\];,]*$/;

/** True for a normalised line that only holds keys and fixed values: a row of a data table. */
function isDataLine(norm) {
  return norm
    .replace(/\b[\w$]+\s*:/g, '')
    .replace(/\bS\s*:/g, '')
    .replace(/\b(S|N|true|false|null|undefined)\b/g, '')
    .replace(/[\s[\]{}(),;:`-]/g, '') === '';
}

/** Significant lines of a file, normalised so that formatting, comments and literal values do not matter. */
function significantLines(file) {
  const python = file.lang === 'python';
  const stripped = stripComments(file.text, python ? 'python' : 'js').split('\n');
  const text = !python && file.ast ? templateTextLines(file.ast) : new Set();
  const out = [];
  let inImport = false;
  stripped.forEach((raw, index) => {
    const line = raw.trim();
    if (line === '' || text.has(index + 1)) return;
    if (inImport) {
      if (python ? line.includes(')') : /\bfrom\s*['"]|;\s*$/.test(line)) inImport = false;
      return;
    }
    if (python) {
      if (/^(import\s|from\s+[\w.]+\s+import\b)/.test(line)) {
        if (line.includes('(') && !line.includes(')')) inImport = true;
        return;
      }
      if (line === 'pass') return;
    } else if (/^import\b/.test(line) || /^export\s*(\*|\{)/.test(line)) {
      if (!/\bfrom\s*['"]|^import\s*['"]|;\s*$/.test(line) && !/^export\s*\{[^}]*\}\s*;?$/.test(line)) inImport = true;
      return;
    }
    if (BRACKETS_ONLY.test(line) || /^(<\/[\w.]*>|\/>|>)[\s;,)]*$/.test(line)) return;
    const norm = line
      .replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g, 'S')
      .replace(/\b\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?n?\b/gi, 'N')
      .replace(/\s+/g, ' ');
    out.push({ line: index + 1, norm, data: isDataLine(norm), tokens: (norm.match(/[A-Za-z_$][\w$]*|[^\s\w]/g) ?? []).length });
  });
  return out;
}

/** Every window of minLines significant lines that appears more than once, paired with its first appearance. */
function duplicatePairs(files, sig, minLines, minTokens) {
  const index = new Map();
  for (const file of files) {
    const lines = sig.get(file.path);
    for (let i = 0; i + minLines <= lines.length; i++) {
      const window = lines.slice(i, i + minLines);
      if (window.reduce((sum, l) => sum + l.tokens, 0) < minTokens) continue;
      // Rows of a data table share a shape, not logic: at least half of the lines must be different lines of code.
      if (new Set(window.filter((l) => !l.data).map((l) => l.norm)).size < Math.ceil(minLines / 2)) continue;
      const key = `${file.lang}\n${window.map((l) => l.norm).join('\n')}`;
      if (!index.has(key)) index.set(key, []);
      index.get(key).push({ path: file.path, i });
    }
  }
  const pairs = new Map();
  for (const occurrences of index.values()) {
    const first = occurrences[0];
    for (const other of occurrences.slice(1)) {
      if (other.path === first.path && other.i - first.i < minLines) continue;
      const key = `${first.path}\u0000${other.path}\u0000${other.i - first.i}`;
      if (!pairs.has(key)) pairs.set(key, { a: first.path, b: other.path, delta: other.i - first.i, starts: [] });
      pairs.get(key).starts.push(first.i);
    }
  }
  return [...pairs.values()];
}

const DUPLICATE_EXAMPLE = `  let total = 0;
  for (const line of order.lines) {
    const price = line.unitPrice * line.quantity;
    const discount = line.discountPercent ? price * (line.discountPercent / 100) : 0;
    total += price - discount;
  }
  const tax = Math.round(total * order.taxRate * 100) / 100;
  const shipping = total > order.freeShippingFrom ? 0 : order.shippingFee;
  return { total, tax, shipping, grand: total + tax + shipping };
}
`;

const duplicatedBlock = defineRule({
  id: 'maintainability.duplicated-block',
  category: 'maintainability',
  severity: 'minor',
  blocking: false,
  title: 'The same block of code appears in two places',
  why: 'When a copied block needs a fix, someone has to remember every copy. One copy gets missed, and the two places start to behave differently.',
  fix: 'Move the block into one function in a shared file, and call that function from both places.',
  scope: 'project',
  options: { minLines: 8, minTokens: 60, maxReports: 20 },
  doesNotCatch: 'Copies where names were changed, blocks shorter than the limit, repeated rows of data, repeated text inside template literals, and copies in test files.',
  examples: {
    bad: {
      files: {
        'src/orders/total.js': `export function orderTotal(order) {\n${DUPLICATE_EXAMPLE}`,
        'src/quotes/total.js': `export function quoteTotal(order) {\n${DUPLICATE_EXAMPLE}`,
      },
    },
    good: {
      files: {
        'src/shared/total.js': `export function documentTotal(order) {\n${DUPLICATE_EXAMPLE}`,
        'src/orders/total.js': "import { documentTotal } from '../shared/total.js';\n\nexport const orderTotal = (order) => documentTotal(order);\n",
        'src/quotes/total.js': "import { documentTotal } from '../shared/total.js';\n\nexport const quoteTotal = (order) => documentTotal(order);\n",
      },
    },
    more: [
      {
        name: 'rows of data with the same shape are not a copied block',
        expect: 0,
        files: {
          'src/menu.js': `export const MENU = [
  { id: 1, label: 'Home', path: '/', icon: 'home', visible: true },
  { id: 2, label: 'Orders', path: '/orders', icon: 'box', visible: true },
  { id: 3, label: 'Customers', path: '/customers', icon: 'users', visible: true },
  { id: 4, label: 'Reports', path: '/reports', icon: 'chart', visible: true },
  { id: 5, label: 'Billing', path: '/billing', icon: 'card', visible: true },
  { id: 6, label: 'Team', path: '/team', icon: 'people', visible: true },
  { id: 7, label: 'Audit', path: '/audit', icon: 'list', visible: true },
  { id: 8, label: 'Help', path: '/help', icon: 'question', visible: true },
  { id: 9, label: 'Legal', path: '/legal', icon: 'scale', visible: true },
  { id: 10, label: 'Status', path: '/status', icon: 'pulse', visible: true },
  { id: 11, label: 'Labs', path: '/labs', icon: 'flask', visible: true },
  { id: 12, label: 'Admin', path: '/admin', icon: 'lock', visible: true },
  { id: 13, label: 'Profile', path: '/profile', icon: 'user', visible: true },
  { id: 14, label: 'Inbox', path: '/inbox', icon: 'mail', visible: true },
  { id: 15, label: 'Search', path: '/search', icon: 'lens', visible: true },
  { id: 16, label: 'Sign out', path: '/logout', icon: 'door', visible: true },
];
`,
        },
      },
      {
        name: 'table entries that span several lines share a shape, not logic',
        expect: 0,
        files: {
          'src/answers.js': `export const ANSWERS = [
  {
    id: 'claim', title: 'Claiming a task',
    strong: ['claim', 'open task', 'open list', 'take'],
    terms: ['pick a task', 'choose a task', 'first task', 'get a task'],
    answer: 'Open tasks are listed on your home page.',
    source: 'Handbook: Claiming a task',
  },
  {
    id: 'design', title: 'Writing the design',
    strong: ['design', 'plan', 'approach', 'proposal'],
    terms: ['before work', 'template', 'sections', 'approval'],
    answer: 'Write the design before any work starts.',
    source: 'Handbook: The design',
  },
  {
    id: 'review', title: 'Review',
    strong: ['review', 'reviewer', 'accepted', 'rejected'],
    terms: ['decision', 'who decides', 'how long', 'feedback'],
    answer: 'Someone who is not you decides.',
    source: 'Handbook: Review and disputes',
  },
  {
    id: 'dispute', title: 'Disputing a finding',
    strong: ['dispute', 'false positive', 'submit anyway', 'appeal'],
    terms: ['disagree', 'wrong', 'ruling', 'upheld'],
    answer: 'Add a dispute comment that says why.',
    source: 'Handbook: Review and disputes',
  },
];
`,
        },
      },
      {
        name: 'a copy that only untouched files share is not reported',
        expect: 0,
        changed: ['src/new.js'],
        files: {
          'src/new.js': 'export const one = 1;\n',
          'src/a.js': `export function a(order) {\n${DUPLICATE_EXAMPLE}`,
          'src/b.js': `export function b(order) {\n${DUPLICATE_EXAMPLE}`,
        },
      },
      {
        name: 'a copy inside one file is reported once, at the later place',
        expect: 1,
        files: { 'src/both.js': `export function a(order) {\n${DUPLICATE_EXAMPLE}\nexport function b(order) {\n${DUPLICATE_EXAMPLE}` },
      },
    ],
  },
  check(ctx) {
    const { minLines, minTokens, maxReports } = ctx.options;
    const files = ctx.project.sourceFiles((f) => (f.lang === 'js' || f.lang === 'python') && !f.isTest && ctx.inScope(f.path));
    if (files.length === 0) return;
    const sig = new Map(files.map((f) => [f.path, significantLines(f)]));
    // Pair every later occurrence with the first one, then join neighbouring windows into one run.
    const reports = [];
    for (const pair of duplicatePairs(files, sig, minLines, minTokens)) {
      const starts = [...new Set(pair.starts)].sort((x, y) => x - y);
      const flush = (from, to) => {
        const linesA = sig.get(pair.a);
        const linesB = sig.get(pair.b);
        const a = { path: pair.a, line: linesA[from].line, endLine: linesA[to + minLines - 1].line };
        const b = { path: pair.b, line: linesB[from + pair.delta].line, endLine: linesB[to + pair.delta + minLines - 1].line };
        const changedA = ctx.project.isChanged(a.path);
        const changedB = ctx.project.isChanged(b.path);
        if (!changedA && !changedB) return;
        const [site, other] = changedB ? [b, a] : [a, b];
        reports.push({ site, other, size: to - from + minLines });
      };
      let runStart = starts[0];
      let previous = starts[0];
      for (const s of starts.slice(1)) {
        if (s !== previous + 1) {
          flush(runStart, previous);
          runStart = s;
        }
        previous = s;
      }
      flush(runStart, previous);
    }
    reports.sort((x, y) => (x.site.path < y.site.path ? -1 : x.site.path > y.site.path ? 1 : x.site.line - y.site.line || y.size - x.size));
    const seen = new Set();
    let count = 0;
    for (const r of reports) {
      const key = `${r.site.path}:${r.site.line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (count >= maxReports) break;
      count++;
      const n = r.site.endLine - r.site.line + 1;
      const where = r.other.path === r.site.path ? `earlier in this file at line ${r.other.line}` : `in ${r.other.path} at line ${r.other.line}`;
      ctx.report({
        file: r.site.path,
        line: r.site.line,
        endLine: r.site.endLine,
        evidence: ctx.project.file(r.site.path).line(r.site.line),
        title: `These ${n} lines also appear ${where}`,
      });
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 6. Dead export
// ---------------------------------------------------------------------------------------------

const ENTRY_NAME = /^(index|main|app|server|worker|entry|cli|bootstrap|setup|middleware|instrumentation)\.[a-z]+$/i;
const NEXT_APP_FILE = /^(page|layout|route|loading|error|not-found|template|default|global-error|sitemap|robots|manifest|opengraph-image|twitter-image|icon|apple-icon)\.[a-z]+$/;
const CONVENTION_EXPORTS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'loader', 'action', 'meta', 'links', 'headers', 'handle', 'metadata', 'generateMetadata', 'generateStaticParams',
  'generateViewport', 'viewport', 'getServerSideProps', 'getStaticProps', 'getStaticPaths', 'getInitialProps', 'config', 'middleware', 'handler', 'revalidate', 'dynamic', 'dynamicParams', 'runtime', 'preferredRegion',
  'fetchCache', 'maxDuration', 'ErrorBoundary', 'HydrateFallback', 'shouldRevalidate', 'clientLoader', 'clientAction', 'onRequest', 'onRequestGet', 'onRequestPost', 'fetch', 'scheduled', 'queue', 'up', 'down',
  'prerender', 'ssr', 'csr', 'trailingSlash', 'load', 'actions', 'register', 'reportWebVitals']);

function isConventionFile(file) {
  if (/(^|\/)pages\//.test(file.path)) return true;
  if (/(^|\/)app\//.test(file.path) && NEXT_APP_FILE.test(file.name)) return true;
  if (/(^|\/)routes\//.test(file.path) && /\.(tsx|jsx)$/.test(file.name)) return true; // Remix and similar file routers
  if (/\.stories\.|\.story\./.test(file.name)) return true;
  if (/^\+(page|layout|server|error)/.test(file.name)) return true; // SvelteKit
  return false;
}

function nearestPackage(packages, path) {
  let best = null;
  for (const pkg of packages) {
    if ((pkg.dir === '' || path.startsWith(`${pkg.dir}/`)) && (!best || pkg.dir.length > best.dir.length)) best = pkg;
  }
  return best;
}

/** Names imported from each file, and names imported through paths the project model could not resolve, by file name. */
function importedNames(project) {
  const used = new Map();
  const unresolved = new Map();
  const mark = (map, key, item) => {
    if (!map.has(key)) map.set(key, new Set());
    const set = map.get(key);
    if (item.namespace || item.dynamic) set.add('*');
    for (const name of item.names) set.add(name);
  };
  for (const [from, items] of project.imports) {
    for (const item of items) {
      if (item.target) {
        if (item.target !== from) mark(used, item.target, item);
      } else if (/^[.@~#]|\//.test(item.specifier)) {
        // An import the project model could not resolve (a path alias, for instance): match it by file name.
        mark(unresolved, item.specifier.split('/').pop().replace(/\.(m|c)?[jt]sx?$/, ''), item);
      }
    }
  }
  return { used, unresolved };
}

/** True when a file is meant to be loaded from outside the project: an entry point, a framework file, part of a published package. */
function isLoadedFromOutside(file, packages, entryText) {
  if (file.isCli || ENTRY_NAME.test(file.name) || /\.config\./.test(file.name) || isConventionFile(file)) return true;
  if (entryText.includes(file.path)) return true;
  const pkg = nearestPackage(packages, file.path);
  if (!pkg) return false;
  const relative = pkg.dir ? file.path.slice(pkg.dir.length + 1) : file.path;
  if (pkg.json.exports) return true;
  if (relative.startsWith('lib/') && pkg.json.private !== true && (pkg.json.main || pkg.json.module || pkg.json.types || pkg.json.files)) return true;
  return [pkg.json.main, pkg.json.module, pkg.json.browser].some((entry) => typeof entry === 'string' && entry.replace(/^\.\//, '') === relative);
}

/** Exported functions, plain classes and variables of a file: the exports this rule can judge. */
function exportCandidates(sf) {
  const out = [];
  for (const statement of sf.statements) {
    if (!hasModifier(statement, SK.ExportKeyword) || hasModifier(statement, SK.DefaultKeyword) || hasModifier(statement, SK.DeclareKeyword)) continue;
    if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) out.push({ name: statement.name, statement });
    else if (ts.isClassDeclaration(statement) && statement.name && decorators(statement).length === 0) out.push({ name: statement.name, statement });
    else if (ts.isVariableStatement(statement)) out.push(...statement.declarationList.declarations.filter((d) => ts.isIdentifier(d.name)).map((d) => ({ name: d.name, statement })));
  }
  return out;
}

const deadExport = defineRule({
  id: 'maintainability.dead-export',
  category: 'maintainability',
  severity: 'suggestion',
  blocking: false,
  title: 'An exported name is never imported',
  why: 'An export that nothing uses still looks like part of the public surface of the file. Readers assume other code depends on it and are afraid to change it.',
  fix: 'Delete it if it is not needed. If only this file should use it, remove the word export.',
  scope: 'project',
  doesNotCatch: 'Exports used only through a name built at run time, type exports, default exports, and anything in entry files, framework route files or packages meant to be published.',
  examples: {
    bad: {
      files: {
        'src/money.js': `export function formatMoney(amount) {
  return amount.toFixed(2);
}

export function parseMoney(text) {
  return Number(text.replace(',', '.'));
}
`,
        'src/cart.js': `import { formatMoney } from './money.js';

export function cartLabel(cart) {
  return formatMoney(cart.total);
}
`,
        'src/index.js': "import { cartLabel } from './cart.js';\n\ndocument.title = cartLabel({ total: 3 });\n",
      },
    },
    good: {
      files: {
        'src/money.js': `export function formatMoney(amount) {
  return amount.toFixed(2);
}
`,
        'src/cart.js': `import { formatMoney } from './money.js';

export function cartLabel(cart) {
  return formatMoney(cart.total);
}
`,
        'src/index.js': "import { cartLabel } from './cart.js';\n\ndocument.title = cartLabel({ total: 3 });\n",
      },
    },
    more: [
      {
        name: 'a namespace import, a re-export and a test import all count as use',
        expect: 0,
        files: {
          'src/a.js': 'export const one = 1;\nexport const two = 2;\n',
          'src/b.js': 'export function b() {\n  return 2;\n}\n',
          'src/c.js': 'export function c() {\n  return 3;\n}\n',
          'src/all.js': "import * as a from './a.js';\nexport * from './b.js';\nexport const total = a.one + a.two;\n",
          'src/index.js': "import { total } from './all.js';\n\nexport default total;\n",
          'tests/c.test.js': "import { c } from '../src/c.js';\n\nc();\n",
        },
      },
      {
        name: 'framework route exports and decorated classes are used by the framework',
        expect: 0,
        files: {
          'app/users/route.ts': 'export async function GET() {\n  return Response.json([]);\n}\n',
          'src/users/users.service.ts': "import { Injectable } from '@nestjs/common';\n\n@Injectable()\nexport class UsersService {}\n",
          'src/main.ts': "import './users/users.module';\n",
          'src/users/users.module.ts': 'export const loaded = true;\nconsole.info(loaded);\n',
        },
      },
      {
        name: 'a package that publishes its files has callers the project cannot see',
        expect: 0,
        files: {
          'package.json': '{ "name": "money-kit", "exports": { ".": "./src/money.js" } }',
          'src/money.js': 'export function formatMoney(amount) {\n  return amount.toFixed(2);\n}\n',
          'src/other.js': 'export function unused() {\n  return 1;\n}\n',
        },
      },
      {
        name: 'an export used inside its own file is not dead',
        expect: 0,
        files: {
          'src/slug.js': 'export function clean(text) {\n  return text.trim();\n}\n\nexport function slug(text) {\n  return clean(text).toLowerCase();\n}\n',
          'src/index.js': "import { slug } from './slug.js';\n\nslug('A');\n",
        },
      },
      {
        name: 'an import through a path alias the project model cannot resolve still counts',
        expect: 0,
        files: {
          'src/lib/dates.ts': 'export function addDays(date: Date, days: number) {\n  return new Date(date.getTime() + days * 86400000);\n}\n',
          'src/index.ts': "import { addDays } from '@app/lib/dates';\n\naddDays(new Date(), 1);\n",
        },
      },
    ],
  },
  check(ctx) {
    const project = ctx.project;
    const jsFiles = project.sourceFiles((f) => f.lang === 'js' && f.ast && !f.isTest);
    if (jsFiles.length < 2) return;

    const packages = [];
    for (const file of project.files((f) => f.name === 'package.json')) {
      try {
        packages.push({ dir: file.path === 'package.json' ? '' : file.path.slice(0, -'/package.json'.length), json: JSON.parse(file.text) });
      } catch {
        // an unreadable package.json tells us nothing
      }
    }
    // Text of the files that can name an entry point: package.json, HTML pages, build and deploy settings.
    const entryText = project.files((f) => !['js', 'python', 'css', 'markdown'].includes(f.lang)).map((f) => f.text).join('\n');
    const templateText = project.files((f) => /\.(vue|svelte|astro|html|mdx)$/.test(f.name)).map((f) => f.text).join('\n');

    const { used, unresolved } = importedNames(project);

    for (const file of jsFiles) {
      if (!project.isChanged(file.path) || !ctx.inScope(file.path)) continue;
      if (isLoadedFromOutside(file, packages, entryText)) continue;
      const usedHere = used.get(file.path) ?? new Set();
      const base = file.name.replace(/\.[^.]+$/, '');
      const byName = unresolved.get(base === 'index' ? file.path.split('/').slice(-2, -1)[0] ?? base : base) ?? new Set();
      if (usedHere.has('*') || byName.has('*')) continue;

      const candidates = exportCandidates(file.ast);
      if (candidates.length === 0) continue;
      const counts = new Map();
      walk(file.ast, (n) => {
        if (ts.isIdentifier(n)) counts.set(n.text, (counts.get(n.text) ?? 0) + 1);
      });
      for (const { name, statement } of candidates) {
        const text = name.text;
        if (CONVENTION_EXPORTS.has(text) || usedHere.has(text) || byName.has(text)) continue;
        if ((counts.get(text) ?? 0) > 1) continue; // used inside its own file
        if (templateText && new RegExp(`\\b${text.replace(/[$]/g, '\\$')}\\b`).test(templateText)) continue;
        ctx.report({
          file: file.path,
          line: lineOf(file.ast, statement),
          endLine: endLineOf(file.ast, statement),
          evidence: firstLine(statement.getText(file.ast)),
          title: `The export ${text} is not imported anywhere in the project`,
        });
      }
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 7. Commented-out code
// ---------------------------------------------------------------------------------------------

const DIRECTIVE = /^(eslint|tslint|prettier|biome|@ts-|ts-|istanbul|c8 |v8 |noqa|type:|pylint|mypy|pragma|flake8|isort|fmt:|region|endregion|#region|#endregion|@flow|jshint|global |globals |webpack|vite-|@vite|stylelint|sourceMappingURL|!\/|-\*-|vim:|nosec|cspell)/i;
const DOC_HINT = /\b(example|examples|e\.g\.|usage|for instance|such as|like this|instead of|rather than|before:|after:|output:|returns?:|prints?:|shape:|format:|gives:|result:|becomes|equivalent to|same as|i\.e\.)(?![\w-])|→/i;
const LICENCE = /copyright|licen[sc]e|spdx|all rights reserved|permission is hereby/i;

const JS_STRONG = [
  /^(const|let|var)\s+[\w$]+\s*(=|;|:)/, /^(const|let|var)\s*[{[]/,
  /^return(\s+.*)?;$/, /^return\s*[({[]$/,
  /^(if|for|while|switch|catch)\s*\(.*[){]$/, /^\}\s*(else|catch|finally)\b/, /^(try|else|finally|do)\s*\{$/,
  /^import\s+(.+\sfrom\s+)?['"]/, /^import\s*\{/, /^export\s+(const|let|var|function|class|default|async|\{|\*)/,
  /^await\s+[\w$.]+\(/, /^(async\s+)?function\s*\*?\s*[\w$]*\s*\(/, /^class\s+\w+\s*(extends\s+[\w.]+\s*)?\{/,
  /^throw\s+new\s+\w+\(/, /^(case\s+['"\w.]+|default):$/,
  /[^\s;]\s*;$/, /\)\s*\{$/, /=>\s*\{$/, /^[\w$.[\]]+\s*[-+*/|&?]{0,2}=\s*[\w$'"`[{(!-]/,
  /^[\w$.]+\(.*\)[;,]?$/, /^<\/?[A-Za-z][\w.]*(\s[^>]*)?\/?>$/, /^\.[\w$]+\(.*\)[;,]?$/,
];
const JS_WEAK = [/^[})\]]+[;,]?$/, /^[\w$'"]+\s*:\s*.+,$/, /^\/>$/];
const PY_STRONG = [
  /^(def|class)\s+\w+\s*[(:]/, /^import\s+[\w.]+(\s+as\s+\w+)?$/, /^from\s+[\w.]+\s+import\s+/,
  /^return\b(\s+\S.*)?$/, /^print\s*\(/, /^raise\s+\w+/, /^assert\s+\S/,
  /^[\w.[\]'"]+\s*[-+*/]?=\s*[\w'"[{(-]/, /^[\w.]+\(.*\)$/, /^for\s+[\w, ()]+\s+in\s+.+:$/, /^(with|except)\s+.+:$/,
];
const PY_WEAK = [/^(if|elif|while)\s+.+:$/, /^(else|try|finally|except):$/, /^[)\]}]+,?$/, /^(pass|continue|break)$/];
const CSS_STRONG = [/^[^{}]+\{\s*[\w-]+\s*:[^{}]*\}$/, /^[\w-]+\s*:\s*[^;{}]+;$/, /^[.#&\w[:*>~+,\s"'=\]()-]+\{$/, /^@(media|import|include|mixin|use|supports|keyframes)\b/];
const CSS_WEAK = [/^\}$/];

function looksLikeProse(text) {
  // Several plain words in a row and no code punctuation: a sentence.
  return /^[A-Za-z][A-Za-z']*(\s+[A-Za-z][A-Za-z',]*){3,}[.!?:]?$/.test(text);
}

const PY_LOOP = /^for\s+[\w, ()]+\s+in\s+[\w.()[\]'"]+(\(.*\))?:$/;
const NOTE_MARKER = /^\W*(TODO|FIXME|HACK|XXX|NOTE)\b/;

function codeStrength(text, lang) {
  const s = text.trim();
  if (lang === 'python' && PY_LOOP.test(s)) return 2; // reads like a sentence, but the shape is a loop header
  if (s === '' || looksLikeProse(s)) return 0;
  const [strong, weak] = lang === 'python' ? [PY_STRONG, PY_WEAK] : lang === 'css' ? [CSS_STRONG, CSS_WEAK] : [JS_STRONG, JS_WEAK];
  if (strong.some((re) => re.test(s))) return 2;
  if (weak.some((re) => re.test(s))) return 1;
  return 0;
}

const commentedOutCode = defineRule({
  id: 'maintainability.commented-out-code',
  category: 'maintainability',
  severity: 'minor',
  blocking: false,
  title: 'Code was left behind inside a comment',
  why: 'Nobody can tell whether commented-out code is a backup, an unfinished idea or a mistake. It goes stale while the code around it changes.',
  fix: 'Delete it. Git keeps every earlier version, so nothing is lost.',
  langs: ['js', 'python', 'css'],
  options: { minLines: 3, minCodeShare: 0.7 },
  doesNotCatch: 'One or two commented-out lines, code inside documentation comments, and comments that show an example of use.',
  examples: {
    bad: {
      files: {
        'src/cart.js': `export function addItem(cart, item) {
  // const existing = cart.items.find((i) => i.id === item.id);
  // if (existing) {
  //   existing.quantity += 1;
  //   return cart;
  // }
  cart.items.push(item);
  return cart;
}
`,
      },
    },
    good: {
      files: {
        'src/cart.js': `// Adds one item. Two lines with the same id stay separate on purpose:
// the warehouse picks them from different shelves.
// See the packing notes in docs/packing.md for the full story.
export function addItem(cart, item) {
  cart.items.push(item);
  return cart;
}
`,
      },
    },
    more: [
      {
        name: 'a Python function left in comments under a note',
        expect: 1,
        files: {
          'src/report.py': `import os

# TODO remove
# def old_total(rows):
#     total = 0
#     for row in rows:
#         total += row["amount"]
#     return total

def new_total(rows):
    return sum(row["amount"] for row in rows) + len(os.sep)
`,
        },
      },
      {
        name: 'style rules left inside a comment',
        expect: 1,
        files: {
          'src/styles/main.css': `/* .old { color: red; }
   .older { margin: 0; }
   .oldest { padding: 4px; } */
.current { color: blue; }
`,
        },
      },
      {
        name: 'a usage example in a comment is documentation',
        expect: 0,
        files: {
          'src/retry.js': `// Runs a task again when it fails. Example:
//   const result = await retry(() => load(id), 3);
//   console.info(result);
//   save(result);
export function retry(task, times) {
  return task(times);
}
`,
        },
      },
      {
        name: 'JSDoc with a code sample and tool directives',
        expect: 0,
        files: {
          'src/sum.ts': `/**
 * Adds numbers.
 * const total = sum([1, 2]);
 * console.info(total);
 * return total;
 */
/* eslint-disable no-console */
// @ts-ignore
// eslint-disable-next-line no-unused-vars
export function sum(values: number[]) {
  return values.reduce((a, b) => a + b, 0);
}
`,
        },
      },
      {
        name: 'commented-out Python',
        expect: 1,
        files: {
          'src/job.py': `def run(rows):
    # total = 0
    # for row in rows:
    #     total += row.amount
    # print(total)
    return len(rows)
`,
        },
      },
      {
        name: 'commented-out CSS',
        expect: 1,
        files: {
          'src/styles/card.css': `.card {
  padding: 1rem;
  /*
  border: 1px solid red;
  margin: 0 auto;
  background: yellow;
  */
}
`,
        },
      },
      {
        name: 'a URL inside a string is not a comment',
        expect: 0,
        files: { 'src/links.js': "export const A = 'https://a.example/x;';\nexport const B = 'https://b.example/y;';\nexport const C = 'https://c.example/z;';\n" },
      },
    ],
  },
  check(ctx) {
    const lang = ctx.file.lang;
    const rows = commentLines(ctx.file).filter((r) => r.ownLine && !r.doc);
    // Runs: consecutive line comments, or the lines of one block comment.
    const runs = [];
    let current = [];
    for (const row of rows) {
      const previous = current[current.length - 1];
      const joins = previous && (row.block ? previous.group === row.group : !previous.block && row.line === previous.line + 1);
      if (!joins && current.length) {
        runs.push(current);
        current = [];
      }
      current.push(row);
    }
    if (current.length) runs.push(current);

    for (const run of runs) {
      const text = run.map((r) => r.text).join('\n');
      if (LICENCE.test(text) || DOC_HINT.test(text)) continue;
      const lines = run.filter((r) => r.text.trim() !== '' && !DIRECTIVE.test(r.text.trim()) && !NOTE_MARKER.test(r.text));
      if (lines.length < ctx.options.minLines) continue;
      const strengths = lines.map((r) => codeStrength(r.text, lang));
      const codeLike = strengths.filter((s) => s > 0).length;
      const strong = strengths.filter((s) => s === 2).length;
      if (codeLike < ctx.options.minLines || strong < 2 || codeLike / lines.length < ctx.options.minCodeShare) continue;
      const firstCode = lines[strengths.findIndex((s) => s === 2)];
      ctx.report({
        line: run[0].line,
        endLine: run[run.length - 1].line,
        evidence: ctx.file.line(firstCode.line),
        title: `${codeLike} lines of code are commented out here`,
      });
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 8. Debug output
// ---------------------------------------------------------------------------------------------

const LOGGER_FILE = /^(logger|log|logging|debug|console)[.-]|[.-](logger|logging)\./i;
const SCRIPT_FILE = /(^|\/)(scripts?|seeds?|seeders?|migrations?|tools|bin|bench|benchmarks?)\/|(^|[./-])(seed|migrate|codegen|generate|build|setup)\.[a-z]+$/i;
const LOG_FUNCTION = /^(log|debug|trace|print|warn|info|dump|report|verbose)/i;
const DEBUG_FLAG = /debug|verbose|NODE_ENV|\bDEV\b|isDev|__DEV__/i;

const debugOutput = defineRule({
  id: 'maintainability.debug-output',
  category: 'maintainability',
  severity: 'minor',
  blocking: false,
  title: 'Debugging output was left in the code',
  why: 'Leftover debugging lines fill the console and the logs with noise, and they can print private data such as tokens or user details.',
  fix: 'Remove the line. If the message is worth keeping, send it through the logger of the project at a suitable level.',
  langs: ['js', 'python'],
  doesNotCatch: 'console.error, console.warn and console.info, output in command-line scripts and test files, and prints guarded by a debug flag.',
  examples: {
    bad: {
      files: {
        'src/services/payment.service.ts': `export async function charge(card, amount) {
  console.log('charging', card, amount);
  debugger;
  return gateway.charge(card, amount);
}
`,
      },
    },
    good: {
      files: {
        'src/services/payment.service.ts': `import { logger } from '../logger';

export async function charge(card, amount) {
  logger.info('charge started', { amount });
  return gateway.charge(card, amount);
}
`,
      },
    },
    more: [
      {
        name: 'a command-line script prints on purpose',
        expect: 0,
        files: { 'src/report-cli.js': '#!/usr/bin/env node\nconst rows = process.argv.slice(2);\nconsole.log(rows.length);\n' },
      },
      {
        name: 'the logger itself, a debug flag and the start-up message',
        expect: 0,
        files: {
          'src/logger.ts': 'export function log(message) {\n  console.log(message);\n}\n',
          'src/server.ts': "import express from 'express';\n\nconst app = express();\nif (process.env.DEBUG) console.log('debug on');\napp.listen(process.env.PORT, () => console.log('listening'));\n",
          'src/errors.ts': "export function fail(error) {\n  console.error(error);\n  console.warn('retrying');\n}\n",
        },
      },
      {
        name: 'Python: a breakpoint and a print next to a logger',
        expect: 2,
        files: {
          'src/worker.py': `import logging

log = logging.getLogger(__name__)


def handle(job):
    print("got job", job)
    breakpoint()
    log.info("done")
`,
        },
      },
      {
        name: 'Python: a script that prints its result',
        expect: 0,
        files: { 'convert.py': 'import sys\n\n\ndef main():\n    print(sys.argv[1].upper())\n\n\nif __name__ == "__main__":\n    main()\n' },
      },
    ],
  },
  check(ctx) {
    const file = ctx.file;
    if (file.isCli || LOGGER_FILE.test(file.name) || SCRIPT_FILE.test(file.path)) return;
    if (file.lang === 'python') {
      const printsCount = /^\s*(import logging|from logging import)|logging\.getLogger/m.test(file.text) || ['controllers', 'services', 'data'].includes(file.layer);
      for (const row of pyLines(file.text)) {
        if (row.inString) continue;
        const code = row.code;
        if (/(^|[^\w.])breakpoint\s*\(\s*\)/.test(code) || /\bi?pdb\.set_trace\s*\(/.test(code) || /^\s*(import\s+i?pdb\b|from\s+i?pdb\s+import\b)/.test(code)) {
          ctx.report({ line: row.n, evidence: row.raw, title: 'A debugger call was left in the code' });
        } else if (printsCount && /(^|[^\w.])print\s*\(/.test(code)) {
          ctx.report({ line: row.n, evidence: row.raw, title: 'A print call was left in code that has a logger' });
        }
      }
      return;
    }
    walk(ctx.sf, (node) => {
      if (node.kind === SK.DebuggerStatement) {
        ctx.report({ node, title: 'A debugger statement was left in the code' });
        return;
      }
      if (!ts.isCallExpression(node)) return;
      const m = /^(?:window\.|globalThis\.)?console\.(log|debug|trace|dir|table)$/.exec(calleeName(node));
      if (!m) return;
      for (let p = node.parent, child = node; p; child = p, p = p.parent) {
        if (isFunctionLike(p) && LOG_FUNCTION.test(functionName(p))) return;
        if (ts.isClassDeclaration(p) && /log/i.test(p.name?.text ?? '')) return;
        if (ts.isIfStatement(p) && DEBUG_FLAG.test(p.expression.getText(ctx.sf))) return;
        if (ts.isBinaryExpression(p) && p.right === child && DEBUG_FLAG.test(p.left.getText(ctx.sf))) return;
        if (ts.isConditionalExpression(p) && DEBUG_FLAG.test(p.condition.getText(ctx.sf))) return;
        if (ts.isCallExpression(p) && p !== node && methodName(p) === 'listen') return;
        if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name) && LOG_FUNCTION.test(p.name.text)) return;
        if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && LOG_FUNCTION.test(p.name.text)) return;
      }
      ctx.report({ node, title: `A console.${m[1]} call was left in the code` });
    });
  },
});

// ---------------------------------------------------------------------------------------------
// 9. A note with no owner
// ---------------------------------------------------------------------------------------------

const MARKER = /^\W*(TODO|FIXME|HACK|XXX)\b(.*)$|\b(TODO|FIXME|HACK|XXX)\s*:(.*)$/;

const todoWithoutOwner = defineRule({
  id: 'maintainability.todo-without-owner',
  category: 'maintainability',
  severity: 'suggestion',
  blocking: false,
  title: 'A TODO note has no owner or ticket',
  why: 'A note that names nobody and points at nothing is never picked up. Years later no one knows whether it still matters.',
  fix: 'Finish the work now, or write who owns it or which ticket tracks it, for example TODO(asha) or TODO: RX-101.',
  langs: ['js', 'python', 'css', 'shell'],
  doesNotCatch: 'Notes written in lower case, notes inside strings, and unfinished work that carries no marker at all.',
  examples: {
    bad: {
      files: {
        'src/cache.js': `export function get(key) {
  // TODO: add expiry
  return store.get(key);
}
`,
      },
    },
    good: {
      files: {
        'src/cache.js': `export function get(key) {
  // TODO(asha): add expiry, tracked in RX-214
  return store.get(key);
}
`,
      },
    },
    more: [
      {
        name: 'every accepted way of naming an owner',
        expect: 0,
        files: {
          'src/a.js': "// TODO @ravi handle empty lists\n// FIXME: see #42\n// HACK: RX-101 remove after the migration\n// TODO: https://example.org/issues/9\n/* FIXME(lena): rounding */\nexport const label = 'TODO: write me';\nexport const todoList = [];\n",
        },
      },
      {
        name: 'Python, CSS and shell comments',
        expect: 3,
        files: {
          'src/job.py': 'def run():\n    # FIXME: slow on large inputs\n    return 1\n',
          'src/styles/app.css': '/* TODO: dark theme */\n.app {\n  color: black;\n}\n',
          'deploy.sh': '#!/bin/sh\nset -e\n# HACK wait for the database\nsleep 5\n',
        },
      },
      {
        name: 'a sentence that mentions the word in passing',
        expect: 0,
        files: { 'src/b.js': '// The list shows every TODO item the user saved.\nexport const visible = true;\n' },
      },
    ],
  },
  check(ctx) {
    for (const row of commentLines(ctx.file)) {
      const m = MARKER.exec(row.text);
      if (!m) continue;
      const marker = m[1] ?? m[3];
      const rest = m[1] ? m[2] : m[4];
      const owned = /^\s*\(\s*[^)\s][^)]*\)/.test(rest) || /(^|\s)@[A-Za-z][\w-]*/.test(rest) || /#\d+/.test(row.text) || /\b[A-Z][A-Z0-9]+-\d+\b/.test(row.text) || /https?:\/\//.test(row.text);
      if (owned) continue;
      ctx.report({ line: row.line, evidence: ctx.file.line(row.line), title: `This ${marker} note has no owner or ticket` });
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 10. Magic number
// ---------------------------------------------------------------------------------------------

const PLAIN_NUMBERS = new Set([0, 1, 2, 10, 100, 1000, 24, 60, 1024, 0.5]);
const FORMAT_METHODS = /^(toFixed|padStart|padEnd|slice|substring|substr|toString|parseInt|toPrecision|at|charAt|charCodeAt|splice|repeat|stringify)$/;
const STATUS_METHODS = /^(status|sendStatus|json|send|text|html|code|writeHead|redirect|error|fail|respond|reply|body|newResponse|end)$/i;
const ARITHMETIC = new Set([SK.AsteriskToken, SK.SlashToken, SK.PlusToken, SK.MinusToken, SK.PercentToken, SK.AsteriskAsteriskToken]);
const BIT_OPERATORS = new Set([SK.LessThanLessThanToken, SK.GreaterThanGreaterThanToken, SK.GreaterThanGreaterThanGreaterThanToken, SK.AmpersandToken, SK.BarToken, SK.CaretToken,
  SK.LessThanLessThanEqualsToken, SK.GreaterThanGreaterThanEqualsToken, SK.GreaterThanGreaterThanGreaterThanEqualsToken, SK.AmpersandEqualsToken, SK.BarEqualsToken, SK.CaretEqualsToken]);
const COMPARISONS = new Set([SK.LessThanToken, SK.GreaterThanToken, SK.LessThanEqualsToken, SK.GreaterThanEqualsToken, SK.EqualsEqualsToken, SK.EqualsEqualsEqualsToken, SK.ExclamationEqualsToken, SK.ExclamationEqualsEqualsToken]);
const isStatusCode = (value) => Number.isInteger(value) && value >= 100 && value <= 599;
const WELL_KNOWN_STATUS = new Set([200, 201, 202, 204, 301, 302, 303, 304, 307, 308, 400, 401, 402, 403, 404, 405, 406, 408, 409, 410, 411, 412, 413, 415, 422, 425, 429, 500, 501, 502, 503, 504]);

/** What a small number is compared with: `wordCount(text) < 3` gives "wordCount", `list.length > 3` gives "length". Null when it is not compared. */
function comparedWith(literal) {
  let node = literal;
  if (ts.isPrefixUnaryExpression(node.parent)) node = node.parent;
  const parent = node.parent;
  if (!ts.isBinaryExpression(parent) || !COMPARISONS.has(parent.operatorToken.kind)) return null;
  let other = parent.left === node ? parent.right : parent.left;
  while (ts.isParenthesizedExpression(other) || ts.isNonNullExpression(other) || ts.isAsExpression(other) || ts.isAwaitExpression(other)) other = other.expression;
  if (ts.isCallExpression(other)) return methodName(other) || calleeName(other) || 'call';
  if (ts.isPropertyAccessExpression(other)) return other.name.text;
  if (ts.isIdentifier(other)) return other.text;
  return 'value';
}

/** True when the place a number sits in already says what it means, or when it is data. */
function numberIsNamed(literal, sf) {
  let node = literal;
  let parent = node.parent;
  if (ts.isLiteralTypeNode(parent)) return true;
  const value = Number(literal.text.replace(/_/g, ''));
  // Direct positions first.
  if (ts.isCallExpression(parent) && parent.arguments.includes(node)) {
    const method = methodName(parent);
    if (FORMAT_METHODS.test(method)) return true;
    if (isStatusCode(value) && STATUS_METHODS.test(method)) return true;
    // refuse(401, "bad_token", "The token ...") and similar helpers: a well-known status code first, text after it.
    // assert.equal(res.status, 200) and expect(res.statusCode, 404): another argument already says it is a status.
    if (isStatusCode(value) && parent.arguments.some((a) => a !== node && /(status|statusCode)$/i.test(a.getText(sf)))) return true;
    if (WELL_KNOWN_STATUS.has(value) && parent.arguments[0] === node && parent.arguments.slice(1).some((a) => ts.isStringLiteralLike(a) || ts.isTemplateExpression(a))) return true;
  }
  if (ts.isNewExpression(parent) && isStatusCode(value) && /(Error|Exception|Response)$/.test(parent.expression.getText(sf))) return true;
  if (ts.isBinaryExpression(parent) && isStatusCode(value) && /(status|statusCode|code)$/i.test((parent.left === node ? parent.right : parent.left).getText(sf))) return true;
  // Then look through signs, brackets and arithmetic: `const DAY = 24 * 3600` names 3600 too.
  while (parent && (ts.isPrefixUnaryExpression(parent) || ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || (ts.isBinaryExpression(parent) && ARITHMETIC.has(parent.operatorToken.kind)))) {
    node = parent;
    parent = parent.parent;
  }
  if (!parent) return false;
  if (ts.isVariableDeclaration(parent) && parent.initializer === node) return Boolean(parent.parent.flags & ts.NodeFlags.Const);
  if (ts.isEnumMember(parent) || ts.isParameter(parent) || ts.isPropertyDeclaration(parent) || ts.isBindingElement(parent)) return true;
  if (ts.isPropertyAssignment(parent) && parent.initializer === node) return true;
  if (ts.isArrayLiteralExpression(parent)) return true;
  if (ts.isJsxExpression(parent)) return true;
  if (ts.isElementAccessExpression(parent) && parent.argumentExpression === node) return true;
  if (ts.isCaseClause(parent)) return true;
  return false;
}

const magicNumber = defineRule({
  id: 'maintainability.magic-number',
  category: 'maintainability',
  severity: 'suggestion',
  blocking: false,
  title: 'The same unexplained number is repeated',
  why: 'A bare number does not say what it stands for. When the value has to change, every copy must be found by hand, and one is easy to miss.',
  fix: 'Give the number a name in one constant, for example const MAX_ATTEMPTS = 5, and use the name everywhere.',
  langs: ['js'],
  options: { minRepeats: 3, smallBelow: 10 },
  doesNotCatch: 'Numbers used once or twice, common values such as 0, 1, 2, 10, 100 and 1000, HTTP status codes, numbers in data tables and style objects, numbers in bit arithmetic, and Python files. A number below 10 (the smallBelow option) is counted only where the same kind of thing is compared with it. The rule cannot tell whether equal numbers mean the same thing.',
  examples: {
    bad: {
      files: {
        'src/session.js': `export function isExpired(session, now) {
  return now - session.startedAt > 86400;
}

export function secondsLeft(session, now) {
  return Math.max(0, 86400 - (now - session.startedAt));
}

export function renew(session, now) {
  session.expiresAt = now + 86400;
}
`,
      },
    },
    good: {
      files: {
        'src/session.js': `const SESSION_SECONDS = 86400;

export function isExpired(session, now) {
  return now - session.startedAt > SESSION_SECONDS;
}

export function secondsLeft(session, now) {
  return Math.max(0, SESSION_SECONDS - (now - session.startedAt));
}

export function renew(session, now) {
  session.expiresAt = now + SESSION_SECONDS;
}
`,
      },
    },
    more: [
      {
        name: 'status codes, style values, data rows, JSX props and indexes say what they are',
        expect: 0,
        files: {
          'src/routes/items.jsx': `export function a(req, res) {
  if (!req.body) return res.status(400).json({ error: 'empty' });
  if (!req.body.name) return res.status(400).json({ error: 'name' });
  if (!req.body.price) return res.status(400).json({ error: 'price' });
  return res.status(201).json({});
}
export const denied = (why) => refuse(403, 'denied', why);
export const unknown = () => refuse(403, 'unknown', 'No such user');
export const banned = () => refuse(403, 'banned', \`Banned\`);
export const checks = (t, a, b, c) => { t.assert.equal(a.status, 200); t.assert.equal(b.status, 200); assert.equal(c.statusCode, 200); };
const box = { padding: 16, margin: 16, gap: 16, borderRadius: 16 };
const grid = [[16, 16], [16, 32]];
export const Row = () => <Box width={16} height={16} depth={16} style={box} data-grid={grid} />;
export const third = (items) => [items[7], items[7].name, items[7].id];
export const money = (a, b, c) => a.toFixed(3) + b.toFixed(3) + c.toFixed(3);
`,
        },
      },
      {
        name: 'bit arithmetic and small numbers with unrelated uses are left alone',
        expect: 0,
        files: {
          'src/encode.js': `export function encode(bytes) {
  let value = 0;
  let bits = 0;
  let out = 0;
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += (value >>> (bits - 5)) & 31;
      bits -= 5;
    }
  }
  if (bits > 0) out += (value << (5 - bits)) & 31;
  return out + (bits + 8) + (bits + 5) + (out & 31);
}
`,
        },
      },
      {
        name: 'a small limit that the same thing is compared with three times',
        expect: 1,
        files: {
          'src/checks.js': `import { wordCount } from './words.js';

export const titleTooShort = (task) => wordCount(task.title) < 3;
export const bodyTooShort = (task) => wordCount(task.body) < 3;
export const summaryIsEnough = (task) => wordCount(task.summary) >= 3;
`,
        },
      },
      {
        name: 'a named constant built with arithmetic names every part',
        expect: 0,
        files: { 'src/time.js': 'const HOUR = 60 * 3600;\nconst DAY = 24 * 3600;\nconst WEEK = 7 * 24 * 3600;\nexport const all = [HOUR, DAY, WEEK];\n' },
      },
    ],
  },
  check(ctx) {
    const uses = new Map();
    walk(ctx.sf, (node) => {
      if (!ts.isNumericLiteral(node)) return;
      const value = Number(node.text.replace(/_/g, ''));
      if (!Number.isFinite(value) || PLAIN_NUMBERS.has(Math.abs(value))) return;
      if (numberIsNamed(node, ctx.sf)) return;
      if (ts.isBinaryExpression(node.parent) && BIT_OPERATORS.has(node.parent.operatorToken.kind)) return; // bit arithmetic
      const negative = ts.isPrefixUnaryExpression(node.parent) && node.parent.operator === SK.MinusToken;
      const shown = `${negative ? '-' : ''}${value}`;
      // A small number has many unrelated uses in one file. Count it only where it is a limit that the
      // same kind of thing is compared with, such as three checks of wordCount(...) < 3.
      let key = shown;
      if (Number.isInteger(value) && Math.abs(value) < ctx.options.smallBelow) {
        const subject = comparedWith(node);
        if (subject === null) return;
        key = `${shown} ${subject}`;
      }
      if (!uses.has(key)) uses.set(key, { shown, nodes: [] });
      uses.get(key).nodes.push(node);
    });
    for (const { shown, nodes } of uses.values()) {
      if (nodes.length < ctx.options.minRepeats) continue;
      const lines = nodes.map((n) => lineOf(ctx.sf, n));
      const unique = [...new Set(lines)].map(String);
      ctx.report({
        line: lines[0],
        evidence: ctx.file.line(lines[0]),
        title: `The number ${shown} appears ${nodes.length} times in this file (${unique.length === 1 ? 'line' : 'lines'} ${list(unique)})`,
      });
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 11. Lookup table
// ---------------------------------------------------------------------------------------------

function isKeyLiteral(node) {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isNumericLiteral(node);
}

function isSimpleValue(node) {
  if (!node) return false;
  if (isLiteral(node) || ts.isIdentifier(node) || node.kind === SK.ThisKeyword) return true;
  if (ts.isPropertyAccessExpression(node) || ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return isSimpleValue(node.expression);
  if (ts.isArrayLiteralExpression(node)) return node.elements.every(isSimpleValue);
  if (ts.isObjectLiteralExpression(node)) return node.properties.every((p) => ts.isShorthandPropertyAssignment(p) || (ts.isPropertyAssignment(p) && isSimpleValue(p.initializer)));
  return false;
}

/** The expression a condition compares with a fixed value, as text, or null. */
function comparedSubject(condition, sf) {
  if (ts.isParenthesizedExpression(condition)) return comparedSubject(condition.expression, sf);
  if (!ts.isBinaryExpression(condition)) return null;
  const op = condition.operatorToken.kind;
  if (op === SK.BarBarToken) {
    const a = comparedSubject(condition.left, sf);
    return a !== null && a === comparedSubject(condition.right, sf) ? a : null;
  }
  if (op !== SK.EqualsEqualsEqualsToken && op !== SK.EqualsEqualsToken) return null;
  const leftLiteral = isKeyLiteral(condition.left);
  const rightLiteral = isKeyLiteral(condition.right);
  if (leftLiteral === rightLiteral) return null;
  return (rightLiteral ? condition.left : condition.right).getText(sf).replace(/\s+/g, ' ');
}

/** "return" or "assign <target>" when a branch does nothing but hand back or store a simple value. */
function branchForm(statement, sf) {
  const statements = ts.isBlock(statement) ? statement.statements : [statement];
  if (statements.length !== 1) return null;
  const s = statements[0];
  if (ts.isReturnStatement(s)) return s.expression && isSimpleValue(s.expression) ? 'return' : null;
  if (ts.isExpressionStatement(s) && ts.isBinaryExpression(s.expression) && s.expression.operatorToken.kind === SK.EqualsToken && isSimpleValue(s.expression.right)) {
    return `assign ${s.expression.left.getText(sf)}`;
  }
  return null;
}

const short = (text, max = 40) => (text.length <= max ? text : `${text.slice(0, max - 3)}...`);

/** An if / else if chain where every branch compares one subject and does one simple thing. */
function ifChainTable(node, sf) {
  let count = 0;
  let subject = null;
  let form = null;
  for (let current = node; current; ) {
    const s = comparedSubject(current.expression, sf);
    const f = branchForm(current.thenStatement, sf);
    if (s === null || f === null || (subject !== null && s !== subject) || (form !== null && f !== form)) return null;
    subject ??= s;
    form ??= f;
    count++;
    const next = current.elseStatement;
    if (next && !ts.isIfStatement(next) && branchForm(next, sf) !== form) return null;
    current = next && ts.isIfStatement(next) ? next : null;
  }
  return { count, subject };
}

/** Runs of neighbouring `if (x === 'a') return 1;` statements that compare the same subject. */
function ifRunTables(statements, sf, minBranches) {
  const out = [];
  let run = [];
  let subject = null;
  const flush = () => {
    if (run.length >= minBranches) out.push({ first: run[0], count: run.length, subject });
    run = [];
    subject = null;
  };
  for (const s of statements) {
    const sub = ts.isIfStatement(s) && !s.elseStatement && branchForm(s.thenStatement, sf) === 'return' ? comparedSubject(s.expression, sf) : null;
    if (sub === null) {
      flush();
      continue;
    }
    if (subject !== null && sub !== subject) flush();
    subject = sub;
    run.push(s);
  }
  flush();
  return out;
}

/** What one clause of a switch does: 'return', 'assign <target>', 'skip' for a label that falls through or a default that throws, or null. */
function clauseForm(clause, clauses, sf) {
  const body = clause.statements.length === 1 && ts.isBlock(clause.statements[0]) ? [...clause.statements[0].statements] : [...clause.statements];
  if (ts.isCaseClause(clause) && body.length === 0) return 'skip';
  const first = body[0];
  if (body.length === 1 && ts.isReturnStatement(first) && first.expression && isSimpleValue(first.expression)) return 'return';
  const assigns = first && body.length <= 2 && ts.isExpressionStatement(first) && ts.isBinaryExpression(first.expression) && first.expression.operatorToken.kind === SK.EqualsToken && isSimpleValue(first.expression.right);
  if (assigns && (body.length === 1 ? clause === clauses[clauses.length - 1] : ts.isBreakStatement(body[1]))) return `assign ${first.expression.left.getText(sf)}`;
  if (ts.isDefaultClause(clause) && body.length === 1 && ts.isThrowStatement(first)) return 'skip';
  return null;
}

/** The number of fixed values a switch maps, or 0 when it does more than map values. */
function switchTable(node, sf) {
  const clauses = node.caseBlock.clauses;
  let values = 0;
  let form = null;
  for (const clause of clauses) {
    if (ts.isCaseClause(clause) && !isKeyLiteral(clause.expression) && !(ts.isPropertyAccessExpression(clause.expression) && isSimpleValue(clause.expression))) return 0;
    const f = clauseForm(clause, clauses, sf);
    if (f === 'skip') continue;
    if (f === null || (form !== null && f !== form)) return 0;
    form ??= f;
    if (ts.isCaseClause(clause)) values++;
  }
  return values;
}

const lookupTable = defineRule({
  id: 'maintainability.lookup-table',
  category: 'maintainability',
  severity: 'minor',
  blocking: false,
  title: 'A chain of comparisons does the job of a lookup table',
  why: 'Every new value needs another branch, and the pairs of key and result are spread over many lines. A missing or doubled case is hard to see.',
  fix: 'Put the pairs in one object or Map keyed by the value, and read the result from it with one line.',
  langs: ['js'],
  options: { minBranches: 4, minCases: 5 },
  doesNotCatch: 'Chains whose branches do real work, chains that compare different values, and shorter chains than the limit.',
  examples: {
    bad: {
      files: {
        'src/status.js': `export function statusLabel(status) {
  if (status === 'new') {
    return 'New';
  } else if (status === 'paid') {
    return 'Paid';
  } else if (status === 'shipped') {
    return 'On its way';
  } else if (status === 'done') {
    return 'Delivered';
  }
  return 'Unknown';
}
`,
      },
    },
    good: {
      files: {
        'src/status.js': `const LABELS = { new: 'New', paid: 'Paid', shipped: 'On its way', done: 'Delivered' };

export function statusLabel(status) {
  return LABELS[status] ?? 'Unknown';
}
`,
      },
    },
    more: [
      {
        name: 'a run of separate if statements that each return a value',
        expect: 1,
        files: {
          'src/color.js': "export function color(level) {\n  if (level === 'info') return 'blue';\n  if (level === 'warn') return 'orange';\n  if (level === 'error') return 'red';\n  if (level === 'fatal') return 'black';\n  return 'grey';\n}\n",
        },
      },
      {
        name: 'a switch that only maps values',
        expect: 1,
        files: {
          'src/days.js': "export function dayName(n) {\n  switch (n) {\n    case 1: return 'Mon';\n    case 2: return 'Tue';\n    case 3: return 'Wed';\n    case 4: return 'Thu';\n    case 5: return 'Fri';\n    default: return 'Weekend';\n  }\n}\n",
        },
      },
      {
        name: 'a switch with an assignment and break in every case',
        expect: 1,
        files: {
          'src/icon.js': "export function icon(kind) {\n  let name;\n  switch (kind) {\n    case 'a': name = 'alpha'; break;\n    case 'b': name = 'beta'; break;\n    case 'c': name = 'gamma'; break;\n    case 'd': name = 'delta'; break;\n    case 'e': name = 'epsilon'; break;\n    default: name = 'none';\n  }\n  return name;\n}\n",
        },
      },
      {
        name: 'branches that do work, compare different things or render JSX are left alone',
        expect: 0,
        files: {
          'src/handle.jsx': `export function handle(event, state) {
  if (event.type === 'open') {
    return openDoor(state);
  } else if (event.type === 'close') {
    return closeDoor(state);
  } else if (event.type === 'lock') {
    return lockDoor(state);
  } else if (event.type === 'unlock') {
    return unlockDoor(state);
  }
  return state;
}
export function pick(a, b) {
  if (a === 'x') return 1;
  if (b === 'y') return 2;
  if (a === 'z') return 3;
  if (b === 'w') return 4;
  return 0;
}
export function view(tab) {
  switch (tab) {
    case 'a': return <A />;
    case 'b': return <B />;
    case 'c': return <C />;
    case 'd': return <D />;
    case 'e': return <E />;
    default: return null;
  }
}
`,
        },
      },
    ],
  },
  check(ctx) {
    const { minBranches, minCases } = ctx.options;
    const sf = ctx.sf;
    const report = (node, count, subject, what) => ctx.report({
      line: lineOf(sf, node),
      endLine: endLineOf(sf, node),
      evidence: firstLine(node.getText(sf)),
      title: `${what} maps ${short(subject)} to ${count} fixed values where a lookup table fits`,
    });
    walk(sf, (node) => {
      // if / else if / else if ...
      if (ts.isIfStatement(node) && !(ts.isIfStatement(node.parent) && node.parent.elseStatement === node) && node.elseStatement) {
        const chain = ifChainTable(node, sf);
        if (chain && chain.count >= minBranches) report(node, chain.count, chain.subject, 'This if chain');
      }
      // if (...) return a; if (...) return b; ...
      const statements = ts.isBlock(node) || ts.isSourceFile(node) || ts.isCaseClause(node) || ts.isDefaultClause(node) ? node.statements : null;
      for (const run of statements ? ifRunTables(statements, sf, minBranches) : []) report(run.first, run.count, run.subject, 'This run of if statements');
      // switch
      if (ts.isSwitchStatement(node)) {
        const values = switchTable(node, sf);
        if (values >= minCases) report(node, values, node.expression.getText(sf).replace(/\s+/g, ' '), 'This switch');
      }
    });
  },
});

// ---------------------------------------------------------------------------------------------
// 12. Boolean flag parameter
// ---------------------------------------------------------------------------------------------

const FLAG_FREE_NAME = /^(set|is|has|should|toggle|enable|disable|can|use|with|on|handle|show|hide)([A-Z_]|$)/;

// A parameter with no type whose name still says yes or no: includeInactive, isDraft, verbose.
const YES_NO_NAME = /^(is|has|should|include|with|without|enable|disable|use|force|skip|show|hide|allow|only|can|keep|ignore)[A-Z0-9_]|^(verbose|silent|quiet|strict|force|recursive|enabled|disabled|debug|dryRun)$/;

function isFlagParameter(p) {
  if (!ts.isIdentifier(p.name) || p.dotDotDotToken) return false;
  if (p.type?.kind === SK.BooleanKeyword || p.initializer?.kind === SK.TrueKeyword || p.initializer?.kind === SK.FalseKeyword) return true;
  return !p.type && !p.initializer && YES_NO_NAME.test(p.name.text);
}

function conditionIs(expression, name) {
  let e = expression;
  while (e && (ts.isParenthesizedExpression(e) || (ts.isPrefixUnaryExpression(e) && e.operator === SK.ExclamationToken))) e = ts.isParenthesizedExpression(e) ? e.expression : e.operand;
  return Boolean(e && ts.isIdentifier(e) && e.text === name);
}

const booleanFlagParameter = defineRule({
  id: 'maintainability.boolean-flag-parameter',
  category: 'maintainability',
  severity: 'suggestion',
  blocking: false,
  title: 'A true or false parameter switches a function between two behaviours',
  why: 'A call such as save(order, true) does not say what true means, so every reader has to open the function. The function is really two functions sharing one name.',
  fix: 'Split it into two functions with names that say what each does, or pass an object with a named field.',
  langs: ['js'],
  options: { minBodyLines: 6 },
  doesNotCatch: 'Flags inside an options object, flags that are only stored or passed on, component props, setters or predicates such as setVisible and isReady, and parameters without a type whose name does not sound like yes or no.',
  examples: {
    bad: {
      files: {
        'src/export.ts': `export function exportReport(rows: Row[], asCsv: boolean) {
  if (asCsv) {
    return rows.map((r) => r.join(',')).join('\\n');
  } else {
    return JSON.stringify(rows);
  }
}
`,
      },
    },
    good: {
      files: {
        'src/export.ts': `export function exportReportAsCsv(rows: Row[]) {
  return rows.map((r) => r.join(',')).join('\\n');
}

export function exportReportAsJson(rows: Row[]) {
  return JSON.stringify(rows);
}
`,
      },
    },
    more: [
      {
        name: 'plain JavaScript: a parameter whose name says yes or no',
        expect: 1,
        files: {
          'src/users.js': `export async function findUsers(db, text, includeInactive) {
  if (includeInactive) {
    const rows = await db.all('SELECT id, name FROM users WHERE name LIKE ?', [text]);
    return rows.map((row) => ({ id: row.id, name: row.name }));
  } else {
    const rows = await db.all('SELECT id, name FROM users WHERE active = 1 AND name LIKE ?', [text]);
    return rows.map((row) => ({ id: row.id, name: row.name, active: true }));
  }
}
`,
        },
      },
      {
        name: 'plain JavaScript: an ordinary parameter tested for a value is not a flag',
        expect: 0,
        files: {
          'src/users.js': `export async function findUsers(db, text, limit) {
  if (limit) {
    const rows = await db.all('SELECT id, name FROM users WHERE name LIKE ? LIMIT ?', [text, limit]);
    return rows.map((row) => ({ id: row.id, name: row.name }));
  } else {
    const rows = await db.all('SELECT id, name FROM users WHERE name LIKE ?', [text]);
    return rows.map((row) => ({ id: row.id, name: row.name }));
  }
}
`,
        },
      },
      {
        name: 'a default value marks the flag too',
        expect: 1,
        files: { 'src/list.js': "export function listUsers(db, includeDeleted = false) {\n  return includeDeleted ? db.all('users') : db.active('users');\n}\n" },
      },
      {
        name: 'setters, predicates, stored flags and options objects are fine',
        expect: 0,
        files: {
          'src/panel.ts': `export function setVisible(panel: Panel, visible: boolean) {
  if (visible) {
    panel.show();
  } else {
    panel.hide();
  }
}
export function createPanel(title: string, pinned: boolean) {
  return { title, pinned };
}
export function render(panel: Panel, options: { compact: boolean }) {
  if (options.compact) {
    return panel.small();
  } else {
    return panel.large();
  }
}
export function label(name: string, upper: boolean) {
  return upper ? 'NAME' : name;
}
`,
        },
      },
    ],
  },
  check(ctx) {
    walk(ctx.sf, (fn) => {
      if (!isFunctionLike(fn) || !fn.body || isCallbackArgument(fn) || ts.isSetAccessorDeclaration(fn) || ts.isConstructorDeclaration(fn)) return;
      const name = functionName(fn);
      if (!name || FLAG_FREE_NAME.test(name)) return;
      if (/^[A-Z]/.test(name) && returnsJsx(fn)) return;
      const flags = fn.parameters.filter(isFlagParameter);
      if (flags.length === 0) return;
      if (fn.parameters.length < 2 && ownCodeLines(ctx.sf, fn) < ctx.options.minBodyLines) return;
      for (const p of flags) {
        const flag = p.name.text;
        const switches = some(fn.body, (n) => {
          if (ts.isIfStatement(n) && n.elseStatement && conditionIs(n.expression, flag)) return true;
          if (ts.isConditionalExpression(n) && conditionIs(n.condition, flag)) {
            return some(n.whenTrue, ts.isCallExpression) || some(n.whenFalse, ts.isCallExpression);
          }
          return false;
        });
        if (switches) ctx.report({ node: p, title: `The flag ${flag} makes ${name}() do two different things` });
      }
    });
  },
});

// ---------------------------------------------------------------------------------------------
// 13. Inconsistent naming
// ---------------------------------------------------------------------------------------------

const SNAKE = /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/;
const CAMEL = /^[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*$/;
const PY_FRAMEWORK_NAMES = new Set(['setUp', 'tearDown', 'setUpClass', 'tearDownClass', 'setUpModule', 'tearDownModule', 'maxDiff', 'longMessage', 'assertItemsEqual', 'runTest']);

function jsDeclaredNames(sf) {
  const names = [];
  const add = (identifier) => names.push({ name: identifier.text, line: lineOf(sf, identifier) });
  walk(sf, (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) add(node.name);
    else if (ts.isBindingElement(node) && node.propertyName && ts.isIdentifier(node.name)) add(node.name);
    else if (ts.isFunctionDeclaration(node) && node.name) add(node.name);
    else if (ts.isParameter(node) && ts.isIdentifier(node.name) && node.name.text !== 'this' && node.parent && isFunctionLike(node.parent) && node.parent.body) add(node.name);
  });
  return names;
}

function pyDeclaredNames(text) {
  const names = [];
  for (const fn of pyFunctions(text)) {
    if (/^\s*(self|cls)\b/.test(fn.params)) continue; // methods often follow the names a base class demands
    names.push({ name: fn.name, line: fn.line });
  }
  let depth = 0;
  for (const row of pyLines(text)) {
    if (row.inString) continue;
    if (depth === 0) {
      const m = /^\s*([A-Za-z_]\w*)\s*(?::\s*[^=]+)?=(?!=)/.exec(row.code);
      if (m) names.push({ name: m[1], line: row.n });
    }
    for (const c of row.code.replace(/(["'])(?:\\.|(?!\1).)*\1/g, '')) {
      if ('([{'.includes(c)) depth++;
      else if (')]}'.includes(c)) depth = Math.max(0, depth - 1);
    }
  }
  return names;
}

const inconsistentNaming = defineRule({
  id: 'maintainability.inconsistent-naming',
  category: 'maintainability',
  severity: 'suggestion',
  blocking: false,
  title: 'A file mixes two naming styles',
  why: 'When some names use camelCase and others use snake_case, readers cannot guess how a name is spelled and have to look it up each time.',
  fix: 'Rename the few names that differ so the whole file follows the style most of it already uses.',
  langs: ['js', 'python'],
  options: { minOffenders: 2, leadingShare: 0.8 },
  doesNotCatch: 'Constants in capitals, names that copy the fields of outside data, class and method names, a single stray name, and files written wholly in the other style.',
  examples: {
    bad: {
      files: {
        'src/profile.js': `export function buildProfile(rawUser, accountSettings) {
  const displayName = rawUser.name.trim();
  const user_age = rawUser.age;
  const is_admin = accountSettings.role === 'admin';
  const createdAt = rawUser.created;
  const lastLogin = accountSettings.lastLogin;
  const avatarUrl = rawUser.avatar;
  const pageSize = accountSettings.pageSize;
  const timeZone = accountSettings.timeZone;
  return { displayName, user_age, is_admin, createdAt, lastLogin, avatarUrl, pageSize, timeZone };
}
`,
      },
    },
    good: {
      files: {
        'src/profile.js': `const MAX_AGE = 120;

export function buildProfile(rawUser, accountSettings) {
  const { created_at, last_login } = rawUser;
  const displayName = rawUser.name.trim();
  const userAge = Math.min(rawUser.age, MAX_AGE);
  const isAdmin = accountSettings.role === 'admin';
  return { displayName, userAge, isAdmin, createdAt: created_at, lastLogin: last_login };
}
`,
      },
    },
    more: [
      {
        name: 'half of the names in one style and half in the other',
        expect: 1,
        files: {
          'src/users.js': `export function listUsers(rows) {
  const user_list = rows.filter((row) => row.active);
  const total_count = user_list.length;
  const page_size = 20;
  const firstUser = user_list[0];
  const lastUser = user_list[total_count - 1];
  return { user_list, total_count, page_size, firstUser, lastUser };
}
`,
        },
      },
      {
        name: 'a file written wholly in the other style is left alone',
        expect: 0,
        files: {
          'src/rows.js': `export function tidy(db_row) {
  const user_id = db_row.user_id;
  const created_at = db_row.created_at;
  const display_name = db_row.display_name;
  return { user_id, created_at, display_name };
}
`,
        },
      },
      {
        name: 'Python: two camelCase names in a snake_case file',
        expect: 1,
        files: {
          'src/stats.py': `def load_rows(file_path):
    row_count = 0
    totalAmount = 0
    max_value = 0
    min_value = 0
    last_seen = None
    first_seen = None
    return row_count, totalAmount, max_value, min_value, last_seen, first_seen


def parseLine(line_text):
    clean_text = line_text.strip()
    return clean_text


def write_rows(out_path):
    line_count = 0
    return line_count
`,
        },
      },
      {
        name: 'an evenly mixed file is reported once, against the usual style of the language',
        expect: 1,
        files: { 'src/mixed.js': 'const first_name = 1;\nconst last_name = 2;\nconst firstName = 3;\nconst lastName = 4;\nexport const all = [first_name, last_name, firstName, lastName];\n' },
      },
    ],
  },
  check(ctx) {
    const python = ctx.file.lang === 'python';
    const declared = python ? pyDeclaredNames(ctx.file.text) : jsDeclaredNames(ctx.sf);
    const camel = new Map();
    const snake = new Map();
    for (const { name, line } of declared) {
      if (!python && name.startsWith('_')) continue;
      const bare = name.replace(/^_+/, '');
      if (/^[A-Z0-9_]+$/.test(bare) || PY_FRAMEWORK_NAMES.has(bare)) continue;
      if (SNAKE.test(bare)) {
        if (!snake.has(name)) snake.set(name, line);
      } else if (CAMEL.test(bare) && !camel.has(name)) camel.set(name, line);
    }
    const [majority, minority, majorityName, minorityName] = python ? [snake, camel, 'snake_case', 'camelCase'] : [camel, snake, 'camelCase', 'snake_case'];
    const { minOffenders, leadingShare } = ctx.options;
    const share = majority.size / (majority.size + minority.size);
    // Fewer than minOffenders names in either style: one stray name, or a file written wholly in the other style.
    if (minority.size < minOffenders || majority.size < minOffenders) return;
    const offenders = [...minority.entries()].sort((a, b) => a[1] - b[1]);
    const named = offenders.slice(0, 3).map(([name, line]) => `${name} (line ${line})`);
    const more = offenders.length > 3 ? ` and ${offenders.length - 3} more` : '';
    if (share >= leadingShare) {
      ctx.report({
        line: offenders[0][1],
        evidence: ctx.file.line(offenders[0][1]),
        title: `This file uses ${majorityName}, but ${named.join(', ')}${more} use ${minorityName}`,
      });
      return;
    }
    ctx.report({
      line: offenders[0][1],
      evidence: ctx.file.line(offenders[0][1]),
      title: `This file has ${majority.size} ${majorityName} names and ${minority.size} ${minorityName} names, such as ${named.slice(0, 2).join(', ')}`,
      fix: `Pick one style for the whole file and rename the others. ${majorityName} is the usual style in ${python ? 'Python' : 'JavaScript and TypeScript'}.`,
    });
  },
});

// ---------------------------------------------------------------------------------------------
// 14. Hard-coded configuration
// ---------------------------------------------------------------------------------------------

const LOCAL_ADDRESS = /\b(?:https?|wss?):\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?![\w.-])/;
const ENV_READ = /process\.env|import\.meta\.env|Deno\.env|Bun\.env|\benv\.[A-Za-z_]|\benv\[|\bconfig\b|getenv|os\.environ|\bsettings\./i;
const LOG_CALL = /^(console|logger|log)\b|\.(log|info|debug|warn|error|trace)$/i;

/** True when a literal is only the fallback of a value read from the environment, a default, or part of a message. */
function isFallbackOrMessage(node, sf) {
  for (let p = node.parent, child = node; p; child = p, p = p.parent) {
    if (ts.isBinaryExpression(p) && (p.operatorToken.kind === SK.QuestionQuestionToken || p.operatorToken.kind === SK.BarBarToken) && p.right === child && ENV_READ.test(p.left.getText(sf))) return true;
    if (ts.isConditionalExpression(p) && ENV_READ.test(p.condition.getText(sf))) return true;
    if (ts.isCallExpression(p) && p.arguments.includes(child)) {
      const name = calleeName(p);
      if (LOG_CALL.test(name)) return true;
      if (/env|config|setting|option/i.test(name) && p.arguments.indexOf(child) > 0) return true;
    }
    if (ts.isBindingElement(p) && p.initializer === child) {
      const declaration = p.parent?.parent;
      if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer && ENV_READ.test(declaration.initializer.getText(sf))) return true;
    }
    if (ts.isParameter(p) && p.initializer === child) return true; // a default the caller can replace
    if (ts.isThrowStatement(p) || (ts.isNewExpression(p) && /Error$/.test(p.expression.getText(sf)))) return true;
    if (isFunctionLike(p) || ts.isSourceFile(p)) return false;
  }
  return false;
}

const hardCodedConfig = defineRule({
  id: 'maintainability.hard-coded-config',
  category: 'maintainability',
  severity: 'minor',
  blocking: false,
  title: 'A value that changes between environments is fixed in the code',
  why: 'An address or port written into the code works on one machine only. To run the program anywhere else, someone has to edit the source and ship a new build.',
  fix: 'Read the value from an environment variable or a configuration file, and keep the current value as the default there.',
  langs: ['js', 'python'],
  doesNotCatch: 'Values other than local addresses and ports, unless the task lists them as configurable, and anything in test, script or configuration files.',
  examples: {
    bad: {
      files: {
        'src/api/client.ts': `export async function loadOrders() {
  const response = await fetch('http://localhost:4000/orders');
  return response.json();
}
`,
      },
    },
    good: {
      files: {
        'src/api/client.ts': `const API_URL = process.env.API_URL ?? 'http://localhost:4000';

export async function loadOrders() {
  const response = await fetch(API_URL + '/orders');
  return response.json();
}
`,
      },
    },
    more: [
      {
        name: 'a fixed port in listen',
        expect: 1,
        files: { 'src/boot.js': "import { app } from './http.js';\n\napp.listen(3000);\n" },
      },
      {
        name: 'the task lists what must be configurable',
        expect: 2,
        profile: { requires: { configurable: [{ label: 'the page size', pattern: '\\b(pageSize|PAGE_SIZE|limit)\\s*=\\s*\\d+' }] } },
        files: {
          'src/list.js': 'export function page(rows, start) {\n  const pageSize = 20;\n  return rows.slice(start, start + pageSize);\n}\n',
          'src/search.py': 'def search(rows):\n    limit = 50\n    return rows[:limit]\n',
          'src/paged.js': 'const pageSize = Number(process.env.PAGE_SIZE ?? 20);\nexport const size = pageSize;\n',
          'src/config.js': 'export const PAGE_SIZE = 20;\n',
        },
      },
      {
        name: 'configuration files, start-up messages and environment fallbacks are the right place',
        expect: 0,
        files: {
          'src/config/urls.ts': "export const API = 'http://localhost:4000';\n",
          'vite.config.ts': "export default { server: { proxy: { '/api': 'http://localhost:4000' } } };\n",
          'src/start.ts': "const port = Number(process.env.PORT) || 3000;\nconst base = process.env.BASE_URL || 'http://localhost:3000';\napp.listen(port, () => console.info('ready on http://localhost:' + port, base));\n",
          'src/urls.py': 'import os\n\nBASE = os.environ.get("BASE_URL", "http://localhost:8000")\n',
        },
      },
    ],
  },
  check(ctx) {
    const file = ctx.file;
    if (CONFIG_FILE.test(file.path) || file.isCli) return;

    // (a) What the task says must be configurable.
    for (const item of ctx.requires.configurable ?? []) {
      const re = new RegExp(item.pattern);
      file.lines.forEach((raw, index) => {
        const line = raw.trim();
        if (line === '' || /^(\/\/|#|\*|\/\*)/.test(line) || ENV_READ.test(line)) return;
        if (re.test(raw)) {
          ctx.report({
            line: index + 1,
            evidence: raw,
            severity: 'major',
            blocking: false,
            title: `The task says ${item.label} must be configurable, and it is fixed here`,
            why: `The task asks for ${item.label} to be changeable without editing the code. Here the value is written into the source, so changing it needs a new build.`,
          });
        }
      });
    }

    // (b) Local addresses and ports.
    if (file.lang === 'python') {
      for (const row of pyLines(file.text)) {
        if (row.inString || !LOCAL_ADDRESS.test(row.code) || ENV_READ.test(row.code) || /\b(print|log\w*|logger\.\w+|logging\.\w+)\s*\(/.test(row.code)) continue;
        ctx.report({ line: row.n, evidence: row.raw, title: 'A local address is fixed in the code' });
      }
      return;
    }
    walk(ctx.sf, (node) => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
        const text = ts.isTemplateExpression(node) ? node.head.text : node.text;
        if (LOCAL_ADDRESS.test(text) && !isFallbackOrMessage(node, ctx.sf)) ctx.report({ node, title: 'A local address is fixed in the code' });
        return false;
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'listen' && node.arguments[0] && ts.isNumericLiteral(node.arguments[0])) {
        ctx.report({ node, title: `The port ${node.arguments[0].text} is fixed in the code` });
      }
      return undefined;
    });
  },
});

export default [longFunction, longFile, deepNesting, tooManyParameters, duplicatedBlock, deadExport, commentedOutCode, debugOutput, todoWithoutOwner, magicNumber, lookupTable, booleanFlagParameter, inconsistentNaming, hardCodedConfig];
