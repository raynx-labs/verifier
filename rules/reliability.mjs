// Reliability rules: what happens when something fails, hangs or is left open.
// Every rule here prefers silence to a doubtful report.

import { calleeName, dotted, enclosing, enclosingLoop, findAll, functionName, hasSpread, hookCalls, identifiersIn, isAsync, isFunctionLike, isInside, isLiteral, lineOf, methodName, objectProperty, reactComponents, ts, walk } from '../lib/ast.mjs';
import { dataAccess, isServerFile, networkCalls } from '../lib/detect.mjs';
import { defineRule } from '../lib/engine.mjs';
import { pyFunctions, pyLines } from '../lib/python.mjs';
import { stripComments } from '../lib/text.mjs';

const SK = ts.SyntaxKind;

/** Descendants of `root` that satisfy `test`, without entering functions nested inside it. */
function findOwn(root, test) {
  const out = [];
  walk(root, (n) => {
    if (n !== root && isFunctionLike(n)) return false;
    if (test(n)) out.push(n);
    return undefined;
  });
  return out;
}

function hasComment(sf, node) {
  const text = node.getText(sf);
  return stripComments(text, 'js').length !== text.length;
}

function isEffectCallback(fn) {
  const call = fn.parent;
  return Boolean(call && ts.isCallExpression(call) && call.arguments[0] === fn && /^(React\.)?use(Layout|Insertion)?Effect$/.test(calleeName(call)));
}

function inEffect(node) {
  return Boolean(enclosing(node, (n) => isFunctionLike(n) && isEffectCallback(n)));
}

/** Binding names introduced by a declaration name (identifier or destructuring pattern). */
function bindingNames(name, out = []) {
  if (!name) return out;
  if (ts.isIdentifier(name)) out.push(name.text);
  else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) for (const el of name.elements) if (ts.isBindingElement(el)) bindingNames(el.name, out);
  return out;
}

function pyHasComment(row) {
  return row.raw.trimEnd() !== row.code;
}

// ---------------------------------------------------------------------------------------------
// 1. empty catch

const emptyCatch = defineRule({
  id: 'reliability.empty-catch',
  category: 'reliability',
  severity: 'major',
  blocking: false,
  title: 'An error is caught and thrown away',
  why: 'When the catch block is empty the program carries on as if nothing failed. The real cause is gone by the time someone notices wrong data or a blank screen.',
  fix: 'Log the error, show it to the user, or rethrow it. If ignoring it is right, write a comment inside the block that says why.',
  langs: ['js', 'python'],
  doesNotCatch: 'Catch blocks that hold a comment explaining why the error is ignored, and handlers written as .catch(() => undefined) or .catch(() => null).',
  examples: {
    bad: {
      files: {
        'src/settings.js': `export function loadSettings(raw) {
  let settings = {};
  try {
    settings = readSettings(raw);
  } catch (error) {}
  return settings;
}
`,
      },
    },
    good: {
      files: {
        'src/settings.js': `export function loadSettings(raw) {
  try {
    return readSettings(raw);
  } catch (error) {
    console.error('Could not read settings', error);
    throw error;
  }
}
`,
      },
    },
    more: [
      {
        name: 'a comment inside the block explains the choice',
        expect: 0,
        files: { 'src/a.ts': `export function f(p: string) {\n  try {\n    remove(p);\n  } catch {\n    // the file may already be gone, which is what we want\n  }\n}\n` },
      },
      {
        name: 'promise chain with an empty handler',
        expect: 1,
        files: { 'src/a.ts': `export function save(data) {\n  return send(data).catch(() => {});\n}\n` },
      },
      {
        name: 'promise chain with a noop handler',
        expect: 1,
        files: { 'src/a.js': `const noop = () => {};\nexport function ping() {\n  call().catch(noop);\n}\n` },
      },
      {
        name: 'promise chain that logs',
        expect: 0,
        files: { 'src/a.ts': `export function save(data) {\n  return send(data).catch((e) => console.error(e));\n}\n` },
      },
      {
        name: 'python except pass',
        expect: 2,
        files: { 'src/job.py': `def run(path):\n    try:\n        work(path)\n    except Exception:\n        pass\n    try:\n        other(path)\n    except: pass\n` },
      },
      {
        name: 'python except pass with a comment',
        expect: 0,
        files: { 'src/job.py': `def run(path):\n    try:\n        os.remove(path)\n    except FileNotFoundError:\n        pass  # already gone\n` },
      },
      {
        name: 'python except with a real body',
        expect: 0,
        files: { 'src/job.py': `def run(path):\n    try:\n        work(path)\n    except ValueError as error:\n        log.warning("bad %s", error)\n        raise\n` },
      },
    ],
  },
  check(ctx) {
    if (ctx.file.lang === 'python') return pythonEmptyExcept(ctx);
    const sf = ctx.sf;
    const emptyLocals = new Set();
    walk(sf, (node) => {
      if (isFunctionLike(node) && node.body && ts.isBlock(node.body) && node.body.statements.length === 0 && !hasComment(sf, node.body)) {
        const name = functionName(node);
        if (name) emptyLocals.add(name);
      }
    });
    walk(sf, (node) => {
      if (ts.isCatchClause(node) && node.block.statements.length === 0 && !hasComment(sf, node.block)) {
        ctx.report({ node, title: 'This catch block is empty, so the error disappears' });
      } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'catch' && node.arguments.length === 1) {
        const arg = node.arguments[0];
        const emptyFn = (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) && ts.isBlock(arg.body) && arg.body.statements.length === 0 && !hasComment(sf, arg.body);
        const noop = (ts.isIdentifier(arg) && (/^_?noop$/i.test(arg.text) || emptyLocals.has(arg.text))) || /^(_|lodash)\.noop$/.test(dotted(arg));
        if (emptyFn || noop) {
          const from = node.expression.name;
          ctx.report({
            line: lineOf(sf, from),
            endLine: sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1,
            evidence: `.${sf.text.slice(from.getStart(sf), node.getEnd())}`,
            title: 'This .catch() handler does nothing, so the error disappears',
          });
        }
      }
    });
    return undefined;
  },
});

function pythonEmptyExcept(ctx) {
  const lines = pyLines(ctx.file.text);
  for (let i = 0; i < lines.length; i++) {
    const row = lines[i];
    if (row.inString) continue;
    const code = row.code.trim();
    if (!/^except\b/.test(code)) continue;
    const oneLine = /^except\b[^:]*:\s*(pass|\.\.\.)\s*$/.test(code);
    if (oneLine) {
      if (!pyHasComment(row)) ctx.report({ line: row.n, evidence: row.raw, title: 'This except block only says pass, so the error disappears' });
      continue;
    }
    if (!/:\s*$/.test(code) || pyHasComment(row)) continue;
    // body: the lines indented deeper than the except line
    const body = [];
    let commented = false;
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j];
      if (next.code.trim() === '') {
        if (next.raw.trim().startsWith('#') && next.indent > row.indent) commented = true;
        continue;
      }
      if (next.indent <= row.indent) break;
      body.push(next);
    }
    if (body.length === 1 && /^(pass|\.\.\.)$/.test(body[0].code.trim()) && !commented && !pyHasComment(body[0])) {
      ctx.report({ line: row.n, endLine: body[0].n, evidence: `${code} ${body[0].code.trim()}`, title: 'This except block only says pass, so the error disappears' });
    }
  }
}

// ---------------------------------------------------------------------------------------------
// 2. swallowed error

// A call in a catch block normally means the failure is being dealt with: a log, a message, a fallback.
// The exception is a plain state reset such as setLoading(false), which tells nobody anything.
const QUIET_SETTER = /(^|\.)set[A-Z]\w*$/;
const TELLS = /error|fail|message|notice|status|problem|alert|toast|warning/i;

function isQuietCall(call) {
  const name = calleeName(call);
  return QUIET_SETTER.test(name) && !TELLS.test(name) && call.arguments.every((a) => isLiteral(a));
}
const SURFACE_TEXT = /error|fail|could not|couldn't|cannot|can't|unable|invalid|wrong|not found|denied|try again|problem|unavailable|sorry|missing|expired|timed? ?out|offline/i;
const PROBE_CALL = /^(JSON\.parse|decodeURIComponent|decodeURI|parseInt|parseFloat|Number|BigInt|atob|btoa|structuredClone|require|import|(window\.|globalThis\.)?(localStorage|sessionStorage)\.\w+|(fs|fsp|fsPromises|fs\.promises)\.\w+|(accessSync|access|statSync|stat|lstatSync|existsSync|readFileSync|readFile|realpathSync|readdirSync|unlinkSync|unlink|rmSync|rm|mkdirSync|mkdir)|Intl\.\w+|\w+\.(close|destroy|disconnect|dispose|abort|cancel|release|unref|removeEventListener|releasePointerCapture|setPointerCapture|focus|blur|play|pause|select|scrollIntoView))$/;
const PROBE_NEW = /^(URL|RegExp|Date|TextDecoder|Function|Intl\.\w+|URLSearchParams)$/;

function isProbeTry(tryBlock) {
  if (tryBlock.statements.length > 2) return false;
  return findOwn(tryBlock, (n) => (ts.isCallExpression(n) && (PROBE_CALL.test(calleeName(n)) || n.expression.kind === SK.ImportKeyword)) || (ts.isNewExpression(n) && PROBE_NEW.test(dotted(n.expression)))).length > 0;
}

function signalsFailure(expr) {
  if (!expr) return false;
  // false, null and undefined are answers a caller can tell apart from a normal result; [] or '' are not
  if (expr.kind === SK.FalseKeyword || expr.kind === SK.NullKeyword || (ts.isIdentifier(expr) && expr.text === 'undefined')) return true;
  if (ts.isObjectLiteralExpression(expr)) {
    return expr.properties.some((p) => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && ((/^(ok|success|valid|succeeded)$/i.test(p.name.text) && p.initializer.kind === SK.FalseKeyword) || /error|fail|reason|message/i.test(p.name.text)));
  }
  if (ts.isCallExpression(expr) || ts.isNewExpression(expr) || ts.isAwaitExpression(expr)) return true; // builds an answer: not ours to judge
  return false;
}

const swallowedError = defineRule({
  id: 'reliability.swallowed-error',
  category: 'reliability',
  severity: 'minor',
  blocking: false,
  title: 'A caught error is dropped without a log or a rethrow',
  why: 'The catch block runs but never looks at the error. Nobody learns that the operation failed or why, so the same fault keeps coming back unseen.',
  fix: 'Log the error or pass it on with throw. If the fallback is deliberate, add a comment in the catch block that says so.',
  langs: ['js', 'python'],
  doesNotCatch: 'Catch blocks that carry a comment, call any function other than a plain state reset, return false, null or an error result, or guard a single parse or probe such as JSON.parse. In Python only broad handlers (bare except, Exception, BaseException) are looked at.',
  examples: {
    bad: {
      files: {
        'src/orders.ts': `export async function refreshOrders(state) {
  try {
    const orders = await loadOrders(state.userId);
    state.orders = orders;
    state.total = orders.length;
  } catch (err) {
    state.busy = false;
  }
}
`,
      },
    },
    good: {
      files: {
        'src/orders.ts': `export async function refreshOrders(state) {
  try {
    const orders = await loadOrders(state.userId);
    state.orders = orders;
    state.total = orders.length;
  } catch (err) {
    state.busy = false;
    console.error('Could not load orders', err);
  }
}
`,
      },
    },
    more: [
      {
        name: 'only a loading flag is reset',
        expect: 1,
        files: { 'src/a.tsx': `export async function load(setRows, setLoading) {\n  try {\n    const rows = await getRows();\n    setRows(rows);\n    setLoading(false);\n  } catch {\n    setLoading(false);\n  }\n}\n` },
      },
      {
        name: 'the catch block switches to a fallback',
        expect: 0,
        files: { 'src/a.ts': `export function connect(url) {\n  let socket;\n  try {\n    socket = open(url);\n    socket.start();\n    socket.join('main');\n  } catch {\n    usePolling();\n    return;\n  }\n  return socket;\n}\n` },
      },
      {
        name: 'a one-line wrapper with a fallback value',
        expect: 0,
        files: { 'src/a.ts': `export function attachment(ws) {\n  try { return ws.deserializeAttachment(); } catch { return null; }\n}\n` },
      },
      {
        name: 'a single parse with a fallback',
        expect: 0,
        files: { 'src/a.ts': `export function read(raw: string) {\n  try {\n    return JSON.parse(raw);\n  } catch {\n    return null;\n  }\n}\n` },
      },
      {
        name: 'a comment explains the fallback',
        expect: 0,
        files: { 'src/a.ts': `export async function count(db) {\n  try {\n    const rows = await db.list();\n    return rows.length;\n  } catch {\n    // the table does not exist before the first run\n    return 0;\n  }\n}\n` },
      },
      {
        name: 'returning false tells the caller it failed',
        expect: 0,
        files: { 'src/a.ts': `export async function verify(token) {\n  try {\n    const claims = await check(token);\n    await audit(claims);\n    return true;\n  } catch {\n    return false;\n  }\n}\n` },
      },
      {
        name: 'the user is told',
        expect: 0,
        files: { 'src/a.tsx': `export async function submit(form, setMessage) {\n  try {\n    await post(form);\n    await reload();\n    setMessage('Saved');\n  } catch {\n    setMessage('Could not save. Try again.');\n  }\n}\n` },
      },
      {
        name: 'the error variable is used',
        expect: 0,
        files: { 'src/a.ts': `export async function run(job) {\n  try {\n    await job.start();\n    await job.wait();\n  } catch (e) {\n    job.lastProblem = e;\n  }\n}\n` },
      },
      {
        name: 'an empty fallback with no trace',
        expect: 1,
        files: { 'src/a.ts': `export async function listUsers(api) {\n  try {\n    const page = await api.users();\n    const more = await api.users(page.next);\n    return [...page.items, ...more.items];\n  } catch {\n    return [];\n  }\n}\n` },
      },
      {
        name: 'python broad except that hides the error',
        expect: 1,
        files: { 'src/sync.py': `def sync(items):\n    try:\n        push(items)\n        mark_done(items)\n    except Exception:\n        return []\n` },
      },
      {
        name: 'python narrow except with a fallback and broad except that logs',
        expect: 0,
        files: { 'src/sync.py': `def port(env):\n    try:\n        return int(env["PORT"])\n    except KeyError:\n        return 8000\n\n\ndef sync(items):\n    try:\n        push(items)\n    except Exception as error:\n        logger.exception("sync failed: %s", error)\n        return []\n` },
      },
    ],
  },
  check(ctx) {
    if (ctx.file.lang === 'python') return pythonSwallowed(ctx);
    const sf = ctx.sf;
    walk(sf, (node) => {
      if (!ts.isCatchClause(node) || node.block.statements.length === 0) return;
      const block = node.block;
      if (hasComment(sf, block)) return;
      const tryStatement = node.parent;
      if (isProbeTry(tryStatement.tryBlock)) return;
      // try { return risky(); } catch { return fallback; } is a small wrapper whose whole point is the fallback
      if (tryStatement.tryBlock.statements.length === 1 && block.statements.length === 1 && ts.isReturnStatement(block.statements[0])) return;
      if (findAll(block, (n) => ts.isThrowStatement(n)).length) return;
      const names = bindingNames(node.variableDeclaration?.name);
      if (names.length) {
        const used = identifiersIn(block);
        if (names.some((n) => used.has(n))) return;
      }
      const surfaced = findAll(block, (n) => {
        if (ts.isCallExpression(n)) return !isQuietCall(n);
        if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return SURFACE_TEXT.test(n.text);
        if (ts.isTemplateExpression(n)) return SURFACE_TEXT.test(n.getText(sf));
        if (ts.isNumericLiteral(n)) return Number(n.text) >= 400 && Number(n.text) <= 599;
        if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) return true;
        if (ts.isIdentifier(n)) return /error|fail|problem|invalid|broken/i.test(n.text);
        return false;
      });
      if (surfaced.length) return;
      const returns = findOwn(block, (n) => ts.isReturnStatement(n));
      if (returns.some((r) => signalsFailure(r.expression))) return;
      ctx.report({
        node,
        title: names.length ? `The caught error "${names[0]}" is never used, logged or rethrown` : 'This catch block hides the error: no log, no rethrow',
      });
    });
    return undefined;
  },
});

function pythonSwallowed(ctx) {
  const lines = pyLines(ctx.file.text);
  for (let i = 0; i < lines.length; i++) {
    const row = lines[i];
    if (row.inString) continue;
    const m = /^except(?:\s+(.+?))?\s*:\s*$/.exec(row.code.trim());
    if (!m || pyHasComment(row)) continue;
    const clause = m[1] ?? '';
    const bound = /\bas\s+([A-Za-z_]\w*)\s*$/.exec(clause)?.[1] ?? '';
    const types = clause.replace(/\bas\s+\w+\s*$/, '').trim();
    if (!(types === '' || /^(Exception|BaseException)$/.test(types))) continue;
    const body = [];
    let commented = false;
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j];
      if (next.code.trim() === '') {
        if (next.raw.trim().startsWith('#')) commented = true;
        continue;
      }
      if (next.indent <= row.indent) break;
      if (pyHasComment(next)) commented = true;
      body.push(next);
    }
    if (body.length === 0 || commented) continue;
    if (body.length === 1 && /^(pass|\.\.\.)$/.test(body[0].code.trim())) continue; // reliability.empty-catch
    const text = body.map((b) => b.code).join('\n');
    if (/\braise\b|\blog(ger|ging)?\b|\bprint\s*\(|\bwarn|\bstderr\b|\btraceback\b|\bsys\.exit\b|\babort\s*\(|\bfail\s*\(|\bself\.fail|\bpytest\.|\bexit\s*\(|error|fail/i.test(text)) continue;
    if (bound && new RegExp(`\\b${bound}\\b`).test(text)) continue;
    if (/[A-Za-z_]\w*\s*\(/.test(text)) continue; // some call: a fallback or a handler we cannot judge
    if (/\breturn\s+(False|None)\b/.test(text)) continue;
    ctx.report({ line: row.n, endLine: body[body.length - 1].n, evidence: `${row.code.trim()} ${body[0].code.trim()}`, title: 'This broad except hides the error: no log, no raise' });
  }
}

// ---------------------------------------------------------------------------------------------
// 3. floating promise

/** True when an await or throw in the function's own body sits outside every try block that has a catch. */
function canReject(fn) {
  if (!fn.body) return false;
  if (!ts.isBlock(fn.body)) return findOwn(fn.body, (n) => ts.isAwaitExpression(n)).length > 0 || ts.isCallExpression(fn.body);
  const risky = findOwn(fn.body, (n) => ts.isAwaitExpression(n) || ts.isThrowStatement(n) || (ts.isForOfStatement(n) && Boolean(n.awaitModifier)));
  return risky.some((node) => {
    for (let p = node.parent, child = node; p && p !== fn; child = p, p = p.parent) {
      if (ts.isTryStatement(p) && p.catchClause && p.tryBlock === child) return false;
    }
    return true;
  });
}

/** name -> function node, for async functions declared in a file. A name declared twice with different kinds is left out. */
function asyncFunctions(sf) {
  const plain = new Map();
  const methods = new Map();
  const add = (map, name, fn) => {
    if (!map.has(name)) map.set(name, []);
    map.get(name).push(fn);
  };
  walk(sf, (n) => {
    if (!isFunctionLike(n)) return;
    const name = functionName(n);
    if (!name || name.includes('.')) return;
    const isMethod = ts.isMethodDeclaration(n) || (n.parent && ts.isPropertyDeclaration(n.parent));
    add(isMethod ? methods : plain, name, n);
  });
  const pick = (map) => new Map([...map.entries()].filter(([, list]) => list.every((fn) => isAsync(fn))).map(([name, list]) => [name, list[0]]));
  return { plain: pick(plain), methods: pick(methods) };
}

function exportedAsync(file, importedName) {
  const sf = file?.ast;
  if (!sf) return null;
  for (const s of sf.statements) {
    const mods = ts.canHaveModifiers(s) ? ts.getModifiers(s) ?? [] : [];
    const exported = mods.some((m) => m.kind === SK.ExportKeyword);
    const isDefault = mods.some((m) => m.kind === SK.DefaultKeyword);
    if (ts.isFunctionDeclaration(s) && exported && isAsync(s)) {
      if (importedName === 'default' ? isDefault : s.name?.text === importedName && !isDefault) return s;
    }
    if (ts.isVariableStatement(s) && exported && importedName !== 'default') {
      for (const d of s.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === importedName && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer)) && isAsync(d.initializer)) return d.initializer;
      }
    }
  }
  return null;
}

const floatingPromise = defineRule({
  id: 'reliability.floating-promise',
  category: 'reliability',
  severity: 'major',
  blocking: false,
  title: 'An async call is started and never awaited or handled',
  why: 'The code moves on before the call has finished, and if the call fails nothing catches the failure. In Node an unhandled rejection can stop the whole process.',
  fix: 'Put await in front of the call, or add .catch() with a handler if it is meant to run in the background.',
  langs: ['js'],
  doesNotCatch: 'Calls to functions whose async nature cannot be seen in the project source (library calls, callbacks passed in), and async functions that already catch their own errors.',
  examples: {
    bad: {
      files: {
        'src/signup.ts': `async function sendWelcomeEmail(user) {
  const body = await renderTemplate('welcome', user);
  await mailer.send(user.email, body);
}

export async function signUp(input) {
  const user = await createUser(input);
  sendWelcomeEmail(user);
  return user;
}
`,
      },
    },
    good: {
      files: {
        'src/signup.ts': `async function sendWelcomeEmail(user) {
  const body = await renderTemplate('welcome', user);
  await mailer.send(user.email, body);
}

export async function signUp(input) {
  const user = await createUser(input);
  await sendWelcomeEmail(user);
  return user;
}
`,
      },
    },
    more: [
      {
        name: 'a function that catches its own errors may run in the background',
        expect: 0,
        files: { 'src/a.tsx': `import { useEffect, useState } from 'react';\nexport function List() {\n  const [items, setItems] = useState([]);\n  async function load() {\n    try {\n      setItems(await getItems());\n    } catch (e) {\n      console.error(e);\n    }\n  }\n  useEffect(() => {\n    load();\n  }, []);\n  return <ul>{items.map((i) => <li key={i}>{i}</li>)}</ul>;\n}\n` },
      },
      {
        name: 'handled with catch, void or return',
        expect: 0,
        files: { 'src/a.ts': `async function work() {\n  await step();\n}\nexport function a() {\n  work().catch(console.error);\n}\nexport function b() {\n  void work();\n}\nexport function c() {\n  return work();\n}\n` },
      },
      {
        name: 'an async function imported from another project file',
        expect: 1,
        files: {
          'src/audit.ts': `export async function writeAudit(entry) {\n  await store.append(entry);\n}\n`,
          'src/pay.ts': `import { writeAudit } from './audit';\nexport function pay(order) {\n  charge(order);\n  writeAudit({ order: order.id });\n}\n`,
        },
      },
      {
        name: 'a bare fetch',
        expect: 1,
        files: { 'src/beacon.ts': `export function track(name: string) {\n  fetch('/api/track', { method: 'POST', body: name });\n}\n` },
      },
      {
        name: 'a function that is not async is left alone',
        expect: 0,
        files: { 'src/a.ts': `function render() {\n  draw();\n}\nexport function tick() {\n  render();\n}\n` },
      },
      {
        name: 'forEach with an async callback that can fail',
        expect: 1,
        files: { 'src/a.ts': `export function notifyAll(users) {\n  users.forEach(async (user) => {\n    await send(user);\n  });\n}\n` },
      },
    ],
  },
  check(ctx) {
    const sf = ctx.sf;
    const local = asyncFunctions(sf);
    // local name -> async function declared in another project file
    const imported = new Map();
    for (const s of sf.statements) {
      if (!ts.isImportDeclaration(s) || !ts.isStringLiteral(s.moduleSpecifier) || !s.importClause || s.importClause.isTypeOnly) continue;
      const target = ctx.project.resolveImport(ctx.file.path, s.moduleSpecifier.text);
      const targetFile = target ? ctx.project.file(target) : null;
      if (!targetFile) continue;
      const clause = s.importClause;
      if (clause.name) {
        const fn = exportedAsync(targetFile, 'default');
        if (fn) imported.set(clause.name.text, fn);
      }
      if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          const fn = exportedAsync(targetFile, (el.propertyName ?? el.name).text);
          if (fn) imported.set(el.name.text, fn);
        }
      }
    }
    walk(sf, (node) => {
      if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)) {
        const call = node.expression;
        const name = calleeName(call);
        let target = null;
        if (ts.isIdentifier(call.expression)) target = local.plain.get(name) ?? (local.plain.has(name) ? null : imported.get(name)) ?? null;
        else if (/^this\.[A-Za-z_$][\w$]*$/.test(name)) target = local.methods.get(name.slice(5)) ?? null;
        if (target && canReject(target)) {
          ctx.report({ node, title: `${name}() is async, but this call is not awaited and has no .catch()` });
        } else if (/^(window\.|globalThis\.)?fetch$/.test(name)) {
          ctx.report({ node, title: 'This fetch is started and its result and errors are ignored' });
        }
      } else if (ts.isCallExpression(node) && methodName(node) === 'forEach' && ts.isPropertyAccessExpression(node.expression) && node.arguments.length >= 1) {
        const cb = node.arguments[0];
        if ((ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) && isAsync(cb) && canReject(cb)) {
          ctx.report({
            node,
            title: 'forEach does not wait for its async callback',
            why: 'forEach starts every callback and returns at once. The code after it runs before the work is done, and a failure inside the callback is caught by nothing.',
            fix: 'Use a for...of loop with await, or await Promise.all(items.map(...)).',
          });
        }
      }
    });
  },
});

// ---------------------------------------------------------------------------------------------
// 4. await in loop

const PACING = /sleep|delay|wait|setTimeout|throttle|rateLimit|backoff|pause|limiter|tick/i;
const ASSIGNMENT_KINDS = new Set([SK.EqualsToken, SK.PlusEqualsToken, SK.MinusEqualsToken, SK.AsteriskEqualsToken, SK.SlashEqualsToken, SK.BarBarEqualsToken, SK.AmpersandAmpersandEqualsToken, SK.QuestionQuestionEqualsToken, SK.BarEqualsToken, SK.AmpersandEqualsToken, SK.PercentEqualsToken]);

const awaitInLoop = defineRule({
  id: 'reliability.await-in-loop',
  category: 'reliability',
  severity: 'suggestion',
  blocking: false,
  title: 'Independent async calls run one after another in a loop',
  why: 'Each turn of the loop waits for the one before it, although the calls do not depend on each other. Ten calls of 200 ms take two seconds instead of about 200 ms.',
  fix: 'Start the calls together and wait once: await Promise.all(items.map((item) => work(item))). Keep the loop if order matters or the target must not be flooded, and say so in a comment.',
  langs: ['js'],
  doesNotCatch: 'while loops, loops that break or return early, loops that write to a variable declared outside them, loops with a pause or a try block, and loops in command-line scripts. Database and network calls in a loop are reported by performance.query-in-loop instead.',
  examples: {
    bad: {
      files: {
        'src/thumbnails.ts': `export async function buildThumbnails(images) {
  const out = [];
  for (const image of images) {
    out.push(await resize(image, 200));
  }
  return out;
}
`,
      },
    },
    good: {
      files: {
        'src/thumbnails.ts': `export async function buildThumbnails(images) {
  return Promise.all(images.map((image) => resize(image, 200)));
}
`,
      },
    },
    more: [
      {
        name: 'each step feeds the next',
        expect: 0,
        files: { 'src/a.ts': `export async function chain(steps, input) {\n  let value = input;\n  for (const step of steps) {\n    value = await step.run(value);\n  }\n  return value;\n}\n` },
      },
      {
        name: 'the loop stops at the first hit',
        expect: 0,
        files: { 'src/a.ts': `export async function firstReady(servers) {\n  for (const server of servers) {\n    if (await ping(server)) return server;\n  }\n  return null;\n}\n` },
      },
      {
        name: 'a deliberate pause between calls',
        expect: 0,
        files: { 'src/a.ts': `export async function drip(messages) {\n  for (const message of messages) {\n    await deliver(message);\n    await sleep(250);\n  }\n}\n` },
      },
      {
        name: 'a database call in the loop belongs to another rule',
        expect: 0,
        files: { 'src/a.ts': `export async function names(ids) {\n  const out = [];\n  for (const id of ids) {\n    out.push(await db.query('SELECT name FROM users WHERE id = $1', [id]));\n  }\n  return out;\n}\n` },
      },
      {
        name: 'a counted loop over independent work',
        expect: 1,
        files: { 'src/a.ts': `export async function warm(pages) {\n  for (let i = 0; i < pages.length; i++) {\n    const page = pages[i];\n    await render(page);\n  }\n}\n` },
      },
    ],
  },
  check(ctx) {
    if (ctx.file.isCli) return;
    const sf = ctx.sf;
    const owned = [...dataAccess(sf).map((h) => h.node), ...networkCalls(sf).map((n) => n.node)];
    const done = new Set();
    walk(sf, (node) => {
      if (!ts.isAwaitExpression(node)) return;
      const found = enclosingLoop(node);
      if (!found || found.kind !== 'statement') return;
      const loop = found.node;
      if (done.has(loop)) return;
      if (!(ts.isForOfStatement(loop) || ts.isForInStatement(loop) || ts.isForStatement(loop))) return;
      if (ts.isForOfStatement(loop) && loop.awaitModifier) return;
      if (!loop.initializer || !ts.isVariableDeclarationList(loop.initializer)) return;
      const body = loop.statement;
      // anything that makes the order matter, or that another rule owns
      if (findOwn(body, (n) => ts.isBreakStatement(n) || ts.isReturnStatement(n) || ts.isThrowStatement(n) || ts.isTryStatement(n)).length) return;
      if (findAll(body, (n) => ts.isCallExpression(n) && PACING.test(calleeName(n) || methodName(n))).length) return;
      if (owned.some((n) => isInside(n, body))) return;
      // names that change with each turn
      const vars = new Set(loop.initializer.declarations.flatMap((d) => bindingNames(d.name)));
      const declared = new Set();
      const declarations = findOwn(body, (n) => ts.isVariableDeclaration(n));
      for (const d of declarations) for (const name of bindingNames(d.name)) declared.add(name);
      let grew = true;
      while (grew) {
        grew = false;
        for (const d of declarations) {
          if (!d.initializer) continue;
          const used = identifiersIn(d.initializer);
          if ([...vars].some((v) => used.has(v))) {
            for (const name of bindingNames(d.name)) {
              if (!vars.has(name)) {
                vars.add(name);
                grew = true;
              }
            }
          }
        }
      }
      // a variable from outside the loop that the loop writes to carries state between turns
      const writesOuter = findOwn(body, (n) => {
        if (ts.isBinaryExpression(n) && ASSIGNMENT_KINDS.has(n.operatorToken.kind) && ts.isIdentifier(n.left)) return !declared.has(n.left.text);
        if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && (n.operator === SK.PlusPlusToken || n.operator === SK.MinusMinusToken) && ts.isIdentifier(n.operand)) return !declared.has(n.operand.text);
        return false;
      }).length > 0;
      if (writesOuter) return;
      if (!ts.isCallExpression(node.expression)) return;
      const used = identifiersIn(node.expression);
      if (![...vars].some((v) => used.has(v))) return;
      done.add(loop);
      const statement = enclosing(node, (n) => ts.isStatement(n)) ?? node;
      ctx.report({ node: statement, title: `Each turn of this loop waits for ${calleeName(node.expression) || 'the call'}() before the next one starts` });
    });
  },
});

// ---------------------------------------------------------------------------------------------
// 5. fetch without timeout

const AXIOS_CONFIG_INDEX = { get: 1, delete: 1, head: 1, options: 1, post: 2, put: 2, patch: 2, request: 0 };

function pythonRequestsTimeout(ctx) {
  const lines = pyLines(ctx.file.text);
  for (let i = 0; i < lines.length; i++) {
    const row = lines[i];
    if (row.inString) continue;
    const m = /\brequests\.(get|post|put|patch|delete|head|request)\s*\(/.exec(row.code);
    if (!m) continue;
    let text = row.code.slice(m.index);
    let depth = 0;
    let end = i;
    const balance = (s) => {
      for (const c of s) {
        if (c === '(') depth++;
        else if (c === ')') depth--;
      }
    };
    balance(text);
    while (depth > 0 && end + 1 < lines.length && end - i < 20) {
      end++;
      text += ` ${lines[end].code.trim()}`;
      balance(lines[end].code);
    }
    if (/\btimeout\s*=/.test(text) || /\*\*\w+/.test(text)) continue;
    ctx.report({
      line: row.n,
      endLine: lines[end].n,
      evidence: text,
      title: `requests.${m[1]}() has no timeout`,
      why: 'Without a timeout this call waits for ever when the other server stops answering, and the script or worker hangs with it.',
      fix: 'Pass a timeout in seconds, for example timeout=10, and handle requests.Timeout.',
    });
  }
}

const fetchWithoutTimeout = defineRule({
  id: 'reliability.fetch-without-timeout',
  category: 'reliability',
  severity: 'minor',
  blocking: false,
  title: 'A network call has no timeout and cannot be cancelled',
  why: 'If the other side never answers, this call waits for ever. On a server that ties up a request, and in a React effect the answer can arrive after the screen has moved on and overwrite newer data.',
  fix: 'Pass a signal: AbortSignal.timeout(10000) on a server, or an AbortController whose abort() runs in the effect cleanup. With axios set the timeout option.',
  langs: ['js', 'python'],
  doesNotCatch: 'Calls whose options come from a variable or a spread, calls in event handlers, calls made through a wrapper function, and clients that set their own default timeout elsewhere.',
  examples: {
    bad: {
      files: {
        'src/components/Profile.tsx': `import { useEffect, useState } from 'react';

export function Profile({ id }) {
  const [user, setUser] = useState(null);
  useEffect(() => {
    fetch('/api/users/' + id)
      .then((r) => r.json())
      .then(setUser)
      .catch(console.error);
  }, [id]);
  return <p>{user?.name}</p>;
}
`,
      },
    },
    good: {
      files: {
        'src/components/Profile.tsx': `import { useEffect, useState } from 'react';

export function Profile({ id }) {
  const [user, setUser] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/users/' + id, { signal: controller.signal })
      .then((r) => r.json())
      .then(setUser)
      .catch(console.error);
    return () => controller.abort();
  }, [id]);
  return <p>{user?.name}</p>;
}
`,
      },
    },
    more: [
      {
        name: 'server code calling another service with no timeout',
        expect: 1,
        files: { 'src/services/rates.service.ts': `export async function getRate(code: string) {\n  const res = await fetch('https://rates.example.com/' + code, { headers: { accept: 'application/json' } });\n  return res.json();\n}\n` },
      },
      {
        name: 'server code with AbortSignal.timeout',
        expect: 0,
        files: { 'src/services/rates.service.ts': `export async function getRate(code: string) {\n  const res = await fetch('https://rates.example.com/' + code, { signal: AbortSignal.timeout(5000) });\n  return res.json();\n}\n` },
      },
      {
        name: 'options passed as a variable are not judged',
        expect: 0,
        files: { 'src/services/rates.service.ts': `export async function getRate(code: string, init: RequestInit) {\n  const a = await fetch('https://rates.example.com/' + code, init);\n  const b = await fetch('https://rates.example.com/' + code, { ...init, method: 'GET' });\n  return [a, b];\n}\n` },
      },
      {
        name: 'a click handler in a component is out of scope',
        expect: 0,
        files: { 'src/components/Save.tsx': `export function Save({ form }) {\n  const save = () => fetch('/api/save', { method: 'POST', body: JSON.stringify(form) }).catch(console.error);\n  return <button onClick={save}>Save</button>;\n}\n` },
      },
      {
        name: 'axios on a server without and with a timeout',
        expect: 1,
        files: { 'src/services/geo.service.js': `import axios from 'axios';\nexport const lookup = (ip) => axios.get('https://geo.example.com/' + ip);\nexport const lookupFast = (ip) => axios.get('https://geo.example.com/' + ip, { timeout: 3000 });\n` },
      },
      {
        name: 'axios instance created with a timeout',
        expect: 0,
        files: { 'src/services/geo.service.js': `import axios from 'axios';\nconst http = axios.create({ baseURL: 'https://geo.example.com', timeout: 3000 });\nexport const lookup = (ip) => http.get('/' + ip);\n` },
      },
      {
        name: 'python requests without and with a timeout',
        expect: 1,
        files: { 'src/fetch_rates.py': `import requests\n\n\ndef rate(code):\n    return requests.get("https://rates.example.com/" + code).json()\n\n\ndef rate_safe(code):\n    return requests.get(\n        "https://rates.example.com/" + code,\n        timeout=10,\n    ).json()\n` },
      },
    ],
  },
  check(ctx) {
    if (ctx.file.lang === 'python') return pythonRequestsTimeout(ctx);
    const sf = ctx.sf;
    const server = isServerFile(ctx.file);
    const fileSetsTimeout = /\.defaults\.timeout\b/.test(ctx.file.text) || /\.(create|extend)\(\s*\{[^}]*\btimeout\b/s.test(ctx.file.text);
    for (const call of networkCalls(sf)) {
      const effect = inEffect(call.node);
      if (!effect && !server) continue;
      const args = call.node.arguments;
      if (call.kind === 'fetch') {
        const init = args[1];
        if (args.length > 2 || args.some((a) => ts.isSpreadElement(a))) continue;
        if (init && (!ts.isObjectLiteralExpression(init) || hasSpread(init) || objectProperty(init, 'signal'))) continue;
        ctx.report(effect
          ? {
              node: call.node,
              title: 'This fetch in an effect is never cancelled',
              why: 'When the component goes away or its inputs change, the old request keeps running. Its answer can arrive late and overwrite newer data on screen.',
              fix: 'Create an AbortController in the effect, pass its signal to fetch, and call abort() in the function the effect returns.',
            }
          : {
              node: call.node,
              title: 'This fetch has no timeout',
              why: 'If the other server never answers, this request waits for ever and holds on to the incoming request that started it.',
              fix: 'Add signal: AbortSignal.timeout(10000) to the fetch options, with a limit that suits the call.',
            });
      } else if (call.kind === 'axios') {
        const root = call.name.split('.')[0];
        if (root === 'ky' || fileSetsTimeout) continue;
        if (args.some((a) => ts.isSpreadElement(a))) continue;
        let config;
        if (ts.isPropertyAccessExpression(call.node.expression)) {
          const index = AXIOS_CONFIG_INDEX[methodName(call.node)];
          if (index === undefined) continue;
          if (args.length > index + 1) continue;
          config = args[index];
        } else {
          config = args[0] && ts.isObjectLiteralExpression(args[0]) ? args[0] : args[1];
          if (args.length > 2) continue;
        }
        if (config && (!ts.isObjectLiteralExpression(config) || hasSpread(config) || objectProperty(config, 'timeout') || objectProperty(config, 'signal') || objectProperty(config, 'cancelToken'))) continue;
        ctx.report({
          node: call.node,
          title: `${call.name}() has no timeout`,
          fix: 'Set timeout (in milliseconds) in the request options, or once on the client with axios.create({ timeout: 10000 }).',
        });
      }
    }
    return undefined;
  },
});

// ---------------------------------------------------------------------------------------------
// 6. effect without cleanup

const EMITTER = /(socket|emitter|bus|channel|window|document|events?|ws|io|stream|source)$/i;

function effectSetup(sf, callback) {
  const body = callback.body;
  const found = findOwn(body, (n) => ts.isCallExpression(n) || ts.isNewExpression(n));
  for (const n of found) {
    if (ts.isNewExpression(n)) {
      const name = dotted(n.expression);
      if (/^(WebSocket|EventSource)$/.test(name)) return { node: n, what: `opens a ${name}`, undo: 'close it' };
      if (/^(Intersection|Resize|Mutation|Performance)Observer$/.test(name)) return { node: n, what: `creates a ${name}`, undo: 'call disconnect()' };
      if (/^(THREE\.)?WebGL\w*Renderer$/.test(name)) return { node: n, what: 'creates a WebGL renderer', undo: 'call dispose() on it and remove its canvas' };
      continue;
    }
    const name = calleeName(n);
    const method = methodName(n);
    if (method === 'addEventListener' && ts.isPropertyAccessExpression(n.expression)) return { node: n, what: 'adds an event listener', undo: 'call removeEventListener with the same function' };
    if (/^(window\.|globalThis\.)?setInterval$/.test(name)) return { node: n, what: 'starts an interval timer', undo: 'call clearInterval' };
    if (/^(window\.|globalThis\.)?requestAnimationFrame$/.test(name)) return { node: n, what: 'starts an animation frame loop', undo: 'call cancelAnimationFrame' };
    if (/^(window\.|globalThis\.)?setTimeout$/.test(name)) {
      const delay = n.arguments[1];
      if (!delay || (ts.isNumericLiteral(delay) && Number(delay.text) === 0)) continue;
      return { node: n, what: 'starts a timer', undo: 'call clearTimeout' };
    }
    if (method === 'subscribe' && ts.isPropertyAccessExpression(n.expression)) return { node: n, what: 'subscribes', undo: 'unsubscribe' };
    if (method === 'on' && ts.isPropertyAccessExpression(n.expression) && n.arguments.length >= 2) {
      const receiver = dotted(n.expression.expression).split('.').pop()?.replace(/\(\)$/, '') ?? '';
      if (EMITTER.test(receiver)) return { node: n, what: `listens on ${receiver}`, undo: 'call off() with the same function' };
    }
  }
  return null;
}

function effectHasCleanup(callback) {
  if (!ts.isBlock(callback.body)) return true; // an expression body returns whatever the call gives back
  return findOwn(callback.body, (n) => ts.isReturnStatement(n)).some((r) => {
    const e = r.expression;
    if (!e) return false;
    if (e.kind === SK.NullKeyword || e.kind === SK.TrueKeyword || e.kind === SK.FalseKeyword || ts.isNumericLiteral(e) || ts.isStringLiteral(e)) return false;
    if (ts.isIdentifier(e) && e.text === 'undefined') return false;
    return true;
  });
}

const effectWithoutCleanup = defineRule({
  id: 'reliability.effect-without-cleanup',
  category: 'reliability',
  severity: 'major',
  blocking: false,
  title: 'An effect sets something up and never takes it down',
  why: 'Every time the component is shown again or its inputs change, the effect adds another listener, timer or connection. The old ones keep running, so work is done twice and memory keeps growing.',
  fix: 'Return a function from the effect that undoes the setup: remove the listener, clear the timer, close the connection.',
  langs: ['js'],
  doesNotCatch: 'Setup done inside a helper function the effect calls, cleanup functions that exist but forget one of the things set up, and timers with a delay of zero.',
  examples: {
    bad: {
      files: {
        'src/components/Clock.tsx': `import { useEffect, useState } from 'react';

export function Clock() {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    setInterval(() => setNow(Date.now()), 1000);
  }, []);
  return <time>{now}</time>;
}
`,
      },
    },
    good: {
      files: {
        'src/components/Clock.tsx': `import { useEffect, useState } from 'react';

export function Clock() {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return <time>{now}</time>;
}
`,
      },
    },
    more: [
      {
        name: 'a resize listener that is never removed',
        expect: 1,
        files: { 'src/components/Size.tsx': `import { useEffect, useState } from 'react';\nexport function Size() {\n  const [w, setW] = useState(0);\n  useEffect(() => {\n    const onResize = () => setW(window.innerWidth);\n    window.addEventListener('resize', onResize);\n    onResize();\n  }, []);\n  return <span>{w}</span>;\n}\n` },
      },
      {
        name: 'a three.js render loop with no cleanup',
        expect: 1,
        files: { 'src/components/Scene.tsx': `import { useEffect, useRef } from 'react';\nimport * as THREE from 'three';\nexport function Scene() {\n  const ref = useRef(null);\n  useEffect(() => {\n    const renderer = new THREE.WebGLRenderer({ canvas: ref.current });\n    const scene = new THREE.Scene();\n    const camera = new THREE.PerspectiveCamera();\n    function frame() {\n      renderer.render(scene, camera);\n      requestAnimationFrame(frame);\n    }\n    frame();\n  }, []);\n  return <canvas ref={ref} />;\n}\n` },
      },
      {
        name: 'a three.js render loop that cancels the frame and disposes',
        expect: 0,
        files: { 'src/components/Scene.tsx': `import { useEffect, useRef } from 'react';\nimport * as THREE from 'three';\nexport function Scene() {\n  const ref = useRef(null);\n  useEffect(() => {\n    const renderer = new THREE.WebGLRenderer({ canvas: ref.current });\n    let id = requestAnimationFrame(function frame() {\n      id = requestAnimationFrame(frame);\n    });\n    return () => {\n      cancelAnimationFrame(id);\n      renderer.dispose();\n    };\n  }, []);\n  return <canvas ref={ref} />;\n}\n` },
      },
      {
        name: 'a subscription returned as the cleanup',
        expect: 0,
        files: { 'src/components/Live.tsx': `import { useEffect, useState } from 'react';\nexport function Live({ store }) {\n  const [v, setV] = useState(0);\n  useEffect(() => store.subscribe(setV), [store]);\n  useEffect(() => {\n    return store.subscribe(setV);\n  }, [store]);\n  return <b>{v}</b>;\n}\n` },
      },
      {
        name: 'an effect that only loads data, and a zero-delay focus',
        expect: 0,
        files: { 'src/components/Search.tsx': `import { useEffect, useRef } from 'react';\nexport function Search({ onReady }) {\n  const ref = useRef(null);\n  useEffect(() => {\n    setTimeout(() => ref.current?.focus(), 0);\n    onReady();\n  }, []);\n  return <input ref={ref} />;\n}\n` },
      },
    ],
  },
  check(ctx) {
    const sf = ctx.sf;
    for (const call of hookCalls(sf, 'use(Layout|Insertion)?Effect')) {
      const callback = call.arguments[0];
      if (!callback || !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) continue;
      if (effectHasCleanup(callback)) continue;
      const setup = effectSetup(sf, callback);
      if (!setup) continue;
      ctx.report({
        node: setup.node,
        title: `This effect ${setup.what} and returns no cleanup`,
        fix: `Return a function from the effect and in it ${setup.undo}.`,
      });
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 7. unbounded retry

const COUNTER = /attempt|retr|tries|count|left|remaining|max|limit|deadline|elapsed|timeout|budget|\bn\b|\bi\b/i;

function hasBound(sf, node) {
  return findAll(node, (n) => {
    if (!ts.isBinaryExpression(n)) return false;
    const k = n.operatorToken.kind;
    if (k === SK.LessThanToken || k === SK.GreaterThanToken || k === SK.LessThanEqualsToken || k === SK.GreaterThanEqualsToken) return true;
    if (k === SK.EqualsEqualsEqualsToken || k === SK.ExclamationEqualsEqualsToken || k === SK.EqualsEqualsToken || k === SK.ExclamationEqualsToken) return COUNTER.test(n.getText(sf));
    return false;
  }).length > 0;
}

function isEndless(loop) {
  if (ts.isForStatement(loop)) return !loop.condition;
  if (ts.isWhileStatement(loop) || ts.isDoStatement(loop)) return loop.expression.kind === SK.TrueKeyword || (ts.isNumericLiteral(loop.expression) && loop.expression.text === '1');
  return false;
}

const unboundedRetry = defineRule({
  id: 'reliability.unbounded-retry',
  category: 'reliability',
  severity: 'major',
  blocking: false,
  title: 'A failed call is retried with no limit',
  why: 'If the other side stays down, this code retries for ever. It never reports the failure, and a crowd of clients doing the same keeps the broken service from recovering.',
  fix: 'Count the attempts, stop after a small number such as three to five, wait longer between tries, and then throw the last error.',
  langs: ['js'],
  doesNotCatch: 'Retries driven by a library, worker loops that are meant to run for ever, and loops whose limit is checked in another function.',
  examples: {
    bad: {
      files: {
        'src/sync.ts': `export async function pushAll(batch) {
  while (true) {
    try {
      await upload(batch);
      return;
    } catch (error) {
      console.warn('upload failed, trying again', error);
    }
  }
}
`,
      },
    },
    good: {
      files: {
        'src/sync.ts': `export async function pushAll(batch, maxAttempts = 4) {
  for (let attempt = 1; ; attempt++) {
    try {
      await upload(batch);
      return;
    } catch (error) {
      if (attempt >= maxAttempts) throw error;
      await sleep(attempt * 500);
    }
  }
}
`,
      },
    },
    more: [
      {
        name: 'a function that calls itself from its catch block',
        expect: 1,
        files: { 'src/a.ts': `export async function connect(url) {\n  try {\n    return await open(url);\n  } catch (error) {\n    console.warn(error);\n    return connect(url);\n  }\n}\n` },
      },
      {
        name: 'a reconnect through setTimeout with no limit',
        expect: 1,
        files: { 'src/a.ts': `export function poll(url) {\n  load(url).catch(() => {\n    setTimeout(() => poll(url), 1000);\n  });\n}\n` },
      },
      {
        name: 'a recursive retry that counts down',
        expect: 0,
        files: { 'src/a.ts': `export async function connect(url, retries = 3) {\n  try {\n    return await open(url);\n  } catch (error) {\n    if (retries <= 0) throw error;\n    return connect(url, retries - 1);\n  }\n}\n` },
      },
      {
        name: 'a worker loop that is meant to run for ever',
        expect: 0,
        files: { 'src/worker.ts': `export async function work(queue) {\n  for (;;) {\n    try {\n      const job = await queue.take();\n      await handle(job);\n    } catch (error) {\n      console.error(error);\n    }\n  }\n}\n` },
      },
    ],
  },
  check(ctx) {
    const sf = ctx.sf;
    walk(sf, (node) => {
      // (a) an endless loop that leaves only on success
      if ((ts.isWhileStatement(node) || ts.isForStatement(node) || ts.isDoStatement(node)) && isEndless(node)) {
        const tries = findOwn(node.statement, (n) => ts.isTryStatement(n) && Boolean(n.catchClause));
        for (const t of tries) {
          const risky = findOwn(t.tryBlock, (n) => ts.isAwaitExpression(n)).length > 0;
          const leavesOnSuccess = findOwn(t.tryBlock, (n) => ts.isReturnStatement(n) || ts.isBreakStatement(n)).length > 0;
          const catchLeaves = findOwn(t.catchClause.block, (n) => ts.isThrowStatement(n) || ts.isReturnStatement(n) || ts.isBreakStatement(n)).length > 0
            || findAll(t.catchClause.block, (n) => ts.isCallExpression(n) && /^process\.exit$/.test(calleeName(n))).length > 0;
          if (risky && leavesOnSuccess && !catchLeaves && !hasBound(sf, node)) {
            ctx.report({ node, line: lineOf(sf, node), evidence: node.getText(sf), title: 'This loop retries for ever when the call keeps failing' });
            break;
          }
        }
      }
      // (b) a function that calls itself again from its own error handler
      if (isFunctionLike(node) && node.body) {
        const name = functionName(node);
        if (!name || name.includes('.') || name === 'constructor') return;
        const callsSelf = (scope) => findAll(scope, (n) => {
          if (!ts.isCallExpression(n)) return false;
          const callee = calleeName(n);
          if (callee === name || callee === `this.${name}`) return true;
          return /^(window\.)?setTimeout$/.test(callee) && n.arguments[0] && ts.isIdentifier(n.arguments[0]) && n.arguments[0].text === name;
        })[0];
        let again = null;
        for (const c of findOwn(node.body, (n) => ts.isCatchClause(n))) again ??= callsSelf(c.block);
        if (!again) {
          for (const c of findOwn(node.body, (n) => ts.isCallExpression(n) && methodName(n) === 'catch' && ts.isPropertyAccessExpression(n.expression) && n.arguments.length === 1)) {
            const handler = c.arguments[0];
            if (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)) again ??= callsSelf(handler);
          }
        }
        if (again && !hasBound(sf, node)) {
          ctx.report({ node: again, title: `${name}() calls itself again whenever it fails, with no limit` });
        }
      }
    });
  },
});

// ---------------------------------------------------------------------------------------------
// 8. missing loading / error state

const LOADING_NAME = /loading|pending|fetching|busy|spinner|skeleton|isLoaded|ready|progress|placeholder|suspense/i;
const ERROR_NAME = /error|failed|failure|problem|rejected|\berr\b|^err[A-Z_]|notice|warning|alert|toast|message/i;
const MACHINE_NAME = /^(status|phase|state|stage|mode|step)$|Status$|Phase$|State$/;
const QUERY_HOOK = /^use(Query|SWR|InfiniteQuery|Queries|Fetch|Request|Async|Resource)$/;

const missingUiStates = defineRule({
  id: 'reliability.missing-ui-states',
  category: 'reliability',
  severity: 'minor',
  blocking: false,
  title: 'A component loads data but shows no loading or error state',
  why: 'While the request is running the user sees an empty screen, and when it fails the screen stays empty with no hint of what went wrong.',
  fix: 'Keep track of loading and error next to the data, and render a short message or placeholder for each of them.',
  langs: ['js'],
  doesNotCatch: 'Components that save data on a click, components that use Suspense or an error boundary, states handled in a parent or a custom hook, and a missing empty-list message when loading and error are both handled.',
  examples: {
    bad: {
      files: {
        'src/components/Orders.tsx': `import { useEffect, useState } from 'react';

export function Orders() {
  const [orders, setOrders] = useState([]);
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/orders', { signal: controller.signal })
      .then((r) => r.json())
      .then(setOrders);
    return () => controller.abort();
  }, []);
  return <ul>{orders.map((o) => <li key={o.id}>{o.total}</li>)}</ul>;
}
`,
      },
    },
    good: {
      files: {
        'src/components/Orders.tsx': `import { useEffect, useState } from 'react';

export function Orders() {
  const [orders, setOrders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/orders', { signal: controller.signal })
      .then((r) => r.json())
      .then(setOrders)
      .catch(setError)
      .finally(() => setLoading(false));
    return () => controller.abort();
  }, []);
  if (loading) return <p>Loading orders</p>;
  if (error) return <p>Could not load orders</p>;
  if (orders.length === 0) return <p>No orders yet</p>;
  return <ul>{orders.map((o) => <li key={o.id}>{o.total}</li>)}</ul>;
}
`,
      },
    },
    more: [
      {
        name: 'a query hook with only the data taken out',
        expect: 1,
        files: { 'src/components/Team.tsx': `import { useQuery } from '@tanstack/react-query';\nexport function Team() {\n  const { data } = useQuery({ queryKey: ['team'], queryFn: getTeam });\n  return <ul>{data?.map((m) => <li key={m.id}>{m.name}</li>)}</ul>;\n}\n` },
      },
      {
        name: 'a query hook with its states used',
        expect: 0,
        files: { 'src/components/Team.tsx': `import { useQuery } from '@tanstack/react-query';\nexport function Team() {\n  const query = useQuery({ queryKey: ['team'], queryFn: getTeam });\n  if (query.isPending) return <p>Loading</p>;\n  if (query.isError) return <p>Could not load the team</p>;\n  return <ul>{query.data.map((m) => <li key={m.id}>{m.name}</li>)}</ul>;\n}\n` },
      },
      {
        name: 'one status value covers loading and error',
        expect: 0,
        files: { 'src/components/Feed.tsx': `import { useEffect, useState } from 'react';\nexport function Feed() {\n  const [status, setStatus] = useState('loading');\n  const [posts, setPosts] = useState([]);\n  useEffect(() => {\n    const c = new AbortController();\n    fetch('/api/posts', { signal: c.signal }).then((r) => r.json()).then((p) => { setPosts(p); setStatus('ready'); }).catch(() => setStatus('error'));\n    return () => c.abort();\n  }, []);\n  if (status === 'loading') return <p>Loading</p>;\n  if (status === 'error') return <p>Something went wrong</p>;\n  return <ul>{posts.map((p) => <li key={p.id}>{p.title}</li>)}</ul>;\n}\n` },
      },
      {
        name: 'a save button is not a data load',
        expect: 0,
        files: { 'src/components/Save.tsx': `export function Save({ form }) {\n  const save = () => fetch('/api/save', { method: 'POST', body: JSON.stringify(form) });\n  return <button onClick={save}>Save</button>;\n}\n` },
      },
      {
        name: 'Suspense handles the waiting',
        expect: 0,
        files: { 'src/components/Page.tsx': `import { Suspense, useEffect, useState } from 'react';\nexport function Page() {\n  const [d, setD] = useState(null);\n  useEffect(() => {\n    const c = new AbortController();\n    fetch('/api/d', { signal: c.signal }).then((r) => r.json()).then(setD);\n    return () => c.abort();\n  }, []);\n  return <Suspense fallback={null}><p>{d}</p></Suspense>;\n}\n` },
      },
    ],
  },
  check(ctx) {
    const sf = ctx.sf;
    if (/\bSuspense\b|ErrorBoundary|\buse\(|useLoaderData|useSuspense|["']use server["']/.test(ctx.file.text)) return;
    const network = networkCalls(sf).map((n) => n.node);
    for (const { name, fn } of reactComponents(sf)) {
      if (isAsync(fn)) continue;
      // functions declared at the top of the component, by name
      const localFns = new Map();
      if (ts.isBlock(fn.body)) {
        for (const s of fn.body.statements) {
          if (ts.isFunctionDeclaration(s) && s.name) localFns.set(s.name.text, s);
          else if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) if (ts.isIdentifier(d.name) && d.initializer && isFunctionLike(d.initializer)) localFns.set(d.name.text, d.initializer);
        }
      }
      const effects = hookCalls(fn, 'use(Layout)?Effect').map((c) => c.arguments[0]).filter((c) => c && isFunctionLike(c));
      const calledFromEffects = new Set();
      for (const effect of effects) for (const id of identifiersIn(effect)) if (localFns.has(id)) calledFromEffects.add(localFns.get(id));
      const loads = network.some((n) => isInside(n, fn) && (effects.some((e) => isInside(n, e)) || [...calledFromEffects].some((f) => isInside(n, f))));
      const queryHook = findAll(fn, (n) => ts.isCallExpression(n) && QUERY_HOOK.test(calleeName(n).replace(/^React\./, ''))).length > 0;
      if (!loads && !queryHook) continue;

      const names = new Set();
      const literals = new Set();
      for (const p of fn.parameters) for (const b of bindingNames(p.name)) names.add(b);
      walk(fn, (n) => {
        if (ts.isVariableDeclaration(n) && !ts.isCatchClause(n.parent)) for (const b of bindingNames(n.name)) names.add(b);
        else if (ts.isPropertyAccessExpression(n)) {
          const root = dotted(n).split('.')[0];
          if (!/^(console|logger|log|Sentry|Math|window|document|JSON|Object|Array|Promise)$/.test(root)) names.add(n.name.text);
        } else if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) names.add(dotted(n.tagName));
        else if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) literals.add(n.text.toLowerCase());
      });
      const list = [...names];
      const machine = list.some((n) => MACHINE_NAME.test(n));
      const hasLoading = list.some((n) => LOADING_NAME.test(n)) || (machine && [...literals].some((l) => /^(loading|pending|fetching|idle|busy)$/.test(l)));
      const hasError = list.some((n) => ERROR_NAME.test(n)) || (machine && [...literals].some((l) => /^(error|failed|failure|rejected)$/.test(l)));
      if (hasLoading && hasError) continue;
      const missing = [];
      if (!hasLoading) missing.push('loading');
      if (!hasError) missing.push('error');
      const text = fn.getText(sf);
      const rendersList = findAll(fn, (n) => ts.isJsxExpression(n) && n.expression && findAll(n.expression, (c) => ts.isCallExpression(c) && methodName(c) === 'map').length > 0).length > 0;
      const hasEmpty = /\.length\s*(===|==|!==|!=|>|<|\?|&&)|!\s*[\w.?]+\.length|isEmpty|\bempty\b|\bNo [a-z]+|Nothing/i.test(text);
      if (rendersList && !hasEmpty) missing.push('empty');
      const states = missing.length === 1 ? `no ${missing[0]} state` : `no ${missing.slice(0, -1).join(', no ')} and no ${missing[missing.length - 1]} state`;
      ctx.report({ node: fn, line: lineOf(sf, fn), endLine: lineOf(sf, fn), evidence: text.split('\n')[0], title: `The component ${name} loads data but shows ${states}` });
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 9. resource not closed

function scopeOf(node, sf) {
  return enclosing(node, isFunctionLike) ?? sf;
}

const resourceNotClosed = defineRule({
  id: 'reliability.resource-not-closed',
  category: 'reliability',
  severity: 'minor',
  blocking: false,
  title: 'A file or connection is opened and never closed',
  why: 'Each open file or database connection uses a slot the system has only a limited number of. Code that keeps opening without closing works for a while and then fails with "too many open files" or a pool that has run dry.',
  fix: 'Close it in a finally block so it also happens after an error. In Python open the file with a with statement.',
  langs: ['js', 'python'],
  doesNotCatch: 'Resources handed to another function or returned to the caller, streams, and resources closed in a different function.',
  examples: {
    bad: {
      files: {
        'src/report.repository.ts': `export async function countReports(pool) {
  const client = await pool.connect();
  const result = await client.query('SELECT COUNT(*) AS n FROM reports');
  return result.rows[0].n;
}
`,
      },
    },
    good: {
      files: {
        'src/report.repository.ts': `export async function countReports(pool) {
  const client = await pool.connect();
  try {
    const result = await client.query('SELECT COUNT(*) AS n FROM reports');
    return result.rows[0].n;
  } finally {
    client.release();
  }
}
`,
      },
    },
    more: [
      {
        name: 'a file descriptor that is never closed',
        expect: 1,
        files: { 'src/tail.js': `import fs from 'node:fs';\nexport function firstBytes(path) {\n  const fd = fs.openSync(path, 'r');\n  const buffer = Buffer.alloc(64);\n  fs.readSync(fd, buffer, 0, 64, 0);\n  return buffer;\n}\n` },
      },
      {
        name: 'a file descriptor closed in finally, and one handed to the caller',
        expect: 0,
        files: { 'src/tail.js': `import fs from 'node:fs';\nexport function firstBytes(path) {\n  const fd = fs.openSync(path, 'r');\n  try {\n    const buffer = Buffer.alloc(64);\n    fs.readSync(fd, buffer, 0, 64, 0);\n    return buffer;\n  } finally {\n    fs.closeSync(fd);\n  }\n}\nexport function openLog(path) {\n  const fd = fs.openSync(path, 'a');\n  return fd;\n}\n` },
      },
      {
        name: 'python open without with or close',
        expect: 1,
        files: { 'src/load.py': `def load(path):\n    f = open(path)\n    data = f.read()\n    return data\n` },
      },
      {
        name: 'python with statement, explicit close, and a returned handle',
        expect: 0,
        files: { 'src/load.py': `def load(path):\n    with open(path) as f:\n        return f.read()\n\n\ndef load_old(path):\n    f = open(path)\n    try:\n        return f.read()\n    finally:\n        f.close()\n\n\ndef handle(path):\n    f = open(path)\n    return f\n` },
      },
    ],
  },
  check(ctx) {
    if (ctx.file.lang === 'python') return pythonOpen(ctx);
    const sf = ctx.sf;
    walk(sf, (node) => {
      if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !node.initializer) return;
      let init = node.initializer;
      if (ts.isAwaitExpression(init)) init = init.expression;
      if (!ts.isCallExpression(init)) return;
      const callee = calleeName(init);
      const method = methodName(init);
      const name = node.name.text;
      const scope = scopeOf(node, sf);
      const body = scope.body ?? scope;
      const escapes = () => findOwn(body, (n) => (ts.isReturnStatement(n) && n.expression && identifiersIn(n.expression).has(name) && !ts.isCallExpression(n.expression) && !ts.isAwaitExpression(n.expression) && !ts.isPropertyAccessExpression(n.expression) && !ts.isElementAccessExpression(n.expression))
        || (ts.isBinaryExpression(n) && n.operatorToken.kind === SK.EqualsToken && ts.isIdentifier(n.right) && n.right.text === name)
        || (ts.isPropertyAssignment(n) && ts.isIdentifier(n.initializer) && n.initializer.text === name)
        || (ts.isShorthandPropertyAssignment(n) && n.name.text === name)).length > 0;
      if (/^(fs\.)?openSync$/.test(callee)) {
        const closed = findAll(body, (n) => ts.isCallExpression(n) && /closeSync$/.test(calleeName(n)) && n.arguments.some((a) => ts.isIdentifier(a) && a.text === name)).length > 0;
        if (!closed && !escapes()) ctx.report({ node, title: `The file opened as "${name}" is never closed`, fix: `Call fs.closeSync(${name}) in a finally block.` });
      } else if (ts.isPropertyAccessExpression(init.expression) && ((method === 'connect' && /pool$/i.test(dotted(init.expression.expression).split('.').pop() ?? '')) || method === 'getConnection')) {
        const released = findAll(body, (n) => ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && /^(release|end|destroy|close)$/.test(n.expression.name.text) && dotted(n.expression.expression) === name).length > 0;
        const passedOn = findAll(body, (n) => ts.isCallExpression(n) && n.arguments.some((a) => ts.isIdentifier(a) && a.text === name)).length > 0;
        if (!released && !passedOn && !escapes()) ctx.report({ node, title: `The connection "${name}" is taken from the pool and never given back`, fix: `Call ${name}.release() in a finally block.` });
      }
    });
    return undefined;
  },
});

function pythonOpen(ctx) {
  const lines = pyLines(ctx.file.text);
  const functions = pyFunctions(ctx.file.text);
  for (const row of lines) {
    if (row.inString) continue;
    const m = /^\s*([A-Za-z_]\w*)\s*=\s*(?:io\.|codecs\.)?open\s*\(/.exec(row.code);
    if (!m) continue;
    const name = m[1];
    // the innermost function that holds this line, or the whole file
    const owner = functions.filter((f) => f.line < row.n && f.endLine >= row.n).sort((a, b) => b.line - a.line)[0];
    const scope = owner ? owner.body : lines;
    const text = scope.filter((l) => !l.inString).map((l) => l.code).join('\n');
    const used = (re) => new RegExp(re).test(text);
    if (used(`\\b${name}\\.close\\s*\\(`) || used(`\\bwith\\s+[^\\n]*\\b${name}\\b`) || used(`\\breturn\\b[^\\n]*\\b${name}\\b(?!\\.)`) || used(`\\byield\\b[^\\n]*\\b${name}\\b(?!\\.)`) || used(`\\bself\\.\\w+\\s*=\\s*${name}\\b`) || used(`closing\\(\\s*${name}\\b`) || used(`\\.(append|add|enter_context|callback)\\(\\s*${name}\\b`)) continue;
    ctx.report({ line: row.n, evidence: row.raw, title: `The file opened as "${name}" is never closed`, fix: `Open it with a with statement: with open(...) as ${name}: and do the work inside that block.` });
  }
}

export default [emptyCatch, swallowedError, floatingPromise, awaitInLoop, fetchWithoutTimeout, effectWithoutCleanup, unboundedRetry, missingUiStates, resourceNotClosed];
