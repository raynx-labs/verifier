// Detectors shared by several rule categories: database access, network calls, request handlers.
// Each one errs on the side of saying nothing: a rule that fires wrongly is worse than no rule.

import { calleeName, decoratorName, decorators, dotted, findAll, functionName, hasModifier, isFunctionLike, isInside, methodName, stringValue, templateText, ts, walk } from './ast.mjs';

const SK = ts.SyntaxKind;

const SQL_RE = /^\s*(?:--[^\n]*\n\s*)*(SELECT\s[\s\S]*?\sFROM\s|INSERT\s+(?:OR\s+\w+\s+)?INTO\s|UPDATE\s+[\w."`[\]]+\s+SET\s|DELETE\s+FROM\s|CREATE\s+(?:TABLE|INDEX|VIEW)\s|ALTER\s+TABLE\s|DROP\s+TABLE\s|WITH\s+\w+\s+AS\s*\()/i;

export function looksLikeSql(text) {
  return typeof text === 'string' && text.length >= 12 && SQL_RE.test(text);
}

/** String and template nodes whose text is an SQL statement. Tagged templates are included; see `isTagged`. */
export function sqlStrings(sf) {
  const out = [];
  walk(sf, (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
      const text = templateText(node);
      if (looksLikeSql(text)) out.push({ node, text });
      return false;
    }
    return undefined;
  });
  return out;
}

export function isTagged(node) {
  return Boolean(node.parent && ts.isTaggedTemplateExpression(node.parent) && node.parent.template === node);
}

const BUILTIN_CAPITALS = new Set(['Array', 'Object', 'Promise', 'JSON', 'Math', 'Number', 'String', 'Map', 'Set', 'Date', 'React', 'Buffer', 'Symbol', 'Reflect', 'Intl', 'URL', 'Error', 'RegExp', 'Boolean', 'BigInt', 'THREE', 'Response', 'Request', 'Headers', 'FormData', 'Blob', 'File', 'Proxy', 'WeakMap', 'WeakSet', 'Atomics', 'Function', 'Event', 'Node', 'Element', 'Document', 'Image', 'Audio', 'Notification', 'Worker']);
const STRONG_DB = /^(db|database|pool|knex|sequelize|pg|mysql|mysql2|sqlite|sqlite3|d1|conn|connection|trx|tx|dataSource|entityManager|mongo|mongoose|redisDb)$/i;
const WEAK_DB = /^(client|manager|sql|store|database|session)$/i;
const RAW_METHODS = new Set(['query', 'execute', 'exec', 'prepare', 'raw', 'run', 'all', 'get', 'queryRaw', 'executeRaw', '$queryRaw', '$executeRaw', '$queryRawUnsafe', '$executeRawUnsafe']);
const PRISMA_METHODS = new Set(['findMany', 'findFirst', 'findUnique', 'findFirstOrThrow', 'findUniqueOrThrow', 'create', 'createMany', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany', 'count', 'aggregate', 'groupBy']);
const MODEL_METHODS = new Set(['findOne', 'findAll', 'findByPk', 'findById', 'findByIdAndUpdate', 'findOneAndUpdate', 'findByIdAndDelete', 'findOneAndDelete', 'updateOne', 'updateMany', 'deleteOne', 'deleteMany', 'insertMany', 'countDocuments', 'bulkCreate', 'findAndCountAll', 'findOrCreate', 'findOneBy', 'findBy', 'findAndCount']);
const GENERIC_MODEL_METHODS = new Set(['find', 'create', 'count', 'update', 'destroy', 'save', 'remove', 'aggregate', 'insert', 'delete', 'upsert']);
const REPO_METHODS = new Set([...MODEL_METHODS, ...GENERIC_MODEL_METHODS, 'createQueryBuilder', 'query', 'findOneOrFail', 'softDelete', 'restore', 'exist', 'exists', 'increment', 'decrement']);
const DRIZZLE_METHODS = new Set(['select', 'insert', 'update', 'delete', 'transaction', 'selectDistinct']);

function receiverOf(call) {
  const e = call.expression;
  return ts.isPropertyAccessExpression(e) ? e.expression : null;
}

function lastSegment(node) {
  const name = dotted(node);
  return name ? name.split('.').pop().replace(/\(\)$/, '') : '';
}

/**
 * Calls and strings that read or write a database.
 * @returns {{ node: ts.Node, kind: 'sql'|'orm'|'client', what: string }[]}
 */
export function dataAccess(sf, { importedFromData = () => false } = {}) {
  const hits = [];
  const calls = [];
  walk(sf, (node) => {
    if (!ts.isCallExpression(node)) return;
    const name = calleeName(node);
    const method = methodName(node);
    const receiver = receiverOf(node);
    const last = receiver ? lastSegment(receiver) : '';
    const first = node.arguments[0];
    const firstIsSql = first && looksLikeSql(templateText(first));
    let what = '';
    let kind = 'orm';
    if (/(^|\.)prisma\.\w+\.\w+$/.test(name) && PRISMA_METHODS.has(method)) what = `Prisma call ${name.replace(/^this\./, '')}()`;
    else if (/(^|\.)prisma\.\$(queryRaw|executeRaw)(Unsafe)?$/.test(name)) what = 'raw Prisma query';
    else if (receiver && RAW_METHODS.has(method) && (STRONG_DB.test(last) || /(^|\.)(env\.)?DB$/.test(dotted(receiver)) || (WEAK_DB.test(last) && firstIsSql))) {
      // db.get(key) on a Map-like store is not a query: for the short method names, ask for SQL in the call.
      if (['run', 'all', 'get', 'exec'].includes(method) && !firstIsSql && !/(^|\.)(env\.)?DB$/.test(dotted(receiver)) && !/^(db|database|sqlite|sqlite3|d1)$/i.test(last)) return;
      if (['get', 'all', 'run'].includes(method) && !firstIsSql) return;
      what = `database call ${last}.${method}()`;
      kind = firstIsSql ? 'sql' : 'client';
    } else if (ts.isIdentifier(node.expression) && /^(knex|sql)$/.test(node.expression.text) && node.arguments.length === 1 && stringValue(first) !== null && !looksLikeSql(stringValue(first)) && node.expression.text === 'knex') what = 'query builder call knex()';
    else if (method === 'createQueryBuilder' || method === 'getRepository' || method === 'getMongoRepository') what = `query builder call ${method}()`;
    else if (receiver && /(repository|repo)$/i.test(last) && REPO_METHODS.has(method)) what = `repository call ${last}.${method}()`;
    else if (receiver && ts.isIdentifier(receiver) && /^[A-Z][A-Za-z0-9]*$/.test(receiver.text) && !BUILTIN_CAPITALS.has(receiver.text)
      && (MODEL_METHODS.has(method) || (GENERIC_MODEL_METHODS.has(method) && importedFromData(receiver.text)))) what = `model call ${receiver.text}.${method}()`;
    else if (receiver && /^(db|database|drizzle|tx|trx)$/i.test(last) && DRIZZLE_METHODS.has(method)) what = `query builder call ${last}.${method}()`;
    else if (method === 'collection' && receiver && /^(db|database|mongo|client|firestore)$/i.test(last) && stringValue(first) !== null) what = `collection access ${last}.collection()`;
    else if (method === 'from' && receiver && /supabase/i.test(dotted(receiver)) && stringValue(first) !== null) what = 'Supabase table query';
    if (what) {
      // Report the outermost call of a chain once: db.select().from(x).where(y) is one query.
      calls.push({ node, kind, what });
    }
  });
  for (const hit of calls) {
    if (calls.some((other) => other !== hit && isInside(hit.node, other.node) && isReceiverChain(hit.node, other.node))) continue;
    hits.push(hit);
  }
  for (const { node } of sqlStrings(sf)) {
    if (hits.some((h) => isInside(node, h.node))) continue;
    hits.push({ node, kind: 'sql', what: 'SQL statement' });
  }
  return hits.sort((a, b) => a.node.getStart(sf) - b.node.getStart(sf));
}

/** True when `inner` is part of the receiver chain of `outer`: a.b().c() contains a.b(). */
function isReceiverChain(inner, outer) {
  let e = outer.expression;
  while (e) {
    if (e === inner) return true;
    if (ts.isPropertyAccessExpression(e) || ts.isCallExpression(e) || ts.isNonNullExpression(e) || ts.isAwaitExpression(e) || ts.isParenthesizedExpression(e)) e = e.expression;
    else return false;
  }
  return false;
}

/** For a file: a function telling whether a local name was imported from the project's data layer. */
export function dataImportTest(project, file) {
  const names = new Set();
  for (const item of project.imports.get(file.path) ?? []) {
    const target = item.target ? project.file(item.target) : null;
    const fromData = (target && target.layer === 'data') || /(^|\/)(models?|entities|entity|schemas?)(\/|$)|\.(model|entity|schema)(\.|$)|^(mongoose|sequelize|typeorm)$/.test(item.specifier);
    if (fromData) for (const n of item.names) names.add(n);
  }
  // `default` stands for the local default-import name; resolve it from the file's own import clauses.
  if (file.ast) {
    for (const s of file.ast.statements) {
      if (ts.isImportDeclaration(s) && s.importClause?.name && ts.isStringLiteral(s.moduleSpecifier)) {
        const spec = s.moduleSpecifier.text;
        const target = project.resolveImport(file.path, spec);
        const targetFile = target ? project.file(target) : null;
        if ((targetFile && targetFile.layer === 'data') || /(^|\/)(models?|entities|entity|schemas?)(\/|$)|\.(model|entity|schema)(\.|$)/.test(spec)) names.add(s.importClause.name.text);
      }
    }
  }
  return (name) => names.has(name);
}

const AXIOS_VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'request', 'head']);

/**
 * Calls that go over the network.
 * @returns {{ node: ts.CallExpression, kind: 'fetch'|'axios'|'http', name: string }[]}
 */
export function networkCalls(sf) {
  const instances = new Set(['axios', 'got', 'ky', 'superagent']);
  walk(sf, (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isCallExpression(node.initializer) && /^(axios|got|ky)\.(create|extend)$/.test(calleeName(node.initializer))) instances.add(node.name.text);
  });
  const out = [];
  walk(sf, (node) => {
    if (!ts.isCallExpression(node)) return;
    const name = calleeName(node);
    if (name === 'fetch' || name === 'window.fetch' || name === 'globalThis.fetch') out.push({ node, kind: 'fetch', name });
    else if (instances.has(name) && name !== 'superagent') out.push({ node, kind: 'axios', name });
    else {
      const receiver = receiverOf(node);
      if (receiver && ts.isIdentifier(receiver) && instances.has(receiver.text) && AXIOS_VERBS.has(methodName(node))) out.push({ node, kind: 'axios', name });
      else if (/^(http|https)\.(get|request)$/.test(name)) out.push({ node, kind: 'http', name });
    }
  });
  return out;
}

const HTTP_VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'all', 'use', 'head', 'options']);
const ROUTER_NAMES = /^(app|router|server|fastify|api|route|routes|\w*Router|\w*App|instance)$/;
const NEST_VERBS = new Set(['Get', 'Post', 'Put', 'Patch', 'Delete', 'All', 'Head', 'Options', 'MessagePattern', 'EventPattern']);
const NEXT_EXPORTS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const REQ_NAMES = /^(req|request)$/;
const RES_NAMES = /^(res|response|reply)$/;

/**
 * Functions that answer an HTTP request.
 * @returns {{ fn: ts.Node, name: string, how: string }[]}
 */
export function requestHandlers(sf, path = '') {
  const out = [];
  const seen = new Set();
  const add = (fn, how) => {
    if (!fn || !fn.body || seen.has(fn)) return;
    seen.add(fn);
    out.push({ fn, name: functionName(fn) || how, how });
  };
  const localFunctions = new Map();
  for (const s of sf.statements) {
    if (ts.isFunctionDeclaration(s) && s.name) localFunctions.set(s.name.text, s);
    else if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) if (ts.isIdentifier(d.name) && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))) localFunctions.set(d.name.text, d.initializer);
  }
  walk(sf, (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && HTTP_VERBS.has(node.expression.name.text)) {
      const receiver = lastSegment(node.expression.expression);
      const first = node.arguments[0];
      const routeLike = first && (stringValue(first) !== null ? /^[/*]|^$/.test(stringValue(first)) : ts.isTemplateExpression(first) || ts.isRegularExpressionLiteral(first));
      if (ROUTER_NAMES.test(receiver) && (routeLike || node.expression.name.text === 'use')) {
        for (const arg of node.arguments) {
          if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) add(arg, `${receiver}.${node.expression.name.text}`);
          else if (ts.isIdentifier(arg) && localFunctions.has(arg.text) && routeLike) add(localFunctions.get(arg.text), `${receiver}.${node.expression.name.text}`);
        }
      }
    }
    if (isFunctionLike(node) && node.parameters.length >= 2 && node.parameters.length <= 4) {
      const names = node.parameters.map((p) => (ts.isIdentifier(p.name) ? p.name.text : ''));
      if (REQ_NAMES.test(names[0]) && RES_NAMES.test(names[1])) add(node, 'handler');
    }
    if (ts.isClassDeclaration(node) && decorators(node).some((d) => decoratorName(d) === 'Controller')) {
      for (const member of node.members) {
        if (ts.isMethodDeclaration(member) && decorators(member).some((d) => NEST_VERBS.has(decoratorName(d)))) add(member, 'controller method');
      }
    }
  });
  if (/(^|\/)route\.(ts|js|mjs)$/.test(path) || /(^|\/)pages\/api\//.test(path)) {
    for (const s of sf.statements) {
      if (ts.isFunctionDeclaration(s) && hasModifier(s, SK.ExportKeyword) && (NEXT_EXPORTS.has(s.name?.text ?? '') || hasModifier(s, SK.DefaultKeyword))) add(s, 'route export');
      if (ts.isVariableStatement(s) && hasModifier(s, SK.ExportKeyword)) for (const d of s.declarationList.declarations) if (ts.isIdentifier(d.name) && NEXT_EXPORTS.has(d.name.text) && d.initializer && isFunctionLike(d.initializer)) add(d.initializer, 'route export');
    }
  }
  return out;
}

/** True when a file looks like server-side code: it handles requests or imports a server framework. */
export function isServerFile(file) {
  if (file.layer === 'controllers' || file.layer === 'services' || file.layer === 'data') return true;
  if (file.layer === 'ui') return false;
  return /from\s+['"](express|fastify|koa|hono|@nestjs\/[\w-]+|@hapi\/hapi|node:http|http|restify)['"]|require\(['"](express|fastify|koa|hono|http)['"]\)/.test(file.text);
}

/** Calls in `node` that match one of the given dotted names or a test function. */
export function callsNamed(node, test) {
  const match = typeof test === 'function' ? test : (name) => test.includes(name);
  return findAll(node, (n) => ts.isCallExpression(n) && match(calleeName(n), n));
}
