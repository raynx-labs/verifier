// Performance rules: work that grows with the data, blocks the server, or runs more often than it needs to.
// None of them measure anything. They look for shapes that are slow by construction.

import { calleeName, dotted, enclosing, enclosingLoop, findAll, hasSpread, isFunctionLike, isInside, lineOf, methodName, objectProperty, reactComponents, ts, walk } from '../lib/ast.mjs';
import { dataAccess, dataImportTest, networkCalls, requestHandlers, sqlStrings } from '../lib/detect.mjs';
import { defineRule } from '../lib/engine.mjs';
import { pyLines } from '../lib/python.mjs';

const SK = ts.SyntaxKind;

function bindingNames(name, out = []) {
  if (!name) return out;
  if (ts.isIdentifier(name)) out.push(name.text);
  else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) for (const el of name.elements) if (ts.isBindingElement(el)) bindingNames(el.name, out);
  return out;
}

/** The outermost expression of a call chain: for `a.b().c().d()` and the node `a.b()`, the whole chain. */
function chainTop(node) {
  let top = node;
  for (;;) {
    const p = top.parent;
    if (!p) break;
    if ((ts.isPropertyAccessExpression(p) || ts.isNonNullExpression(p) || ts.isParenthesizedExpression(p)) && p.expression === top) top = p;
    else if (ts.isCallExpression(p) && p.expression === top) top = p;
    else break;
  }
  return top;
}

/** Method names called along a chain, from the given node outward. */
function chainMethods(node) {
  const names = [];
  let top = node;
  for (;;) {
    const p = top.parent;
    if (!p) break;
    if (ts.isPropertyAccessExpression(p) && p.expression === top) {
      names.push(p.name.text);
      top = p;
    } else if ((ts.isCallExpression(p) || ts.isNonNullExpression(p) || ts.isParenthesizedExpression(p)) && p.expression === top) top = p;
    else break;
  }
  return names;
}

function isAwaited(node) {
  const top = chainTop(node);
  return Boolean(top.parent && ts.isAwaitExpression(top.parent));
}

/** Number of items when a loop runs over a short literal list, else null. */
function literalLength(sf, expr) {
  if (!expr) return null;
  if (ts.isArrayLiteralExpression(expr)) return expr.elements.length;
  if (ts.isIdentifier(expr)) {
    let found = null;
    walk(sf, (n) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === expr.text && n.initializer) {
        let init = n.initializer;
        if (ts.isAsExpression(init)) init = init.expression;
        if (ts.isArrayLiteralExpression(init)) found = init.elements.length;
      }
    });
    return found;
  }
  return null;
}

/** A loop that tries the same thing again (for (let attempt...), for (;;)) is not one call per item. */
function isRetryLoop(loop) {
  if (loop.kind !== 'statement') return false;
  const node = loop.node;
  if (ts.isForStatement(node) && !node.condition) return true;
  const names = node.initializer && ts.isVariableDeclarationList(node.initializer) ? node.initializer.declarations.flatMap((d) => bindingNames(d.name)) : [];
  return names.some((n) => /attempt|retr|tries|^try/i.test(n));
}

function loopSource(loop) {
  if (loop.kind === 'callback') return ts.isPropertyAccessExpression(loop.node.expression) ? loop.node.expression.expression : null;
  if (ts.isForOfStatement(loop.node) || ts.isForInStatement(loop.node)) return loop.node.expression;
  return null;
}

function loopLabel(loop) {
  if (loop.kind === 'callback') return `a ${methodName(loop.node)}() callback`;
  if (ts.isForOfStatement(loop.node)) return 'a for...of loop';
  if (ts.isForInStatement(loop.node)) return 'a for...in loop';
  if (ts.isForStatement(loop.node)) return 'a for loop';
  return 'a loop';
}

// ---------------------------------------------------------------------------------------------
// 1. query or network call inside a loop

// prepare(), createQueryBuilder() and friends only describe a query. It runs when it is awaited
// or when a method such as run() ends the chain.
const BUILDER = /\.prepare\(\)$|^query builder call|^collection access|^Supabase/;
const EXECUTORS = new Set(['run', 'all', 'first', 'get', 'execute', 'exec', 'then', 'toArray', 'getMany', 'getOne', 'getRawMany', 'getRawOne', 'getCount', 'raw', 'values', 'single', 'maybeSingle']);

const queryInLoop = defineRule({
  id: 'performance.query-in-loop',
  category: 'performance',
  severity: 'major',
  blocking: false,
  title: 'A database or network call runs once per item in a loop',
  why: 'One call per item means a list of 500 items makes 500 round trips. The page is fast with test data and slow with real data.',
  fix: 'Fetch everything the loop needs in one call before the loop, for example with WHERE id IN (...) or one batch request, and look items up from that result.',
  langs: ['js'],
  doesNotCatch: 'Queries hidden inside a function the loop calls, while loops, loops over a literal list of three items or fewer, retry loops, and migration, seed and command-line files.',
  examples: {
    bad: {
      files: {
        'src/services/orders.service.ts': `import { db } from '../db';

export async function withCustomers(orders) {
  const out = [];
  for (const order of orders) {
    const customer = await db.query('SELECT id, name FROM customers WHERE id = $1', [order.customerId]);
    out.push({ ...order, customer: customer.rows[0] });
  }
  return out;
}
`,
      },
    },
    good: {
      files: {
        'src/services/orders.service.ts': `import { db } from '../db';

export async function withCustomers(orders) {
  const ids = orders.map((o) => o.customerId);
  const customers = await db.query('SELECT id, name FROM customers WHERE id = ANY($1) LIMIT 1000', [ids]);
  const byId = new Map(customers.rows.map((c) => [c.id, c]));
  return orders.map((order) => ({ ...order, customer: byId.get(order.customerId) }));
}
`,
      },
    },
    more: [
      {
        name: 'an ORM call in a map callback',
        expect: 1,
        files: { 'src/services/posts.service.ts': `export function authors(posts, prisma) {\n  return Promise.all(posts.map((post) => prisma.user.findUnique({ where: { id: post.authorId } })));\n}\n` },
      },
      {
        name: 'an awaited fetch in a for loop',
        expect: 1,
        files: { 'src/services/prices.service.ts': `export async function prices(codes) {\n  const out = {};\n  for (const code of codes) {\n    const res = await fetch('https://prices.example.com/' + code, { signal: AbortSignal.timeout(5000) });\n    out[code] = await res.json();\n  }\n  return out;\n}\n` },
      },
      {
        name: 'statements built in a map and sent as one batch',
        expect: 0,
        files: { 'src/services/tags.service.ts': `export async function saveTags(db, tags) {\n  const statements = tags.map((tag) => db.prepare('INSERT INTO tags (name) VALUES (?1)').bind(tag));\n  await db.batch(statements);\n}\n` },
      },
      {
        name: 'a retry loop around one fetch',
        expect: 0,
        files: { 'src/services/retry.service.ts': `export async function getWithRetry(url) {\n  for (let attempt = 1; attempt <= 3; attempt++) {\n    try {\n      return await fetch(url, { signal: AbortSignal.timeout(5000) });\n    } catch (error) {\n      if (attempt === 3) throw error;\n    }\n  }\n}\n` },
      },
      {
        name: 'an optimistic update tried again in a retry loop',
        expect: 0,
        files: { 'src/services/settle.service.ts': `import { db } from '../db';\nexport async function settle(id, compute) {\n  for (let tries = 0; ; tries++) {\n    const stamp = await readStamp(id);\n    const set = await db.query('UPDATE runs SET verdict = $1 WHERE id = $2 AND stamp = $3', [compute(stamp), id, stamp]);\n    if (set.rowCount || tries >= 4) return;\n  }\n}\n` },
      },
      {
        name: 'a loop over a short literal list',
        expect: 0,
        files: { 'src/services/health.service.ts': `import { db } from '../db';\nexport async function tableSizes() {\n  const out = {};\n  for (const table of ['users', 'orders']) {\n    out[table] = await db.query('SELECT COUNT(*) AS n FROM ' + table);\n  }\n  return out;\n}\n` },
      },
      {
        name: 'a migration script is left alone',
        expect: 0,
        files: { 'migrations/002_backfill.js': `export async function up(db, rows) {\n  for (const row of rows) {\n    await db.query('UPDATE users SET slug = $1 WHERE id = $2', [row.slug, row.id]);\n  }\n}\n` },
      },
    ],
  },
  check(ctx) {
    if (ctx.file.isCli) return;
    const sf = ctx.sf;
    const reported = new Set();
    const short = (loop) => {
      const n = literalLength(sf, loopSource(loop));
      return n !== null && n <= 3;
    };
    for (const hit of dataAccess(sf, { importedFromData: dataImportTest(ctx.project, ctx.file) })) {
      let node = hit.node;
      if (!ts.isCallExpression(node)) {
        // a bare SQL string counts only when it is handed to a call
        if (!node.parent || !ts.isCallExpression(node.parent) || !node.parent.arguments.includes(node)) continue;
        node = node.parent;
      }
      const loop = enclosingLoop(node);
      if (!loop) continue;
      if (loop.kind === 'statement' && !(ts.isForOfStatement(loop.node) || ts.isForInStatement(loop.node) || ts.isForStatement(loop.node))) continue;
      if (loop.kind === 'callback' && !['forEach', 'map', 'flatMap', 'filter', 'reduce'].includes(methodName(loop.node))) continue;
      if (short(loop) || isRetryLoop(loop)) continue;
      if (BUILDER.test(hit.what)) {
        const methods = chainMethods(node);
        if (!isAwaited(node) && !methods.some((m) => EXECUTORS.has(m))) continue;
      }
      if (reported.has(loop.node)) continue;
      reported.add(loop.node);
      const top = chainTop(node);
      ctx.report({ node: top, title: `A ${hit.what} runs on every pass of ${loopLabel(loop)}` });
    }
    for (const call of networkCalls(sf)) {
      const loop = enclosingLoop(call.node);
      if (!loop || loop.kind !== 'statement') continue;
      if (!(ts.isForOfStatement(loop.node) || ts.isForInStatement(loop.node) || ts.isForStatement(loop.node))) continue;
      if (!enclosing(call.node, (n) => ts.isAwaitExpression(n) && isInside(n, loop.node.statement))) continue;
      if (short(loop) || reported.has(loop.node)) continue;
      // a retry loop tries the same call again; that is not one call per item
      if (isRetryLoop(loop)) continue;
      const inTry = enclosing(call.node, (n) => ts.isTryStatement(n) && isInside(n, loop.node.statement));
      const leaves = findAll(loop.node.statement, (n) => ts.isReturnStatement(n) || ts.isBreakStatement(n)).some((n) => enclosing(n, isFunctionLike) === enclosing(call.node, isFunctionLike));
      if (inTry && leaves) continue;
      reported.add(loop.node);
      ctx.report({
        node: call.node,
        title: `${call.name}() is awaited on every pass of ${loopLabel(loop)}`,
        fix: 'Ask for all the items in one request if the other service allows it. If it does not, send the requests together with Promise.all and a limit on how many run at once.',
      });
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 2. list read with no limit

const CAPITAL_BUILTINS = new Set(['Array', 'Object', 'Promise', 'JSON', 'Math', 'Number', 'String', 'Map', 'Set', 'Date', 'React', 'Buffer', 'Symbol', 'Reflect', 'Intl', 'URL', 'Error', 'RegExp', 'Boolean', 'BigInt', 'THREE', 'Response', 'Request', 'Headers', 'FormData', 'Children', 'Fragment']);
const AGGREGATE = /^\s*(COUNT|SUM|MAX|MIN|AVG|TOTAL|EXISTS|GROUP_CONCAT|JSON_GROUP_ARRAY|COALESCE\s*\(\s*(COUNT|SUM|MAX|MIN|AVG))\s*\(/i;

/** True when an SQL text reads a whole table: SELECT ... FROM with nothing that narrows or caps the rows. */
export function isUnboundedSelect(sql) {
  const text = sql.replace(/--[^\n]*/g, ' ').replace(/\s+/g, ' ').trim();
  if (!/^SELECT\b/i.test(text)) return false;
  const from = /\bFROM\b/i.exec(text);
  if (!from) return false;
  if (/\b(LIMIT|WHERE|TOP|FETCH\s+FIRST|OFFSET|GROUP\s+BY|HAVING|DISTINCT|UNION)\b/i.test(text)) return false;
  if (text.slice(from.index).includes('${}')) return false; // a later part is filled in at run time
  if (/\b(sqlite_master|sqlite_schema|information_schema|pg_catalog|pragma_\w+)\b/i.test(text)) return false;
  const list = text.slice(6, from.index);
  // every selected item is an aggregate: the answer is one row
  let depth = 0;
  let current = '';
  const items = [];
  for (const c of list) {
    if (c === '(') depth++;
    else if (c === ')') depth--;
    if (c === ',' && depth === 0) {
      items.push(current);
      current = '';
    } else current += c;
  }
  items.push(current);
  if (items.every((item) => AGGREGATE.test(item) || /^\s*(\d+|'[^']*')\s*(AS\s+\w+)?\s*$/i.test(item))) return false;
  return true;
}

function emptyOrNoArgs(call) {
  if (call.arguments.length === 0) return true;
  const first = call.arguments[0];
  return call.arguments.length === 1 && ts.isObjectLiteralExpression(first) && first.properties.length === 0;
}

function lacks(call, keys) {
  if (call.arguments.length === 0) return true;
  const first = call.arguments[0];
  if (call.arguments.length !== 1 || !ts.isObjectLiteralExpression(first) || hasSpread(first)) return false;
  return !keys.some((k) => objectProperty(first, k));
}

const unboundedList = defineRule({
  id: 'performance.unbounded-list',
  category: 'performance',
  severity: 'major',
  blocking: false,
  title: 'A list is read from the database with no limit',
  why: 'The query returns every row in the table. It works with twenty rows and then gets slower every week, until one request loads the whole table into memory.',
  fix: 'Add a limit and a way to ask for the next page, for example LIMIT and OFFSET or a cursor, and cap the page size the caller may ask for.',
  langs: ['js'],
  doesNotCatch: 'Queries with a WHERE clause that still match many rows, queries built from pieces at run time, GROUP BY and DISTINCT queries, and reads done through a helper it does not know.',
  examples: {
    bad: {
      files: {
        'src/repositories/product.repository.ts': `export function listProducts(db) {
  return db.query('SELECT id, name, price FROM products ORDER BY name');
}
`,
      },
    },
    good: {
      files: {
        'src/repositories/product.repository.ts': `export function listProducts(db, page: number, pageSize: number) {
  const size = Math.min(pageSize, 100);
  return db.query('SELECT id, name, price FROM products ORDER BY name LIMIT $1 OFFSET $2', [size, (page - 1) * size]);
}
`,
      },
    },
    more: [
      {
        name: 'the task requires pagination, so the finding blocks',
        expect: 1,
        profile: { requires: { pagination: true } },
        files: { 'src/repositories/user.repository.ts': `export const allUsers = (prisma) => prisma.user.findMany();\n` },
      },
      {
        name: 'ORM reads with no limit',
        expect: 3,
        files: { 'src/services/catalog.service.ts': `import { Product } from '../models/product';\nexport const a = (prisma) => prisma.product.findMany({ orderBy: { name: 'asc' } });\nexport const b = () => Product.find({});\nexport const c = (productRepository) => productRepository.find();\n` },
      },
      {
        name: 'ORM reads that are capped or narrowed',
        expect: 0,
        files: { 'src/services/catalog.service.ts': `import { Product } from '../models/product';\nexport const a = (prisma, page) => prisma.product.findMany({ take: 20, skip: page * 20 });\nexport const b = () => Product.find().limit(50);\nexport const c = (productRepository) => productRepository.find({ take: 50 });\nexport const d = (prisma, id) => prisma.product.findMany({ where: { ownerId: id } });\nexport const e = (items) => items.find((i) => i.ok);\n` },
      },
      {
        name: 'counts, filtered reads and run-time pieces are not judged',
        expect: 0,
        files: { 'src/repositories/stats.repository.ts': `export const a = (db) => db.query('SELECT COUNT(*) AS n FROM orders');\nexport const b = (db, id) => db.query('SELECT id, total FROM orders WHERE user_id = $1', [id]);\nexport const c = (db, where) => db.query(\`SELECT id FROM orders \${where} ORDER BY id\`);\nexport const d = (db) => db.query('SELECT status, COUNT(*) FROM orders GROUP BY status');\n` },
      },
    ],
  },
  check(ctx) {
    if (ctx.file.isCli) return;
    const sf = ctx.sf;
    const blocking = ctx.requires.pagination === true ? true : undefined;
    const emit = (node, title) => ctx.report({ node, title, ...(blocking ? { blocking } : {}) });
    for (const { node, text } of sqlStrings(sf)) {
      if (!isUnboundedSelect(text)) continue;
      // text joined with + or kept in a let may get its LIMIT later
      if (node.parent && ts.isBinaryExpression(node.parent)) continue;
      const decl = node.parent && ts.isVariableDeclaration(node.parent) ? node.parent : null;
      if (decl && ts.isVariableDeclarationList(decl.parent) && !(decl.parent.flags & ts.NodeFlags.Const)) continue;
      const table = /\bFROM\s+([\w."`[\]]+)/i.exec(text)?.[1] ?? 'the table';
      emit(node, `This query reads every row of ${table.replace(/["`[\]]/g, '')}`);
    }
    walk(sf, (node) => {
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
      const name = calleeName(node);
      const method = node.expression.name.text;
      const receiver = node.expression.expression;
      const capped = chainMethods(node).some((m) => /^(limit|take|paginate|skip|cursor|stream|countDocuments|count|first|findOne)$/.test(m));
      if (capped) return;
      if (/(^|\.)prisma\.\w+\.findMany$/.test(name)) {
        if (lacks(node, ['take', 'where', 'cursor'])) emit(node, `${name.replace(/^this\./, '')}() has no take, so it returns every row`);
      } else if (ts.isIdentifier(receiver) && /^[A-Z][A-Za-z0-9]*$/.test(receiver.text) && !CAPITAL_BUILTINS.has(receiver.text)) {
        if (method === 'find' && emptyOrNoArgs(node)) emit(node, `${receiver.text}.find() has no filter and no limit, so it returns every record`);
        else if (method === 'findAll' && lacks(node, ['limit', 'where'])) emit(node, `${receiver.text}.findAll() has no limit, so it returns every record`);
      } else if (/(repository|repo)$/i.test(dotted(receiver).split('.').pop() ?? '') && method === 'find') {
        if (emptyOrNoArgs(node) || lacks(node, ['take', 'where'])) emit(node, `${dotted(receiver).split('.').pop()}.find() has no take, so it returns every record`);
      }
    });
  },
});

// ---------------------------------------------------------------------------------------------
// 3. SELECT *

const STAR = /\bSELECT\s+(?:DISTINCT\s+)?(?:[\w"`]+\.)?\*(?=\s|,|$)/i;

const selectStar = defineRule({
  id: 'performance.select-star',
  category: 'performance',
  severity: 'minor',
  blocking: false,
  title: 'A query selects every column with SELECT *',
  why: 'The database sends every column, including large ones the code never reads, and a column added later shows up in answers without anyone deciding it should.',
  fix: 'List the columns the code uses, for example SELECT id, name, price.',
  langs: ['js', 'python'],
  doesNotCatch: 'COUNT(*), queries built by an ORM, and SQL kept in .sql files, migrations, seeds and scripts.',
  examples: {
    bad: {
      files: {
        'src/repositories/user.repository.ts': `export function findUser(db, id: string) {
  return db.query('SELECT * FROM users WHERE id = $1', [id]);
}
`,
      },
    },
    good: {
      files: {
        'src/repositories/user.repository.ts': `export function findUser(db, id: string) {
  return db.query('SELECT id, name, email FROM users WHERE id = $1', [id]);
}
`,
      },
    },
    more: [
      {
        name: 'COUNT(*) and RETURNING * are not SELECT *',
        expect: 0,
        files: { 'src/repositories/a.repository.ts': `export const n = (db) => db.query('SELECT COUNT(*) AS n FROM users WHERE active = 1');\nexport const add = (db, name) => db.query('INSERT INTO users (name) VALUES ($1) RETURNING *', [name]);\n` },
      },
      {
        name: 'a joined table star',
        expect: 1,
        files: { 'src/repositories/a.repository.ts': 'export const list = (db, id) => db.query(`SELECT o.*, u.name FROM orders o JOIN users u ON u.id = o.user_id WHERE u.id = $1 LIMIT 50`, [id]);\n' },
      },
      {
        name: 'python query string',
        expect: 1,
        files: { 'src/report.py': `def load(cur, day):\n    cur.execute("SELECT * FROM visits WHERE day = %s", (day,))\n    return cur.fetchall()\n` },
      },
    ],
  },
  check(ctx) {
    if (ctx.file.isCli && ctx.file.lang === 'js') return;
    if (ctx.file.lang === 'python') {
      if (/(^|\/)(migrations?|seeds?|alembic)\//.test(ctx.file.path)) return;
      for (const row of pyLines(ctx.file.text)) {
        // single-line strings are kept in row.code; the body of a triple-quoted string is only in row.raw
        const inLongString = row.inString || /"""|'''/.test(row.raw);
        if (STAR.test(row.code) || (inLongString && STAR.test(row.raw) && !row.raw.trim().startsWith('#'))) {
          ctx.report({ line: row.n, evidence: row.raw.trim(), title: 'This query selects every column with SELECT *' });
        }
      }
      return;
    }
    for (const { node, text } of sqlStrings(ctx.sf)) {
      if (STAR.test(text)) ctx.report({ node });
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 4. synchronous work inside a request handler

const SYNC_ROOTS = /^(fs|fsSync|child_process|cp|childProcess|crypto|bcrypt|bcryptjs|zlib)$/;
const SYNC_BARE = new Set(['readFileSync', 'writeFileSync', 'appendFileSync', 'readdirSync', 'mkdirSync', 'copyFileSync', 'rmSync', 'unlinkSync', 'renameSync', 'execSync', 'spawnSync', 'execFileSync', 'pbkdf2Sync', 'scryptSync', 'randomFillSync', 'generateKeyPairSync', 'hashSync', 'compareSync', 'genSaltSync', 'gzipSync', 'gunzipSync', 'deflateSync', 'inflateSync', 'brotliCompressSync', 'brotliDecompressSync']);
const CHEAP_SYNC = new Set(['existsSync', 'accessSync', 'statSync', 'lstatSync', 'realpathSync', 'randomBytes', 'randomUUID', 'createHash', 'timingSafeEqual']);

const syncIoInHandler = defineRule({
  id: 'performance.sync-io-in-handler',
  category: 'performance',
  severity: 'major',
  blocking: false,
  title: 'A request handler does blocking file, process or crypto work',
  why: 'Node serves all requests on one thread. While a Sync call runs, every other request waits, so one slow disk read or password hash freezes the whole server.',
  fix: 'Use the async version and await it, for example fs.promises.readFile or bcrypt.hash. If the data never changes, read it once when the server starts.',
  langs: ['js'],
  doesNotCatch: 'Sync calls made in a helper the handler calls, cheap checks such as existsSync, and work done once at start-up outside any handler.',
  examples: {
    bad: {
      files: {
        'src/routes/terms.js': `import fs from 'node:fs';

export function terms(req, res) {
  const html = fs.readFileSync('./content/terms.html', 'utf8');
  res.send(html);
}
`,
      },
    },
    good: {
      files: {
        'src/routes/terms.js': `import { readFile } from 'node:fs/promises';

export async function terms(req, res) {
  const html = await readFile('./content/terms.html', 'utf8');
  res.send(html);
}
`,
      },
    },
    more: [
      {
        name: 'a password hash in an Express route',
        expect: 1,
        files: { 'src/app.js': `import express from 'express';\nimport bcrypt from 'bcrypt';\nconst app = express();\napp.post('/signup', (req, res) => {\n  const hash = bcrypt.hashSync(req.body.password, 12);\n  res.json({ hash });\n});\n` },
      },
      {
        name: 'a NestJS controller method',
        expect: 1,
        files: { 'src/export/export.controller.ts': `import { Controller, Get } from '@nestjs/common';\nimport { execSync } from 'node:child_process';\n\n@Controller('export')\nexport class ExportController {\n  @Get()\n  run() {\n    return execSync('tar -cz data').toString('base64');\n  }\n}\n` },
      },
      {
        name: 'reading a file once at start-up',
        expect: 0,
        files: { 'src/routes/terms.js': `import fs from 'node:fs';\nconst html = fs.readFileSync('./content/terms.html', 'utf8');\nexport function terms(req, res) {\n  res.send(html);\n}\n` },
      },
      {
        name: 'cheap checks and async calls in a handler',
        expect: 0,
        files: { 'src/routes/file.js': `import fs from 'node:fs';\nexport async function file(req, res) {\n  if (!fs.existsSync('./data')) return res.sendStatus(404);\n  res.send(await fs.promises.readFile('./data/a.txt', 'utf8'));\n}\n` },
      },
    ],
  },
  check(ctx) {
    if (ctx.file.isCli) return;
    const sf = ctx.sf;
    const seen = new Set();
    for (const handler of requestHandlers(sf, ctx.file.path)) {
      walk(handler.fn.body, (node) => {
        if (!ts.isCallExpression(node) || seen.has(node)) return;
        const name = calleeName(node);
        const method = methodName(node);
        if (!/Sync$/.test(method) || CHEAP_SYNC.has(method)) return;
        const root = name.includes('.') ? name.split('.')[0] : '';
        if (root ? !SYNC_ROOTS.test(root) : !SYNC_BARE.has(method)) return;
        seen.add(node);
        ctx.report({ node, title: `${name}() blocks the server while the handler ${handler.name} runs` });
      });
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 5. derived data recomputed on every render

const PASSES = new Set(['filter', 'map', 'flatMap', 'reduce', 'reduceRight', 'sort', 'toSorted']);
const HEAVY = new Set(['sort', 'toSorted', 'reduce', 'reduceRight']);

/** Array passes along the receiver chain that ends at `call`, innermost first, and the expression the chain starts from. */
function arrayChain(call) {
  const methods = [];
  let e = call;
  while (e) {
    if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && PASSES.has(e.expression.name.text)) {
      methods.unshift(e.expression.name.text);
      e = e.expression.expression;
    } else if (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e)) e = e.expression;
    else break;
  }
  return { methods, root: e };
}

const missingMemo = defineRule({
  id: 'performance.missing-memo',
  category: 'performance',
  severity: 'suggestion',
  blocking: false,
  title: 'A list is sorted, reduced or filtered again on every render',
  why: 'The component body runs on every render, so this work is repeated each time anything in the component changes, even when the list itself is the same. With long lists typing and scrolling start to lag.',
  fix: 'Wrap the calculation in useMemo and list the values it depends on. Skip this if the list is always short.',
  langs: ['js'],
  doesNotCatch: 'Calculations written straight inside the JSX or below an early return, work hidden in a helper function, and projects that use the React Compiler, which does this on its own.',
  examples: {
    bad: {
      files: {
        'src/components/Leaderboard.tsx': `export function Leaderboard({ players, query }) {
  const visible = players.filter((p) => p.name.includes(query)).sort((a, b) => b.score - a.score);
  return <ol>{visible.map((p) => <li key={p.id}>{p.name}</li>)}</ol>;
}
`,
      },
    },
    good: {
      files: {
        'src/components/Leaderboard.tsx': `import { useMemo } from 'react';

export function Leaderboard({ players, query }) {
  const visible = useMemo(
    () => players.filter((p) => p.name.includes(query)).sort((a, b) => b.score - a.score),
    [players, query],
  );
  return <ol>{visible.map((p) => <li key={p.id}>{p.name}</li>)}</ol>;
}
`,
      },
    },
    more: [
      {
        name: 'one map over props is ordinary rendering',
        expect: 0,
        files: { 'src/components/Tags.tsx': `export function Tags({ tags }) {\n  const labels = tags.map((t) => t.label);\n  return <p>{labels.join(', ')}</p>;\n}\n` },
      },
      {
        name: 'a reduce over state',
        expect: 1,
        files: { 'src/components/Cart.tsx': `import { useState } from 'react';\nexport function Cart() {\n  const [items, setItems] = useState([]);\n  const total = items.reduce((sum, i) => sum + i.price, 0);\n  return <button onClick={() => setItems([])}>{total}</button>;\n}\n` },
      },
      {
        name: 'a chain over a constant, and work inside a handler',
        expect: 0,
        files: { 'src/components/Menu.tsx': `const LINKS = [{ href: '/', label: 'Home', on: true }];\nexport function Menu({ onPick }) {\n  const shown = LINKS.filter((l) => l.on).map((l) => l.label);\n  const pick = (list) => onPick(list.filter(Boolean).sort());\n  return <nav onClick={() => pick(shown)}>{shown.join(' ')}</nav>;\n}\n` },
      },
      {
        name: 'below an early return a hook is not allowed, so nothing is suggested',
        expect: 0,
        files: { 'src/components/People.tsx': `export function People({ data }) {\n  if (!data) return <p>Loading</p>;\n  const teams = data.users.map((u) => u.team).filter(Boolean).sort();\n  return <p>{teams.join(', ')}</p>;\n}\n` },
      },
      {
        name: 'the file opts out of manual memoisation',
        expect: 0,
        files: { 'src/components/Cart.tsx': `'use memo';\nexport function Cart({ items }) {\n  const total = items.reduce((sum, i) => sum + i.price, 0);\n  return <b>{total}</b>;\n}\n` },
      },
    ],
  },
  check(ctx) {
    const sf = ctx.sf;
    if (/['"]use (no )?memo['"]/.test(ctx.file.text)) return;
    for (const { name, fn } of reactComponents(sf)) {
      if (!ts.isBlock(fn.body)) continue;
      // names that hold props or state
      const inputs = new Set();
      for (const p of fn.parameters) for (const b of bindingNames(p.name)) inputs.add(b);
      for (const s of fn.body.statements) {
        if (!ts.isVariableStatement(s)) continue;
        for (const d of s.declarationList.declarations) {
          if (d.initializer && ts.isCallExpression(d.initializer) && /^(React\.)?use[A-Z]/.test(calleeName(d.initializer)) && !/^(React\.)?use(Memo|Callback|Ref|Id)$/.test(calleeName(d.initializer))) {
            for (const b of bindingNames(d.name)) if (!/^set[A-Z]/.test(b)) inputs.add(b);
          }
        }
      }
      if (inputs.size === 0) continue;
      for (const s of fn.body.statements) {
        // a hook cannot be called after an early return, so useMemo is not an option below one
        if (ts.isReturnStatement(s) || (ts.isIfStatement(s) && findAll(s, (n) => ts.isReturnStatement(n) && enclosing(n, isFunctionLike) === fn).length > 0)) break;
        if (!ts.isVariableStatement(s)) continue;
        for (const d of s.declarationList.declarations) {
          let init = d.initializer;
          if (!init) continue;
          while (ts.isParenthesizedExpression(init) || ts.isAsExpression(init) || ts.isNonNullExpression(init)) init = init.expression;
          if (!ts.isCallExpression(init)) continue;
          const { methods, root } = arrayChain(init);
          if (!(methods.some((m) => HEAVY.has(m)) || methods.length >= 2)) continue;
          if (!root) continue;
          const rootNames = findAll(root, (n) => ts.isIdentifier(n) && !(n.parent && ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)).map((n) => n.text);
          if (isFunctionLike(root) || !rootNames.some((n) => inputs.has(n))) continue;
          const what = methods.some((m) => HEAVY.has(m)) ? methods.find((m) => HEAVY.has(m)) : methods.join(' and ');
          ctx.report({ node: d, title: `${name} runs ${what}() over ${rootNames.find((n) => inputs.has(n))} on every render` });
        }
      }
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 6. cache writes that never expire

const REDIS_NAME = /redis|memcache/i;
const CACHE_NAME = /redis|kv|cache|memcache/i;
const REDIS_IMPORT = /from\s+['"](redis|ioredis|memcached|memjs|@upstash\/redis|@vercel\/kv|@redis\/client|keyv)['"]|require\(['"](redis|ioredis|memcached|memjs)['"]\)/;

function lastName(node) {
  return dotted(node).split('.').pop()?.replace(/\(\)$/, '') ?? '';
}

const cacheWithoutExpiry = defineRule({
  id: 'performance.cache-without-expiry',
  category: 'performance',
  severity: 'major',
  blocking: false,
  title: 'A value is written to a cache with no expiry',
  why: 'An entry with no expiry stays until someone deletes it. The cache keeps growing, and readers keep getting the old value after the real data has changed.',
  fix: 'Give every cache write a lifetime, for example redis.set(key, value, { EX: 300 }) or expirationTtl on KV. For an in-memory Map, cap its size or delete old entries.',
  langs: ['js'],
  doesNotCatch: 'Caches reached through a wrapper with its own default lifetime, the browser Cache API, and Maps that are trimmed in another file.',
  examples: {
    bad: {
      files: {
        'src/services/profile.service.ts': `import { createClient } from 'redis';

const redis = createClient();

export async function cacheProfile(id: string, profile: object) {
  await redis.set('profile:' + id, JSON.stringify(profile));
}
`,
      },
    },
    good: {
      files: {
        'src/services/profile.service.ts': `import { createClient } from 'redis';

const redis = createClient();

export async function cacheProfile(id: string, profile: object) {
  await redis.set('profile:' + id, JSON.stringify(profile), { EX: 300 });
}
`,
      },
    },
    more: [
      {
        name: 'set followed by expire on the same client',
        expect: 0,
        files: { 'src/services/a.service.js': `export async function put(redis, key, value) {\n  await redis.set(key, value);\n  await redis.expire(key, 60);\n}\n` },
      },
      {
        name: 'a Map is not a remote cache, and this one is trimmed',
        expect: 0,
        files: { 'src/services/a.service.js': `const cache = new Map();\nexport function remember(key, value) {\n  if (cache.size > 500) cache.clear();\n  cache.set(key, value);\n}\n` },
      },
      {
        name: 'a module-level Map that only grows',
        expect: 1,
        files: { 'src/services/a.service.js': `const priceCache = new Map();\nexport async function price(id) {\n  if (priceCache.has(id)) return priceCache.get(id);\n  const value = await loadPrice(id);\n  priceCache.set(id, value);\n  return value;\n}\n` },
      },
      {
        name: 'Cloudflare KV without and with a lifetime',
        expect: 1,
        files: { 'src/services/session.service.ts': `export async function save(env, id, data) {\n  await env.SESSIONS_KV.put(id, JSON.stringify(data));\n  await env.SESSIONS_KV.put(id + ':meta', '1', { expirationTtl: 3600 });\n}\n` },
      },
      {
        name: 'a cache object of unknown kind is not judged',
        expect: 0,
        files: { 'src/services/a.service.ts': `export class Rates {\n  constructor(private cache) {}\n  save(key: string, value: number) {\n    return this.cache.set(key, value);\n  }\n}\n` },
      },
    ],
  },
  check(ctx) {
    const sf = ctx.sf;
    const text = ctx.file.text;
    const usesRedis = REDIS_IMPORT.test(text) || /new\s+(Redis|IORedis|Memcached)\s*\(|\bcreateClient\s*\(/.test(text);
    const usesCacheApi = /\bcaches\.(default|open)\b/.test(text);
    // names bound to a local collection or to a cache library that manages its own lifetime
    const local = new Map();
    walk(sf, (n) => {
      if ((ts.isVariableDeclaration(n) || ts.isPropertyDeclaration(n)) && n.name && ts.isIdentifier(n.name) && n.initializer && ts.isNewExpression(n.initializer)) {
        local.set(n.name.text, { kind: dotted(n.initializer.expression), node: n });
      }
    });
    walk(sf, (node) => {
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
      const method = node.expression.name.text;
      const receiver = node.expression.expression;
      const name = lastName(receiver);
      if (method === 'set' && node.arguments.length === 2 && !node.arguments.some((a) => ts.isSpreadElement(a))) {
        if (local.has(name)) return;
        if (!(REDIS_NAME.test(name) || (CACHE_NAME.test(name) && usesRedis))) return;
        const scope = enclosing(node, isFunctionLike) ?? sf;
        const expires = findAll(scope, (n) => ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && /^(expire|expireAt|pexpire|pexpireAt)$/i.test(n.expression.name.text) && dotted(n.expression.expression) === dotted(receiver)).length > 0;
        if (!expires) ctx.report({ node, title: `${name}.set() stores the value with no expiry` });
      } else if (method === 'put' && node.arguments.length >= 2 && node.arguments.length <= 3 && !local.has(name)) {
        // Workers KV. The browser Cache API also has put(), but its lifetime comes from the response headers.
        const kvLike = /kv/i.test(name) || (/cache/i.test(name) && !usesCacheApi && /\bKV\b|KVNamespace/.test(text));
        if (!kvLike) return;
        const options = node.arguments[2];
        if (options && (!ts.isObjectLiteralExpression(options) || hasSpread(options) || objectProperty(options, 'expirationTtl') || objectProperty(options, 'expiration'))) return;
        ctx.report({ node, title: `${name}.put() stores the value with no expiry`, fix: 'Pass a lifetime as the third argument, for example { expirationTtl: 3600 } for one hour.' });
      }
    });
    // a module-level Map used as a cache that is written and never trimmed
    for (const s of sf.statements) {
      if (!ts.isVariableStatement(s)) continue;
      for (const d of s.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !d.initializer || !ts.isNewExpression(d.initializer) || dotted(d.initializer.expression) !== 'Map') continue;
        const name = d.name.text;
        if (!/cache|memo/i.test(name)) continue;
        const uses = findAll(sf, (n) => ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === name).map((n) => n.name.text);
        if (!uses.includes('set')) continue;
        if (uses.some((u) => /^(delete|clear|size)$/.test(u))) continue;
        // handed to something else that may trim it
        const passed = findAll(sf, (n) => ts.isCallExpression(n) && n.arguments.some((a) => ts.isIdentifier(a) && a.text === name)).length > 0;
        const exported = (ts.getModifiers(s) ?? []).some((m) => m.kind === SK.ExportKeyword);
        if (passed || exported) continue;
        ctx.report({
          node: d,
          line: lineOf(sf, d),
          severity: 'minor',
          title: `The in-memory cache ${name} only grows: entries are added and never removed`,
          why: 'Every new key stays in memory for as long as the process runs. On a long-running server that is a slow memory leak, and old values are served for ever.',
          fix: 'Remove entries when they get old or when the Map passes a size limit, or use a small LRU cache with a maximum size and a lifetime.',
        });
      }
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 7. large dependencies imported whole

const NAMESPACE_HEAVY = /^(react-icons(\/.+)?|@mui\/icons-material|@mui\/material|date-fns|ramda|lucide-react|@fortawesome\/free-(solid|regular|brands)-svg-icons)$/;

const largeImport = defineRule({
  id: 'performance.large-import',
  category: 'performance',
  severity: 'minor',
  blocking: false,
  title: 'A large library is imported whole',
  why: 'Importing the whole library puts all of it into the bundle the browser downloads, even when the code uses one function. The page gets heavier and slower to start.',
  fix: 'Import only what is used, for example import debounce from "lodash/debounce", or switch to a smaller library that does the one job.',
  langs: ['js'],
  doesNotCatch: 'Libraries outside its short list, and three.js: import * as THREE from "three" is the normal way to use it and is never reported.',
  examples: {
    bad: {
      files: {
        'src/components/Search.tsx': `import _ from 'lodash';

export function Search({ onChange }) {
  return <input onChange={_.debounce(onChange, 300)} />;
}
`,
      },
    },
    good: {
      files: {
        'src/components/Search.tsx': `import debounce from 'lodash/debounce';

export function Search({ onChange }) {
  return <input onChange={debounce(onChange, 300)} />;
}
`,
      },
    },
    more: [
      {
        name: 'three.js as a namespace is fine',
        expect: 0,
        files: { 'src/components/Scene.tsx': `import * as THREE from 'three';\nexport function Scene() {\n  const v = new THREE.Vector3();\n  return <p>{v.x}</p>;\n}\n` },
      },
      {
        name: 'moment and an icon set as a namespace',
        expect: 2,
        files: { 'src/components/When.tsx': `import moment from 'moment';\nimport * as Icons from 'react-icons/fa';\nexport function When({ at }) {\n  return <span><Icons.FaClock />{moment(at).fromNow()}</span>;\n}\n` },
      },
      {
        name: 'named imports and type imports',
        expect: 0,
        files: { 'src/components/When.tsx': `import { format } from 'date-fns';\nimport { FaClock } from 'react-icons/fa';\nimport type { DebouncedFunc } from 'lodash';\nimport debounce from 'lodash-es/debounce';\nexport function When({ at }) {\n  return <span><FaClock />{format(at, 'PP')}</span>;\n}\n` },
      },
      {
        name: 'lodash on a server is not a bundle problem, the old AWS SDK is',
        expect: 1,
        files: { 'src/services/files.service.js': `import _ from 'lodash';\nimport AWS from 'aws-sdk';\nexport const s3 = new AWS.S3();\nexport const pick = (o) => _.pick(o, ['a']);\n` },
      },
    ],
  },
  check(ctx) {
    const sf = ctx.sf;
    const browser = ctx.file.ext === 'tsx' || ctx.file.ext === 'jsx' || ctx.file.layer === 'ui' || ctx.file.isJsx;
    for (const s of sf.statements) {
      if (!ts.isImportDeclaration(s) || !ts.isStringLiteral(s.moduleSpecifier)) continue;
      const clause = s.importClause;
      if (!clause || clause.isTypeOnly) continue;
      const spec = s.moduleSpecifier.text;
      const namespace = Boolean(clause.namedBindings && ts.isNamespaceImport(clause.namedBindings));
      const named = clause.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings.elements.filter((e) => !e.isTypeOnly) : [];
      const hasDefault = Boolean(clause.name);
      if (spec === 'aws-sdk') {
        ctx.report({ node: s, title: 'The whole AWS SDK version 2 is imported', why: 'Version 2 of the AWS SDK loads every service client at once. That adds seconds to a cold start and megabytes to the package.', fix: 'Use the version 3 client for the one service you need, for example @aws-sdk/client-s3.' });
        continue;
      }
      if (!browser) continue;
      if (spec === 'lodash' && (hasDefault || namespace || named.length)) {
        ctx.report({ node: s, title: 'All of lodash is imported' });
      } else if ((spec === 'moment' || spec === 'moment-timezone') && (hasDefault || namespace)) {
        ctx.report({ node: s, title: `${spec} is imported, a large date library`, fix: 'Use the built-in Intl.DateTimeFormat, or a small library such as date-fns or dayjs with named imports.' });
      } else if (namespace && NAMESPACE_HEAVY.test(spec)) {
        ctx.report({ node: s, title: `Everything in ${spec} is imported under one name`, fix: `Import the pieces by name, for example import { Thing } from "${spec}", so the bundler can leave the rest out.` });
      }
    }
    walk(sf, (node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require' && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === 'aws-sdk') {
        ctx.report({ node, title: 'The whole AWS SDK version 2 is imported', why: 'Version 2 of the AWS SDK loads every service client at once. That adds seconds to a cold start and megabytes to the package.', fix: 'Use the version 3 client for the one service you need, for example @aws-sdk/client-s3.' });
      }
    });
  },
});

export default [queryInLoop, unboundedList, selectStar, syncIoInHandler, missingMemo, cacheWithoutExpiry, largeImport];
