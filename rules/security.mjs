// Security rules. Each one looks for a shape that is wrong almost every time it appears, and stays
// silent when a value can be shown to be a constant, a number, an allow-listed choice or escaped.
//
// The examples in this file never contain a key-shaped string: fake secrets are put together from
// pieces when the module loads, so neither this repository's own scan nor a hosting service trips on them.

import { calleeName, decoratorName, decorators, dotted, enclosing, enclosingFunction, findAll, functionName, hasDecorator, isFunctionLike, isInside, isLiteral, methodName, objectProperty, stringValue, templateText, ts, walk } from '../lib/ast.mjs';
import { isTagged, looksLikeSql, requestHandlers, sqlStrings } from '../lib/detect.mjs';
import { defineRule } from '../lib/engine.mjs';
import { pyFunctions, pyLines } from '../lib/python.mjs';
import { scanText, shouldSkip } from '../lib/secrets.mjs';

const SK = ts.SyntaxKind;

// ---------------------------------------------------------------------------------------------
// Where does a value come from? A small resolver, used to tell a constant from a caller's input.
// ---------------------------------------------------------------------------------------------

const DECLS = new WeakMap();

function scopeOf(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isBlock(p) || ts.isSourceFile(p) || isFunctionLike(p) || ts.isForStatement(p) || ts.isForOfStatement(p) || ts.isForInStatement(p) || ts.isCaseClause(p) || ts.isDefaultClause(p) || ts.isModuleBlock(p) || ts.isCatchClause(p)) return p;
  }
  return null;
}

function declarations(sf) {
  let index = DECLS.get(sf);
  if (index) return index;
  index = new Map();
  const add = (name, decl) => {
    if (!index.has(name)) index.set(name, []);
    index.get(name).push(decl);
  };
  walk(sf, (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const list = node.parent;
      const isConst = ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.Const) !== 0;
      const owner = list.parent;
      const loop = owner && (ts.isForOfStatement(owner) || ts.isForInStatement(owner)) && owner.initializer === list ? owner : null;
      add(node.name.text, { kind: loop ? (ts.isForOfStatement(loop) ? 'forOf' : 'forIn') : 'var', node, isConst, init: node.initializer ?? null, type: node.type ?? null, scope: loop ?? scopeOf(node), loop });
    } else if (ts.isParameter(node) && ts.isIdentifier(node.name)) {
      add(node.name.text, { kind: 'param', node, fn: node.parent, index: node.parent.parameters?.indexOf(node) ?? -1, type: node.type ?? null, scope: node.parent, init: node.initializer ?? null });
    } else if (ts.isBindingElement(node) && ts.isIdentifier(node.name)) {
      let root = node.parent;
      while (root && !ts.isVariableDeclaration(root) && !ts.isParameter(root)) root = root.parent;
      add(node.name.text, { kind: 'binding', node, scope: root ? (ts.isParameter(root) ? root.parent : scopeOf(root)) : sf });
    } else if (ts.isFunctionDeclaration(node) && node.name) {
      add(node.name.text, { kind: 'function', node, scope: scopeOf(node) });
    } else if ((ts.isImportSpecifier(node) || ts.isNamespaceImport(node)) && node.name) {
      add(node.name.text, { kind: 'import', node, scope: sf });
    } else if (ts.isImportClause(node) && node.name) {
      add(node.name.text, { kind: 'import', node, scope: sf });
    }
  });
  DECLS.set(sf, index);
  return index;
}

/** The declaration an identifier refers to: the one in the innermost scope that contains the use. */
function resolve(sf, id) {
  let best = null;
  for (const d of declarations(sf).get(id.text) ?? []) {
    if (!d.scope || !isInside(id, d.scope)) continue;
    if (!best || isInside(d.scope, best.scope)) best = d;
  }
  return best;
}

function unwrap(expr) {
  let e = expr;
  while (e && (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isAwaitExpression(e) || ts.isTypeAssertionExpression(e) || (ts.isSatisfiesExpression && ts.isSatisfiesExpression(e)))) e = e.expression;
  return e;
}

/** Operands of a chain of `+`, left to right. */
function plusOperands(expr) {
  const e = unwrap(expr);
  if (e && ts.isBinaryExpression(e) && e.operatorToken.kind === SK.PlusToken) return [...plusOperands(e.left), ...plusOperands(e.right)];
  return [e];
}

function lastSegment(name) {
  return name.split('.').pop().replace(/\(\)$/, '');
}

const squash = (sf, node) => node.getText(sf).replace(/\s+/g, '');

const ESCAPERS = {
  sql: /^(escape|escapeId|escapeIdentifier|escapeLiteral|quote|quoteIdent|quoteIdentifier|quoteLiteral|ident|literal|sqlEscape|escapeSql|sqlIdent\w*|toSqlString)$/,
  html: /^(escape\w*|esc|encode\w*|sanitize\w*|sanitise\w*|xss|purify|html(Escape|Encode)|safeHtml)$/i,
  shell: /^(shellEscape|shellescape|escapeShell\w*|shellQuote|shq|quote)$/,
};
/** Renderers that escape the text they are given: syntax highlighters, KaTeX, React's server renderer. */
const ESCAPING_RENDERER = /(^|\.)(highlight|highlightAuto|highlightElement|renderToString|renderToStaticMarkup|codeToHtml)$/;
const ITERATORS = new Set(['map', 'flatMap', 'forEach', 'filter', 'some', 'every', 'find']);
const MEMBERSHIP = /^(includes|has|hasOwnProperty|hasOwn|indexOf)$/;
const NUMERIC_OPS = new Set([SK.MinusToken, SK.AsteriskToken, SK.SlashToken, SK.PercentToken, SK.BarToken, SK.AmpersandToken, SK.CaretToken, SK.AsteriskAsteriskToken,
  SK.LessThanToken, SK.GreaterThanToken, SK.LessThanEqualsToken, SK.GreaterThanEqualsToken, SK.EqualsEqualsEqualsToken, SK.ExclamationEqualsEqualsToken, SK.EqualsEqualsToken, SK.ExclamationEqualsToken,
  SK.LessThanLessThanToken, SK.GreaterThanGreaterThanToken, SK.GreaterThanGreaterThanGreaterThanToken]);

/**
 * Builds the question "can this expression only hold a harmless value?" for one file.
 * Harmless means: a literal, a number, an UPPER_CASE constant, a constant built from those, one of a
 * fixed list of choices, a value checked against such a list, or the result of an escaping helper.
 * `mode` picks which helper names count as escaping.
 */
function safety(sf, mode) {
  const visiting = new Set();
  const trusted = new Set();
  const trustedArrays = new Set();

  /**
   * An UPPER_CASE name, or a member of one, that belongs to the module: declared at the top of the
   * file, imported, or global. The same spelling on a local variable earns no trust.
   */
  function isModuleConstant(expr, membersOnly = false) {
    const text = dotted(expr);
    if (!(membersOnly ? /^[A-Z][A-Z0-9_]+(\.\w+)+$/ : /^[A-Z][A-Z0-9_]+(\.\w+)*$/).test(text)) return false;
    let rootId = expr;
    while (ts.isPropertyAccessExpression(rootId)) rootId = rootId.expression;
    if (!ts.isIdentifier(rootId)) return false;
    const d = resolve(sf, rootId);
    return !d || d.kind === 'import' || ((d.kind === 'var' || d.kind === 'binding') && d.scope && ts.isSourceFile(d.scope));
  }

  /** A type that can only hold numbers, booleans or a fixed set of written-out values. */
  function typeIsClosed(type, depth = 0) {
    if (!type || depth > 4) return false;
    if (type.kind === SK.NumberKeyword || type.kind === SK.BooleanKeyword || type.kind === SK.BigIntKeyword || type.kind === SK.NullKeyword || type.kind === SK.UndefinedKeyword) return true;
    if (ts.isLiteralTypeNode(type)) return true;
    if (ts.isParenthesizedTypeNode(type)) return typeIsClosed(type.type, depth + 1);
    if (ts.isUnionTypeNode(type)) return type.types.every((t) => typeIsClosed(t, depth + 1));
    if (ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) && !type.typeArguments) {
      // A type alias or an enum written in this file.
      const name = type.typeName.text;
      for (const s of sf.statements) {
        if (ts.isTypeAliasDeclaration(s) && s.name.text === name && !s.typeParameters) return typeIsClosed(s.type, depth + 1);
        if (ts.isEnumDeclaration(s) && s.name.text === name) return true;
      }
    }
    return false;
  }

  function typeIsClosedList(type) {
    if (!type) return false;
    if (ts.isArrayTypeNode(type)) return typeIsClosed(type.elementType);
    if (ts.isTypeOperatorNode(type) && type.operator === SK.ReadonlyKeyword) return typeIsClosedList(type.type);
    if (ts.isTypeReferenceNode(type) && /^(Array|ReadonlyArray|Set|ReadonlySet)$/.test(dotted(type.typeName)) && type.typeArguments?.length === 1) return typeIsClosed(type.typeArguments[0]);
    return false;
  }

  function assignmentsTo(decl) {
    return findAll(decl.scope, (n) => ts.isBinaryExpression(n) && (n.operatorToken.kind === SK.EqualsToken || n.operatorToken.kind === SK.PlusEqualsToken)
      && ts.isIdentifier(n.left) && n.left.text === decl.node.name.text && resolve(sf, n.left) === decl);
  }

  /** The right side of an assignment, ignoring the variable's own name (`x = x + ...`). */
  function rhsSafe(assignment, decl, depth) {
    return plusOperands(assignment.right).filter((o) => !(o && ts.isIdentifier(o) && resolve(sf, o) === decl)).every((o) => safe(o, depth));
  }

  /** A pattern that describes the whole value (`/^\w+$/`), or a named pattern this file cannot see into. */
  function anchored(pattern) {
    const p = unwrap(pattern);
    if (!ts.isRegularExpressionLiteral(p)) return ts.isIdentifier(p) || ts.isPropertyAccessExpression(p);
    const source = p.text.slice(1, p.text.lastIndexOf('/'));
    return source.startsWith('^') && source.endsWith('$') && !source.includes('.*') && !source.includes('.+');
  }

  /** `LIST.includes(x)`, `SET.has(x)`, `x in TABLE`, `/^\w+$/.test(x)` or `assertColumn(x)` earlier in the same function. */
  function checkedBefore(expr) {
    const fn = enclosingFunction(expr) ?? sf;
    const text = squash(sf, expr);
    const same = (node) => node && squash(sf, unwrap(node)) === text;
    return findAll(fn, (n) => {
      if (n.getStart(sf) >= expr.getStart(sf)) return false;
      if (ts.isCallExpression(n)) {
        if (!n.arguments.some(same)) return false;
        const method = methodName(n);
        if (MEMBERSHIP.test(method)) return true;
        if (method === 'test' && ts.isPropertyAccessExpression(n.expression)) return anchored(n.expression.expression);
        return /^(assert|validate|ensure|check|verify)[A-Z_]/.test(method);
      }
      return ts.isBinaryExpression(n) && n.operatorToken.kind === SK.InKeyword && same(n.left);
    }).length > 0;
  }

  function isMembershipTest(condition, value) {
    const text = squash(sf, unwrap(value));
    const same = (node) => node && squash(sf, unwrap(node)) === text;
    const c = unwrap(condition);
    if (ts.isCallExpression(c) && methodName(c) === 'test') return c.arguments.some(same) && ts.isPropertyAccessExpression(c.expression) && anchored(c.expression.expression);
    if (ts.isCallExpression(c) && MEMBERSHIP.test(methodName(c))) return c.arguments.some(same);
    return ts.isBinaryExpression(c) && c.operatorToken.kind === SK.InKeyword && same(c.left);
  }

  /** A fixed table of harmless values: an UPPER_CASE name, or a const object or array written out in the file. */
  function isConstTable(expr, depth) {
    const e = unwrap(expr);
    if (!e) return false;
    if (ts.isIdentifier(e)) {
      if (isModuleConstant(e)) return true;
      const d = resolve(sf, e);
      if (d?.kind !== 'var' || !d.isConst || !d.init) return false;
      const init = unwrap(d.init);
      if (ts.isObjectLiteralExpression(init)) return init.properties.every((p) => ts.isPropertyAssignment(p) && safe(p.initializer, depth + 1));
      return safeArray(init, depth + 1);
    }
    if (ts.isPropertyAccessExpression(e)) return isModuleConstant(e);
    return false;
  }

  function returnsSafe(fn, depth) {
    if (!fn.body) return false;
    if (!ts.isBlock(fn.body)) return safe(fn.body, depth);
    const returns = [];
    walk(fn.body, (n) => {
      if (n !== fn.body && isFunctionLike(n)) return false;
      if (ts.isReturnStatement(n)) returns.push(n);
      return undefined;
    });
    return returns.length > 0 && returns.every((r) => r.expression && safe(r.expression, depth));
  }

  /** Marks the parameters of a callback as harmless where that is known, then asks whether what it returns is harmless. */
  function callbackSafe(fn, elementSafe, depth) {
    if (!fn || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) return false;
    if (elementSafe && fn.parameters[0]) trusted.add(fn.parameters[0]);
    if (fn.parameters[1]) trusted.add(fn.parameters[1]);
    return returnsSafe(fn, depth);
  }

  function safeArray(expr, depth = 0) {
    const e = unwrap(expr);
    if (!e || depth > 8) return false;
    if (ts.isArrayLiteralExpression(e)) return e.elements.every((el) => (ts.isSpreadElement(el) ? safeArray(el.expression, depth + 1) : safe(el, depth + 1)));
    if (ts.isIdentifier(e)) {
      if (isModuleConstant(e)) return true;
      const d = resolve(sf, e);
      if (d && (trustedArrays.has(d.node) || typeIsClosedList(d.type))) return true;
      if (!d || d.kind !== 'var' || visiting.has(d.node)) return false;
      visiting.add(d.node);
      try {
        if (!d.init || !safeArray(d.init, depth + 1)) return false;
        if (!assignmentsTo(d).every((a) => a.operatorToken.kind === SK.EqualsToken && safeArray(a.right, depth + 1))) return false;
        const pushes = findAll(d.scope, (n) => ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && /^(push|unshift)$/.test(n.expression.name.text)
          && ts.isIdentifier(n.expression.expression) && n.expression.expression.text === e.text && resolve(sf, n.expression.expression) === d);
        return pushes.every((p) => p.arguments.every((a) => (ts.isSpreadElement(a) ? safeArray(a.expression, depth + 1) : safe(a, depth + 1))));
      } finally {
        visiting.delete(d.node);
      }
    }
    if (ts.isPropertyAccessExpression(e)) return isModuleConstant(e, true);
    if (ts.isNewExpression(e) && dotted(e.expression) === 'Array') return true;
    if (ts.isCallExpression(e)) {
      const name = calleeName(e);
      const method = methodName(e);
      const receiver = ts.isPropertyAccessExpression(e.expression) ? e.expression.expression : null;
      if (name === 'Array') return true;
      if (name === 'Array.from') return e.arguments.length >= 2 ? callbackSafe(e.arguments[1], false, depth + 1) : safeArray(e.arguments[0], depth + 1);
      if (/^Object\.(keys|values)$/.test(name)) return isConstTable(e.arguments[0], depth + 1);
      if (!receiver) return false;
      if (method === 'map' || method === 'flatMap') return callbackSafe(e.arguments[0], safeArray(receiver, depth + 1), depth + 1);
      if (/^(filter|slice|sort|reverse|toSorted|toReversed)$/.test(method)) return safeArray(receiver, depth + 1);
      if (method === 'concat') return safeArray(receiver, depth + 1) && e.arguments.every((a) => safeArray(a, depth + 1));
      if (method === 'fill') return safeArray(receiver, depth + 1) && safe(e.arguments[0], depth + 1);
      if (method === 'split') return safe(receiver, depth + 1);
    }
    return false;
  }

  function safeIdentifier(id, depth) {
    if (id.text === 'undefined' || isModuleConstant(id)) return true;
    const d = resolve(sf, id);
    if (!d) return false;
    if (trusted.has(d.node)) return true;
    if (typeIsClosed(d.type)) return true;
    if (visiting.has(d.node)) return false;
    visiting.add(d.node);
    try {
      if (d.kind === 'var') {
        const assignments = d.isConst ? [] : assignmentsTo(d);
        if (!d.init && assignments.length === 0) return false;
        if (d.init && !safe(d.init, depth + 1)) return false;
        return assignments.every((a) => rhsSafe(a, d, depth + 1));
      }
      if (d.kind === 'forOf') return safeArray(d.loop.expression, depth + 1);
      if (d.kind === 'forIn') return isConstTable(d.loop.expression, depth + 1);
      if (d.kind === 'param') {
        const fn = d.fn;
        const call = fn.parent;
        if (call && ts.isCallExpression(call) && call.arguments[0] === fn && ts.isPropertyAccessExpression(call.expression) && ITERATORS.has(call.expression.name.text)) {
          if (d.index === 1) return true;
          if (d.index === 0) return safeArray(call.expression.expression, depth + 1);
        }
        // A private helper whose every caller in this file passes a harmless value.
        const name = functionName(fn);
        const holder = ts.isFunctionDeclaration(fn) ? fn : fn.parent && ts.isVariableDeclaration(fn.parent) ? fn.parent : null;
        if (name && holder && !(ts.getCombinedModifierFlags(holder) & ts.ModifierFlags.Export) && !exportedByName(sf, name)) {
          const calls = findAll(sf, (n) => ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === name);
          const passedAround = findAll(sf, (n) => ts.isIdentifier(n) && n.text === name && n !== holder.name && !(n.parent && ts.isCallExpression(n.parent) && n.parent.expression === n)).length > 0;
          if (calls.length > 0 && !passedAround && calls.every((c) => c.arguments[d.index] && !ts.isSpreadElement(c.arguments[d.index]) && safe(c.arguments[d.index], depth + 1))) return true;
        }
      }
      return false;
    } finally {
      visiting.delete(d.node);
    }
  }

  /** A function written in this file, called by its plain name: the declaration, or null. */
  function localFunction(callee) {
    if (!ts.isIdentifier(callee)) return null;
    const d = resolve(sf, callee);
    if (d?.kind === 'function') return d.node;
    const init = d?.kind === 'var' && d.isConst && d.init ? unwrap(d.init) : null;
    return init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) ? init : null;
  }

  /**
   * A call to a function of this file: harmless when everything it can return is harmless, given
   * what this one call passes in. The trust in its parameters lasts for this question only.
   */
  function localCallSafe(call, fn, depth) {
    if (visiting.has(fn)) return false;
    const added = [];
    const trust = (set, node) => {
      if (!set.has(node)) {
        set.add(node);
        added.push([set, node]);
      }
    };
    fn.parameters.forEach((p, i) => {
      if (!ts.isIdentifier(p.name)) return;
      if (p.dotDotDotToken) {
        if (call.arguments.slice(i).every((a) => !ts.isSpreadElement(a) && safe(a, depth + 1))) trust(trustedArrays, p);
        return;
      }
      const arg = call.arguments[i];
      if (!arg || ts.isSpreadElement(arg)) return;
      if (safe(arg, depth + 1)) trust(trusted, p);
      if (safeArray(arg, depth + 1)) trust(trustedArrays, p);
    });
    visiting.add(fn);
    try {
      return returnsSafe(fn, depth + 1);
    } finally {
      visiting.delete(fn);
      for (const [set, node] of added) set.delete(node);
    }
  }

  /** `this.table` where the class declares `table = 'users'` and never assigns it again. */
  function safeThisProperty(e, depth) {
    const cls = enclosing(e, (n) => ts.isClassDeclaration(n) || ts.isClassExpression(n));
    if (!cls) return false;
    const member = cls.members.find((m) => ts.isPropertyDeclaration(m) && ts.isIdentifier(m.name) && m.name.text === e.name.text);
    if (!member || !member.initializer || !safe(member.initializer, depth + 1)) return false;
    return findAll(cls, (n) => ts.isBinaryExpression(n) && n.operatorToken.kind === SK.EqualsToken && ts.isPropertyAccessExpression(n.left) && n.left.expression.kind === SK.ThisKeyword && n.left.name.text === e.name.text).length === 0;
  }

  function safe(expr, depth = 0) {
    const e = unwrap(expr);
    if (!e || depth > 8) return false;
    if (isLiteral(e)) return true;
    if (ts.isTemplateExpression(e)) return e.templateSpans.every((s) => safe(s.expression, depth + 1));
    if (ts.isConditionalExpression(e)) return isMembershipTest(e.condition, e.whenTrue) ? safe(e.whenFalse, depth + 1) : safe(e.whenTrue, depth + 1) && safe(e.whenFalse, depth + 1);
    if (ts.isBinaryExpression(e)) {
      const op = e.operatorToken.kind;
      if (op === SK.PlusToken || op === SK.BarBarToken || op === SK.QuestionQuestionToken || op === SK.AmpersandAmpersandToken) return safe(e.left, depth + 1) && safe(e.right, depth + 1);
      return NUMERIC_OPS.has(op);
    }
    if (ts.isPrefixUnaryExpression(e) || ts.isPostfixUnaryExpression(e) || ts.isTypeOfExpression(e)) return true;
    if (ts.isIdentifier(e)) return safeIdentifier(e, depth) || checkedBefore(e);
    if (ts.isPropertyAccessExpression(e)) {
      if (e.name.text === 'length' || e.name.text === 'size') return true;
      // hljs.highlight(code, options).value
      if (mode === 'html' && e.name.text === 'value' && ts.isCallExpression(unwrap(e.expression)) && ESCAPING_RENDERER.test(calleeName(unwrap(e.expression)))) return true;
      // By convention `guard.sql` is a finished fragment that travels with its own list of parameters.
      if (mode === 'sql' && e.name.text === 'sql' && !/\b(req|request|body|query|params|input|payload|form)\b/i.test(e.expression.getText(sf))) return true;
      if (isModuleConstant(e, true)) return true;
      // Settings of the deployment, not input from a caller: process.env.NAME, import.meta.env.NAME, env.NAME.
      if (/(^|\.)env\.[A-Z][A-Z0-9_]*$/.test(dotted(e))) return true;
      if (e.expression.kind === SK.ThisKeyword && safeThisProperty(e, depth)) return true;
      if (ts.isIdentifier(e.expression)) {
        const d = resolve(sf, e.expression);
        const init = d?.kind === 'var' && d.isConst && d.init ? unwrap(d.init) : null;
        if (init && ts.isObjectLiteralExpression(init)) {
          const prop = objectProperty(init, e.name.text);
          if (prop && ts.isPropertyAssignment(prop) && safe(prop.initializer, depth + 1)) return true;
        }
      }
      return checkedBefore(e);
    }
    if (ts.isElementAccessExpression(e)) return isConstTable(e.expression, depth + 1);
    if (ts.isCallExpression(e)) {
      const name = calleeName(e);
      const method = methodName(e);
      const receiver = ts.isPropertyAccessExpression(e.expression) ? e.expression.expression : null;
      if (/^(Number|parseInt|parseFloat|BigInt|Number\.parseInt|Number\.parseFloat|Math\.\w+|Date\.now)$/.test(name)) return true;
      if (/^(toFixed|toPrecision|getTime|valueOf|push|unshift|indexOf|lastIndexOf|findIndex|charCodeAt|codePointAt)$/.test(method) && receiver) return true;
      if (ESCAPERS[mode].test(lastSegment(name))) return true;
      if (mode === 'html' && ESCAPING_RENDERER.test(name)) return true;
      if (name === 'String') return e.arguments.every((a) => safe(a, depth + 1));
      if (receiver && /^(toString|trim|trimStart|trimEnd|toLowerCase|toUpperCase|repeat|padStart|padEnd)$/.test(method)) return safe(receiver, depth + 1);
      if (receiver && method === 'join') return safeArray(receiver, depth + 1) && e.arguments.every((a) => safe(a, depth + 1));
      if (receiver && /^(replace|replaceAll)$/.test(method) && e.arguments.length === 2) {
        const by = unwrap(e.arguments[1]);
        return safe(receiver, depth + 1) && (ts.isArrowFunction(by) || ts.isFunctionExpression(by) ? returnsSafe(by, depth + 1) : safe(by, depth + 1));
      }
      if (receiver && /^(slice|substring|substr|at|charAt|concat)$/.test(method)) return safe(receiver, depth + 1) && (method !== 'concat' || e.arguments.every((a) => safe(a, depth + 1)));
      const fn = localFunction(e.expression);
      if (fn) return localCallSafe(e, fn, depth);
      return false;
    }
    return false;
  }

  return { safe, safeArray };
}

function exportedByName(sf, name) {
  return sf.statements.some((s) => (ts.isExportDeclaration(s) && s.exportClause && ts.isNamedExports(s.exportClause) && s.exportClause.elements.some((el) => (el.propertyName ?? el.name).text === name))
    || (ts.isExportAssignment(s) && findAll(s.expression, (n) => ts.isIdentifier(n) && n.text === name).length > 0));
}

/** A title stays within the 110 characters the report contract allows. */
const cap = (title) => (title.length <= 110 ? title : `${title.slice(0, 107)}...`);

/** A path short enough for a title: a long one keeps its last two parts. */
const brief = (path) => (path.length <= 60 ? path : `.../${path.split('/').slice(-2).join('/')}`.slice(-60));

function short(sf, node, max = 50) {
  const text = node.getText(sf).replace(/\s+/g, ' ');
  return text.length <= max ? text : `${text.slice(0, max - 3)}...`;
}

/** The first part of a string-building expression that is not harmless, or null. */
function firstUnsafePart(expr, safe) {
  for (const operand of plusOperands(expr)) {
    if (!operand) continue;
    if (ts.isTemplateExpression(operand)) {
      const span = operand.templateSpans.find((s) => !safe(s.expression));
      if (span) return span.expression;
    } else if (!safe(operand)) return operand;
  }
  return null;
}

/**
 * Follows a value that is not harmless down to the part that makes it so: through a constant, the
 * branch of a condition, a template, or a list joined into a string.
 */
function rootCause(sf, expr, safe, depth = 0) {
  const e = unwrap(expr);
  if (!e || depth > 6) return e;
  const dig = (inner) => (inner ? rootCause(sf, inner, safe, depth + 1) : e);
  if (ts.isTemplateExpression(e) || (ts.isBinaryExpression(e) && e.operatorToken.kind === SK.PlusToken)) return dig(firstUnsafePart(e, safe));
  if (ts.isConditionalExpression(e)) return dig([e.whenTrue, e.whenFalse].find((b) => !safe(b)));
  if (ts.isBinaryExpression(e) && (e.operatorToken.kind === SK.BarBarToken || e.operatorToken.kind === SK.QuestionQuestionToken)) return dig([e.left, e.right].find((b) => !safe(b)));
  if (ts.isCallExpression(e) && methodName(e) === 'join' && ts.isPropertyAccessExpression(e.expression)) {
    const list = unwrap(e.expression.expression);
    if (ts.isArrayLiteralExpression(list)) return dig(list.elements.find((el) => !ts.isSpreadElement(el) && !safe(el)));
  }
  if (ts.isIdentifier(e)) {
    const d = resolve(sf, e);
    if (d?.kind === 'var' && d.isConst && d.init) {
      const init = unwrap(d.init);
      const inner = rootCause(sf, init, safe, depth + 1);
      if (inner && inner !== init) return inner;
    }
  }
  return e;
}

/** "sprint.id" or "sprint.id (through inSprint)": names what a finding is about. */
function culprit(sf, part, safe) {
  const root = rootCause(sf, part, safe);
  const direct = unwrap(part);
  if (!root || root === direct) return short(sf, part);
  return ts.isIdentifier(direct) ? `${short(sf, root, 40)} (through ${direct.text})` : short(sf, root);
}

// ---------------------------------------------------------------------------------------------
// Python: string literals with their prefixes, and the arguments of a call
// ---------------------------------------------------------------------------------------------

/** @returns {{ prefix: string, body: string, start: number, end: number, line: number }[]} */
function pyStrings(text) {
  const out = [];
  const n = text.length;
  let i = 0;
  let line = 1;
  while (i < n) {
    const c = text[i];
    if (c === '\n') {
      line++;
      i++;
    } else if (c === '#') {
      while (i < n && text[i] !== '\n') i++;
    } else if (c === '"' || c === "'") {
      let p = i;
      while (p > 0 && i - p < 2 && /[rRbBuUfF]/.test(text[p - 1])) p--;
      if (p > 0 && /\w/.test(text[p - 1])) p = i;
      const quote = text.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      const startLine = line;
      let j = i + quote.length;
      while (j < n && !text.startsWith(quote, j)) {
        if (text[j] === '\\') {
          if (text[j + 1] === '\n') line++;
          j += 2;
          continue;
        }
        if (text[j] === '\n') {
          if (quote.length === 1) break;
          line++;
        }
        j++;
      }
      const end = Math.min(n, j + quote.length);
      out.push({ prefix: text.slice(p, i).toLowerCase(), body: text.slice(i + quote.length, Math.min(j, n)), start: p, end, line: startLine });
      i = end;
    } else i++;
  }
  return out;
}

/** The text between the brackets of a call that opens at index `open`, with strings and comments respected. */
function pyArguments(text, open, strings) {
  let depth = 0;
  let i = open;
  while (i < text.length) {
    const inString = strings.find((s) => i >= s.start && i < s.end);
    if (inString) {
      i = inString.end;
      continue;
    }
    const c = text[i];
    if (c === '#') {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (depth === 0) return { text: text.slice(open + 1, i), end: i };
    }
    i++;
  }
  return null;
}

/** Splits an argument list at its top-level commas. */
function pySplitArgs(args) {
  const parts = [];
  let depth = 0;
  let quote = '';
  let current = '';
  for (let i = 0; i < args.length; i++) {
    const c = args[i];
    if (quote) {
      if (c === '\\') {
        current += c + (args[i + 1] ?? '');
        i++;
      } else if (args.startsWith(quote, i)) {
        current += quote;
        i += quote.length - 1;
        quote = '';
      } else current += c;
    } else if (c === '"' || c === "'") {
      quote = args.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      current += quote;
      i += quote.length - 1;
    } else if (c === '(' || c === '[' || c === '{') {
      depth++;
      current += c;
    } else if (c === ')' || c === ']' || c === '}') {
      depth--;
      current += c;
    } else if (c === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else current += c;
  }
  if (current.trim() !== '') parts.push(current.trim());
  return parts;
}

const PY_SAFE_NAME = /^(placeholders?|qmarks?|marks|binds?|in_clause|params_sql)$/i;

/**
 * A Python expression that can only hold a placeholder list, a constant, a setting or a number.
 * `known` answers for plain names and for self.name, where the file shows what they hold.
 */
function pySafeExpr(expr, known = () => false) {
  // A number format such as {n:d} or {price:.2f} can only print a number.
  if (/:[<>^=]?[+-]?,?\d*(\.\d+)?[dfeEgGxXbo%]$/.test(expr.trim())) return true;
  const e = expr.trim().replace(/![rsa]$/, '');
  if (e === '') return true;
  if (/^[A-Z][A-Z0-9_]+$/.test(e) || PY_SAFE_NAME.test(e)) return true;
  if (/^-?\d+(\.\d+)?$/.test(e) || /^(int|float|len)\(.*\)$/.test(e)) return true;
  if (/^os\.(environ\[[^\]]+\]|environ\.get\(.*\)|getenv\(.*\))$/.test(e) || /^(settings|config|cfg|conf)\.[A-Z][A-Z0-9_]*$/i.test(e) || /^([A-Za-z_]\w*\.)+[A-Z][A-Z0-9_]+$/.test(e)) return true;
  if (/^(?:(?:self|cls)\.)?[A-Za-z_]\w*$/.test(e) && known(e)) return true;
  if (/join\(/.test(e) && /['"](\?|%s)['"]/.test(e)) return true;
  if (/^['"](\?|%s)(, ?)?['"]\s*\*/.test(e)) return true;
  return false;
}

/** Substitutions of an f-string body, with the doubled braces that stand for a literal brace ignored. */
function fStringHoles(body) {
  const holes = [];
  const clean = body.replace(/\{\{|\}\}/g, '');
  for (const m of clean.matchAll(/\{([^{}]+)\}/g)) holes.push(m[1]);
  return holes;
}

/** The column of an index within its line. A match at or past the end of a line's code sits in a comment. */
const pyColumn = (text, index) => index - (text.lastIndexOf('\n', index - 1) + 1);

const isPyLiteral = (text) => /^[rRbBuU]{0,2}['"]/.test(text);

/**
 * What follows a string literal in the same expression: `% args`, `.format(args)` or `+ something`.
 * @returns {{ kind: 'percent'|'format'|'plus', args: string[] } | null}
 */
function pyFollow(text, literal, strings) {
  const rest = text.slice(literal.end);
  let m = /^[ \t]*%(?!=)[ \t]*([^\n]*)/.exec(rest);
  if (m) {
    const args = m[1].trim().replace(/^\((.*)\)[,)\s]*$/, '$1').replace(/[)\s,]+$/, '');
    return { kind: 'percent', args: pySplitArgs(args) };
  }
  m = /^\s*\.format\s*\(/.exec(rest);
  if (m) {
    const found = pyArguments(text, literal.end + m[0].length - 1, strings);
    return { kind: 'format', args: found ? pySplitArgs(found.text).map((a) => a.replace(/^\w+\s*=\s*/, '')) : ['?'] };
  }
  m = /^[ \t]*\+[ \t]*(?:\\\n[ \t]*)?/.exec(rest);
  if (m) {
    const at = literal.end + m[0].length;
    const next = strings.find((s) => s.start === at);
    if (next) {
      const holes = next.prefix.includes('f') ? fStringHoles(next.body) : [];
      return holes.some((h) => !pySafeExpr(h)) ? { kind: 'plus', args: holes } : pyFollow(text, next, strings);
    }
    return { kind: 'plus', args: [/^[^\n,)+]*/.exec(text.slice(at))[0].trim()] };
  }
  return null;
}

/** True when a Python expression builds a string from values: an f-string with holes, %, .format, or + on a name. */
function pyDynamicString(expr) {
  const e = expr.trim();
  const strings = pyStrings(e);
  if (strings.length === 0 || strings[0].start !== 0) return false;
  const first = strings[0];
  if (first.prefix.includes('f') && fStringHoles(first.body).length > 0) return true;
  const follow = pyFollow(e, first, strings);
  return Boolean(follow && follow.args.some((a) => a !== '' && !isPyLiteral(a)));
}

// ---------------------------------------------------------------------------------------------
// 1. Secrets
// ---------------------------------------------------------------------------------------------

// Put together here so that no line of this file is itself shaped like a key or a password.
const FAKE = {
  aws: ['AKIA', 'Q7R2', 'ZT5M', 'XW8L', 'PD3K'].join(''),
  github: ['ghp', '_aB3dE6gH9jK2mN5pQ8', 'sT1vW4yZ7cF0hJ3kL6'].join(''),
  password: ['Tr0ub4', 'dor&3', 'xyz'].join(''),
  localDb: ['postgres', '://', 'postgres', ':', 'postgres', '@localhost:5432/app'].join(''),
  variableDb: ['postgres', '://', 'app', ':', '${DB_PASSWORD}', '@db:5432/app'].join(''),
  realDb: ['postgres', '://', 'app', ':', 's3cretpw', '@db.internal:5432/app'].join(''),
};

const secretInCode = defineRule({
  id: 'security.secret-in-code',
  category: 'security',
  severity: 'major',
  blocking: true,
  title: 'A key, token or password is written in the repository',
  why: 'Anyone who can read the repository or its history can copy the secret and use the account it opens. Deleting the line later does not help, because the old commit still holds it.',
  fix: 'Remove it, load it from an environment variable or a secrets store, and ask the owner of the account to revoke the old value.',
  scope: 'project',
  doesNotCatch: 'Secrets with no recognisable format or name, secrets split across lines, and long random strings with no context. Local defaults such as the user and password "postgres" in a database address are left alone.',
  examples: {
    bad: {
      // RULES.md shows `display` instead of the file, so the generated page holds no key-shaped text either.
      display: 'src/config.js\n\nexport const awsKey = "AKIA................";   (an AWS access key id: AKIA and sixteen more characters)',
      files: { 'src/config.js': `export const region = 'ap-south-1';\nexport const awsKey = '${FAKE.aws}';\n` },
    },
    good: {
      display: 'src/config.js\n\nexport const awsKey = process.env.AWS_ACCESS_KEY_ID;',
      files: { 'src/config.js': "export const region = 'ap-south-1';\nexport const awsKey = process.env.AWS_ACCESS_KEY_ID;\n" },
    },
    more: [
      { name: 'a token in an AI session log', expect: 1, files: { '.studio/ai-sessions/a.jsonl': `{"role":"user","text":"use ${FAKE.github} for the push"}\n` } },
      { name: 'placeholders, environment lookups and local database defaults', expect: 0, files: {
        '.env.example': `API_KEY=<your-key-here>\nDATABASE_URL=${FAKE.localDb}\n`,
        'src/db.py': 'password = os.environ["DB_PASSWORD"]\ntoken = "changeme-please-now"\n',
        'docker-compose.yml': `services:\n  db:\n    image: postgres:16\n    environment:\n      DATABASE_URL: ${FAKE.variableDb}\n`,
      } },
      { name: 'a redacted log line', expect: 0, files: { '.studio/ai-sessions/b.jsonl': '{"role":"user","text":"key is [REDACTED:github-token]"}\n' } },
      { name: 'a secret committed and removed later', expect: 1, files: { 'src/config.js': 'export const key = process.env.KEY;\n' }, artifacts: { addedLines: [{ commit: '3f2a9c1b7d4e8f0a6b5c2d1e9f8a7b6c5d4e3f2a', file: 'src/config.js', text: `export const key = '${FAKE.aws}';` }] } },
      { name: 'a file that did not change is not reported', expect: 0, changed: ['README.md'], files: { 'src/config.js': `export const awsKey = '${FAKE.aws}';\n`, 'README.md': 'hello\n' } },
      { name: 'a made-up password in a test file is advice, not a block', expect: 1, files: { 'tests/login.test.js': `const user = { email: 'a@example.org', password: '${FAKE.password}' };\n` } },
    ],
  },
  check(ctx) {
    const seen = new Set();
    for (const file of ctx.project.files()) {
      if (!ctx.project.isChanged(file.path) || shouldSkip(file.path)) continue;
      for (const hit of scanText(file.text, { file: file.path })) {
        if (!hit.strong) continue;
        seen.add(`${file.path}:${hit.fingerprint}`);
        // A made-up password or database address in a test is common and harmless; a real key format is never fine anywhere.
        const soft = file.isTest && (hit.heuristic || hit.rule === 'url-credentials');
        ctx.report({
          file: file.path, line: hit.line, evidence: hit.context,
          title: cap(`${hit.name} in ${brief(file.path)}`),
          ...(soft ? { severity: 'minor', blocking: false, fix: 'If this is a made-up value for a test, say so in a comment or read it from a fixture. If it is real, remove it and have it revoked.' } : {}),
        });
      }
    }
    const reported = new Set();
    for (const added of ctx.artifacts.addedLines ?? []) {
      if (!added?.file || shouldSkip(added.file)) continue;
      for (const hit of scanText(added.text ?? '', { file: added.file })) {
        const key = `${added.file}:${hit.fingerprint}`;
        if (!hit.strong || hit.heuristic || seen.has(key) || reported.has(key)) continue;
        reported.add(key);
        ctx.report({
          file: added.file, line: 1, evidence: hit.context,
          title: cap(`${hit.name} was committed in ${String(added.commit ?? '').slice(0, 8) || 'an earlier commit'} and is still in the history of ${brief(added.file)}`),
          fix: 'Have the secret revoked: it stays readable in the history even though the file no longer shows it. Tell your task channel that it was committed.',
        });
      }
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 2. SQL built from values
// ---------------------------------------------------------------------------------------------

// The shared detector accepts "Select a role from the list" as SQL. Before a string is reported it must
// also show SQL syntax, be written with upper-case keywords, or be handed straight to a database call.
const SQL_UPPER = /\b(SELECT\s[\s\S]*?\sFROM|INSERT\s+(OR\s+\w+\s+)?INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|CREATE\s+(TABLE|INDEX|VIEW)|ALTER\s+TABLE|DROP\s+TABLE|WITH\s+\w+\s+AS)\b/;
const SQL_SIGNS = /\bwhere\b|\bvalues\s*\(|\bjoin\b|\border\s+by\b|\bgroup\s+by\b|\blimit\s|select\s+(\*|count\s*\()|\bset\s+[\w."`]+\s*=|=\s*(\?|\$\d|:\w|'|"|%s)|;\s*$/i;
const DB_CALL = /^(query|execute|executemany|executescript|exec|prepare|run|all|get|first|raw|unsafe|each|batch|\$queryRawUnsafe|\$executeRawUnsafe|queryRawUnsafe|executeRawUnsafe|executeSql|read_sql|read_sql_query|text)$/;
const SQL_NAME = /sql|query|stmt|statement/i;

const readsAsSql = (text) => SQL_UPPER.test(text) || SQL_SIGNS.test(text);

/** True when a string is an argument of db.query(...) and the like, or is kept in a variable named sql or query. */
function usedAsSql(node) {
  const p = node.parent;
  if (!p) return false;
  if (ts.isCallExpression(p) && p.arguments.includes(node)) return DB_CALL.test(lastSegment(calleeName(p)) || methodName(p));
  return ts.isVariableDeclaration(p) && ts.isIdentifier(p.name) && SQL_NAME.test(p.name.text);
}

const sqlStringBuilt = defineRule({
  id: 'security.sql-string-built',
  category: 'security',
  severity: 'major',
  blocking: true,
  title: 'An SQL statement is put together from values',
  why: 'When a value is pasted into the text of a query, whoever controls that value can change what the query does: read other rows, or delete a table. This is called SQL injection.',
  fix: 'Write a placeholder (? or $1) where the value goes and pass the value separately, as the second argument of the query call. For a column or table name, pick it from a fixed list.',
  langs: ['js', 'python'],
  doesNotCatch: 'Queries built in another file and passed in as a finished string, values pasted in through a helper it cannot read, and query builders used unsafely. Environment variables, UPPER_CASE module constants and fragments carried as guard.sql are trusted without being read.',
  examples: {
    bad: {
      files: {
        'src/users/users.repository.ts': `export function findByName(db, name: string) {
  return db.query(\`SELECT id, name FROM users WHERE name = '\${name}'\`);
}
`,
      },
    },
    good: {
      files: {
        'src/users/users.repository.ts': `export function findByName(db, name: string) {
  return db.query('SELECT id, name FROM users WHERE name = $1', [name]);
}
`,
      },
    },
    more: [
      { name: 'string concatenation', expect: 1, files: { 'src/a.js': "export const find = (db, id) => db.query('SELECT * FROM users WHERE id = ' + id);\n" } },
      { name: 'a value appended to a statement later', expect: 1, files: { 'src/a.js': "export function list(db, q) {\n  let sql = 'SELECT id FROM tasks WHERE 1 = 1';\n  if (q.status) sql += ` AND status = '${q.status}'`;\n  return db.query(sql);\n}\n" } },
      { name: 'a sort column taken from the request', expect: 1, files: { 'src/a.js': 'export const list = (db, req) => db.query(`SELECT id FROM tasks ORDER BY ${req.query.sort}`);\n' } },
      { name: 'Python f-string, percent, format and plus', expect: 4, files: { 'app/db.py': `def a(cur, name):
    cur.execute(f"SELECT id FROM users WHERE name = '{name}'")

def b(cur, name):
    cur.execute("SELECT id FROM users WHERE name = '%s'" % name)

def c(cur, name):
    cur.execute("SELECT id FROM users WHERE name = '{}'".format(name))

def d(cur, name):
    cur.execute("SELECT id FROM users WHERE name = " + name)
` } },
      { name: 'tagged templates, constants, placeholders, numbers and allow lists', expect: 0, files: { 'src/a.ts': `const TABLE = 'tasks';
const COLUMNS = 'id, title, status';
const SORTABLE = { title: 'title', created: 'created_at' };
const ALLOWED = ['title', 'created_at'];
export async function all(db, sql, ids: string[], req, limit: number) {
  await sql\`SELECT * FROM users WHERE id = \${req.params.id}\`;
  await db.query(\`SELECT \${COLUMNS} FROM \${TABLE} WHERE id = ?\`, [req.params.id]);
  const placeholders = ids.map(() => '?').join(', ');
  await db.query(\`SELECT id FROM tasks WHERE id IN (\${placeholders})\`, ids);
  await db.query(\`SELECT id FROM tasks WHERE id IN (\${ids.map((_, i) => \`$\${i + 1}\`).join(',')})\`, ids);
  await db.query(\`SELECT id FROM tasks LIMIT \${Number(req.query.limit)} OFFSET \${limit * 2}\`);
  await db.query(\`SELECT id FROM tasks ORDER BY \${SORTABLE[req.query.sort] ?? 'title'}\`);
  const sort = ALLOWED.includes(req.query.sort) ? req.query.sort : 'title';
  await db.query(\`SELECT id FROM tasks ORDER BY \${sort}\`);
  const column = req.query.column;
  if (!ALLOWED.includes(column)) throw new Error('unknown column');
  await db.query(\`SELECT id FROM tasks ORDER BY \${column}\`);
  if (!ALLOWED.includes(req.query.other)) throw new Error('unknown column');
  await db.query(\`SELECT id FROM tasks ORDER BY \${req.query.other}\`);
  const where = req.query.open ? "status = 'open'" : '1 = 1';
  const conditions = ['1 = 1'];
  const params = [];
  if (req.query.status) { conditions.push('status = ?'); params.push(req.query.status); }
  let query = \`SELECT id FROM tasks WHERE \${where} AND \${conditions.join(' AND ')}\`;
  query += ' ORDER BY id';
  for (const table of ['tasks', 'users']) await db.exec(\`DELETE FROM \${table}\`);
  return db.query(query, params);
}
` } },
      { name: 'a private helper that is only ever called with literals', expect: 0, files: { 'src/a.js': "function count(db, table) {\n  return db.query(`SELECT COUNT(*) AS n FROM ${table}`);\n}\nexport const stats = (db) => [count(db, 'users'), count(db, 'tasks')];\n" } },
      { name: 'a class that keeps its table name in a fixed field', expect: 0, files: { 'src/a.ts': "export class Users {\n  private readonly table = 'users';\n  constructor(private readonly db) {}\n  byId(id: string) {\n    return this.db.query(`SELECT id FROM ${this.table} WHERE id = ?`, [id]);\n  }\n}\n" } },
      { name: 'Python placeholders and parameters', expect: 0, files: { 'app/db.py': `TABLE = "users"

def a(cur, ids, name):
    placeholders = ", ".join("?" for _ in ids)
    cur.execute(f"SELECT id FROM {TABLE} WHERE id IN ({placeholders})", ids)
    cur.execute("SELECT id FROM users WHERE name = %s", (name,))
    cur.execute("SELECT id FROM users WHERE id IN ({})".format(",".join("?" * len(ids))), ids)
` } },
    ],
  },
  check(ctx) {
    if (ctx.file.lang === 'python') return pythonSql(ctx);
    const sf = ctx.sf;
    const { safe } = safety(sf, 'sql');
    const seen = new Set();
    for (const { node, text } of sqlStrings(sf)) {
      if (isTagged(node)) continue;
      let top = node;
      while (top.parent && ((ts.isBinaryExpression(top.parent) && top.parent.operatorToken.kind === SK.PlusToken) || ts.isParenthesizedExpression(top.parent))) top = top.parent;
      if (seen.has(top)) continue;
      seen.add(top);
      if (!readsAsSql(text) && !usedAsSql(top)) continue;
      const unsafe = firstUnsafePart(top, safe);
      if (unsafe) ctx.report({ node: top, title: cap(`The value ${culprit(sf, unsafe, safe)} is pasted into an SQL statement`) });

      // let sql = 'SELECT ...'; sql += ` AND name = '${name}'`
      const decl = top.parent;
      if (decl && ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) && decl.initializer === top) {
        const scope = scopeOf(decl) ?? sf;
        for (const assignment of findAll(scope, (n) => ts.isBinaryExpression(n) && (n.operatorToken.kind === SK.PlusEqualsToken || n.operatorToken.kind === SK.EqualsToken) && ts.isIdentifier(n.left) && n.left.text === decl.name.text)) {
          let bad = null;
          for (const operand of plusOperands(assignment.right)) {
            if (!operand || (ts.isIdentifier(operand) && operand.text === decl.name.text)) continue;
            bad = firstUnsafePart(operand, safe);
            if (bad) break;
          }
          if (bad) ctx.report({ node: assignment, title: cap(`The value ${culprit(sf, bad, safe)} is added to the SQL statement in ${decl.name.text}`) });
        }
      }
    }
    return undefined;
  },
});

/**
 * Answers "can this plain name only hold a written-out value at this line?" for one Python file.
 * A name counts when every assignment to it in the enclosing function is a literal or another
 * harmless expression, or when it is the variable of a for loop over a written-out list.
 * self.name counts when every assignment to that attribute in the file is a literal.
 */
function pyKnownNames(text) {
  const rows = pyLines(text);
  const functions = pyFunctions(text);
  const literal = (rhs) => /^[rRbBuU]{0,2}(['"])(?:\\.|(?!\1).)*\1$/.test(rhs.trim()) || /^[A-Z][A-Z0-9_]+$/.test(rhs.trim()) || /^-?\d+$/.test(rhs.trim());
  return (line) => (expr) => {
    const attribute = /^(?:self|cls)\.(\w+)$/.exec(expr)?.[1];
    if (attribute) {
      const assigned = rows.filter((r) => !r.inString && new RegExp(`^\\s*(?:(?:self|cls)\\.)?${attribute}\\s*(?::[^=]+)?=(?!=)`).test(r.code));
      return assigned.length > 0 && assigned.every((r) => literal(r.code.replace(/^[^=]*=/, '')));
    }
    const fn = functions.filter((f) => line >= f.line && line <= f.endLine).sort((a, b) => b.line - a.line)[0];
    const scope = fn ? rows.filter((r) => r.n > fn.line && r.n <= fn.endLine) : rows;
    if (fn && new RegExp(`(^|[,(\\s*])${expr}\\s*([,:=)]|$)`).test(fn.params ?? '')) return false;
    const assigned = scope.filter((r) => !r.inString && new RegExp(`^\\s*${expr}\\s*(?::[^=]+)?=(?!=)`).test(r.code));
    const loops = scope.filter((r) => !r.inString && new RegExp(`^\\s*for\\s+${expr}\\s+in\\s`).test(r.code));
    const changed = scope.some((r) => !r.inString && new RegExp(`^\\s*${expr}\\s*[+%]=|\\b(for|as|with)\\b[^:]*[\\s,(]${expr}\\s*[,):]`).test(r.code) && !loops.includes(r));
    if (changed || assigned.length + loops.length === 0) return false;
    const loopOk = (r) => {
      const over = r.code.replace(/^.*?\sin\s+/, '').replace(/:\s*$/, '').trim();
      return /^[A-Z][A-Z0-9_]+$/.test(over) || (/^[\[(].*[\])]$/.test(over) && pySplitArgs(over.slice(1, -1)).every((item) => literal(item)));
    };
    return assigned.every((r) => literal(r.code.replace(/^[^=]*=/, ''))) && loops.every(loopOk);
  };
}

function pythonSql(ctx) {
  const text = ctx.file.text;
  const strings = pyStrings(text);
  const lines = text.split('\n');
  const knownAt = pyKnownNames(text);
  for (const literal of strings) {
    const known = knownAt(literal.line);
    if (!looksLikeSql(literal.body.replace(/\{[^{}]*\}/g, 'x'))) continue;
    if (!readsAsSql(literal.body) && !/\b(execute|executemany|executescript|raw|text|query|read_sql\w*)\s*\(\s*$/.test(text.slice(Math.max(0, literal.start - 40), literal.start))) continue;
    let culprit = null;
    if (literal.prefix.includes('f')) culprit = fStringHoles(literal.body).find((h) => !pySafeExpr(h, known)) ?? null;
    if (!culprit) {
      const follow = pyFollow(text, literal, strings);
      if (follow) culprit = follow.args.find((a) => a !== '' && !isPyLiteral(a) && !pySafeExpr(a, known)) ?? null;
    }
    if (culprit) ctx.report({ line: literal.line, evidence: lines[literal.line - 1] ?? '', title: cap(`The value ${culprit.trim().slice(0, 50)} is pasted into an SQL statement`) });
  }
}

// ---------------------------------------------------------------------------------------------
// 3. Code run from a string
// ---------------------------------------------------------------------------------------------

const dynamicCode = defineRule({
  id: 'security.dynamic-code',
  category: 'security',
  severity: 'major',
  blocking: true,
  title: 'Text is run as code',
  why: 'Whatever ends up in that text gets the full power of the program. If any part of it comes from a user, a file or the network, they can run anything they like.',
  fix: 'Replace it with ordinary code: a lookup table of functions, JSON.parse for data, or a small parser for the few cases you need.',
  langs: ['js', 'python'],
  doesNotCatch: 'A fixed string run as code, code loaded through import() or require() with a computed path, and template engines that compile strings.',
  examples: {
    bad: {
      files: { 'src/calc.js': 'export function calculate(formula) {\n  return eval(formula);\n}\n' },
    },
    good: {
      files: { 'src/calc.js': 'const OPERATIONS = { add: (a, b) => a + b, multiply: (a, b) => a * b };\n\nexport function calculate(name, a, b) {\n  return OPERATIONS[name](a, b);\n}\n' },
    },
    more: [
      { name: 'new Function, string timers and vm', expect: 4, files: { 'src/a.js': "import vm from 'node:vm';\nexport function run(body, code) {\n  const f = new Function('x', body);\n  setTimeout('refresh()', 100);\n  setInterval(`tick(${code})`, 100);\n  return vm.runInNewContext(code, {});\n}\n" } },
      { name: 'Python eval and exec', expect: 2, files: { 'tool.py': 'def run(expr, src):\n    value = eval(expr)\n    exec(src)\n    return value\n' } },
      { name: 'literals, functions as timers and look-alikes', expect: 0, files: {
        'src/a.js': "export function run(model, re, s) {\n  setTimeout(() => refresh(), 100);\n  setTimeout(refresh, 100);\n  const g = new Function('return this');\n  model.eval();\n  return re.exec(s);\n}\n",
        'tool.py': 'import ast\n\ndef run(model, text):\n    model.eval()\n    value = ast.literal_eval(text)\n    return eval("1 + 1")\n\ndef eval(x):\n    return x\n',
      } },
    ],
  },
  check(ctx) {
    if (ctx.file.lang === 'python') {
      const text = ctx.file.text;
      const strings = pyStrings(text);
      const rows = pyLines(text);
      for (const m of text.matchAll(/(?<![\w.])(eval|exec)\s*\(/g)) {
        if (strings.some((s) => m.index >= s.start && m.index < s.end)) continue;
        const line = text.slice(0, m.index).split('\n').length;
        const row = rows[line - 1];
        // Not in a comment, and not the definition of a function that happens to carry the name.
        if (!row || row.inString || pyColumn(text, m.index) >= row.code.length || /^\s*(async\s+)?def\s/.test(row.code)) continue;
        const found = pyArguments(text, m.index + m[0].length - 1, strings);
        const first = found ? pySplitArgs(found.text)[0] ?? '' : '?';
        if (first === '') continue;
        const literal = strings.find((s) => s.start === m.index + m[0].length + (found ? found.text.length - found.text.trimStart().length : 0));
        if (literal && !literal.prefix.includes('f') && first.length === literal.end - literal.start) continue;
        ctx.report({ line, evidence: row.raw, title: cap(`${m[1]}() runs text as Python code`) });
      }
      return;
    }
    const sf = ctx.sf;
    const stringLike = (node) => node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)
      || (ts.isBinaryExpression(node) && plusOperands(node).some((o) => o && (ts.isStringLiteral(o) || ts.isTemplateExpression(o)))));
    walk(sf, (node) => {
      if (ts.isCallExpression(node)) {
        const name = calleeName(node);
        const first = node.arguments[0];
        const callee = unwrap(node.expression);
        const indirect = ts.isBinaryExpression(callee) && callee.operatorToken.kind === SK.CommaToken && ts.isIdentifier(callee.right) && callee.right.text === 'eval';
        if ((indirect || /^((window|globalThis|global|self)\.)?eval$/.test(name)) && first && stringValue(first) === null) ctx.report({ node, title: 'eval() runs a value as code' });
        else if (name === 'Function' && node.arguments.some((a) => stringValue(a) === null)) ctx.report({ node, title: 'Function() builds code from a value' });
        else if (/^((window|globalThis)\.)?(setTimeout|setInterval)$/.test(name) && stringLike(first)) ctx.report({ node, title: cap(`${lastSegment(name)}() is given a string to run as code`) });
        else if (/^vm\.(runInNewContext|runInThisContext|runInContext|compileFunction)$/.test(name) && first && stringValue(first) === null) ctx.report({ node, title: cap(`${name}() runs a value as code`) });
      } else if (ts.isNewExpression(node)) {
        const name = dotted(node.expression);
        if (name === 'Function' && (node.arguments ?? []).some((a) => stringValue(a) === null)) ctx.report({ node, title: 'new Function() builds code from a value' });
        else if (name === 'vm.Script' && node.arguments?.[0] && stringValue(node.arguments[0]) === null) ctx.report({ node, title: 'new vm.Script() compiles a value as code' });
      }
    });
  },
});

// ---------------------------------------------------------------------------------------------
// 4. HTML from values
// ---------------------------------------------------------------------------------------------

const unsafeHtml = defineRule({
  id: 'security.unsafe-html',
  category: 'security',
  severity: 'major',
  blocking: false,
  title: 'A value is written into the page as HTML',
  why: 'If the value holds a script tag or an event attribute, the browser runs it with the access of the signed-in user. This is called cross-site scripting.',
  fix: 'Use textContent, or let React render the value as text. If it must be HTML, pass it through a sanitiser such as DOMPurify first.',
  langs: ['js'],
  doesNotCatch: 'HTML built in another file, values a sanitiser was applied to incorrectly, JSON placed in a script tag with JSON.stringify, output of syntax highlighters, and template languages outside JS and JSX.',
  examples: {
    bad: {
      files: { 'src/components/Comment.tsx': 'export function Comment({ comment }) {\n  return <div className="comment" dangerouslySetInnerHTML={{ __html: comment.body }} />;\n}\n' },
    },
    good: {
      files: { 'src/components/Comment.tsx': "import DOMPurify from 'dompurify';\n\nexport function Comment({ comment }) {\n  return <div className=\"comment\" dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(comment.body) }} />;\n}\n" },
    },
    more: [
      { name: 'innerHTML, insertAdjacentHTML and document.write', expect: 3, files: { 'src/a.js': "export function show(el, user, msg) {\n  el.innerHTML = `<b>${user.name}</b>`;\n  el.insertAdjacentHTML('beforeend', msg);\n  document.write('<p>' + msg + '</p>');\n}\n" } },
      { name: 'literals, constants, escaped values and sanitised variables', expect: 0, files: { 'src/a.jsx': `import DOMPurify from 'dompurify';
const ICON = '<svg viewBox="0 0 8 8"></svg>';
export function show(el, items, md, count) {
  el.innerHTML = '';
  el.innerHTML = \`<span class="icon">\${ICON}</span>\`;
  el.innerHTML = items.map((item) => \`<li>\${escapeHtml(item.name)}</li>\`).join('');
  el.innerHTML = \`<b>\${Number(count)}</b> items, \${items.length} shown\`;
  const clean = DOMPurify.sanitize(md);
  el.insertAdjacentHTML('beforeend', clean);
  el.textContent = md;
  return <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify({ name: md }) }} />;
}
` } },
    ],
  },
  check(ctx) {
    const sf = ctx.sf;
    if (!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|dangerouslySetInnerHTML/.test(ctx.file.text)) return;
    const { safe } = safety(sf, 'html');
    walk(sf, (node) => {
      if (ts.isBinaryExpression(node) && (node.operatorToken.kind === SK.EqualsToken || node.operatorToken.kind === SK.PlusEqualsToken) && ts.isPropertyAccessExpression(node.left) && /^(innerHTML|outerHTML)$/.test(node.left.name.text)) {
        if (!safe(node.right)) ctx.report({ node, title: cap(`A value is assigned to ${node.left.name.text} without being escaped`) });
      } else if (ts.isCallExpression(node)) {
        const method = methodName(node);
        const name = calleeName(node);
        if (method === 'insertAdjacentHTML' && node.arguments[1] && !safe(node.arguments[1])) ctx.report({ node, title: 'A value is passed to insertAdjacentHTML without being escaped' });
        else if (/^document\.(write|writeln)$/.test(name) && node.arguments.some((a) => !safe(a))) ctx.report({ node, title: cap(`A value is passed to ${name}() without being escaped`) });
      } else if (ts.isJsxAttribute(node) && ts.isIdentifier(node.name) && node.name.text === 'dangerouslySetInnerHTML' && node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.expression) {
        let object = unwrap(node.initializer.expression);
        if (ts.isIdentifier(object)) {
          const d = resolve(sf, object);
          object = d?.kind === 'var' && d.init ? unwrap(d.init) : null;
        }
        if (!object || !ts.isObjectLiteralExpression(object)) return;
        const prop = objectProperty(object, '__html');
        if (!prop) return;
        const value = ts.isPropertyAssignment(prop) ? prop.initializer : prop.name;
        if (isJsonForScript(value) || safe(value)) return;
        ctx.report({ node, title: cap(`The value ${short(sf, value)} is rendered as HTML without a sanitiser`) });
      }
    });
  },
});

function isJsonForScript(expr) {
  let e = unwrap(expr);
  while (e && ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && /^(replace|replaceAll)$/.test(e.expression.name.text)) e = unwrap(e.expression.expression);
  return Boolean(e && ts.isCallExpression(e) && calleeName(e) === 'JSON.stringify');
}

// ---------------------------------------------------------------------------------------------
// 5. TLS verification switched off (several file types, so a project rule)
// ---------------------------------------------------------------------------------------------

const SHELL_TLS = [
  [/\bcurl\b[^\n|;&]*?\s(?:-[A-Za-z]*k[A-Za-z]*|--insecure)(?=\s|$)/, 'curl is told to skip the certificate check'],
  [/\bwget\b[^\n|;&]*--no-check-certificate/, 'wget is told to skip the certificate check'],
  [/\bgit\b[^\n|;&]*http\.sslVerify[\s=]+["']?false/i, 'Git is told to skip the certificate check'],
  [/\bGIT_SSL_NO_VERIFY["']?\s*[=:]\s*["']?(1|true)/i, 'Git is told to skip the certificate check'],
  [/\bnpm\b[^\n|;&]*strict-ssl[\s=]+false/, 'npm is told to skip the certificate check'],
  [/^\s*strict-ssl\s*=\s*false/, 'npm is told to skip the certificate check'],
  [/\bNODE_TLS_REJECT_UNAUTHORIZED["']?\s*[=:]\s*["']?0\b/, 'NODE_TLS_REJECT_UNAUTHORIZED is set to 0'],
  [/\bPYTHONHTTPSVERIFY["']?\s*[=:]\s*["']?0\b/, 'PYTHONHTTPSVERIFY is set to 0'],
  [/--insecure-skip-tls-verify(?!=false)/, 'kubectl is told to skip the certificate check'],
];
const PY_TLS = [
  [/\bverify\s*=\s*False\b/, 'verify=False switches the certificate check off'],
  [/\bssl\._create_unverified_context\b/, 'An unverified TLS context is used'],
  [/\burllib3\.disable_warnings\s*\(/, 'The warning about unchecked certificates is silenced'],
  [/\bcheck_hostname\s*=\s*False\b/, 'check_hostname=False switches the host name check off'],
  [/\bssl\.CERT_NONE\b/, 'ssl.CERT_NONE switches the certificate check off'],
];
const TEXT_LANGS = new Set(['env', 'dockerfile', 'compose', 'workflow', 'shell', 'k8s', 'yaml']);

const tlsVerificationDisabled = defineRule({
  id: 'security.tls-verification-disabled',
  category: 'security',
  severity: 'major',
  blocking: true,
  title: 'The check of the server certificate is switched off',
  why: 'Without that check the program cannot tell the real server from someone in the middle of the connection, so passwords and data can be read or changed on the way.',
  fix: 'Remove the setting. If a server uses a private certificate, give the program that certificate authority instead of switching the check off.',
  scope: 'project',
  doesNotCatch: 'Test files, settings read from a variable, and libraries with their own way of skipping the check.',
  examples: {
    bad: {
      files: { 'src/services/billing.client.ts': "import https from 'node:https';\n\nexport const agent = new https.Agent({ rejectUnauthorized: false });\n" },
    },
    good: {
      files: { 'src/services/billing.client.ts': "import https from 'node:https';\nimport { readFileSync } from 'node:fs';\n\nexport const agent = new https.Agent({ ca: readFileSync(process.env.BILLING_CA_FILE) });\n" },
    },
    more: [
      { name: 'environment, Python, shell, Dockerfile, workflow and npm settings', expect: 8, files: {
        'src/a.js': "process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';\n",
        'app/client.py': 'import requests\n\ndef get(url):\n    return requests.get(url, verify=False, timeout=5)\n',
        'scripts/fetch.sh': '#!/bin/sh\nset -e\ncurl -sk https://example.org/file -o file\nwget --no-check-certificate https://example.org/other\n',
        Dockerfile: 'FROM node:20-slim\nENV NODE_TLS_REJECT_UNAUTHORIZED=0\nRUN git config --global http.sslVerify false\n',
        '.github/workflows/ci.yml': 'name: CI\non: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: curl --insecure https://example.org\n',
        '.npmrc': 'strict-ssl=false\n',
      } },
      { name: 'the check left on, comments, and look-alike flags', expect: 0, files: {
        'src/a.js': "// rejectUnauthorized: false would be wrong here\nexport const options = { rejectUnauthorized: true, note: 'rejectUnauthorized: false' };\n",
        'app/client.py': 'import requests\n\ndef get(url):\n    # verify=False is not used\n    return requests.get(url, verify=True, timeout=5)\n',
        'scripts/fetch.sh': '#!/bin/sh\nset -e\ncurl -sSL --keepalive-time 5 https://example.org/file -o kfile\n# curl -k is not used\n',
        'tests/client.test.js': 'export const agentOptions = { rejectUnauthorized: false };\n',
      } },
    ],
  },
  check(ctx) {
    for (const file of ctx.project.files()) {
      if (!ctx.project.isChanged(file.path) || file.isTest || file.isPackageFile || file.isGenerated || !ctx.inScope(file.path)) continue;
      if (file.lang === 'js') {
        if (!file.ast || !/rejectUnauthorized|NODE_TLS_REJECT_UNAUTHORIZED|strictSSL/.test(file.text)) continue;
        const sf = file.ast;
        const isZero = (node) => /^0$/.test(stringValue(node) ?? node.getText(sf));
        walk(sf, (node) => {
          if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))) {
            const key = node.name.text;
            if (/^(rejectUnauthorized|strictSSL)$/.test(key) && node.initializer.kind === SK.FalseKeyword) ctx.report({ file: file.path, sf, node, title: cap(`${key}: false switches the certificate check off`) });
            else if (key === 'NODE_TLS_REJECT_UNAUTHORIZED' && isZero(node.initializer)) ctx.report({ file: file.path, sf, node, title: 'NODE_TLS_REJECT_UNAUTHORIZED is set to 0' });
          } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === SK.EqualsToken) {
            const left = ts.isElementAccessExpression(node.left) ? `${dotted(node.left.expression)}.${stringValue(node.left.argumentExpression) ?? ''}` : dotted(node.left);
            if (/(^|\.)NODE_TLS_REJECT_UNAUTHORIZED$/.test(left) && isZero(node.right)) ctx.report({ file: file.path, sf, node, title: 'NODE_TLS_REJECT_UNAUTHORIZED is set to 0' });
            else if (/\.rejectUnauthorized$/.test(left) && node.right.kind === SK.FalseKeyword) ctx.report({ file: file.path, sf, node, title: 'rejectUnauthorized = false switches the certificate check off' });
          }
        });
      } else if (file.lang === 'python') {
        for (const row of pyLines(file.text)) {
          if (row.inString) continue;
          const code = row.code.replace(/(['"])(?:\\.|(?!\1).)*\1/g, '""');
          const hit = PY_TLS.find(([re]) => re.test(code));
          if (hit) ctx.report({ file: file.path, line: row.n, evidence: row.raw, title: hit[1] });
        }
      } else if (TEXT_LANGS.has(file.lang) || file.name === '.npmrc') {
        file.lines.forEach((raw, index) => {
          const line = raw.replace(/(^|\s)#.*$/, '');
          // A message that mentions the flag is not a command that uses it.
          if (/^\s*(-\s+)?((run|command):\s*)?(echo|printf)\s/.test(line)) return;
          const hit = SHELL_TLS.find(([re]) => re.test(line));
          if (hit) ctx.report({ file: file.path, line: index + 1, evidence: raw, title: hit[1] });
        });
      }
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 6. CORS: any origin together with credentials
// ---------------------------------------------------------------------------------------------

const ORIGIN_HEADER = /^access-control-allow-origin$/i;
const CREDENTIALS_HEADER = /^access-control-allow-credentials$/i;
const COMPARES = /^(includes|has|test|startsWith|endsWith|match|indexOf|some|find|filter)$/;

function isRequestOrigin(sf, expr) {
  const e = unwrap(expr);
  if (!e) return false;
  if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) return /headers\??\.origin$|headers\[['"]origin['"]\]$/i.test(squash(sf, e));
  if (ts.isCallExpression(e)) return /^(get|header)$/.test(methodName(e)) && /^origin$/i.test(stringValue(e.arguments[0]) ?? '') && /headers|req|request/i.test(calleeName(e));
  if (ts.isBinaryExpression(e) && (e.operatorToken.kind === SK.BarBarToken || e.operatorToken.kind === SK.QuestionQuestionToken)) return isRequestOrigin(sf, e.left);
  return false;
}

/** True when a name is compared with, or looked up in, something somewhere in the file. */
function originIsChecked(sf, name) {
  const mentions = (n) => findAll(n, (x) => ts.isIdentifier(x) && x.text === name).length > 0;
  return findAll(sf, (n) => {
    if (ts.isCallExpression(n) && COMPARES.test(methodName(n))) return mentions(n);
    if (ts.isBinaryExpression(n) && [SK.EqualsEqualsEqualsToken, SK.EqualsEqualsToken, SK.ExclamationEqualsEqualsToken, SK.ExclamationEqualsToken, SK.InKeyword].includes(n.operatorToken.kind)) {
      const sides = [unwrap(n.left), unwrap(n.right)];
      return sides.some((side) => ts.isIdentifier(side) && side.text === name) && !sides.some((side) => /^(undefined|null|''|"")$/.test(side.getText(sf)));
    }
    return false;
  }).length > 0;
}

/** `origin` settings that let every website in: '*', true, a list holding '*', or a function with no condition in it. */
function allowsAnyOrigin(sf, expr) {
  const e = unwrap(expr);
  if (!e) return false;
  if (stringValue(e) === '*' || e.kind === SK.TrueKeyword) return true;
  if (ts.isArrayLiteralExpression(e)) return e.elements.some((el) => stringValue(el) === '*');
  if (isRequestOrigin(sf, e)) return true;
  if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) {
    const decides = findAll(e.body, (n) => ts.isIfStatement(n) || ts.isConditionalExpression(n) || ts.isSwitchStatement(n)
      || (ts.isCallExpression(n) && COMPARES.test(methodName(n)))
      || (ts.isBinaryExpression(n) && [SK.EqualsEqualsEqualsToken, SK.EqualsEqualsToken, SK.AmpersandAmpersandToken, SK.BarBarToken, SK.InKeyword].includes(n.operatorToken.kind))).length > 0;
    if (decides) return false;
    const first = e.parameters[0] && ts.isIdentifier(e.parameters[0].name) ? e.parameters[0].name.text : '';
    const isFirstOrTrue = (n) => {
      const u = unwrap(n);
      return Boolean(u && (u.kind === SK.TrueKeyword || (first && ts.isIdentifier(u) && u.text === first)));
    };
    if (findAll(e.body, (n) => ts.isCallExpression(n) && n.arguments.length === 2 && n.arguments[0].kind === SK.NullKeyword && isFirstOrTrue(n.arguments[1])).length > 0) return true;
    if (!ts.isBlock(e.body)) return isFirstOrTrue(e.body);
    return findAll(e.body, (n) => ts.isReturnStatement(n) && n.expression && isFirstOrTrue(n.expression)).length > 0;
  }
  return false;
}

const corsCredentialsWildcard = defineRule({
  id: 'security.cors-credentials-wildcard',
  category: 'security',
  severity: 'major',
  blocking: true,
  title: 'Every website may call this API with the cookies of the signed-in user',
  why: 'With credentials allowed for any origin, a page on any other site can send requests as the signed-in user and read the answers.',
  fix: 'List the exact origins that may call the API, read from configuration, and keep credentials on only for those.',
  langs: ['js'],
  doesNotCatch: 'CORS set by a proxy or a platform setting, origin lists read from configuration that happen to hold a wildcard, and checks that compare the origin loosely.',
  examples: {
    bad: {
      files: { 'src/app.ts': "import express from 'express';\nimport cors from 'cors';\n\nexport const app = express();\napp.use(cors({ origin: true, credentials: true }));\n" },
    },
    good: {
      files: { 'src/app.ts': "import express from 'express';\nimport cors from 'cors';\n\nconst allowed = (process.env.ALLOWED_ORIGINS ?? '').split(',');\nexport const app = express();\napp.use(cors({ origin: allowed, credentials: true }));\n" },
    },
    more: [
      { name: 'a callback that allows everyone, NestJS, and headers set by hand', expect: 3, files: {
        'src/a.ts': "import cors from 'cors';\nexport const open = cors({ origin: (origin, callback) => callback(null, true), credentials: true });\n",
        'src/main.ts': "export function configure(app) {\n  app.enableCors({ origin: '*', credentials: true });\n}\n",
        'src/handler.js': "export function handle(req, res) {\n  res.setHeader('Access-Control-Allow-Origin', req.headers.origin);\n  res.setHeader('Access-Control-Allow-Credentials', 'true');\n  res.end('ok');\n}\n",
      } },
      { name: 'no credentials, a fixed list, or an origin checked against a list', expect: 0, files: {
        'src/a.ts': "import cors from 'cors';\nexport const open = cors({ origin: '*' });\nexport const listed = cors({ origin: ['https://app.example.org'], credentials: true });\nexport const checked = cors({ origin: (origin, callback) => callback(null, ALLOWED.includes(origin)), credentials: true });\n",
        'src/handler.js': "const ALLOWED = new Set(['https://app.example.org']);\nexport function handle(req, res) {\n  const origin = req.headers.origin;\n  if (ALLOWED.has(origin)) {\n    res.setHeader('Access-Control-Allow-Origin', origin);\n    res.setHeader('Access-Control-Allow-Credentials', 'true');\n  }\n  res.end('ok');\n}\n",
        'src/public.js': "export function handle(req, res) {\n  res.setHeader('Access-Control-Allow-Origin', '*');\n  res.end('ok');\n}\n",
      } },
    ],
  },
  check(ctx) {
    const sf = ctx.sf;
    if (!/credentials/i.test(ctx.file.text)) return;
    // 1. cors({ ... }), app.enableCors({ ... }), app.register(cors, { ... })
    walk(sf, (node) => {
      if (!ts.isCallExpression(node)) return;
      const last = lastSegment(calleeName(node));
      let options = null;
      if (/^(cors|enableCors|fastifyCors)$/.test(last)) options = node.arguments.find((a) => ts.isObjectLiteralExpression(a));
      else if (last === 'register' && node.arguments[0] && /cors/i.test(node.arguments[0].getText(sf))) options = node.arguments[1];
      if (!options || !ts.isObjectLiteralExpression(options)) return;
      const credentials = objectProperty(options, 'credentials');
      const origin = objectProperty(options, 'origin');
      if (!credentials || !ts.isPropertyAssignment(credentials) || credentials.initializer.kind !== SK.TrueKeyword) return;
      if (!origin || !ts.isPropertyAssignment(origin)) return;
      if (allowsAnyOrigin(sf, origin.initializer)) ctx.report({ node: options, title: cap(`CORS allows any origin (${short(sf, origin.initializer, 40)}) together with credentials`) });
    });
    // 2. Headers written by hand.
    const headers = [];
    walk(sf, (node) => {
      if (ts.isCallExpression(node) && /^(setHeader|header|set|append)$/.test(methodName(node)) && node.arguments.length >= 2) {
        const name = stringValue(node.arguments[0]);
        if (name) headers.push({ name, value: node.arguments[1], node });
      } else if (ts.isPropertyAssignment(node) && ts.isStringLiteral(node.name)) headers.push({ name: node.name.text, value: node.initializer, node });
    });
    const credentials = headers.some((h) => CREDENTIALS_HEADER.test(h.name) && (stringValue(h.value) === 'true' || h.value.kind === SK.TrueKeyword));
    if (!credentials) return;
    for (const h of headers.filter((x) => ORIGIN_HEADER.test(x.name))) {
      const value = unwrap(h.value);
      let open = stringValue(value) === '*' || isRequestOrigin(sf, value);
      if (!open && ts.isIdentifier(value)) {
        const d = resolve(sf, value);
        open = Boolean(d?.kind === 'var' && d.init && isRequestOrigin(sf, d.init) && !originIsChecked(sf, value.text));
      }
      if (open) ctx.report({ node: h.node, title: 'Access-Control-Allow-Origin accepts any origin while credentials are allowed' });
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 7. Credentials in browser storage
// ---------------------------------------------------------------------------------------------

function words(name) {
  return String(name).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

const NOT_A_CREDENTIAL = new Set(['count', 'counts', 'usage', 'used', 'limit', 'limits', 'budget', 'max', 'min', 'design', 'theme', 'color', 'colour', 'colors', 'tokens', 'index', 'length', 'expiry', 'expires', 'expiration', 'ttl', 'type', 'label', 'visible', 'show', 'hint', 'strength', 'field', 'input', 'seen', 'shown', 'dismissed', 'has', 'is', 'enabled', 'exists', 'valid', 'status', 'required', 'prompted']);

/** True when a name reads like a credential: accessToken, jwt, refresh_token, sessionId, apiKey, password. */
function namesCredential(name) {
  const w = words(name);
  if (w.length === 0 || w.some((x) => NOT_A_CREDENTIAL.has(x))) return false;
  const has = (x) => w.includes(x);
  if (['token', 'jwt', 'password', 'passwd', 'secret', 'bearer', 'credential', 'credentials', 'apikey', 'accesskey', 'refreshtoken', 'accesstoken', 'idtoken', 'sessionid', 'authtoken'].some(has)) return true;
  if ((has('access') || has('api') || has('private') || has('secret')) && has('key')) return true;
  if (has('session') && (has('id') || has('key'))) return true;
  return has('refresh') && w.length === 1;
}

const tokenInBrowserStorage = defineRule({
  id: 'security.token-in-browser-storage',
  category: 'security',
  severity: 'major',
  blocking: true,
  title: 'A sign-in token is kept in browser storage',
  why: 'Any script that runs on the page can read localStorage and sessionStorage. One injected script is then enough to copy the token and sign in as the user from elsewhere.',
  fix: 'Let the server set the token in a cookie marked HttpOnly, Secure and SameSite, so scripts on the page cannot read it.',
  langs: ['js'],
  doesNotCatch: 'Tokens stored through a wrapper such as a state library that persists to storage, storage keys built at run time, and tokens kept in IndexedDB.',
  examples: {
    bad: {
      files: { 'src/auth/session.ts': "export async function signIn(email: string, password: string) {\n  const response = await fetch('/api/login', { method: 'POST', body: JSON.stringify({ email, password }) });\n  const data = await response.json();\n  localStorage.setItem('accessToken', data.accessToken);\n}\n" },
    },
    good: {
      files: { 'src/auth/session.ts': "export async function signIn(email: string, password: string) {\n  // The server answers with an HttpOnly cookie; nothing is stored by the page.\n  await fetch('/api/login', { method: 'POST', credentials: 'include', body: JSON.stringify({ email, password }) });\n}\n" },
    },
    more: [
      { name: 'sessionStorage, a constant key, a value named token, and property writes', expect: 4, files: { 'src/a.js': "const TOKEN_KEY = 'app.auth';\nexport function keep(data, jwt) {\n  sessionStorage.setItem('refresh_token', data.r);\n  window.localStorage.setItem(TOKEN_KEY, data.value);\n  localStorage.setItem('auth', data.token);\n  localStorage.jwt = jwt;\n}\n" } },
      { name: 'theme, language, drafts, flags and token counts', expect: 0, files: { 'src/a.js': "export function keep(theme, draft, usage, tokens) {\n  localStorage.setItem('theme', theme);\n  localStorage.setItem('lang', 'en');\n  sessionStorage.setItem('draft:42', JSON.stringify(draft));\n  localStorage.setItem('flags', '{}');\n  localStorage.setItem('tokenUsage', String(usage.tokenCount));\n  localStorage.setItem('design-tokens', JSON.stringify(tokens));\n  localStorage.theme = theme;\n  localStorage.removeItem('accessToken');\n}\n" } },
    ],
  },
  check(ctx) {
    const sf = ctx.sf;
    if (!/localStorage|sessionStorage/.test(ctx.file.text)) return;
    walk(sf, (node) => {
      if (ts.isCallExpression(node) && /^((window|globalThis|self)\.)?(localStorage|sessionStorage)\.setItem$/.test(calleeName(node)) && node.arguments.length >= 2) {
        const [key, value] = node.arguments;
        const store = calleeName(node).includes('sessionStorage') ? 'sessionStorage' : 'localStorage';
        const keyText = templateText(key) ?? (ts.isIdentifier(key) ? key.text : dotted(key));
        const valueName = credentialNameIn(value);
        if (namesCredential(keyText)) ctx.report({ node, title: cap(`A credential is saved in ${store} under ${short(sf, key, 40)}`) });
        else if (valueName) ctx.report({ node, title: cap(`The value ${valueName} is saved in ${store}`) });
      } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === SK.EqualsToken) {
        const left = node.left;
        const store = ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left) ? dotted(left.expression) : '';
        if (!/^((window|globalThis|self)\.)?(localStorage|sessionStorage)$/.test(store)) return;
        const key = ts.isPropertyAccessExpression(left) ? left.name.text : stringValue(left.argumentExpression) ?? '';
        if (namesCredential(key)) ctx.report({ node, title: cap(`A credential is saved in ${lastSegment(store)} under ${key}`) });
      }
    });
  },
});

/** The credential-like name a stored value carries, if any: `data.accessToken`, `token`, `JSON.stringify({ token })`. */
function credentialNameIn(expr) {
  const e = unwrap(expr);
  if (!e) return '';
  if (ts.isIdentifier(e)) return namesCredential(e.text) ? e.text : '';
  if (ts.isPropertyAccessExpression(e)) return namesCredential(e.name.text) ? dotted(e) || e.name.text : '';
  if (ts.isCallExpression(e) && /^(JSON\.stringify|String)$/.test(calleeName(e)) && e.arguments[0]) {
    const arg = unwrap(e.arguments[0]);
    if (ts.isObjectLiteralExpression(arg)) {
      for (const p of arg.properties) if (p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && namesCredential(p.name.text)) return p.name.text;
      return '';
    }
    return credentialNameIn(arg);
  }
  return '';
}

// ---------------------------------------------------------------------------------------------
// 8. Guessable randomness for credentials
// ---------------------------------------------------------------------------------------------

const NOT_SECURITY = new Set(['index', 'idx', 'position', 'delay', 'jitter', 'color', 'colour', 'tokens', 'count', 'sample', 'shuffle', 'particle', 'particles', 'angle', 'speed', 'offset', 'size', 'animation', 'mock', 'fake', 'demo', 'placeholder', 'element', 'dom', 'html', 'css', 'class', 'analytics', 'telemetry', 'tracking', 'trace', 'visitor', 'anonymous', 'anon']);
const PURPOSES = ['reset', 'invite', 'invitation', 'verification', 'verify', 'confirmation', 'confirm', 'activation', 'magic', 'recovery', 'auth', 'login', 'access'];

/** True when a name reads like something an attacker must not guess: resetToken, otp, sessionId, inviteCode. */
function namesSecretValue(name) {
  const w = words(name);
  if (w.length === 0 || w.some((x) => NOT_SECURITY.has(x))) return false;
  const has = (x) => w.includes(x);
  if (['token', 'secret', 'password', 'passwd', 'otp', 'nonce', 'salt', 'csrf', 'xsrf', 'apikey', 'passcode', 'jwt'].some(has)) return true;
  if (has('session') && (has('id') || has('key'))) return true;
  if (has('api') && has('key')) return true;
  return PURPOSES.some(has) && (has('code') || has('key') || has('link'));
}

const weakRandomToken = defineRule({
  id: 'security.weak-random-token',
  category: 'security',
  severity: 'major',
  blocking: false,
  title: 'A secret value is made with a random source that can be predicted',
  why: 'Math.random and the random module of Python are built for games and simulations. Their output can be worked out from a few samples, so a token made with them can be guessed.',
  fix: 'In JavaScript use crypto.randomUUID() or crypto.getRandomValues(), in Node crypto.randomBytes(), and in Python the secrets module.',
  langs: ['js', 'python'],
  doesNotCatch: 'Secrets made inside a function or variable whose name does not say what it is, and weak randomness from other libraries.',
  examples: {
    bad: {
      files: { 'src/auth/reset.ts': 'export function createResetToken() {\n  return Math.random().toString(36).slice(2);\n}\n' },
    },
    good: {
      files: { 'src/auth/reset.ts': "import { randomBytes } from 'node:crypto';\n\nexport function createResetToken() {\n  return randomBytes(32).toString('hex');\n}\n" },
    },
    more: [
      { name: 'a variable, a property and a Python function', expect: 3, files: {
        'src/a.js': 'export function start(user) {\n  const otp = Math.floor(100000 + Math.random() * 900000);\n  user.sessionId = Math.random().toString(16);\n  return otp;\n}\n',
        'app/auth.py': "import random\n\ndef make_invite_code():\n    return ''.join(random.choice('ABCDEFGH') for _ in range(8))\n",
      } },
      { name: 'element ids, animation, sampling, three.js and token lists', expect: 0, files: {
        'src/a.js': 'export function setup(tokens, particles) {\n  const id = `field-${Math.random().toString(36).slice(2)}`;\n  const delay = 200 + Math.random() * 100;\n  const tokenIndex = Math.floor(Math.random() * tokens.length);\n  const picked = tokens[Math.floor(Math.random() * tokens.length)];\n  for (const p of particles) p.position.x = Math.random() * 10;\n  function resetParticle(p) {\n    p.y = Math.random();\n  }\n  const color = Math.random() * 0xffffff;\n  return { id, delay, tokenIndex, picked, resetParticle, color, key: Math.random() };\n}\n',
        'app/sim.py': 'import random\n\ndef roll():\n    return random.randint(1, 6)\n\ndef shuffle_tokens(tokens):\n    return random.sample(tokens, len(tokens))\n',
      } },
    ],
  },
  check(ctx) {
    if (ctx.file.lang === 'python') {
      const functions = pyFunctions(ctx.file.text);
      for (const row of pyLines(ctx.file.text)) {
        if (row.inString || !/(?<![\w.])random\.(random|randint|choice|choices|randrange|getrandbits)\s*\(/.test(row.code)) continue;
        const target = /^\s*(?:self\.)?([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)/.exec(row.code)?.[1] ?? '';
        const fn = functions.filter((f) => row.n > f.line && row.n <= f.endLine).sort((a, b) => b.line - a.line)[0];
        const name = namesSecretValue(target) ? target : !target && fn && namesSecretValue(fn.name) ? fn.name : target && fn && namesSecretValue(fn.name) && !NOT_SECURITY.has(target) ? fn.name : '';
        if (name) ctx.report({ line: row.n, evidence: row.raw, title: cap(`${name} is made with the random module, which can be predicted`) });
      }
      return;
    }
    const sf = ctx.sf;
    if (!ctx.file.text.includes('Math.random')) return;
    walk(sf, (node) => {
      if (!ts.isCallExpression(node) || calleeName(node) !== 'Math.random') return;
      let name = '';
      for (let p = node.parent, child = node; p && !name; child = p, p = p.parent) {
        if (ts.isElementAccessExpression(p) && p.argumentExpression === child) return;
        if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) {
          if (isFunctionLike(child)) continue;
          if (!namesSecretValue(p.name.text)) return;
          name = p.name.text;
        } else if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) {
          if (isFunctionLike(child)) continue;
          if (!namesSecretValue(p.name.text)) return;
          name = p.name.text;
        } else if (ts.isBinaryExpression(p) && p.operatorToken.kind === SK.EqualsToken && p.right === child) {
          const target = dotted(p.left).split('.').pop() ?? '';
          if (!namesSecretValue(target)) return;
          name = target;
        } else if (isFunctionLike(p)) {
          const fnName = functionName(p);
          if (namesSecretValue(fnName)) name = fnName;
          else if (fnName) return;
        }
      }
      if (name) ctx.report({ node, title: cap(`${name} is made with Math.random(), which can be predicted`) });
    });
  },
});

// ---------------------------------------------------------------------------------------------
// 9. Request body used without a check
// ---------------------------------------------------------------------------------------------

const VALIDATION_CALL = /^(parse|safeParse|parseAsync|safeParseAsync|validate|validateSync|validateAsync|assert|check|cast|decode|isValid)$/;
const VALIDATION_NAME = /^(validate|assert|check|ensure|verify|sanitize|sanitise|clean|coerce|parse[A-Z]|is[A-Z]|read[A-Z]\w*(Body|Input|Json)|expect[A-Z]|require[A-Z]|must[A-Z])|[sS]chema|[vV]alidator/;
const COERCIONS = /^(Array\.isArray|Number\.isInteger|Number\.isFinite|Number\.isNaN|isNaN|Number|parseInt|parseFloat|Boolean|String)$/;

const missingInputValidation = defineRule({
  id: 'security.missing-input-validation',
  category: 'security',
  severity: 'suggestion',
  blocking: false,
  title: 'A handler uses the request body without checking it',
  why: 'The body is whatever the caller chose to send. A missing field, a wrong type or an extra field then travels into your logic and your database.',
  fix: 'Check the body at the top of the handler with a schema (zod, joi or a DTO class with a validation pipe), and answer 400 when it does not match.',
  langs: ['js'],
  doesNotCatch: 'Handlers that pass the whole body on to another function, validation done by middleware registered elsewhere, and checks that are present but too weak.',
  examples: {
    bad: {
      files: { 'src/routes/tasks.js': "export function register(app, tasks) {\n  app.post('/tasks', async (req, res) => {\n    const task = await tasks.create({ title: req.body.title, estimate: req.body.estimate });\n    res.status(201).json(task);\n  });\n}\n" },
    },
    good: {
      files: { 'src/routes/tasks.js': "import { z } from 'zod';\n\nconst NewTask = z.object({ title: z.string().min(1), estimate: z.number().int().positive() });\n\nexport function register(app, tasks) {\n  app.post('/tasks', async (req, res) => {\n    const input = NewTask.safeParse(req.body);\n    if (!input.success) return res.status(400).json({ error: 'Invalid task' });\n    res.status(201).json(await tasks.create(input.data));\n  });\n}\n" },
    },
    more: [
      { name: 'a destructured body, a Hono handler and a NestJS body typed any', expect: 3, files: {
        'src/routes/a.js': "export function register(router, users) {\n  router.put('/users/:id', async (req, res) => {\n    const { name, email } = req.body;\n    res.json(await users.update(req.params.id, { name, email }));\n  });\n}\n",
        'src/routes/b.ts': "export function register(app, notes) {\n  app.post('/notes', async (c) => {\n    const body = await c.req.json();\n    return c.json(await notes.add(body.text));\n  });\n}\n",
        'src/notes/notes.controller.ts': "import { Body, Controller, Post } from '@nestjs/common';\n\n@Controller('notes')\nexport class NotesController {\n  constructor(private readonly notes: NotesService) {}\n\n  @Post()\n  add(@Body() body: any) {\n    return this.notes.add(body.text);\n  }\n}\n",
      } },
      { name: 'the task requires validation, so the finding is raised to minor', expect: 1, profile: { requires: { inputValidation: true } }, files: {
        'src/routes/a.js': "export function register(router, users) {\n  router.post('/users', async (req, res) => {\n    res.json(await users.add(req.body.name));\n  });\n}\n",
      } },
      { name: 'checks by hand, middleware, a DTO class and a body passed on whole', expect: 0, files: {
        'src/routes/a.js': "export function register(router, users, validate, schema) {\n  router.post('/users', async (req, res) => {\n    const { name } = req.body;\n    if (typeof name !== 'string' || name.length === 0) return res.status(400).end();\n    res.json(await users.add(name));\n  });\n  router.post('/teams', validate(schema), async (req, res) => {\n    res.json(await users.addTeam(req.body.name));\n  });\n  router.post('/imports', async (req, res) => {\n    res.json(await users.importAll(req.body));\n  });\n  router.post('/tags', async (req, res) => {\n    if (!req.body.tag) return res.status(400).end();\n    res.json(await users.tag(req.body.tag));\n  });\n}\n",
        'src/notes/notes.controller.ts': "import { Body, Controller, Post } from '@nestjs/common';\nimport { CreateNoteDto } from './create-note.dto';\n\n@Controller('notes')\nexport class NotesController {\n  constructor(private readonly notes: NotesService) {}\n\n  @Post()\n  add(@Body() body: CreateNoteDto) {\n    return this.notes.add(body.text);\n  }\n}\n",
      } },
    ],
  },
  check(ctx) {
    const sf = ctx.sf;
    const raise = ctx.requires.inputValidation === true ? { severity: 'minor' } : {};
    for (const handler of requestHandlers(sf, ctx.file.path)) {
      const fn = handler.fn;
      // NestJS: @Body() with no class behind it.
      if (ts.isMethodDeclaration(fn) && fn.parent && ts.isClassDeclaration(fn.parent) && hasDecorator(fn.parent, 'Controller')) {
        for (const p of fn.parameters) {
          const body = decorators(p).find((d) => decoratorName(d) === 'Body');
          if (!body) continue;
          const args = ts.isCallExpression(body.expression) ? body.expression.arguments : [];
          if (args.length > 0) continue;
          const loose = !p.type || p.type.kind === SK.AnyKeyword || p.type.kind === SK.UnknownKeyword || p.type.kind === SK.ObjectKeyword || ts.isTypeLiteralNode(p.type)
            || (ts.isTypeReferenceNode(p.type) && /^(Record|Object|Partial)$/.test(dotted(p.type.typeName)));
          if (loose) ctx.report({ node: p, ...raise, title: cap(`The body of ${handler.name}() has no DTO class, so nothing checks it`), fix: 'Give the parameter a DTO class with class-validator rules, and turn on a ValidationPipe.' });
        }
        continue;
      }
      // Validation by middleware: app.post('/x', validate(schema), handler)
      const call = fn.parent;
      if (call && ts.isCallExpression(call) && call.arguments.some((a) => a !== fn && stringValue(a) === null && !ts.isTemplateExpression(a) && !ts.isRegularExpressionLiteral(a))) continue;

      const first = fn.parameters[0] && ts.isIdentifier(fn.parameters[0].name) ? fn.parameters[0].name.text : '';
      if (!first) continue;
      const owner = new RegExp(`^${first}(\\.request|\\.req)?$`);
      const reader = new RegExp(`^${first}(\\.req|\\.request)?\\.(json|formData|parseBody)$`);
      const isBodyRead = (n) => {
        const e = unwrap(n);
        if (!e) return false;
        if (ts.isPropertyAccessExpression(e) && e.name.text === 'body') return owner.test(dotted(e.expression));
        return ts.isCallExpression(e) && reader.test(calleeName(e));
      };
      // Names bound to the body or to its fields, and the first place a field is used.
      const bodyNames = new Set();
      const fieldNames = new Set();
      let fieldUse = null;
      walk(fn.body, (n) => {
        if (ts.isVariableDeclaration(n) && n.initializer && isBodyRead(n.initializer)) {
          if (ts.isIdentifier(n.name)) bodyNames.add(n.name.text);
          else if (ts.isObjectBindingPattern(n.name)) {
            for (const el of n.name.elements) if (ts.isIdentifier(el.name)) fieldNames.add(el.name.text);
            fieldUse ??= n;
          }
        }
      });
      walk(fn.body, (n) => {
        if (ts.isPropertyAccessExpression(n) && (isBodyRead(n.expression) || (ts.isIdentifier(n.expression) && bodyNames.has(n.expression.text)))) fieldUse ??= n;
      });
      if (!fieldUse) continue;
      const mentionsBody = (n) => findAll(n, (x) => isBodyRead(x) || (ts.isIdentifier(x) && (bodyNames.has(x.text) || fieldNames.has(x.text)))).length > 0;
      const validated = findAll(fn.body, (n) => {
        if (ts.isCallExpression(n)) {
          const name = calleeName(n);
          const method = methodName(n);
          if (name === 'JSON.parse' || name === 'JSON.stringify') return false;
          if (COERCIONS.test(name) && n.arguments.some(mentionsBody)) return true;
          if (ts.isPropertyAccessExpression(n.expression) && VALIDATION_CALL.test(method) && (n.arguments.some(mentionsBody) || mentionsBody(n.expression.expression))) return true;
          if (VALIDATION_NAME.test(lastSegment(name)) && (n.arguments.some(mentionsBody) || n.arguments.length === 0)) return true;
          return /^(test|match|trim|includes)$/.test(method) && mentionsBody(n);
        }
        if (ts.isTypeOfExpression(n) || (ts.isBinaryExpression(n) && n.operatorToken.kind === SK.InstanceOfKeyword)) return mentionsBody(n);
        if (ts.isIfStatement(n)) return mentionsBody(n.expression);
        if (ts.isConditionalExpression(n)) return mentionsBody(n.condition);
        return false;
      }).length > 0;
      if (validated) continue;
      ctx.report({ node: fieldUse, ...raise, title: cap(`The handler ${handler.name} uses fields of the request body without checking them`) });
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 10. Environment files in the repository
// ---------------------------------------------------------------------------------------------

const ENV_FILE = /(^|\/)\.env(\.[\w.-]+)?$/;
const ENV_TEMPLATE = /\.(example|sample|template|tpl|dist|defaults?|schema)(\.|$)/i;
const SENSITIVE_KEY = /(SECRET|TOKEN|PASSWORD|PASSWD|PASS|PWD|CREDENTIAL|PRIVATE|API_?KEY|ACCESS_?KEY|AUTH|DSN|DATABASE_URL|MONGO(DB)?_URI|REDIS_URL|CONNECTION_STRING|_KEY$|^KEY$)/i;
const ENV_PLACEHOLDER = /^(|changeme|change[-_]me|your[-_ ].*|<.*>|x{3,}|\*{3,}|todo|replace[-_ ]?me.*|example.*|placeholder|null|none|\$\{.*\}|\$[A-Z_]+)$/i;

const envFileCommitted = defineRule({
  id: 'security.env-file-committed',
  category: 'security',
  severity: 'major',
  blocking: true,
  title: 'An environment file with real values is in the repository',
  why: 'Environment files hold the passwords and keys of one machine. Once committed, everyone with the repository has them, and they stay in the history.',
  fix: 'Remove the file from Git with git rm --cached, keep a .env.example with empty values instead, and have any real secret in it revoked.',
  scope: 'project',
  doesNotCatch: 'Settings files with other names, such as config.local.json, and environment files that hold only empty or placeholder values.',
  examples: {
    bad: {
      display: '.env\n\nPORT=3000\nDATABASE_URL=(a database address with a real user and password)\nSESSION_SECRET=kq81nd72hs',
      files: { '.env': `PORT=3000\nDATABASE_URL=${FAKE.realDb}\nSESSION_SECRET=kq81nd72hs\n` },
    },
    good: {
      files: { '.env.example': 'PORT=3000\nDATABASE_URL=\nSESSION_SECRET=\n', '.gitignore': '.env\n.env.*\n!.env.example\n' },
    },
    more: [
      { name: 'a nested production file', expect: 1, files: { 'web/.env.production': 'VITE_API_KEY=k9d82hd7s1\n' } },
      { name: 'an env file with only harmless settings is advice', expect: 1, files: { '.env.local': 'PORT=3000\nNODE_ENV=development\n' } },
      { name: 'placeholders only, and an unchanged file', expect: 0, changed: ['.env.dev'], files: { '.env.dev': 'API_KEY=<your-key>\nTOKEN=changeme\nEMPTY=\n# COMMENT=1\n', '.env': 'SESSION_SECRET=kq81nd72hs\n' } },
    ],
  },
  check(ctx) {
    for (const file of ctx.project.files()) {
      if (!ENV_FILE.test(file.path) || ENV_TEMPLATE.test(file.name) || !ctx.project.isChanged(file.path)) continue;
      let sensitive = null;
      let plain = null;
      file.lines.forEach((raw, index) => {
        const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*)$/.exec(raw);
        if (!m) return;
        const value = m[2].replace(/\s+#.*$/, '').trim().replace(/^(['"])(.*)\1$/, '$2');
        if (ENV_PLACEHOLDER.test(value)) return;
        const entry = { line: index + 1, key: m[1] };
        if (SENSITIVE_KEY.test(m[1])) sensitive ??= entry;
        else plain ??= entry;
      });
      if (sensitive) ctx.report({ file: file.path, line: sensitive.line, evidence: `${sensitive.key}=[value hidden]`, title: cap(`${brief(file.path)} is committed and sets ${sensitive.key}`) });
      else if (plain) {
        ctx.report({
          file: file.path, line: plain.line, evidence: `${plain.key}=[value hidden]`, severity: 'minor', blocking: false,
          title: cap(`${brief(file.path)} is committed`),
          why: 'It holds no secret today, but environment files are where secrets get added later, and by then the file is already tracked.',
        });
      }
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 11. Shell commands built from values
// ---------------------------------------------------------------------------------------------

const CHILD_PROCESS = /^(node:)?child_process$|^shelljs$/;

const commandInjection = defineRule({
  id: 'security.command-injection',
  category: 'security',
  severity: 'major',
  blocking: true,
  title: 'A shell command is put together from values',
  why: 'The shell reads characters such as ; | and $( ) as instructions. A value that holds them turns one command into two, and the second one belongs to the attacker.',
  fix: 'Call the program without a shell and pass the values as a list of arguments: execFile or spawn in Node, subprocess.run with a list in Python.',
  langs: ['js', 'python'],
  doesNotCatch: 'Commands built in another function and passed in as a finished string, values taken from environment variables, and libraries that start a shell under another name.',
  examples: {
    bad: {
      files: { 'src/services/thumbnail.service.ts': "import { exec } from 'node:child_process';\n\nexport function makeThumbnail(fileName: string) {\n  exec(`convert uploads/${fileName} -resize 200x200 thumbs/${fileName}`);\n}\n" },
    },
    good: {
      files: { 'src/services/thumbnail.service.ts': "import { execFile } from 'node:child_process';\n\nexport function makeThumbnail(fileName: string) {\n  execFile('convert', [`uploads/${fileName}`, '-resize', '200x200', `thumbs/${fileName}`]);\n}\n" },
    },
    more: [
      { name: 'execSync by namespace, promisified exec, spawn with a shell, and Python', expect: 6, files: {
        'src/a.js': "import cp from 'child_process';\nimport { exec, spawn } from 'child_process';\nimport { promisify } from 'node:util';\nconst run = promisify(exec);\nexport async function go(branch, dir) {\n  cp.execSync('git checkout ' + branch);\n  await run(`ls ${dir}`);\n  spawn(`tar czf out.tgz ${dir}`, { shell: true });\n}\n",
        'tool.py': 'import os\nimport subprocess\n\ndef go(name, host):\n    os.system(f"ping -c 1 {host}")\n    subprocess.run("tar czf out.tgz " + name, shell=True)\n    subprocess.check_output("du -sh %s" % name, shell=True)\n',
      } },
      { name: 'literal commands, argument lists, constants and look-alike names', expect: 0, files: {
        'src/a.js': "import { exec, execFile, spawn, execSync } from 'node:child_process';\nconst TOOL = 'git';\nexport function go(branch, re, db, n) {\n  exec('git status');\n  execSync(`${TOOL} fetch --depth ${Number(n)}`);\n  execFile('git', ['checkout', branch]);\n  spawn('git', ['checkout', branch]);\n  re.exec(branch);\n  db.exec(`VACUUM ${branch}`);\n}\n",
        'src/b.js': "import { execFile } from 'node:child_process';\nexport function find(re, text) {\n  const exec = (s) => re.exec(s);\n  execFile('true', []);\n  return exec(`${text}`);\n}\n",
        'tool.py': 'import subprocess\n\ndef go(name):\n    subprocess.run(["tar", "czf", "out.tgz", name], check=True)\n    subprocess.run("git status", shell=True)\n    subprocess.run(f"echo {name}".split())\n',
      } },
    ],
  },
  check(ctx) {
    if (ctx.file.lang === 'python') return pythonCommands(ctx);
    const sf = ctx.sf;
    if (!/child_process|shelljs/.test(ctx.file.text)) return undefined;
    const shellFns = new Map(); // local name -> 'exec' | 'spawn'
    const namespaces = new Set();
    const note = (local, imported) => {
      if (/^(exec|execSync)$/.test(imported)) shellFns.set(local, 'exec');
      else if (/^(spawn|spawnSync)$/.test(imported)) shellFns.set(local, 'spawn');
    };
    walk(sf, (node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && CHILD_PROCESS.test(node.moduleSpecifier.text)) {
        const clause = node.importClause;
        if (clause?.name) namespaces.add(clause.name.text);
        if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) namespaces.add(clause.namedBindings.name.text);
        if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) for (const el of clause.namedBindings.elements) note(el.name.text, (el.propertyName ?? el.name).text);
      } else if (ts.isVariableDeclaration(node) && node.initializer) {
        const init = unwrap(node.initializer);
        if (ts.isCallExpression(init) && calleeName(init) === 'require' && CHILD_PROCESS.test(stringValue(init.arguments[0]) ?? '')) {
          if (ts.isIdentifier(node.name)) namespaces.add(node.name.text);
          else if (ts.isObjectBindingPattern(node.name)) for (const el of node.name.elements) if (ts.isIdentifier(el.name)) note(el.name.text, (el.propertyName ?? el.name).getText(sf));
        }
      }
    });
    const kindOf = (expr) => {
      const e = unwrap(expr);
      if (ts.isIdentifier(e)) {
        // A local function or parameter that happens to share the name is not child_process.
        const d = resolve(sf, e);
        if (d && (d.kind === 'param' || d.kind === 'function' || d.kind === 'forOf' || d.kind === 'forIn' || (d.kind === 'var' && !(d.init && ts.isCallExpression(unwrap(d.init)))))) return null;
        return shellFns.get(e.text) ?? null;
      }
      if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && namespaces.has(e.expression.text)) return /^(exec|execSync)$/.test(e.name.text) ? 'exec' : /^(spawn|spawnSync)$/.test(e.name.text) ? 'spawn' : null;
      return null;
    };
    // const run = promisify(exec)
    walk(sf, (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isCallExpression(node.initializer) && /^(util\.)?promisify$/.test(calleeName(node.initializer)) && node.initializer.arguments[0]) {
        const kind = kindOf(node.initializer.arguments[0]);
        if (kind) shellFns.set(node.name.text, kind);
      }
    });
    if (shellFns.size === 0 && namespaces.size === 0) return undefined;
    const { safe } = safety(sf, 'shell');
    const builtFrom = (expr) => {
      let e = unwrap(expr);
      if (e && ts.isIdentifier(e)) {
        const d = resolve(sf, e);
        if (d?.kind !== 'var' || !d.init) return null;
        e = unwrap(d.init);
      }
      if (!e) return null;
      if (ts.isTemplateExpression(e)) return firstUnsafePart(e, safe);
      if (ts.isBinaryExpression(e) && e.operatorToken.kind === SK.PlusToken && plusOperands(e).some((o) => o && (ts.isStringLiteral(o) || ts.isTemplateExpression(o) || ts.isNoSubstitutionTemplateLiteral(o)))) return firstUnsafePart(e, safe);
      return null;
    };
    walk(sf, (node) => {
      if (!ts.isCallExpression(node) || node.arguments.length === 0) return;
      const kind = kindOf(node.expression);
      if (!kind) return;
      if (kind === 'spawn') {
        const options = node.arguments.find((a) => ts.isObjectLiteralExpression(a));
        const shell = options ? objectProperty(options, 'shell') : null;
        if (!shell || !ts.isPropertyAssignment(shell) || shell.initializer.kind === SK.FalseKeyword) return;
      }
      const value = builtFrom(node.arguments[0]);
      if (value) ctx.report({ node, title: cap(`The value ${culprit(sf, value, safe)} is pasted into a shell command`) });
    });
    return undefined;
  },
});

function pythonCommands(ctx) {
  const text = ctx.file.text;
  if (!/\bos\.(system|popen)|\bsubprocess\./.test(text)) return;
  const strings = pyStrings(text);
  const rows = pyLines(text);
  for (const m of text.matchAll(/(?<![\w.])(os\.system|os\.popen|subprocess\.(?:run|call|check_call|check_output|Popen|getoutput|getstatusoutput))\s*\(/g)) {
    if (strings.some((s) => m.index >= s.start && m.index < s.end)) continue;
    const line = text.slice(0, m.index).split('\n').length;
    const row = rows[line - 1];
    if (!row || row.inString || pyColumn(text, m.index) >= row.code.length) continue;
    const found = pyArguments(text, m.index + m[0].length - 1, strings);
    if (!found) continue;
    const args = pySplitArgs(found.text);
    const alwaysShell = /^os\.|getoutput|getstatusoutput/.test(m[1]);
    if (!alwaysShell && !args.some((a) => /^shell\s*=\s*True$/.test(a))) continue;
    let first = (args[0] ?? '').replace(/^(args|cmd)\s*=\s*/, '');
    if (/^[A-Za-z_]\w*$/.test(first)) {
      // one step back: the nearest earlier assignment to that name
      const name = first;
      const assigned = rows.slice(0, line - 1).reverse().find((r) => !r.inString && new RegExp(`^\\s*${name}\\s*=(?!=)`).test(r.code));
      first = assigned ? assigned.code.replace(/^[^=]*=/, '').trim() : '';
    }
    if (first && pyDynamicString(first)) ctx.report({ line, evidence: row.raw, title: cap(`${m[1]}() runs a shell command built from values`) });
  }
}

// ---------------------------------------------------------------------------------------------
// 12. JWT signing secret written in the code
// ---------------------------------------------------------------------------------------------

/** The source of a node with the secret itself taken out, so the report never repeats it. */
function hidden(sf, node, literal) {
  const text = node.getText(sf);
  return literal ? text.replace(literal.getText(sf), "'[value hidden]'") : text;
}

const hardCodedJwtSecret = defineRule({
  id: 'security.hard-coded-jwt-secret',
  category: 'security',
  severity: 'major',
  blocking: true,
  title: 'The secret that signs tokens is written in the code',
  why: 'Anyone who reads the code can sign a token for any user, and the server will accept it. The secret also cannot be changed without a new release.',
  fix: 'Read the secret from an environment variable or a secrets store, and stop the program at start-up when it is missing.',
  langs: ['js'],
  doesNotCatch: 'Secrets read from a configuration file that is itself committed, session and cookie secrets of other libraries, and keys loaded through a helper.',
  examples: {
    bad: {
      files: { 'src/auth/token.service.ts': "import jwt from 'jsonwebtoken';\n\nexport function issue(userId: string) {\n  return jwt.sign({ sub: userId }, 'dev-secret', { expiresIn: '1h' });\n}\n" },
    },
    good: {
      files: { 'src/auth/token.service.ts': "import jwt from 'jsonwebtoken';\n\nconst secret = process.env.JWT_SECRET;\nif (!secret) throw new Error('JWT_SECRET is not set');\n\nexport function issue(userId: string) {\n  return jwt.sign({ sub: userId }, secret, { expiresIn: '1h' });\n}\n" },
    },
    more: [
      { name: 'a constant, a fallback, jose, NestJS and passport', expect: 5, files: {
        'src/a.ts': "import jwt, { verify } from 'jsonwebtoken';\nconst KEY = 'abc123';\nexport const check = (token) => verify(token, KEY);\nexport const sign = (p) => jwt.sign(p, process.env.JWT_SECRET || 'fallback');\n",
        'src/b.ts': "import { SignJWT } from 'jose';\nexport const sign = (p) => new SignJWT(p).setProtectedHeader({ alg: 'HS256' }).sign(new TextEncoder().encode('abc123'));\n",
        'src/auth.module.ts': "import { Module } from '@nestjs/common';\nimport { JwtModule } from '@nestjs/jwt';\n\n@Module({ imports: [JwtModule.register({ secret: 'abc123', signOptions: { expiresIn: '1h' } })] })\nexport class AuthModule {}\n",
        'src/jwt.strategy.ts': "import { ExtractJwt, Strategy } from 'passport-jwt';\nexport class JwtStrategy extends PassportStrategy(Strategy) {\n  constructor() {\n    super({ jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(), secretOrKey: 'abc123' });\n  }\n}\n",
      } },
      { name: 'configuration, environment, key files and other sign methods', expect: 0, files: {
        'src/a.ts': "import jwt from 'jsonwebtoken';\nimport { readFileSync } from 'node:fs';\nconst privateKey = readFileSync(process.env.JWT_KEY_FILE);\nexport const sign = (p, config) => [jwt.sign(p, config.jwtSecret), jwt.sign(p, privateKey, { algorithm: 'RS256' }), jwt.sign(p, process.env.JWT_SECRET)];\nexport const other = (signer, doc) => signer.sign(doc, 'sha256');\n",
        'src/auth.module.ts': "import { Module } from '@nestjs/common';\nimport { JwtModule } from '@nestjs/jwt';\n\n@Module({ imports: [JwtModule.registerAsync({ useFactory: (config) => ({ secret: config.get('JWT_SECRET') }), inject: [ConfigService] })] })\nexport class AuthModule {}\n",
      } },
    ],
  },
  check(ctx) {
    const sf = ctx.sf;
    if (!/jsonwebtoken|jose|@nestjs\/jwt|passport-jwt|\bjwt/i.test(ctx.file.text)) return;
    const jwtFns = new Set();
    for (const s of sf.statements) {
      if (ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier) && s.moduleSpecifier.text === 'jsonwebtoken' && s.importClause?.namedBindings && ts.isNamedImports(s.importClause.namedBindings)) {
        for (const el of s.importClause.namedBindings.elements) if (/^(sign|verify)$/.test((el.propertyName ?? el.name).text)) jwtFns.add(el.name.text);
      }
    }
    /** The string literal a secret expression boils down to, or null when it comes from somewhere else. */
    const literalOf = (expr, depth = 0) => {
      const e = unwrap(expr);
      if (!e || depth > 3) return null;
      if ((ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) && e.text !== '') return e;
      if (ts.isBinaryExpression(e) && (e.operatorToken.kind === SK.BarBarToken || e.operatorToken.kind === SK.QuestionQuestionToken)) return literalOf(e.right, depth + 1) ?? literalOf(e.left, depth + 1);
      if (ts.isCallExpression(e) && e.arguments[0] && (methodName(e) === 'encode' || calleeName(e) === 'Buffer.from')) return literalOf(e.arguments[0], depth + 1);
      if (ts.isIdentifier(e)) {
        const d = resolve(sf, e);
        return d?.kind === 'var' && d.isConst && d.init ? literalOf(d.init, depth + 1) : null;
      }
      return null;
    };
    const report = (node, literal, what) => ctx.report({
      node, evidence: hidden(sf, node, literal),
      title: cap(literal.parent && ts.isBinaryExpression(literal.parent) ? `${what} falls back to a secret written in the code` : `${what} uses a secret written in the code`),
    });
    walk(sf, (node) => {
      if (ts.isCallExpression(node)) {
        const name = calleeName(node);
        const receiver = ts.isPropertyAccessExpression(node.expression) ? node.expression.expression : null;
        if ((/^(jwt|jsonwebtoken|JWT)\.(sign|verify)$/.test(name) || (ts.isIdentifier(node.expression) && jwtFns.has(node.expression.text))) && node.arguments[1]) {
          const literal = literalOf(node.arguments[1]);
          if (literal) report(node, literal, `${lastSegment(name)}()`);
        } else if (methodName(node) === 'sign' && receiver && /SignJWT|EncryptJWT/.test(receiver.getText(sf)) && node.arguments[0]) {
          const literal = literalOf(node.arguments[0]);
          if (literal) report(node, literal, 'SignJWT');
        } else if (/^(jwtVerify|jwtDecrypt)$/.test(name) && node.arguments[1]) {
          const literal = literalOf(node.arguments[1]);
          if (literal) report(node, literal, `${name}()`);
        } else if (/(^|\.)JwtModule\.register$/.test(name) || /(^|\.)jwtService\.(sign|signAsync|verify|verifyAsync)$/i.test(name)) {
          const options = node.arguments.find((a) => ts.isObjectLiteralExpression(a));
          const secret = options ? objectProperty(options, 'secret') : null;
          const literal = secret && ts.isPropertyAssignment(secret) ? literalOf(secret.initializer) : null;
          if (literal) report(secret, literal, /JwtModule/.test(name) ? 'JwtModule.register()' : `${lastSegment(name)}()`);
        }
      } else if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === 'secretOrKey') {
        const literal = literalOf(node.initializer);
        if (literal) report(node, literal, 'The JWT strategy');
      }
    });
  },
});

export default [secretInCode, sqlStringBuilt, dynamicCode, unsafeHtml, tlsVerificationDisabled, corsCredentialsWildcard, tokenInBrowserStorage, weakRandomToken, missingInputValidation, envFileCommitted, commandInjection, hardCodedJwtSecret];
