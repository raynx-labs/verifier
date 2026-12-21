// Syntax-tree helpers for JavaScript, TypeScript, JSX and TSX. The only dependency of the
// verifier is the `typescript` package, used here as a parser. Nothing is type-checked and
// nothing in the student's code is ever executed.

import ts from 'typescript';

export { ts };

const SK = ts.SyntaxKind;

function scriptKind(path) {
  if (path.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (path.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (/\.(ts|mts|cts)$/.test(path)) return ts.ScriptKind.TS;
  // Plain .js files often hold JSX in React projects.
  return ts.ScriptKind.JSX;
}

/** Parses a file. Returns null when the text is not parseable enough to be useful. */
export function parseSource(path, text) {
  try {
    const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKind(path));
    // A file with a flood of syntax errors is not JS or TS: rules would only produce noise.
    const errors = sf.parseDiagnostics?.length ?? 0;
    if (errors > 20 && errors > text.split('\n').length / 5) return null;
    return sf;
  } catch {
    return null;
  }
}

/** Depth-first walk. Return false from `visit` to skip the node's children. */
export function walk(node, visit) {
  const go = (n) => {
    if (visit(n) === false) return;
    ts.forEachChild(n, go);
  };
  go(node);
}

/** Every descendant (and the node itself) that satisfies `test`. */
export function findAll(node, test) {
  const out = [];
  walk(node, (n) => {
    if (test(n)) out.push(n);
  });
  return out;
}

export function some(node, test) {
  let found = false;
  walk(node, (n) => {
    if (found) return false;
    if (test(n)) {
      found = true;
      return false;
    }
    return undefined;
  });
  return found;
}

export function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

export function endLineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
}

/** { line, endLine, evidence } for a node, ready to hand to ctx.report(). */
export function span(sf, node) {
  return { line: lineOf(sf, node), endLine: endLineOf(sf, node), evidence: node.getText(sf) };
}

export function isFunctionLike(node) {
  return ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node)
    || ts.isConstructorDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node);
}

/** Best name for a function: its own name, or the variable or property it is assigned to. */
export function functionName(node) {
  if (node.name && (ts.isIdentifier(node.name) || ts.isPrivateIdentifier(node.name) || ts.isStringLiteral(node.name))) return node.name.text;
  if (ts.isConstructorDeclaration(node)) return 'constructor';
  const parent = node.parent;
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  if (parent && ts.isPropertyAssignment(parent) && (ts.isIdentifier(parent.name) || ts.isStringLiteral(parent.name))) return parent.name.text;
  if (parent && ts.isPropertyDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  if (parent && ts.isBinaryExpression(parent) && parent.right === node) return dotted(parent.left);
  return '';
}

/** "a.b.c" for identifiers and property chains, "" for anything else. `this.x` gives "this.x". */
export function dotted(node) {
  if (!node) return '';
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) return node.text;
  if (node.kind === SK.ThisKeyword) return 'this';
  if (ts.isPropertyAccessExpression(node)) {
    const left = dotted(node.expression);
    return left ? `${left}.${node.name.text}` : '';
  }
  if (ts.isNonNullExpression(node) || ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return dotted(node.expression);
  if (ts.isCallExpression(node)) {
    // a().b  ->  "a().b" keeps the chain readable without pretending to know the value
    const left = dotted(node.expression);
    return left ? `${left}()` : '';
  }
  if (ts.isAwaitExpression(node)) return dotted(node.expression);
  return '';
}

/** Dotted name of what a call calls: `prisma.user.findMany(...)` gives "prisma.user.findMany". */
export function calleeName(call) {
  return dotted(call.expression);
}

/** Last segment of a callee: "findMany". */
export function methodName(call) {
  const e = call.expression;
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  if (ts.isIdentifier(e)) return e.text;
  return '';
}

/** The text of a string literal or of a template with no substitutions; null otherwise. */
export function stringValue(node) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

/** The literal text parts of any string-like node, substitutions replaced by `${}`. Null when not string-like. */
export function templateText(node) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map((s) => '${}' + s.literal.text).join('');
  return null;
}

export function isLiteral(node) {
  if (!node) return false;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isNumericLiteral(node)) return true;
  if (node.kind === SK.TrueKeyword || node.kind === SK.FalseKeyword || node.kind === SK.NullKeyword) return true;
  if (ts.isPrefixUnaryExpression(node) && ts.isNumericLiteral(node.operand)) return true;
  if (ts.isIdentifier(node) && node.text === 'undefined') return true;
  return false;
}

export function enclosing(node, test) {
  for (let p = node.parent; p; p = p.parent) if (test(p)) return p;
  return null;
}

export function enclosingFunction(node) {
  return enclosing(node, isFunctionLike);
}

export function isLoop(node) {
  return ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node);
}

const ITERATOR_METHODS = new Set(['forEach', 'map', 'flatMap', 'filter', 'reduce', 'some', 'every', 'find']);

/**
 * The loop a node runs inside, without leaving the function it belongs to:
 * a for/while statement, or a callback handed to forEach/map and friends.
 * @returns {{ kind: 'statement'|'callback', node: ts.Node } | null}
 */
export function enclosingLoop(node) {
  for (let p = node.parent, child = node; p; child = p, p = p.parent) {
    if (isLoop(p) && p.statement && isInside(node, p.statement)) return { kind: 'statement', node: p };
    if (isFunctionLike(p)) {
      const call = p.parent;
      if (call && ts.isCallExpression(call) && call.arguments.includes(p) && ITERATOR_METHODS.has(methodName(call)) && ts.isPropertyAccessExpression(call.expression)) {
        return { kind: 'callback', node: call };
      }
      return null;
    }
  }
  return null;
}

export function isInside(node, ancestor) {
  for (let p = node; p; p = p.parent) if (p === ancestor) return true;
  return false;
}

/** Decorator nodes on a class, method, property or parameter. */
export function decorators(node) {
  return (ts.canHaveDecorators?.(node) ? ts.getDecorators(node) : undefined) ?? [];
}

/** Name of a decorator: `@Controller('x')` gives "Controller". */
export function decoratorName(decorator) {
  const e = decorator.expression;
  if (ts.isCallExpression(e)) return dotted(e.expression);
  return dotted(e);
}

export function hasDecorator(node, name) {
  return decorators(node).some((d) => decoratorName(d) === name);
}

export function hasModifier(node, kind) {
  return (ts.canHaveModifiers?.(node) ? ts.getModifiers(node) : undefined)?.some((m) => m.kind === kind) ?? false;
}

export function isExported(node) {
  return hasModifier(node, SK.ExportKeyword);
}

export function isAsync(node) {
  return hasModifier(node, SK.AsyncKeyword);
}

/** True when the function returns JSX somewhere: a React component or a render helper. */
export function returnsJsx(fn) {
  if (!fn.body) return false;
  return some(fn.body, (n) => ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n));
}

/** Function declarations and function-valued variables at the top level of a file whose name starts with a capital and that return JSX. */
export function reactComponents(sf) {
  const out = [];
  const consider = (fn, name) => {
    if (name && /^[A-Z]/.test(name) && fn.body && returnsJsx(fn)) out.push({ name, fn });
  };
  for (const statement of sf.statements) {
    if (ts.isFunctionDeclaration(statement)) consider(statement, statement.name?.text ?? (hasModifier(statement, SK.DefaultKeyword) ? 'Default' : ''));
    else if (ts.isVariableStatement(statement)) {
      for (const d of statement.declarationList.declarations) {
        let init = d.initializer;
        // memo(() => ...), forwardRef((props, ref) => ...)
        while (init && ts.isCallExpression(init) && init.arguments.length && /^(React\.)?(memo|forwardRef|observer)$/.test(calleeName(init))) init = init.arguments[0];
        if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) && ts.isIdentifier(d.name)) consider(init, d.name.text);
      }
    } else if (ts.isExportAssignment(statement) && (ts.isArrowFunction(statement.expression) || ts.isFunctionExpression(statement.expression))) {
      consider(statement.expression, 'Default');
    }
  }
  return out;
}

/** Calls to a React hook by name inside a node: `hookCalls(fn, 'useEffect')`. */
export function hookCalls(node, name) {
  return findAll(node, (n) => ts.isCallExpression(n) && new RegExp(`^(React\\.)?${name}$`).test(calleeName(n)));
}

/** Non-blank lines of a node that are not only comments or brackets. */
export function codeLineCount(sf, node) {
  const text = node.getText(sf);
  let count = 0;
  let inBlock = false;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (inBlock) {
      if (line.includes('*/')) inBlock = false;
      continue;
    }
    if (line === '' || line.startsWith('//')) continue;
    if (line.startsWith('/*')) {
      if (!line.includes('*/')) inBlock = true;
      continue;
    }
    count++;
  }
  return count;
}

/** Identifier names used anywhere inside a node. */
export function identifiersIn(node) {
  const names = new Set();
  walk(node, (n) => {
    if (ts.isIdentifier(n)) names.add(n.text);
  });
  return names;
}

/** Property of an object literal by name, or null. */
export function objectProperty(objectLiteral, name) {
  if (!objectLiteral || !ts.isObjectLiteralExpression(objectLiteral)) return null;
  for (const p of objectLiteral.properties) {
    if ((ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === name) return p;
  }
  return null;
}

/** True when an object literal has a spread, so its full set of keys is not known. */
export function hasSpread(objectLiteral) {
  return Boolean(objectLiteral && ts.isObjectLiteralExpression(objectLiteral) && objectLiteral.properties.some((p) => ts.isSpreadAssignment(p)));
}

/** Text of the comments inside a node's source range, joined. */
export function commentsIn(sf, node) {
  const text = node.getFullText(sf);
  const out = [];
  const re = /\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
  let m;
  while ((m = re.exec(text)) !== null) out.push(m[0]);
  return out.join('\n');
}
