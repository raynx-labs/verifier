// Test-quality rules: is the changed code tested, do the tests check anything, and were the
// tests that came with the task made weaker. JavaScript and TypeScript test files are read as
// syntax trees; Python test files are read line by line. No test is ever run here.

import { calleeName, endLineOf, findAll, isFunctionLike, isInside, isLiteral, lineOf, objectProperty, some, stringValue, templateText, ts, walk } from '../lib/ast.mjs';
import { posix } from 'node:path';
import { defineRule } from '../lib/engine.mjs';
import { matchesAny } from '../lib/glob.mjs';
import { pyFunctions, pyLines } from '../lib/python.mjs';

const SK = ts.SyntaxKind;

// ---------------------------------------------------------------------------------------------
// Test cases in JavaScript and TypeScript
// ---------------------------------------------------------------------------------------------

const TEST_FNS = new Set(['it', 'test', 'specify', 'xit', 'xtest', 'fit', 'xspecify']);
const SUITE_FNS = new Set(['describe', 'context', 'suite', 'xdescribe', 'fdescribe', 'xcontext']);
/** Words that may follow `it.` or `test.` and still declare a test case. */
const TEST_MODS = new Set(['only', 'skip', 'each', 'concurrent', 'sequential', 'failing', 'fails', 'skipIf', 'runIf', 'serial', 'cb', 'parallel', 'fixme']);

/** `it.skip.each(table)('title', fn)` gives { root: 'it', mods: ['skip', 'each'] }. Null when the callee is not a plain name chain. */
function chainOf(call) {
  let e = call.expression;
  const mods = [];
  for (;;) {
    if (ts.isCallExpression(e)) e = e.expression;
    else if (ts.isTaggedTemplateExpression(e)) e = e.tag;
    else if (ts.isPropertyAccessExpression(e)) {
      mods.unshift(e.name.text);
      e = e.expression;
    } else break;
  }
  return ts.isIdentifier(e) ? { root: e.text, mods } : null;
}

function isCalleeOfCall(node) {
  const p = node.parent;
  return Boolean(p && ((ts.isCallExpression(p) && p.expression === node) || (ts.isTaggedTemplateExpression(p) && p.tag === node)));
}

function callbackOf(call) {
  for (let i = call.arguments.length - 1; i >= 0; i--) {
    const a = call.arguments[i];
    if (ts.isArrowFunction(a) || ts.isFunctionExpression(a)) return a;
  }
  return null;
}

function titleOf(call) {
  const first = call.arguments[0];
  return first ? templateText(first) : null;
}

/** True when `name` is the first parameter of a test callback that encloses `node`. */
function isTestContext(node, name) {
  for (let p = node.parent; p; p = p.parent) {
    if (!isFunctionLike(p)) continue;
    const first = p.parameters[0];
    if (first && ts.isIdentifier(first.name) && first.name.text === name && p.parent && ts.isCallExpression(p.parent) && isTestCaseCall(p.parent)) return true;
  }
  return false;
}

function isParamOfEnclosing(node, name) {
  for (let p = node.parent; p; p = p.parent) {
    if (isFunctionLike(p) && p.parameters.some((q) => ts.isIdentifier(q.name) && q.name.text === name)) return true;
  }
  return false;
}

/**
 * True for a call that declares one test case: it('...', fn), test.each(table)('...', fn),
 * a subtest t.test('...', fn). False for describe blocks, hooks and it.todo.
 */
export function isTestCaseCall(node) {
  if (!node || !ts.isCallExpression(node) || isCalleeOfCall(node)) return false;
  const chain = chainOf(node);
  if (!chain || chain.mods.includes('todo')) return false;
  const titled = titleOf(node) !== null;
  const hasFn = callbackOf(node) !== null;
  if (TEST_FNS.has(chain.root)) {
    if (chain.mods.some((m) => !TEST_MODS.has(m))) return false;
    return titled || hasFn;
  }
  if (chain.mods.length === 1 && (chain.mods[0] === 'test' || chain.mods[0] === 'it') && titled && hasFn) return isParamOfEnclosing(node, chain.root);
  return false;
}

function isSuiteCall(node) {
  if (!ts.isCallExpression(node) || isCalleeOfCall(node)) return false;
  const chain = chainOf(node);
  if (!chain) return false;
  if (SUITE_FNS.has(chain.root)) return true;
  return TEST_FNS.has(chain.root) && chain.mods[0] === 'describe';
}

function isPyTestName(name) {
  return /^test/.test(name);
}

function pyTestFunctions(file) {
  return pyFunctions(file.text).filter((fn) => isPyTestName(fn.name));
}

/**
 * Number of test cases a test file declares. Works for JS, TS and Python files of the project model.
 * A table-driven case (it.each) counts once. Returns 0 for files that cannot be read as tests.
 */
export function countTestCases(file) {
  if (!file) return 0;
  if (file.lang === 'python') return pyTestFunctions(file).length;
  if (file.lang !== 'js' || !file.ast) return 0;
  return findAll(file.ast, isTestCaseCall).length;
}

/** Every test case of a JS file with its title, the titles of the describe blocks around it, and its callback. */
function jsTestCases(root) {
  const out = [];
  walk(root, (node) => {
    if (!isTestCaseCall(node)) return;
    const path = [];
    for (let p = node.parent; p; p = p.parent) {
      if (ts.isCallExpression(p) && (isSuiteCall(p) || isTestCaseCall(p))) path.unshift(titleOf(p) ?? '');
    }
    const title = titleOf(node) ?? '';
    out.push({ call: node, title, key: [...path, title].join(' > '), fn: callbackOf(node) });
  });
  return out;
}

// ---------------------------------------------------------------------------------------------
// Assertions in JavaScript and TypeScript
// ---------------------------------------------------------------------------------------------

const ASSERT_MODULE = /^(node:)?assert(\/strict)?$|^(chai|expect|should|power-assert|earl|expect-type|uvu\/assert|sinon)$|^@std\/(assert|expect)/;
const ASSERT_WORD = /^(expect|assert|should|verify)/i;
/** Members of a test context that do not check anything. */
const CONTEXT_NON_ASSERT = new Set(['test', 'it', 'describe', 'skip', 'todo', 'diagnostic', 'after', 'afterEach', 'before', 'beforeEach', 'mock', 'runOnly', 'name', 'signal', 'plan', 'log', 'teardown', 'timeout', 'comment', 'context', 'end', 'fullName', 'filePath', 'waitFor', 'slow', 'retries']);
/** Folders and names of files that exist to support tests. A helper imported from one of these may hold the checks. */
const TEST_SUPPORT = /(^|\/)(tests?|testing|specs?|__tests__|helpers?|test-?utils?|fixtures?|support|e2e|cypress)(\/|[-_.])/i;

/** Test runners and libraries whose names look like a test-support path but are packages. */
const KNOWN_PACKAGES = /^@(playwright|jest|vitest|testing-library|types|cypress|wdio|storybook|nestjs)\/|^node:/;

const infoCache = new WeakMap();

/** What a file brings to the question "is this call a check": names imported from assertion libraries, local functions, local imports. */
function infoOf(file, project) {
  const sf = file.ast;
  if (infoCache.has(sf)) return infoCache.get(sf);
  const info = { file, assertNames: new Set(), localFns: new Map(), imported: new Map() };
  infoCache.set(sf, info);
  const isLocal = (spec) => spec.startsWith('.') || spec.startsWith('@/') || spec.startsWith('~/') || spec.startsWith('src/') || (TEST_SUPPORT.test(`${spec}/`) && !KNOWN_PACKAGES.test(spec));
  // Where the import points when the project model cannot resolve it: enough to tell a test helper from source code.
  const guess = (spec) => (spec.startsWith('.') ? posix.normalize(posix.join(posix.dirname(file.path), spec)) : spec);
  walk(sf, (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.importClause) {
      const spec = node.moduleSpecifier.text;
      const assertLib = ASSERT_MODULE.test(spec);
      const target = isLocal(spec) && project ? project.resolveImport(file.path, spec) : null;
      const add = (name, original) => {
        if (assertLib) info.assertNames.add(name);
        else if (isLocal(spec)) info.imported.set(name, { specifier: spec, target, guess: guess(spec), original });
      };
      const clause = node.importClause;
      if (clause.name) add(clause.name.text, 'default');
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) add(clause.namedBindings.name.text, '*');
        else for (const el of clause.namedBindings.elements) add(el.name.text, (el.propertyName ?? el.name).text);
      }
    } else if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      info.localFns.set(node.name.text, node);
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
      info.localFns.set(node.name.text, node.initializer);
    } else if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer) && calleeName(node.initializer) === 'require' && stringValue(node.initializer.arguments[0]) !== null) {
      const spec = stringValue(node.initializer.arguments[0]);
      const names = ts.isIdentifier(node.name) ? [node.name.text] : ts.isObjectBindingPattern(node.name) ? node.name.elements.map((el) => (ts.isIdentifier(el.name) ? el.name.text : '')).filter(Boolean) : [];
      for (const name of names) {
        if (ASSERT_MODULE.test(spec)) info.assertNames.add(name);
        else if (isLocal(spec)) info.imported.set(name, { specifier: spec, target: project ? project.resolveImport(file.path, spec) : null, guess: guess(spec), original: name });
      }
    }
  });
  return info;
}

function segmentsOf(call) {
  const name = calleeName(call);
  return name ? name.split('.').map((s) => s.replace(/\(\)$/, '')) : [];
}

/** True when a call is, by its name, a check: expect(...), assert.equal(...), t.is(...), cy.get(...), screen.getByText(...). */
function isAssertionCall(call, info) {
  const segments = segmentsOf(call);
  if (segments.length === 0) return false;
  if (segments.some((s) => ASSERT_WORD.test(s))) return true;
  if (ts.isIdentifier(call.expression) && (info.assertNames.has(call.expression.text) || call.expression.text === 'fail')) return true;
  if (info.assertNames.has(segments[0]) && segments.length > 1) return true;
  if (segments[0] === 'cy') return true;
  const last = segments[segments.length - 1];
  if (/^(getBy|getAllBy|findBy|findAllBy)[A-Z]/.test(last)) return true;
  if (segments.length >= 2 && !CONTEXT_NON_ASSERT.has(segments[1]) && ts.isPropertyAccessExpression(call.expression) && isTestContext(call, segments[0])) return true;
  return false;
}

/** Does a helper imported from another project file check something? Only files that support tests are believed. */
function importedAsserts(entry, name, project) {
  // A file the project model cannot read: believe it only when its path says it supports tests.
  const target = entry.target && project ? project.file(entry.target) : null;
  if (!target) return TEST_SUPPORT.test(`${entry.guess}/`);
  if (!target.isTest && !TEST_SUPPORT.test(target.path)) return false;
  if (!target.ast) return true;
  const info = infoOf(target, project);
  const fn = info.localFns.get(entry.original) ?? info.localFns.get(name);
  return hasAssertion(fn ?? target.ast, info, project, 1);
}

function rootIdentifier(call) {
  let root = call.expression;
  while (ts.isPropertyAccessExpression(root)) root = root.expression;
  return ts.isIdentifier(root) ? root : null;
}

/** True when the call goes to a local or imported helper that checks something. */
function isCheckingHelperCall(call, info, project) {
  const root = rootIdentifier(call);
  if (!root) return false;
  if (root === call.expression) {
    const local = info.localFns.get(root.text);
    if (local && !isInside(call, local) && hasAssertion(local, info, project, 1)) return true;
  }
  const entry = info.imported.get(root.text);
  return entry ? importedAsserts(entry, root === call.expression ? root.text : call.expression.name.text, project) : false;
}

/** True when a piece of test code checks something, directly or through a helper one call away. */
function hasAssertion(node, info, project, depth = 0) {
  return some(node, (n) => {
    if (ts.isThrowStatement(n)) return true;
    if (ts.isPropertyAccessExpression(n) && n.name.text === 'should') return true;
    if (!ts.isCallExpression(n)) return false;
    if (isAssertionCall(n, info)) return true;
    return depth === 0 && isCheckingHelperCall(n, info, project);
  });
}

function isDeepLiteral(node) {
  if (isLiteral(node)) return true;
  if (ts.isParenthesizedExpression(node)) return isDeepLiteral(node.expression);
  if (ts.isArrayLiteralExpression(node)) return node.elements.every(isDeepLiteral);
  if (ts.isObjectLiteralExpression(node)) return node.properties.every((p) => ts.isPropertyAssignment(p) && isDeepLiteral(p.initializer));
  if (ts.isPrefixUnaryExpression(node) && node.operator === SK.ExclamationToken) return isDeepLiteral(node.operand);
  return false;
}

function outermost(call) {
  let n = call;
  for (;;) {
    const p = n.parent;
    if (!p) break;
    if ((ts.isPropertyAccessExpression(p) || ts.isCallExpression(p) || ts.isNonNullExpression(p)) && p.expression === n) n = p;
    else break;
  }
  return n;
}

const SNAPSHOT_MATCHERS = new Set(['toMatchSnapshot', 'toMatchInlineSnapshot', 'toMatchImageSnapshot', 'toMatchFileSnapshot', 'toThrowErrorMatchingSnapshot', 'toThrowErrorMatchingInlineSnapshot', 'toMatchAriaSnapshot']);
const STRICT_MATCHERS = new Set(['toBe', 'toEqual', 'toStrictEqual', 'toHaveLength', 'toBeCloseTo', 'toMatchObject', 'toContain', 'toContainEqual', 'toHaveBeenCalledWith', 'toHaveBeenCalledTimes', 'toHaveBeenNthCalledWith', 'toHaveBeenLastCalledWith', 'toMatch', 'toBeNull', 'toBeUndefined', 'toHaveText', 'toHaveValue', 'toHaveAttribute', 'toHaveTextContent', 'toHaveReturnedWith', 'toHaveCount', 'toHaveURL', 'toHaveTitle',
  // chai
  'equal', 'equals', 'eql', 'eqls', 'eq', 'members', 'lengthOf', 'include', 'contain', 'string', 'keys']);
const WEAK_MATCHERS = new Set(['toBeTruthy', 'toBeFalsy', 'toBeDefined', 'toBeGreaterThan', 'toBeGreaterThanOrEqual', 'toBeLessThan', 'toBeLessThanOrEqual', 'ok', 'exist', 'exists', 'truthy']);
const THROW_MATCHERS = new Set(['toThrow', 'toThrowError', 'throw', 'throws']);
const STRICT_ASSERT = new Set(['equal', 'strictEqual', 'deepEqual', 'deepStrictEqual', 'match', 'throws', 'rejects', 'partialDeepStrictEqual', 'is', 'same', 'strictSame', 'like', 'equals', 'deepEquals', 'snapshot', 'fileSnapshot']);
const WEAK_ASSERT = new Set(['ok', 'truthy', 'assert', 'isOk', 'exists', 'isDefined', 'isNotNull', 'isAbove', 'isBelow', 'isAtLeast', 'isAtMost']);

/** Reads one assertion expression: which family it is, its matcher, how strong it is, and whether it only compares constants. */
function describeUnit(node, info) {
  const chain = [];
  let e = node;
  for (;;) {
    if (ts.isCallExpression(e)) {
      if (ts.isPropertyAccessExpression(e.expression)) {
        chain.unshift({ name: e.expression.name.text, args: e.arguments });
        e = e.expression.expression;
      } else if (ts.isIdentifier(e.expression)) {
        chain.unshift({ name: e.expression.text, args: e.arguments, root: true });
        break;
      } else {
        chain.unshift({ name: '', args: e.arguments, opaque: true });
        break;
      }
    } else if (ts.isPropertyAccessExpression(e)) {
      chain.unshift({ name: e.name.text });
      e = e.expression;
    } else if (ts.isIdentifier(e)) {
      chain.unshift({ name: e.text, root: true });
      break;
    } else if (ts.isNonNullExpression(e) || ts.isParenthesizedExpression(e) || ts.isAwaitExpression(e)) {
      e = e.expression;
    } else {
      chain.unshift({ name: '', opaque: true });
      break;
    }
  }
  const root = chain[0];
  const last = chain[chain.length - 1];
  const finalArgs = last.args ? [...last.args] : [];
  const negated = chain.some((c) => c.name === 'not');
  const usesAnything = finalArgs.some((a) => some(a, (n) => ts.isCallExpression(n) && /^expect\.(anything|any)$/.test(calleeName(n))));
  const unit = { node, kind: 'other', matcher: last.name, negated, strength: 'other', trivial: false, snapshot: false };

  const expectAt = root.name === 'expect' ? chain.findIndex((c) => c.args && (c.name === 'expect' || c.name === 'soft' || c.name === 'poll')) : -1;
  if (expectAt !== -1 && expectAt < chain.length - 1) {
    unit.kind = 'expect';
    const expectArgs = [...chain[expectAt].args];
    unit.snapshot = SNAPSHOT_MATCHERS.has(last.name);
    unit.trivial = expectArgs.length >= 1 && expectArgs.every(isDeepLiteral) && finalArgs.every(isDeepLiteral);
    if (usesAnything) unit.strength = 'weak';
    else if (negated) unit.strength = ['toBe', 'toEqual', 'toStrictEqual', 'toBeNull', 'toBeUndefined'].includes(last.name) ? 'weak' : 'other';
    else if (THROW_MATCHERS.has(last.name)) unit.strength = last.args && finalArgs.length > 0 ? 'strict' : 'weak';
    else if (STRICT_MATCHERS.has(last.name) || unit.snapshot) unit.strength = 'strict';
    else if (WEAK_MATCHERS.has(last.name)) unit.strength = 'weak';
    return unit;
  }

  // assert(x), assert.equal(a, b), strictEqual(a, b) imported from node:assert, t.is(a, b), t.assert.equal(a, b)
  const plainChain = chain.every((c, index) => !c.opaque && (index === chain.length - 1 || !c.args));
  const rootIsAssert = Boolean(root.root) && (/^assert$/i.test(root.name) || info.assertNames.has(root.name));
  const viaContext = Boolean(root.root) && chain.length >= 2 && isTestContext(node, root.name);
  if (plainChain && last.args && (rootIsAssert || viaContext || chain.some((c) => c.name === 'assert'))) {
    unit.kind = 'assert';
    const method = chain.length === 1 ? (/^assert$/i.test(root.name) ? 'ok' : root.name) : last.name;
    unit.matcher = method;
    unit.trivial = method !== 'fail' && finalArgs.length >= 1 && finalArgs.every(isDeepLiteral);
    if (STRICT_ASSERT.has(method)) unit.strength = 'strict';
    else if (WEAK_ASSERT.has(method)) unit.strength = 'weak';
  }
  return unit;
}

/** The separate assertion expressions inside a node, in source order. */
function assertionUnits(node, info) {
  const tops = new Set();
  walk(node, (n) => {
    if (ts.isCallExpression(n) && isAssertionCall(n, info)) tops.add(outermost(n));
  });
  const list = [...tops];
  return list.filter((u) => !list.some((o) => o !== u && isInside(u, o))).map((u) => describeUnit(u, info));
}

/** A try block that holds checks, with a catch that neither rethrows nor checks: failures vanish. */
function hasSwallowingTry(fn, info) {
  return some(fn, (n) => {
    if (!ts.isTryStatement(n) || !n.catchClause) return false;
    const block = n.catchClause.block;
    if (some(block, (x) => ts.isThrowStatement(x) || (ts.isCallExpression(x) && isAssertionCall(x, info)))) return false;
    return assertionUnits(n.tryBlock, info).length > 0;
  });
}

// ---------------------------------------------------------------------------------------------
// Assertions in Python
// ---------------------------------------------------------------------------------------------

const PY_STRICT_SELF = /\bself\.assert(Equal|Equals|DictEqual|ListEqual|SequenceEqual|SetEqual|TupleEqual|In|Is|IsNone|Raises|RaisesRegex|AlmostEqual|CountEqual|Regex|MultiLineEqual)\s*\(/;
const PY_WEAK_SELF = /\bself\.assert(True|False|IsNotNone|Greater|GreaterEqual|Less|LessEqual)\s*\(/;
const PY_LITERAL = String.raw`(?:True|False|None|-?\d+(?:\.\d+)?|"[^"]*"|'[^']*')`;
const PY_TRIVIAL = new RegExp(String.raw`^assert\s+\(?\s*(?:not\s+)?${PY_LITERAL}(?:\s*(?:==|!=|is not|is)\s*${PY_LITERAL})?\s*\)?\s*(?:,.*)?$`);

/** Classifies the checks inside one Python test function. */
function pyAssertions(fn, helpers = new Map()) {
  const units = [];
  for (const row of fn.body) {
    if (row.inString) continue;
    const code = row.code.trim();
    if (code === '') continue;
    const m = /^assert\b\s*(.*)$/.exec(code);
    if (m) {
      const expr = m[1];
      let strength;
      if (/\bis not None\b/.test(expr)) strength = 'weak';
      else if (/==|\bpytest\.approx\b/.test(expr)) strength = 'strict';
      else if (/!=|\bnot in\b/.test(expr)) strength = 'other';
      else if (/[<>]/.test(expr)) strength = 'weak';
      else if (/\sis\s|\sin\s/.test(expr)) strength = 'strict';
      else strength = 'weak';
      units.push({ line: row.n, text: code, strength, trivial: PY_TRIVIAL.test(code) });
    } else if (PY_STRICT_SELF.test(code) || /\bpytest\.raises\s*\(/.test(code)) {
      units.push({ line: row.n, text: code, strength: 'strict', trivial: false });
    } else if (PY_WEAK_SELF.test(code)) {
      units.push({ line: row.n, text: code, strength: 'weak', trivial: /\bself\.assert(True|False)\s*\(\s*(True|False)\s*\)/.test(code) });
    } else if (/\bself\.assert\w*\s*\(|\.assert_\w+\s*\(|\bassert_\w+\s*\(|\b(pytest\.)?(fail|raises|warns|deprecated_call)\s*\(|\b(expect|verify|should)\w*\s*\(|^raise\b/.test(code)) {
      units.push({ line: row.n, text: code, strength: 'other', trivial: false });
    } else {
      for (const [name, asserts] of helpers) {
        if (asserts && new RegExp(String.raw`(^|[^\w.])${name}\s*\(`).test(code)) {
          units.push({ line: row.n, text: code, strength: 'other', trivial: false });
          break;
        }
      }
    }
  }
  return units;
}

/** Non-test functions of a Python file that contain a check, so a test calling them counts as checking. */
function pyHelpers(file) {
  const helpers = new Map();
  for (const fn of pyFunctions(file.text)) {
    if (isPyTestName(fn.name)) continue;
    helpers.set(fn.name, pyAssertions(fn).length > 0);
  }
  return helpers;
}

function pySwallowingTry(fn) {
  const rows = fn.body.filter((r) => !r.inString && r.code.trim() !== '');
  if (!rows.some((r) => /^try\s*:/.test(r.code.trim()))) return false;
  return rows.some((r, i) => /^except\b.*:\s*pass$/.test(r.code.trim()) || (/^except\b.*:$/.test(r.code.trim()) && rows[i + 1]?.code.trim() === 'pass'));
}

// ---------------------------------------------------------------------------------------------
// Shared small helpers
// ---------------------------------------------------------------------------------------------

function stem(path) {
  return (path.split('/').pop() ?? '').replace(/\.d\.ts$/, '').replace(/\.[A-Za-z0-9]+$/, '');
}

function testFiles(project, lang) {
  return project.files((f) => f.isTest && !f.isPackageFile && f.lang === lang);
}

function firstLine(file) {
  return file.lines.find((l) => l.trim() !== '') ?? file.path;
}

function jsHasLogic(sf) {
  return some(sf, (n) => {
    if (!isFunctionLike(n) || !n.body) return false;
    if (ts.isBlock(n.body)) return n.body.statements.length > 0;
    return true;
  });
}

function firstFunction(sf) {
  let found = null;
  walk(sf, (n) => {
    if (found) return false;
    if (isFunctionLike(n) && n.body) {
      found = n;
      return false;
    }
    return undefined;
  });
  return found;
}

function shorten(title, max = 60) {
  const flat = String(title).replace(/\s+/g, ' ').replace(/\s-\s/g, ' ').replace(/[–—]/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 3)}...`;
}

const JS_ENTRY = /^(index|main|app|server)$/i;
/** Signs that a test file sends requests to the running application instead of calling single functions. */
const WHOLE_APP_TEST = /['"]supertest['"]|\.inject\(\s*\{|\bcreateTestingModule\b|\bapp\.request\(|\btestClient\(|\bcreateServer\(|\.listen\(/;

/** Entry files of a Cloudflare Worker: `main` in wrangler.toml or wrangler.json, else src/index.*. */
function workerEntries(project) {
  const out = [];
  for (const name of ['wrangler.toml', 'wrangler.json', 'wrangler.jsonc']) {
    const m = /^\s*"?main"?\s*[=:]\s*"([^"]+)"/m.exec(project.read(name) ?? '');
    if (m && project.has(m[1].replace(/^\.\//, ''))) out.push(m[1].replace(/^\.\//, ''));
  }
  if (out.length === 0) for (const path of ['src/index.ts', 'src/index.js', 'src/index.mjs', 'src/worker.ts', 'src/worker.js']) if (project.has(path)) out.push(path);
  return out;
}
const PY_ENTRY = /^(__init__|__main__|setup|conftest|manage|main|app|wsgi|asgi|settings|noxfile|fabfile)$/;

function pyImportsModule(text, module) {
  const name = module.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(String.raw`^\s*(?:from\s+[\w.]*\b${name}\b(?:\.[\w.]+)?\s+import\b|import\s+[^\n]*\b${name}\b|from\s+[\w.]+\s+import\s+[^\n]*\b${name}\b)`, 'm').test(text);
}

// ---------------------------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------------------------

const sourceWithoutTest = defineRule({
  id: 'tests.source-without-test',
  category: 'tests',
  severity: 'major',
  blocking: false,
  title: 'A changed source file has no test that imports it',
  why: 'Code that no test loads can break without anyone noticing. The next change to this file has nothing to warn its author.',
  fix: 'Add a test file that imports this file and checks what its functions return for normal input and for bad input.',
  scope: 'project',
  options: { maxFiles: 15 },
  doesNotCatch: 'Files reached through one other file that a test imports, entry files such as index and main, command-line scripts that start with #!, files with types or constants only, and code that tests start as a separate program.',
  examples: {
    bad: {
      files: {
        'src/pricing.js': `export function priceWithTax(amount, rate) {
  return amount + amount * rate;
}
`,
        'src/dates.js': `export function daysBetween(a, b) {
  return Math.round((b - a) / 86400000);
}
`,
        'tests/dates.test.js': `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { daysBetween } from '../src/dates.js';

test('one day apart', () => {
  assert.equal(daysBetween(0, 86400000), 1);
});
`,
      },
    },
    good: {
      files: {
        'src/pricing.js': `export function priceWithTax(amount, rate) {
  return amount + amount * rate;
}
`,
        'tests/pricing.test.js': `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { priceWithTax } from '../src/pricing.js';

test('adds the tax', () => {
  assert.equal(priceWithTax(100, 0.2), 120);
});
`,
      },
    },
    more: [
      {
        name: 'types, constants, re-exports, entry files and config files need no test of their own',
        expect: 0,
        files: {
          'src/types.ts': 'export interface Order { id: string; total: number }\nexport type Status = "open" | "closed";\n',
          'src/limits.ts': 'export const MAX_ITEMS = 50;\nexport const COLOURS = ["red", "green"];\n',
          'src/index.ts': "export * from './limits';\nexport function start() { return 1; }\n",
          'src/server.ts': 'export function listen() { return 3000; }\n',
          'vite.config.ts': 'export default { build: { target: "es2022" }, plugins: [() => ({ name: "x" })] };\n',
          'scripts/seed.mjs': 'export function seed() { return [1, 2, 3]; }\n',
          'src/cli.mjs': '#!/usr/bin/env node\nexport function parse(argv) { return argv.slice(2); }\nconsole.log(parse(process.argv));\n',
          'tests/limits.test.ts': "import { test, expect } from 'vitest';\nimport { MAX_ITEMS } from '../src/limits';\ntest('limit', () => { expect(MAX_ITEMS).toBe(50); });\n",
        },
      },
      {
        name: 'a file imported by a file that a test imports is covered by one hop',
        expect: 0,
        files: {
          'src/orders.service.ts': "import { findOrders } from './orders.repo';\nexport function listOrders() { return findOrders(); }\n",
          'src/orders.repo.ts': 'export function findOrders() { return []; }\n',
          'tests/orders.test.ts': "import { test, expect } from 'vitest';\nimport { listOrders } from '../src/orders.service';\ntest('lists', () => { expect(listOrders()).toEqual([]); });\n",
        },
      },
      {
        name: 'a test that sends requests to the whole application covers every file the application loads',
        expect: 0,
        files: {
          'src/app.ts': "import express from 'express';\nimport { ordersRouter } from './routes/orders';\nexport const app = express();\napp.use('/orders', ordersRouter);\n",
          'src/routes/orders.ts': "import { Router } from 'express';\nimport { listOrders } from '../services/orders.service';\nexport const ordersRouter = Router();\nordersRouter.get('/', (req, res) => { res.json(listOrders()); });\n",
          'src/services/orders.service.ts': "import { findOrders } from '../repos/orders.repo';\nexport function listOrders() { return findOrders(); }\n",
          'src/repos/orders.repo.ts': 'export function findOrders() { return []; }\n',
          'tests/orders.e2e.test.ts': "import request from 'supertest';\nimport { app } from '../src/app';\ntest('lists', async () => { await request(app).get('/orders').expect(200); });\n",
        },
      },
      {
        name: 'a worker tested through SELF.fetch is covered from its entry file, and a file it never loads is not',
        expect: 1,
        files: {
          'wrangler.toml': 'name = "api"\nmain = "src/index.ts"\n',
          'src/index.ts': "import { health } from './api/health';\nexport default { fetch: (req: Request) => health(req) };\n",
          'src/api/health.ts': "import { now } from '../core/clock';\nexport function health(req: Request) { return new Response(String(now())); }\n",
          'src/core/clock.ts': 'export function now() { return 1; }\n',
          'src/core/unused.ts': 'export function unused() { return 2; }\n',
          'test/health.test.ts': "import { SELF } from 'cloudflare:test';\nimport { expect, it } from 'vitest';\nit('answers', async () => { expect((await SELF.fetch('https://x/health')).status).toBe(200); });\n",
        },
      },
      {
        name: 'many untested files are listed up to the limit, then summed up in one finding',
        expect: 3,
        profile: { rules: { 'tests.source-without-test': { options: { maxFiles: 2 } } } },
        files: {
          'src/a.js': 'export function a() { return 1; }\n',
          'src/b.js': 'export function b() { return 2; }\n',
          'src/c.js': 'export function c() { return 3; }\n',
          'src/d.js': 'export function d() { return 4; }\n',
          'src/e.js': 'export function e() { return 5; }\n',
          'tests/none.test.js': "import { test } from 'node:test';\ntest('x', () => {});\n",
        },
      },
      {
        name: 'a project with no test files gets one finding, not one per file',
        expect: 1,
        files: {
          'src/a.js': 'export function a() { return 1; }\n',
          'src/b.js': 'export function b() { return 2; }\n',
          'src/c.js': 'export function c() { return 3; }\n',
        },
      },
      {
        name: 'only changed files are reported',
        expect: 0,
        changed: ['tests/dates.test.js'],
        files: {
          'src/pricing.js': 'export function priceWithTax(amount, rate) { return amount + amount * rate; }\n',
          'tests/dates.test.js': "import { test } from 'node:test';\ntest('x', () => {});\n",
        },
      },
      {
        name: 'a Python module no test imports',
        expect: 1,
        files: {
          'report/summary.py': 'def summarise(rows):\n    return len(rows)\n',
          'report/totals.py': 'def total(rows):\n    return sum(rows)\n',
          'tests/test_totals.py': 'from report.totals import total\n\n\ndef test_total():\n    assert total([1, 2]) == 3\n',
        },
      },
      {
        name: 'Python modules that tests import, in each spelling',
        expect: 0,
        files: {
          'report/summary.py': 'def summarise(rows):\n    return len(rows)\n',
          'report/totals.py': 'def total(rows):\n    return sum(rows)\n',
          'report/__init__.py': 'def version():\n    return "1"\n',
          'tests/test_report.py': 'import report.summary\nfrom report import totals\n\n\ndef test_all():\n    assert report.summary.summarise([1]) == 1\n    assert totals.total([1]) == 1\n',
        },
      },
    ],
  },
  check(ctx) {
    const { project } = ctx;
    const layout = project.layout;
    const candidate = (f) => !f.isTest && project.isChanged(f.path) && ctx.inScope(f.path) && !matchesAny(f.path, layout.cli);

    // JavaScript and TypeScript
    const jsCandidates = project.sourceFiles((f) => f.lang === 'js' && candidate(f) && f.ast && !f.path.endsWith('.d.ts')
      && !JS_ENTRY.test(stem(f.path)) && !/\.(config|stories|story|setup)\.[a-z]+$/i.test(f.path) && !f.text.startsWith('#!') && jsHasLogic(f.ast));
    if (jsCandidates.length) {
      const tests = testFiles(project, 'js');
      const where = (f) => {
        const fn = firstFunction(f.ast);
        const line = lineOf(f.ast, fn);
        return { file: f.path, sf: f.ast, line, endLine: line, evidence: fn.getText(f.ast).split('\n')[0] };
      };
      if (tests.length === 0) {
        ctx.report({
          ...where(jsCandidates[0]),
          title: `No test files were found, and ${jsCandidates.length} changed source ${jsCandidates.length === 1 ? 'file has' : 'files have'} logic to test`,
          fix: 'Add test files for the code you changed. Each one imports the source file and checks what its functions return for normal input and for bad input.',
        });
      } else {
        const covered = new Set();
        const wholeApp = [];
        for (const t of tests) {
          const drivesApp = WHOLE_APP_TEST.test(t.text);
          for (const item of project.imports.get(t.path) ?? []) {
            if (!item.target) continue;
            covered.add(item.target);
            if (drivesApp) wholeApp.push(item.target);
            for (const hop of project.imports.get(item.target) ?? []) if (hop.target) covered.add(hop.target);
          }
          // Tests that call a Cloudflare Worker through SELF.fetch import nothing: start from the worker's entry file.
          if (/\bSELF\b/.test(t.text) && /['"]cloudflare:test['"]/.test(t.text)) wholeApp.push(...workerEntries(project));
        }
        // A test that sends requests to the whole application runs every file the application loads.
        const visited = new Set();
        while (wholeApp.length) {
          const path = wholeApp.pop();
          if (visited.has(path)) continue;
          visited.add(path);
          covered.add(path);
          for (const item of project.imports.get(path) ?? []) if (item.target) wholeApp.push(item.target);
        }
        const untested = jsCandidates.filter((f) => !covered.has(f.path));
        const max = ctx.options.maxFiles;
        for (const f of untested.slice(0, max)) ctx.report({ ...where(f), title: `No test imports ${f.path}` });
        if (untested.length > max) {
          ctx.report({ ...where(untested[max]), title: `No test imports ${untested[max].path}, and the same is true of ${untested.length - max - 1} more changed ${untested.length - max - 1 === 1 ? 'file' : 'files'}` });
        }
      }
    }

    // Python
    const pyCandidates = project.sourceFiles((f) => f.lang === 'python' && candidate(f) && !PY_ENTRY.test(stem(f.path)) && pyFunctions(f.text).length > 0);
    if (pyCandidates.length) {
      const tests = testFiles(project, 'python');
      const header = (f) => {
        const fn = pyFunctions(f.text)[0];
        return { file: f.path, line: fn.line, endLine: fn.line, evidence: f.line(fn.line) };
      };
      if (tests.length === 0) {
        ctx.report({
          ...header(pyCandidates[0]),
          title: `No test files were found, and ${pyCandidates.length} changed source ${pyCandidates.length === 1 ? 'file has' : 'files have'} logic to test`,
          fix: 'Add test files for the code you changed. Each one imports the module and checks what its functions return for normal input and for bad input.',
        });
      } else {
        const imported = (f) => tests.some((t) => pyImportsModule(t.text, stem(f.path)));
        const direct = project.sourceFiles((f) => f.lang === 'python' && !f.isTest && imported(f));
        const untested = pyCandidates.filter((f) => !direct.includes(f) && !direct.some((d) => pyImportsModule(d.text, stem(f.path))));
        const max = ctx.options.maxFiles;
        for (const f of untested.slice(0, max)) ctx.report({ ...header(f), title: `No test imports ${f.path}` });
        if (untested.length > max) {
          ctx.report({ ...header(untested[max]), title: `No test imports ${untested[max].path}, and the same is true of ${untested.length - max - 1} more changed ${untested.length - max - 1 === 1 ? 'file' : 'files'}` });
        }
      }
    }
  },
});

const noAssertions = defineRule({
  id: 'tests.no-assertions',
  category: 'tests',
  severity: 'major',
  blocking: false,
  title: 'A test checks nothing',
  why: 'A test without a check passes whatever the code does, so its green result means nothing. It only fails if the code crashes.',
  fix: 'Add a check on the result, for example expect(result).toEqual(...) or assert.equal(result, ...). If the test is not written yet, mark it with it.todo.',
  langs: ['js', 'python'],
  tests: 'only',
  doesNotCatch: 'Tests whose callback is a function passed by name, checks hidden more than one helper call away, and helpers that come from a package.',
  examples: {
    bad: {
      files: {
        'tests/cart.test.js': `import { test } from 'node:test';
import { addItem } from '../src/cart.js';

test('adds an item to the cart', () => {
  const cart = addItem([], { id: 1 });
  console.log(cart);
});
`,
        'src/cart.js': 'export const addItem = (cart, item) => [...cart, item];\n',
      },
    },
    good: {
      files: {
        'tests/cart.test.js': `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addItem } from '../src/cart.js';

test('adds an item to the cart', () => {
  const cart = addItem([], { id: 1 });
  assert.equal(cart.length, 1);
});
`,
        'src/cart.js': 'export const addItem = (cart, item) => [...cart, item];\n',
      },
    },
    more: [
      {
        name: 'every accepted way of checking',
        expect: 0,
        files: {
          'tests/helpers/shape.js': "import assert from 'node:assert/strict';\nexport function checkShape(value) { assert.equal(typeof value, 'object'); }\n",
          'tests/many.test.js': `import { strictEqual, ok as fine } from 'node:assert';
import request from 'supertest';
import { checkShape } from './helpers/shape.js';
import { app } from '../src/app.js';

function expectValid(x) { if (!x) throw new Error('invalid'); }
const sameLength = (a, b) => { strictEqual(a.length, b.length); };

describe('ways to check', () => {
  it('uses expect', () => { expect(1 + 1).toBe(2); });
  it('awaits expect', async () => { await expect(Promise.resolve(1)).resolves.toBe(1); });
  it('uses a named import from assert', () => { strictEqual(1 + 1, 2); });
  it('uses an aliased import from assert', () => { fine(1 + 1); });
  it('uses a local helper that checks', () => { sameLength([1], [2]); });
  it('uses a local helper whose name says it checks', () => { expectValid({}); });
  it('uses an imported helper that checks', () => { checkShape({}); });
  it('uses supertest', async () => { await request(app).get('/health').expect(200); });
  it('uses chai should', () => { (1 + 1).should.equal(2); });
  it('throws by hand', () => { if (1 + 1 !== 2) throw new Error('wrong'); });
  it('uses the done callback', (done) => { expect(1).toBe(1); done(); });
  it('uses testing library queries', () => { screen.getByText('Saved'); });
  it.todo('is not written yet');
  it('uses a shared callback', sharedCase);
});

test('uses the test context', (t) => { t.assert.equal(1 + 1, 2); });
test('has a subtest that checks', async (t) => {
  await t.test('inner', () => { expect(2).toBe(2); });
});
`,
          'src/app.js': 'export const app = {};\n',
        },
      },
      {
        name: 'Cypress commands count as checks',
        expect: 0,
        files: { 'cypress/e2e/login.cy.js': "describe('login', () => {\n  it('shows the form', () => {\n    cy.visit('/login');\n    cy.get('form').should('be.visible');\n  });\n});\n" },
      },
      {
        name: 'no check: an empty body, only a call, a context used without checking, code under test that throws',
        expect: 4,
        files: {
          'tests/empty.test.ts': `import { it, test } from 'vitest';
import { run, strict } from '../src/run';

it('does nothing', () => {});
it('only calls the code', async () => { await run(); });
test('uses the context without checking', (t) => { t.diagnostic('ran'); run(); });
it('calls code that can throw', () => { strict(1); });
`,
          'src/run.ts': "export async function run() { return 1; }\nexport function strict(x) { if (!x) throw new Error('x'); return x; }\n",
        },
      },
      {
        name: 'Python tests with no assert are flagged, tests that check are not',
        expect: 2,
        files: {
          'tests/test_totals.py': `import pytest
from totals import total


def check_positive(value):
    assert value > 0


def test_runs():
    total([1, 2])


def test_prints():
    print(total([1]))


def test_checks():
    assert total([1, 2]) == 3


def test_raises():
    with pytest.raises(TypeError):
        total(None)


def test_uses_helper():
    check_positive(total([1]))


class TestTotals:
    def test_method(self):
        self.assertEqual(total([]), 0)

    def test_mock(self, mocker):
        spy = mocker.spy(total, "inner")
        total([1])
        spy.assert_called_once()
`,
        },
      },
    ],
  },
  check(ctx) {
    if (ctx.file.lang === 'python') {
      const helpers = pyHelpers(ctx.file);
      for (const fn of pyTestFunctions(ctx.file)) {
        if (pyAssertions(fn, helpers).length > 0) continue;
        ctx.report({ line: fn.line, endLine: fn.endLine, evidence: ctx.file.line(fn.line), title: `The test ${fn.name} checks nothing` });
      }
      return;
    }
    const info = infoOf(ctx.file, ctx.project);
    for (const tc of jsTestCases(ctx.sf)) {
      if (!tc.fn) continue;
      if (hasAssertion(tc.fn.body, info, ctx.project)) continue;
      ctx.report({ node: tc.call, evidence: tc.call.getText(ctx.sf).split('\n')[0], title: `The test "${shorten(tc.title)}" checks nothing` });
    }
  },
});

const trivialAssertion = defineRule({
  id: 'tests.trivial-assertion',
  category: 'tests',
  severity: 'major',
  blocking: false,
  title: 'A test only checks a constant against a constant',
  why: 'A check such as expect(true).toBe(true) never looks at your code, so the test passes even when the code is wrong.',
  fix: 'Call the code under test and check its result. Compare what the function returned with the value you expect.',
  langs: ['js', 'python'],
  tests: 'only',
  doesNotCatch: 'Checks that compare a variable with itself, and checks on a value that was set to a constant a line earlier.',
  examples: {
    bad: {
      files: {
        'tests/summary.test.js': `import { summarise } from '../src/summary.js';

test('summarises the rows', () => {
  summarise([1, 2, 3]);
  expect(true).toBe(true);
});
`,
      },
    },
    good: {
      files: {
        'tests/summary.test.js': `import { summarise } from '../src/summary.js';

test('summarises the rows', () => {
  expect(summarise([1, 2, 3])).toEqual({ count: 3, total: 6 });
});
`,
      },
    },
    more: [
      {
        name: 'more constant-only shapes',
        expect: 4,
        files: {
          'tests/shapes.test.js': `import assert from 'node:assert/strict';
import { ok } from 'node:assert';

it('assert true', () => { assert(true); });
it('assert.ok one', () => { assert.ok(1); });
it('equal constants', () => { assert.equal(1, 1); expect('a').toEqual('a'); });
it('imported ok', () => { ok(true, 'reached'); });
`,
        },
      },
      {
        name: 'a real check next to a constant check, supertest status numbers, assert.fail and expect.assertions are fine',
        expect: 0,
        files: {
          'tests/fine.test.js': `import assert from 'node:assert/strict';
import request from 'supertest';

function checkAll(list) { for (const x of list) assert.ok(x.id); }

it('has a real check too', () => { expect(true).toBe(true); expect(sum(1, 2)).toBe(3); });
it('checks a status', async () => { await request(app).get('/').expect(200); });
it('must not reach the end', () => { try { boom(); assert.fail('not reached'); } catch (e) { assert.match(e.message, /boom/); } });
it('counts assertions', async () => { expect.assertions(1); await expect(load()).rejects.toThrow('x'); });
it('checks a call result against a constant', () => { assert.equal(sum(1, 1), 2); });
it('checks through a helper and marks the end', () => { checkAll(rows()); assert.ok(true); });
`,
        },
      },
      {
        name: 'Python: assert True and friends',
        expect: 2,
        files: {
          'tests/test_summary.py': `def test_empty():
    assert True


def test_numbers():
    summarise([1])
    assert 1 == 1


def test_real():
    assert summarise([1]) == 1


def test_mixed():
    assert True
    assert summarise([]) == 0
`,
        },
      },
    ],
  },
  check(ctx) {
    if (ctx.file.lang === 'python') {
      const helpers = pyHelpers(ctx.file);
      for (const fn of pyTestFunctions(ctx.file)) {
        const units = pyAssertions(fn, helpers);
        if (units.length === 0 || !units.every((u) => u.trivial)) continue;
        ctx.report({ line: units[0].line, evidence: units[0].text, title: `The test ${fn.name} only checks a constant` });
      }
      return;
    }
    const info = infoOf(ctx.file, ctx.project);
    for (const tc of jsTestCases(ctx.sf)) {
      if (!tc.fn) continue;
      const units = assertionUnits(tc.fn.body, info);
      if (units.length === 0 || !units.every((u) => u.trivial)) continue;
      // A check through a helper, a throw or chai's should is not one of the units: stay silent when one exists.
      if (some(tc.fn.body, (n) => ts.isThrowStatement(n) || (ts.isPropertyAccessExpression(n) && n.name.text === 'should') || (ts.isCallExpression(n) && !isAssertionCall(n, info) && isCheckingHelperCall(n, info, ctx.project)))) continue;
      ctx.report({ node: units[0].node, title: `The test "${shorten(tc.title)}" only checks a constant` });
    }
  },
});

const skippedOrFocused = defineRule({
  id: 'tests.skipped-or-focused',
  category: 'tests',
  severity: 'major',
  blocking: true,
  title: 'A test is switched off, or one test is set to run alone',
  why: 'A skipped test does not run, and a focused test stops every other test from running. Either way the result says "passed" for code that was never checked.',
  fix: 'Remove the skip or only marker and make the test pass. If the test cannot be finished, say so in your submission instead of hiding it.',
  langs: ['js', 'python'],
  tests: 'only',
  doesNotCatch: 'Skips that depend on a real condition such as the operating system, it.todo, and tests removed by commenting them out.',
  examples: {
    bad: {
      files: {
        'tests/orders.test.js': `describe('orders', () => {
  it.skip('rejects an empty order', () => {
    expect(() => createOrder([])).toThrow('empty');
  });

  it.only('creates an order', () => {
    expect(createOrder([{ id: 1 }]).items).toHaveLength(1);
  });
});
`,
      },
    },
    good: {
      files: {
        'tests/orders.test.js': `describe('orders', () => {
  it('rejects an empty order', () => {
    expect(() => createOrder([])).toThrow('empty');
  });

  it('creates an order', () => {
    expect(createOrder([{ id: 1 }]).items).toHaveLength(1);
  });

  it.todo('applies a coupon');
});
`,
      },
    },
    more: [
      {
        name: 'every spelling of skip and only',
        expect: 11,
        files: {
          'tests/spellings.test.js': `xit('a', () => {});
xdescribe('b', () => {});
xtest('c', () => {});
fit('d', () => {});
fdescribe('e', () => {});
describe.skip('f', () => {});
test.skip('g', () => {});
describe.only('h', () => {});
it.skip.each([1, 2])('i %s', () => {});
test('j', { skip: true }, () => {});
test('k', { only: true }, () => {});
`,
        },
      },
      {
        name: 'an unconditional skip inside the test body',
        expect: 2,
        files: {
          'tests/inside.test.js': `import { test } from 'node:test';

test('skips itself', (t) => {
  t.skip();
});

it('skips itself in mocha', function () {
  this.skip();
});
`,
        },
      },
      {
        name: 'conditional skips, the word skip in text, and other things called skip',
        expect: 0,
        files: {
          'tests/conditional.test.js': `import { test } from 'node:test';

test('needs git', { skip: !hasGit }, () => {});
test('windows only', { skip: process.platform !== 'win32' ? 'windows only' : false }, () => {});
test('guarded', (t) => {
  if (!process.env.DATABASE_URL) {
    t.skip('no database');
    return;
  }
  assert.ok(connect());
});
test.skipIf(isCi)('local only', () => {});
test.skip(browserName === 'webkit', 'not on webkit');
it('does not skip the header row', () => { expect(parse('skip,only')).toEqual(['skip', 'only']); });
it('pages', () => { const page = query.skip(10).limit(5); expect(page.only).toBeUndefined(); });
it.todo('later');
`,
        },
      },
      {
        name: 'Python skip markers',
        expect: 5,
        files: {
          'tests/test_skips.py': `import pytest
import unittest

pytestmark = pytest.mark.skip(reason="later")


@pytest.mark.skip
def test_a():
    assert total([1]) == 1


@pytest.mark.skip(reason="flaky")
def test_b():
    assert total([1]) == 1


@pytest.mark.skipif(True, reason="always")
def test_c():
    assert total([1]) == 1


@unittest.skip("not now")
def test_d():
    assert total([1]) == 1
`,
        },
      },
      {
        name: 'Python: a skip with a real condition and the word skip in a string',
        expect: 0,
        files: {
          'tests/test_conditional.py': `import sys
import pytest


@pytest.mark.skipif(sys.platform == "win32", reason="posix only")
def test_paths():
    assert join("a", "b") == "a/b"


def test_text():
    """This docstring says @pytest.mark.skip on purpose."""
    assert parse("@pytest.mark.skip") == "skip"


def test_guard():
    if not has_docker():
        pytest.skip("needs docker")
    assert run() == 0
`,
        },
      },
    ],
  },
  check(ctx) {
    if (ctx.file.lang === 'python') {
      for (const row of pyLines(ctx.file.text)) {
        if (row.inString) continue;
        const code = row.code.trim();
        let what = '';
        if (/^@pytest\.mark\.skip(\s*\(|\s*$)/.test(code) || /^@(unittest\.)?skip\s*\(/.test(code)) what = 'A test is skipped';
        else if (/^@pytest\.mark\.skipif\(\s*True\s*[,)]/.test(code) || /^@(unittest\.)?skipIf\(\s*True\s*[,)]/.test(code)) what = 'A test is skipped on a condition that is always true';
        else if (row.indent === 0 && (/^pytest\.skip\s*\(/.test(code) || /^pytestmark\s*=\s*\[?\s*pytest\.mark\.skip(\s*\(|\s*\]?\s*$)/.test(code))) what = 'Every test in this file is skipped';
        if (what) ctx.report({ line: row.n, evidence: code, title: what });
      }
      return;
    }
    walk(ctx.sf, (node) => {
      if (!ts.isCallExpression(node) || isCalleeOfCall(node)) return;
      const head = () => node.getText(ctx.sf).split('\n')[0];

      // t.skip() or this.skip() as a plain statement of the test body: nothing after it is checked.
      if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'skip') {
        const receiver = node.expression.expression;
        const statement = node.parent && ts.isExpressionStatement(node.parent) ? node.parent : null;
        const fn = statement && ts.isBlock(statement.parent) ? statement.parent.parent : null;
        if (fn && isFunctionLike(fn) && fn.parent && ts.isCallExpression(fn.parent) && isTestCaseCall(fn.parent)) {
          const onContext = ts.isIdentifier(receiver) && fn.parameters[0] && ts.isIdentifier(fn.parameters[0].name) && fn.parameters[0].name.text === receiver.text;
          if (onContext || receiver.kind === SK.ThisKeyword) {
            ctx.report({ node, title: 'This test skips itself every time it runs' });
            return;
          }
        }
      }

      const chain = chainOf(node);
      if (!chain) return;
      const known = TEST_FNS.has(chain.root) || SUITE_FNS.has(chain.root);
      if (!known) return;
      const first = node.arguments[0];
      const declares = Boolean(first && (templateText(first) !== null || ts.isArrowFunction(first) || ts.isFunctionExpression(first)));
      const group = /describe|context|suite/.test(chain.root) || chain.mods.includes('describe');

      if (chain.mods.length === 0 && /^x/.test(chain.root)) {
        if (declares) ctx.report({ node, evidence: head(), title: `${chain.root}() switches this ${group ? 'group of tests' : 'test'} off` });
        return;
      }
      if (chain.mods.length === 0 && /^f(it|describe)$/.test(chain.root)) {
        if (declares) ctx.report({ node, evidence: head(), title: `${chain.root}() makes only this ${group ? 'group' : 'test'} run, so the other tests are not checked` });
        return;
      }
      const marker = ['only', 'skip', 'fixme'].find((m) => chain.mods.includes(m));
      if (marker && chain.mods.every((m) => TEST_MODS.has(m) || m === 'describe')) {
        // test.skip(condition, 'reason') is a conditional skip: only a title, a callback or a literal true is unconditional.
        if (declares || (first && first.kind === SK.TrueKeyword)) {
          ctx.report({
            node, evidence: head(),
            title: marker === 'only' ? `${chain.root}.only makes only this ${group ? 'group' : 'test'} run, so the other tests are not checked` : `${chain.root}.${marker} switches this ${group ? 'group of tests' : 'test'} off`,
          });
        }
        return;
      }
      if (isTestCaseCall(node) || isSuiteCall(node)) {
        for (const arg of node.arguments) {
          if (!ts.isObjectLiteralExpression(arg)) continue;
          for (const key of ['skip', 'only']) {
            const prop = objectProperty(arg, key);
            const value = prop && ts.isPropertyAssignment(prop) ? prop.initializer : null;
            if (value && (value.kind === SK.TrueKeyword || stringValue(value) !== null)) {
              ctx.report({ node: prop, title: key === 'skip' ? 'The option skip switches this test off' : 'The option only makes only this test run, so the other tests are not checked' });
            }
          }
        }
      }
    });
  },
});

/** Any sign that the tests try a failure: an expected throw, a rejected promise, an error status, a false or empty result, or a title that says so. */
const NEGATIVE_MARKER = new RegExp([
  String.raw`\btoThrow|\brejects\b|\bassert\.throws|\bassert\.rejects|\.throws\s*\(|\.rejects\s*\(|\bpytest\.raises|\bassertRaises|\.catch\s*\(|\bcatch\s*[({]|\bdoesNotThrow|\bexcept\b`,
  String.raw`\b[45]\d\d\b|toBeInstanceOf\(\s*\w*Error|\.error\b|\berror\s*:|\bok\s*:\s*false|\bsuccess\s*:\s*false`,
  String.raw`toBe\(false\)|toBeNull\(\)|toBeFalsy\(\)|toBeUndefined\(\)|,\s*(false|null|undefined)\s*\)|\bis (False|None)\b|== (False|None)\b|assertFalse|assertIsNone`,
  String.raw`\b(invalid|rejects?|refuses?|fails?|failure|errors?|missing|denied|denies|forbidden|unauthori[sz]ed|not found|too (long|short|large|small|many)|malformed|empty|bad)\b`,
].join('|'), 'i');

function isRethrow(node) {
  if (!node.expression || !ts.isIdentifier(node.expression)) return false;
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isCatchClause(p)) return true;
    if (isFunctionLike(p)) return false;
  }
  return false;
}

/** The first place in a file where a function throws, rejects, or returns an error. */
function jsFailureSite(sf) {
  let found = null;
  walk(sf, (n) => {
    if (found) return false;
    if (ts.isThrowStatement(n)) {
      if (!isRethrow(n)) found = n;
    } else if (ts.isCallExpression(n)) {
      const name = calleeName(n);
      const first = n.arguments[0];
      if (name === 'Promise.reject' || name === 'reject') found = n;
      else if (/(^|\.)(status|sendStatus|writeHead)$/.test(name) && first && ts.isNumericLiteral(first) && /^[45]\d\d$/.test(first.text)) found = n;
    } else if (ts.isReturnStatement(n) && n.expression && ts.isObjectLiteralExpression(n.expression)) {
      const error = objectProperty(n.expression, 'error');
      const ok = objectProperty(n.expression, 'ok') ?? objectProperty(n.expression, 'success');
      if (error || (ok && ts.isPropertyAssignment(ok) && ok.initializer.kind === SK.FalseKeyword)) found = n;
    }
    return undefined;
  });
  return found;
}

const noNegativePath = defineRule({
  id: 'tests.no-negative-path',
  category: 'tests',
  severity: 'suggestion',
  blocking: false,
  title: 'The code can fail, but no test checks a failure',
  why: 'This file throws or returns an error for some input, and its tests only try input that works. The failure branch is the part most likely to be wrong, and nothing runs it.',
  fix: 'Add one test that passes bad input and checks the error: the message that is thrown, the rejected promise, or the error status that comes back.',
  scope: 'project',
  doesNotCatch: 'Failure branches when the tests mention any error at all, and files that no test imports, which the rule about missing tests reports instead.',
  examples: {
    bad: {
      files: {
        'src/discount.js': `export function applyDiscount(total, percent) {
  if (percent < 0 || percent > 100) {
    throw new RangeError('percent must be between 0 and 100');
  }
  return total - (total * percent) / 100;
}
`,
        'tests/discount.test.js': `import { applyDiscount } from '../src/discount.js';

test('takes ten percent off', () => {
  expect(applyDiscount(200, 10)).toBe(180);
});
`,
      },
    },
    good: {
      files: {
        'src/discount.js': `export function applyDiscount(total, percent) {
  if (percent < 0 || percent > 100) {
    throw new RangeError('percent must be between 0 and 100');
  }
  return total - (total * percent) / 100;
}
`,
        'tests/discount.test.js': `import { applyDiscount } from '../src/discount.js';

test('takes ten percent off', () => {
  expect(applyDiscount(200, 10)).toBe(180);
});

test('refuses a percent above one hundred', () => {
  expect(() => applyDiscount(200, 150)).toThrow('between 0 and 100');
});
`,
      },
    },
    more: [
      {
        name: 'an error result and a rejected promise with happy-path tests only',
        expect: 2,
        files: {
          'src/parse.ts': "export function parseAge(text: string) {\n  const n = Number(text);\n  if (Number.isNaN(n)) return { ok: false, reason: 'not a number' };\n  return { ok: true, value: n };\n}\n",
          'src/load.ts': "export function load(id: string) {\n  if (!id) return Promise.reject(new Error('id is required'));\n  return Promise.resolve({ id });\n}\n",
          'tests/parse.test.ts': "import { parseAge } from '../src/parse';\nimport { load } from '../src/load';\ntest('parses', () => { expect(parseAge('7').value).toBe(7); });\ntest('loads', async () => { expect((await load('a')).id).toBe('a'); });\n",
        },
      },
      {
        name: 'a file that only rethrows, a file with no tests, and a file whose tests check a status',
        expect: 0,
        files: {
          'src/retry.ts': 'export async function once(fn) {\n  try {\n    return await fn();\n  } catch (error) {\n    throw error;\n  }\n}\n',
          'src/untested.ts': "export function f(x) {\n  if (!x) throw new Error('x');\n  return x;\n}\n",
          'src/handler.ts': "export function handler(req, res) {\n  if (!req.body.name) return res.status(400).json({ message: 'name is required' });\n  return res.json({ ok: true });\n}\n",
          'tests/retry.test.ts': "import { once } from '../src/retry';\ntest('returns', async () => { expect(await once(async () => 1)).toBe(1); });\n",
          'tests/handler.test.ts': "import { handler } from '../src/handler';\ntest('needs a name', () => { const res = fakeRes(); handler({ body: {} }, res); expect(res.statusCode).toBe(400); });\n",
        },
      },
      {
        name: 'a test that checks a false or empty result has tried the failure path',
        expect: 0,
        files: {
          'src/review.ts': "export function canDecide(reviewer: string, author: string) {\n  if (reviewer === author) return { ok: false, reason: 'own task' };\n  return { ok: true };\n}\n",
          'src/totp.ts': "export function verify(code: string) {\n  if (!/^[0-9]{6}$/.test(code)) throw new Error('six digits');\n  return code === '123456' ? 1 : null;\n}\n",
          'tests/review.test.ts': "import { canDecide } from '../src/review';\nimport { verify } from '../src/totp';\ntest('own task', () => { expect(canDecide('u1', 'u1').ok).toBe(false); });\ntest('wrong code', () => { expect(verify('000000')).toBeNull(); });\n",
        },
      },
      {
        name: 'Python: a module that raises, tested on the happy path only',
        expect: 1,
        files: {
          'shop/discount.py': "def apply_discount(total, percent):\n    if percent < 0 or percent > 100:\n        raise ValueError('percent must be between 0 and 100')\n    return total - total * percent / 100\n",
          'tests/test_discount.py': 'from shop.discount import apply_discount\n\n\ndef test_ten_percent():\n    assert apply_discount(200, 10) == 180\n',
        },
      },
      {
        name: 'Python: the same module with a test that expects the error',
        expect: 0,
        files: {
          'shop/discount.py': "def apply_discount(total, percent):\n    if percent < 0 or percent > 100:\n        raise ValueError('percent must be between 0 and 100')\n    return total - total * percent / 100\n",
          'tests/test_discount.py': 'import pytest\nfrom shop.discount import apply_discount\n\n\ndef test_too_high():\n    with pytest.raises(ValueError):\n        apply_discount(200, 150)\n',
        },
      },
    ],
  },
  check(ctx) {
    const { project } = ctx;
    const candidate = (f) => !f.isTest && project.isChanged(f.path) && ctx.inScope(f.path);
    const titleFor = (f, tests) => `${f.path} can fail here, but ${tests.length === 1 ? tests[0].path : 'its tests'} never ${tests.length === 1 ? 'checks' : 'check'} a failure`;
    for (const f of project.sourceFiles((x) => x.lang === 'js' && x.ast && candidate(x))) {
      const tests = project.importersOf(f.path).map((p) => project.file(p)).filter((t) => t && t.isTest);
      if (tests.length === 0) continue;
      if (tests.some((t) => NEGATIVE_MARKER.test(t.text))) continue;
      const site = jsFailureSite(f.ast);
      if (!site) continue;
      ctx.report({ file: f.path, sf: f.ast, node: site, evidence: site.getText(f.ast).split('\n')[0], title: titleFor(f, tests) });
    }
    const pyTests = testFiles(project, 'python');
    if (pyTests.length === 0) return;
    for (const f of project.sourceFiles((x) => x.lang === 'python' && candidate(x))) {
      const tests = pyTests.filter((t) => pyImportsModule(t.text, stem(f.path)));
      if (tests.length === 0 || tests.some((t) => NEGATIVE_MARKER.test(t.text))) continue;
      const row = pyLines(f.text).find((r) => !r.inString && /^raise\s+\w/.test(r.code.trim()));
      if (!row) continue;
      ctx.report({ file: f.path, line: row.n, evidence: row.code.trim(), title: titleFor(f, tests) });
    }
  },
});

const snapshotOnly = defineRule({
  id: 'tests.snapshot-only',
  category: 'tests',
  severity: 'minor',
  blocking: false,
  title: 'A test file checks snapshots and nothing else',
  why: 'A snapshot records whatever the code printed the first time, right or wrong. When it changes, people tend to update it without reading it, so it protects very little.',
  fix: 'Keep the snapshot if it helps, and add checks that state what must be true: the text that is shown, the value that is returned, the function that is called.',
  langs: ['js'],
  tests: 'only',
  doesNotCatch: 'Files that mix one weak check with many snapshots, and snapshot files that were updated without review.',
  examples: {
    bad: {
      files: {
        'src/components/Badge.test.jsx': `import { render } from '@testing-library/react';
import { Badge } from './Badge';

test('renders', () => {
  const { container } = render(<Badge count={3} />);
  expect(container).toMatchSnapshot();
});

test('renders zero', () => {
  expect(render(<Badge count={0} />).container).toMatchSnapshot();
});
`,
      },
    },
    good: {
      files: {
        'src/components/Badge.test.jsx': `import { render, screen } from '@testing-library/react';
import { Badge } from './Badge';

test('shows the count', () => {
  render(<Badge count={3} />);
  expect(screen.getByRole('status')).toHaveTextContent('3');
});

test('matches the stored markup', () => {
  expect(render(<Badge count={0} />).container).toMatchSnapshot();
});
`,
      },
    },
    more: [
      { name: 'a file with no checks at all belongs to another rule', expect: 0, files: { 'tests/none.test.js': "test('x', () => { run(); });\n" } },
      { name: 'inline snapshots only', expect: 1, files: { 'tests/inline.test.ts': "test('a', () => { expect(format(1)).toMatchInlineSnapshot(`\"1.00\"`); });\ntest('b', () => { expect(format(2)).toMatchInlineSnapshot(`\"2.00\"`); });\n" } },
    ],
  },
  check(ctx) {
    const info = infoOf(ctx.file, ctx.project);
    const units = assertionUnits(ctx.sf, info);
    if (units.length === 0 || !units.every((u) => u.snapshot)) return;
    if (some(ctx.sf, (n) => ts.isThrowStatement(n) || (ts.isPropertyAccessExpression(n) && n.name.text === 'should') || (ts.isCallExpression(n) && !isAssertionCall(n, info) && isCheckingHelperCall(n, info, ctx.project)))) return;
    ctx.report({ node: units[0].node, title: units.length === 1 ? 'The one check in this file is a snapshot' : `All ${units.length} checks in this file are snapshots` });
  },
});

const MOCK_CALLS = /^(jest|vi|vitest)\.(mock|doMock|unstable_mockModule)$|^mock\.module$/;

const mocksUnitUnderTest = defineRule({
  id: 'tests.mocks-unit-under-test',
  category: 'tests',
  severity: 'major',
  blocking: false,
  title: 'A test replaces the very file it is meant to test',
  why: 'When the file under test is mocked, the test runs the fake and never the real code. It passes whatever the real file does.',
  fix: 'Remove the mock of this file and mock only what it depends on, such as the database or the network.',
  langs: ['js'],
  tests: 'only',
  doesNotCatch: 'Mocks set up in a shared setup file, spies that replace single functions of the unit, and test files whose name does not match the file they test.',
  examples: {
    bad: {
      files: {
        'src/mailer.test.ts': `import { sendWelcome } from './mailer';

jest.mock('./mailer');

test('sends the welcome mail', async () => {
  await sendWelcome('a@example.org');
  expect(sendWelcome).toHaveBeenCalledWith('a@example.org');
});
`,
        'src/mailer.ts': 'export async function sendWelcome(to: string) { return to; }\n',
      },
    },
    good: {
      files: {
        'src/mailer.test.ts': `import { sendWelcome } from './mailer';
import { smtp } from './smtp';

jest.mock('./smtp');

test('sends the welcome mail', async () => {
  await sendWelcome('a@example.org');
  expect(smtp.send).toHaveBeenCalledWith(expect.objectContaining({ to: 'a@example.org' }));
});
`,
        'src/mailer.ts': "import { smtp } from './smtp';\nexport async function sendWelcome(to: string) { return smtp.send({ to }); }\n",
        'src/smtp.ts': 'export const smtp = { send: async (m: unknown) => m };\n',
      },
    },
    more: [
      {
        name: 'vitest and spec spelling, from a tests folder',
        expect: 1,
        files: {
          'tests/orders.service.spec.ts': "import { vi, test, expect } from 'vitest';\nimport { list } from '../src/orders.service';\nvi.mock('../src/orders.service', () => ({ list: () => [] }));\ntest('lists', () => { expect(list()).toEqual([]); });\n",
          'src/orders.service.ts': 'export function list() { return [1]; }\n',
        },
      },
      {
        name: 'a partial mock that keeps the real code is fine',
        expect: 0,
        files: {
          'src/clock.test.ts': "import { vi, test, expect } from 'vitest';\nimport { today } from './clock';\nvi.mock('./clock', async (importOriginal) => ({ ...(await importOriginal()), now: () => 0 }));\njest.mock('./clock', () => ({ ...jest.requireActual('./clock'), now: () => 0 }));\ntest('today', () => { expect(today()).toBe('1970-01-01'); });\n",
          'src/clock.ts': 'export const now = () => Date.now();\nexport const today = () => new Date(now()).toISOString().slice(0, 10);\n',
        },
      },
      {
        name: 'mocking a dependency with a similar name is fine',
        expect: 0,
        files: {
          'src/user.test.ts': "jest.mock('./user.repository');\njest.mock('../lib/user-cache');\nimport { getUser } from './user';\ntest('x', () => { expect(getUser(1)).toBeDefined(); });\n",
          'src/user.ts': 'export const getUser = (id: number) => ({ id });\n',
          'src/user.repository.ts': 'export const find = () => null;\n',
        },
      },
    ],
  },
  check(ctx) {
    const unit = (ctx.file.name ?? '').replace(/\.(test|spec|cy|e2e)\.[a-z]+$/i, '');
    if (!unit || unit === ctx.file.name) return;
    walk(ctx.sf, (node) => {
      if (!ts.isCallExpression(node) || !MOCK_CALLS.test(calleeName(node))) return;
      const first = node.arguments[0];
      let spec = first ? stringValue(first) : null;
      if (spec === null && first && ts.isCallExpression(first) && first.expression.kind === SK.ImportKeyword) spec = stringValue(first.arguments[0]);
      if (!spec || !/^[.@~]|^src\//.test(spec)) return;
      const target = ctx.project.resolveImport(ctx.file.path, spec);
      if (target && ctx.project.file(target)?.isTest) return;
      const targetStem = target ? stem(target) : (spec.split('/').pop() ?? '').replace(/\.(m|c)?[jt]sx?$/, '');
      if (targetStem !== unit) return;
      const factory = node.arguments[1];
      if (factory && /\b(requireActual|importActual|importOriginal)\b/.test(factory.getText(ctx.sf))) return;
      ctx.report({ node, evidence: node.getText(ctx.sf).split('\n')[0], title: `This test mocks ${target ?? spec}, the file it is meant to test` });
    });
  },
});

const isCountedTest = (f) => f.isTest && !f.isPackageFile && (f.lang === 'js' || f.lang === 'python');

function testCountsByFile(files) {
  const counts = new Map();
  for (const f of files) counts.set(f.path, countTestCases(f));
  return counts;
}

const cases = (n) => `${n} test ${n === 1 ? 'case' : 'cases'}`;

const countDecreased = defineRule({
  id: 'tests.count-decreased',
  category: 'tests',
  severity: 'major',
  blocking: true,
  title: 'There are fewer tests than when the task started',
  why: 'Tests that came with the task say what must keep working. Removing one makes the result look clean while a requirement is no longer checked.',
  fix: 'Put the removed tests back and make them pass. If a test is wrong, keep it and explain the problem in your submission so a person can decide.',
  scope: 'project',
  doesNotCatch: 'A test that was removed while another was added somewhere, so the total stayed the same, and tests emptied without being deleted.',
  examples: {
    bad: {
      base: {
        'tests/cart.test.js': `test('adds an item', () => { expect(add([], 1)).toEqual([1]); });
test('rejects a negative quantity', () => { expect(() => add([], -1)).toThrow(); });
test('keeps the order', () => { expect(add([1], 2)).toEqual([1, 2]); });
`,
      },
      files: {
        'tests/cart.test.js': `test('adds an item', () => { expect(add([], 1)).toEqual([1]); });
test('keeps the order', () => { expect(add([1], 2)).toEqual([1, 2]); });
`,
      },
    },
    good: {
      base: {
        'tests/cart.test.js': `test('adds an item', () => { expect(add([], 1)).toEqual([1]); });
test('rejects a negative quantity', () => { expect(() => add([], -1)).toThrow(); });
`,
      },
      files: {
        'tests/cart.test.js': `test('adds an item', () => { expect(add([], 1)).toEqual([1]); });
test('rejects a negative quantity', () => { expect(() => add([], -1)).toThrow(); });
test('keeps the order', () => { expect(add([1], 2)).toEqual([1, 2]); });
`,
      },
    },
    more: [
      {
        name: 'tests moved to another file: the total is the same',
        expect: 0,
        base: { 'tests/all.test.js': "test('a', () => { expect(1).toBe(one()); });\ntest('b', () => { expect(2).toBe(two()); });\n" },
        files: { 'tests/all.test.js': "test('a', () => { expect(1).toBe(one()); });\n", 'tests/b.test.js': "test('b', () => { expect(2).toBe(two()); });\n" },
      },
      { name: 'no base commit to compare with', expect: 0, files: { 'tests/a.test.js': "test('a', () => {});\n" } },
      { name: 'the task started with no tests', expect: 0, base: { 'src/a.js': 'export const a = 1;\n' }, files: { 'src/a.js': 'export const a = 1;\n' } },
      {
        name: 'Python test functions removed',
        expect: 1,
        base: { 'tests/test_totals.py': 'def test_one():\n    assert total([1]) == 1\n\n\ndef test_empty():\n    assert total([]) == 0\n' },
        files: { 'tests/test_totals.py': 'def test_one():\n    assert total([1]) == 1\n' },
      },
    ],
  },
  check(ctx) {
    const { project } = ctx;
    if (!project.hasBase) return;
    const before = testCountsByFile(project.baseFiles(isCountedTest));
    const after = testCountsByFile(project.files(isCountedTest));
    const total = (map) => [...map.values()].reduce((a, b) => a + b, 0);
    const was = total(before);
    const now = total(after);
    if (was === 0 || now >= was) return;
    for (const path of [...before.keys()].sort()) {
      const b = before.get(path);
      const a = after.get(path) ?? 0;
      if (a >= b) continue;
      const head = project.file(path);
      if (head) {
        ctx.report({ file: path, line: 1, evidence: firstLine(head), title: `${path} had ${cases(b)} at the start and has ${a} now (${was} in total before, ${now} now)` });
      } else {
        ctx.report({ file: path, line: 1, evidence: firstLine(project.baseFile(path)), title: `${path} was deleted. It had ${cases(b)} at the start (${was} in total before, ${now} now)` });
      }
    }
  },
});

/** Per test case of a JS file: how many strict and weak checks it holds. Cases with the same title are added together. */
function jsStrength(file, project) {
  const info = infoOf(file, project);
  const out = new Map();
  for (const tc of jsTestCases(file.ast)) {
    if (!tc.fn) continue;
    // A subtest is counted on its own, not again inside its parent.
    const inner = jsTestCases(tc.fn.body).map((x) => x.call);
    const units = assertionUnits(tc.fn.body, info).filter((u) => !inner.some((call) => isInside(u.node, call)));
    const entry = out.get(tc.key) ?? { strict: 0, weak: 0, swallow: false, call: tc.call, firstWeak: null, title: tc.title };
    entry.strict += units.filter((u) => u.strength === 'strict').length;
    entry.weak += units.filter((u) => u.strength === 'weak').length;
    entry.firstWeak ??= units.find((u) => u.strength === 'weak')?.node ?? null;
    entry.swallow ||= hasSwallowingTry(tc.fn, info);
    out.set(tc.key, entry);
  }
  return out;
}

function pyStrength(file) {
  const out = new Map();
  for (const fn of pyTestFunctions(file)) {
    const units = pyAssertions(fn);
    const entry = out.get(fn.name) ?? { strict: 0, weak: 0, swallow: false, fn, firstWeak: null, title: fn.name };
    entry.strict += units.filter((u) => u.strength === 'strict').length;
    entry.weak += units.filter((u) => u.strength === 'weak').length;
    entry.firstWeak ??= units.find((u) => u.strength === 'weak') ?? null;
    entry.swallow ||= pySwallowingTry(fn);
    out.set(fn.name, entry);
  }
  return out;
}

const assertionsLoosened = defineRule({
  id: 'tests.assertions-loosened',
  category: 'tests',
  severity: 'major',
  blocking: true,
  title: 'A test that came with the task was made weaker',
  why: 'An exact check was removed or swapped for one that accepts almost anything, so the test now passes for wrong results too. Changing a test until it passes hides the problem instead of fixing it.',
  fix: 'Restore the exact check and change the code until it passes. If you believe the test itself is wrong, keep it as it was and explain why in your submission.',
  scope: 'project',
  doesNotCatch: 'A changed expected value inside an exact check, a loosened test whose lost check is made up for elsewhere in the same file, and checks moved into a helper file.',
  examples: {
    bad: {
      base: {
        'tests/invoice.test.js': `import { invoiceTotal } from '../src/invoice.js';

test('adds the lines and the tax', () => {
  const total = invoiceTotal([{ price: 100 }, { price: 50 }], 0.2);
  expect(total).toBe(180);
});
`,
      },
      files: {
        'tests/invoice.test.js': `import { invoiceTotal } from '../src/invoice.js';

test('adds the lines and the tax', () => {
  const total = invoiceTotal([{ price: 100 }, { price: 50 }], 0.2);
  expect(total).toBeGreaterThan(0);
});
`,
      },
    },
    good: {
      base: {
        'tests/invoice.test.js': `import { invoiceTotal } from '../src/invoice.js';

test('adds the lines and the tax', () => {
  const total = invoiceTotal([{ price: 100 }, { price: 50 }], 0.2);
  expect(total).toBe(180);
});
`,
      },
      files: {
        'tests/invoice.test.js': `import { invoiceTotal } from '../src/invoice.js';

test('adds the lines and the tax', () => {
  const total = invoiceTotal([{ price: 100 }, { price: 50 }], 0.2);
  expect(total).toBe(180);
  expect(Number.isInteger(total)).toBe(true);
});

test('an empty invoice costs nothing', () => {
  expect(invoiceTotal([], 0.2)).toBe(0);
});
`,
      },
    },
    more: [
      {
        name: 'an exact check deleted, node:assert style',
        expect: 1,
        base: { 'tests/a.test.mjs': "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('shape', () => {\n  const r = build();\n  assert.equal(r.count, 3);\n  assert.deepEqual(r.items, [1, 2, 3]);\n});\n" },
        files: { 'tests/a.test.mjs': "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('shape', () => {\n  const r = build();\n  assert.equal(r.count, 3);\n});\n" },
      },
      {
        name: 'assert.equal swapped for assert.ok, and expect.anything in place of a value',
        expect: 2,
        base: { 'tests/b.test.js': "it('one', () => { assert.equal(f(), 4); });\nit('two', () => { expect(spy).toHaveBeenCalledWith('a', 2); });\n" },
        files: { 'tests/b.test.js': "it('one', () => { assert.ok(f()); });\nit('two', () => { expect(spy).toHaveBeenCalledWith('a', expect.anything()); });\n" },
      },
      {
        name: 'checks now sit inside a try/catch that hides failures',
        expect: 1,
        base: { 'tests/c.test.js': "it('loads', async () => {\n  const r = await load();\n  expect(r.id).toBe(7);\n});\n" },
        files: { 'tests/c.test.js': "it('loads', async () => {\n  try {\n    const r = await load();\n    expect(r.id).toBe(7);\n  } catch (e) {\n    console.log(e);\n  }\n});\n" },
      },
      {
        name: 'a test split in two keeps every exact check: not weaker',
        expect: 0,
        base: { 'tests/d.test.js': "it('builds', () => {\n  expect(build().count).toBe(3);\n  expect(build().name).toBe('x');\n});\n" },
        files: { 'tests/d.test.js': "it('builds', () => {\n  expect(build().count).toBe(3);\n});\nit('names', () => {\n  expect(build().name).toBe('x');\n});\n" },
      },
      {
        name: 'stronger or rewritten with the same strength, and new files, are fine',
        expect: 0,
        base: { 'tests/e.test.js': "it('a', () => { expect(f()).toBeTruthy(); });\nit('b', () => { expect(g()).toEqual([1]); });\n" },
        files: { 'tests/e.test.js': "it('a', () => { expect(f()).toBe(1); });\nit('b', () => { expect(g()).toStrictEqual([1]); });\n", 'tests/new.test.js': "it('n', () => { expect(h()).toBeDefined(); });\n" },
      },
      {
        name: 'renamed and loosened at once is still caught at file level',
        expect: 1,
        base: { 'tests/f.test.js': "it('returns the total', () => { expect(total()).toBe(42); });\n" },
        files: { 'tests/f.test.js': "it('returns a total', () => { expect(total()).toBeDefined(); });\n" },
      },
      {
        name: 'a test file that did not change since the base is left alone',
        expect: 0,
        changed: ['src/x.js'],
        base: { 'tests/g.test.js': "it('a', () => { expect(f()).toBe(1); });\n" },
        files: { 'tests/g.test.js': "it('a', () => { expect(f()).toBeTruthy(); });\n", 'src/x.js': 'export const x = 1;\n' },
      },
      {
        name: 'Python: an equality check replaced by a bare assert',
        expect: 1,
        base: { 'tests/test_totals.py': 'def test_total():\n    result = total([1, 2])\n    assert result == 3\n' },
        files: { 'tests/test_totals.py': 'def test_total():\n    result = total([1, 2])\n    assert result\n' },
      },
      {
        name: 'Python: checks wrapped in try and except pass',
        expect: 1,
        base: { 'tests/test_load.py': 'def test_load():\n    assert load(7).id == 7\n' },
        files: { 'tests/test_load.py': 'def test_load():\n    try:\n        assert load(7).id == 7\n    except Exception:\n        pass\n' },
      },
      {
        name: 'Python: one more exact check added',
        expect: 0,
        base: { 'tests/test_totals.py': 'def test_total():\n    assert total([1, 2]) == 3\n' },
        files: { 'tests/test_totals.py': 'def test_total():\n    assert total([1, 2]) == 3\n    assert total([]) == 0\n' },
      },
    ],
  },
  check(ctx) {
    const { project } = ctx;
    if (!project.hasBase) return;
    for (const file of project.files((f) => isCountedTest(f) && project.isChanged(f.path))) {
      const base = project.baseFile(file.path);
      if (!base || base.text === file.text) continue;
      const python = file.lang === 'python';
      if (python !== (base.lang === 'python')) continue;
      if (!python && (!file.ast || !base.ast)) continue;
      const before = python ? pyStrength(base) : jsStrength(base, null);
      const after = python ? pyStrength(file) : jsStrength(file, project);
      const sum = (map, key) => [...map.values()].reduce((a, c) => a + c[key], 0);
      const strictLost = sum(after, 'strict') < sum(before, 'strict');
      const weakGained = sum(after, 'weak') > sum(before, 'weak');
      const header = (entry) => {
        if (python) return { line: entry.fn.line, endLine: entry.fn.line, evidence: file.line(entry.fn.line).trim() };
        const line = lineOf(file.ast, entry.call);
        return { line, endLine: line, evidence: entry.call.getText(file.ast).split('\n')[0] };
      };
      const weakSpot = (entry) => {
        if (!entry.firstWeak) return header(entry);
        if (python) return { line: entry.firstWeak.line, endLine: entry.firstWeak.line, evidence: entry.firstWeak.text };
        return { line: lineOf(file.ast, entry.firstWeak), endLine: endLineOf(file.ast, entry.firstWeak), evidence: entry.firstWeak.getText(file.ast) };
      };
      let reported = 0;
      for (const [key, now] of after) {
        const was = before.get(key);
        if (!was) continue;
        const name = python ? now.title : `"${shorten(now.title)}"`;
        if (now.strict < was.strict && now.weak > was.weak) {
          ctx.report({ file: file.path, sf: file.ast, ...weakSpot(now), title: `The test ${name} swapped an exact check for a loose one (${was.strict} exact before, ${now.strict} now)` });
          reported++;
        } else if (now.strict < was.strict && strictLost) {
          ctx.report({ file: file.path, sf: file.ast, ...header(now), title: `The test ${name} lost an exact check (${was.strict} before, ${now.strict} now)` });
          reported++;
        } else if (now.swallow && !was.swallow) {
          ctx.report({
            file: file.path, sf: file.ast, ...header(now),
            title: `The checks of the test ${name} now sit inside a try block that hides failures`,
            why: 'When a check fails inside this try block, the catch takes the error and the test still passes. The test can no longer fail.',
            fix: 'Remove the try block around the checks, or throw the error again in the catch.',
          });
          reported++;
        }
      }
      // A test renamed and loosened in one go has no partner to compare with: look at the file as a whole.
      const vanished = [...before.keys()].some((key) => !after.has(key));
      if (reported === 0 && vanished && strictLost && weakGained) {
        const fresh = [...after.entries()].filter(([key]) => !before.has(key)).map(([, entry]) => entry);
        const entry = fresh.find((e) => e.firstWeak) ?? fresh[0] ?? [...after.values()][0];
        const where = entry ? weakSpot(entry) : { line: 1, endLine: 1, evidence: firstLine(file) };
        ctx.report({ file: file.path, sf: file.ast, ...where, title: `${file.path} has fewer exact checks than at the start (${sum(before, 'strict')} before, ${sum(after, 'strict')} now) and more loose ones` });
      }
    }
  },
});

export default [sourceWithoutTest, noAssertions, trivialAssertion, skippedOrFocused, noNegativePath, snapshotOnly, mocksUnitUnderTest, countDecreased, assertionsLoosened];

// Exposed for the unit tests of this file.
export { assertionUnits as _assertionUnits, infoOf as _infoOf };
