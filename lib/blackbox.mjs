// Black-box held-out checks. The student's service runs as its own process and is tested only from
// outside: over HTTP, or by running a command and reading what it prints. A suite whose manifest
// says "service": null has no service: its checks reach the submission only through t.cli, so it
// works in any runtime image (a Go or Rust program, a script).
//
// The checks run inside the verifier's own process. A check file is an ES module the verifier
// imports; its default export is a list of { name, criteria?, async run(t) }. A check passes when
// run() resolves. Nothing of ours is ever placed next to the student's code: no test file, no
// expected value, no test runner whose output could be forged.
//
// Two targets behind one interface, chosen by the kind of the sandbox runner:
//
//   'none'    the service and each harness service are plain child processes on free local ports.
//             This is for a maintainer's machine and for the tests. It contains nothing.
//   'docker'  the service runs in a container with no network and only the scratch copy mounted.
//             Each harness service, and one relay, run in their own containers that share that
//             container's network and nothing else. The relay listens on unix sockets in a folder
//             only the verifier and the relay can see; the verifier speaks HTTP over those sockets.
//
// What reaches a report: per criterion pass or fail, and the names the author gave the failing
// checks. Never a response body, an expected value, a stack trace or an assertion message. What the
// service printed is kept for the owner only, under `debug`, and `debug` is left out when the
// result is turned into JSON.

import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { request as nodeHttpRequest } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { minimalEnv, refuseCommand, RUNNER_ENV, SERVICE_OUTPUT_CHARS, startDetached, stopDetached } from './sandbox.mjs';
import { paramsEnv } from './params.mjs';
import { evidence } from './text.mjs';

export const BLACKBOX_MODE = 'black_box';
export const DEFAULT_CHECK_TIMEOUT_SECONDS = 20;
export const DEFAULT_READY_SECONDS = 20;
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
export const RESPONSE_CAP_BYTES = 1024 * 1024;
export const DEFAULT_HARNESS_IMAGE = 'node:20-bookworm-slim';
/** The user id of the verifier's own helper containers. Never the id the student's code runs under. */
export const SIDE_USER_ID = 65532;
export const HARNESS_MOUNT = '/rx-harness';
export const RELAY_MOUNT = '/rx-relay/blackbox-relay.mjs';
export const SOCKET_MOUNT = '/rx-sockets';
export const HARNESS_TOKEN_ENV = 'RX_HARNESS_TOKEN';
export const HARNESS_TOKEN_HEADER = 'x-rx-harness-token';
export const HARNESS_NONCE_HEADER = 'x-rx-nonce';
export const RELAY_FILE = join(dirname(fileURLToPath(import.meta.url)), 'blackbox-relay.mjs');
const DETAIL_MAX = 300;
const LOCAL_HOST = '127.0.0.1';
// A unix socket path has a small fixed size in the kernel (104 bytes on macOS, 108 on Linux).
const SOCKET_PATH_MAX = 100;
const NAMES_SHOWN = 4;

export const notReadyDetail = (service) => {
  const seconds = service.ready.timeoutSeconds;
  return `The service did not answer on its port within ${seconds} ${seconds === 1 ? 'second' : 'seconds'} after \`${service.start}\`. The studio waits for \`GET ${service.ready.path}\` to answer with status ${service.ready.status}.`;
};
const IMPOSTOR_DETAIL = 'Something in the submission answered on a port that belongs to one of the studio\'s own test services, so the checks were not run. The service must listen on its own port only.';
const STOPPED_PREFIX = 'the service stopped while the checks ran.';
const NOT_BACK_PREFIX = 'the service did not come back after a restart.';

export class RequestError extends Error {
  /** @param {'timeout'|'closed'|'too_large'|'invalid'} kind */
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One HTTP request to a local port or over a unix socket. Every request uses its own connection.
 *
 * @param {{ socketPath: string } | { host?: string, port: number }} target
 * @param {{ method?: string, path?: string, headers?: Record<string,string>, body?: string|Buffer|object|null, timeoutMs?: number, maxBytes?: number }} [options]
 *   A `body` that is not text is sent as JSON.
 * @returns {Promise<{ status: number, headers: Record<string,string>, text: string, json: () => any }>}
 * @throws {RequestError} when there is no answer in time, the connection ends early, or the answer is larger than `maxBytes`.
 */
export function httpCall(target, { method = 'GET', path = '/', headers = {}, body = null, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, maxBytes = RESPONSE_CAP_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    if (typeof path !== 'string' || !path.startsWith('/')) return reject(new RequestError('invalid', 'A request path starts with "/".'));
    if (typeof method !== 'string' || !/^[A-Z]{3,10}$/.test(method)) return reject(new RequestError('invalid', 'A request method is written in capitals, for example GET.'));
    const sent = {};
    for (const [name, value] of Object.entries(headers ?? {})) sent[name.toLowerCase()] = String(value);
    let payload = null;
    if (body !== null && body !== undefined) {
      if (typeof body === 'string' || Buffer.isBuffer(body)) payload = Buffer.from(body);
      else {
        payload = Buffer.from(JSON.stringify(body));
        sent['content-type'] ??= 'application/json';
      }
      sent['content-length'] = String(payload.length);
    }
    const where = target.socketPath ? { socketPath: target.socketPath } : { host: target.host ?? LOCAL_HOST, port: target.port };
    let settled = false;
    let request;
    const timer = setTimeout(() => fail(new RequestError('timeout', `No answer within ${timeoutMs} ms.`)), timeoutMs);
    function fail(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request?.destroy();
      reject(error instanceof RequestError ? error : new RequestError('closed', `The connection ended before an answer came: ${error?.code ?? error?.message ?? 'unknown'}.`));
    }
    try {
      request = nodeHttpRequest({ ...where, method, path, headers: sent, agent: false });
    } catch (error) {
      return fail(new RequestError('invalid', String(error?.message ?? error)));
    }
    request.on('error', fail);
    request.on('response', (response) => {
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) return fail(new RequestError('too_large', `The answer is larger than ${maxBytes} bytes.`));
        chunks.push(chunk);
      });
      response.on('error', fail);
      response.on('aborted', () => fail(new RequestError('closed', 'The connection ended in the middle of the answer.')));
      response.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const text = Buffer.concat(chunks).toString('utf8');
        const plain = {};
        for (const [name, value] of Object.entries(response.headers)) plain[name] = Array.isArray(value) ? value.join(', ') : String(value);
        resolve({ status: response.statusCode ?? 0, headers: plain, text, json: () => JSON.parse(text) });
      });
    });
    request.end(payload ?? undefined);
  });
}

/** A port nobody listens on right now. Another process can take it before the caller does; the caller's readiness wait covers that. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, LOCAL_HOST, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/** What a harness service must answer on its ready path: proof that it holds the token, without sending the token. */
export function harnessProof(token, nonce) {
  return createHmac('sha256', token).update(String(nonce)).digest('hex');
}

/** The name of the variable that tells the service where a harness service is: "upstream" gives UPSTREAM_URL. */
export function harnessUrlEnv(name) {
  return `${name.toUpperCase().replace(/-/g, '_')}_URL`;
}

/**
 * Imports a check file and checks its shape.
 * @returns {Promise<{ name: string, criteria: string[]|null, run: Function }[]>}
 * @throws {Error} with a message for the author when the file is not a list of checks.
 */
export async function loadChecks(file) {
  const module = await import(pathToFileURL(file).href);
  const list = module.default;
  if (!Array.isArray(list) || list.length === 0) throw new Error('A check file must export, as default, a list with at least one check.');
  const names = new Set();
  return list.map((check, index) => {
    if (!check || typeof check !== 'object') throw new Error(`Check ${index + 1} is not an object.`);
    if (typeof check.name !== 'string' || check.name.trim() === '' || check.name.length > 120 || /[\r\n]/.test(check.name)) throw new Error(`Check ${index + 1} needs a name: one line of at most 120 characters.`);
    if (names.has(check.name)) throw new Error(`Two checks are named "${check.name}".`);
    names.add(check.name);
    if (typeof check.run !== 'function') throw new Error(`The check "${check.name}" needs a run function.`);
    if (check.criteria !== undefined && (!Array.isArray(check.criteria) || check.criteria.length === 0 || check.criteria.some((c) => typeof c !== 'string' || !/^C[1-9]\d{0,2}$/.test(c)))) throw new Error(`The check "${check.name}" lists criteria that are not written like "C1".`);
    return { name: check.name, criteria: check.criteria ? [...new Set(check.criteria)] : null, run: check.run };
  });
}

function shellQuote(text) {
  return `'${String(text).replace(/'/g, `'\\''`)}'`;
}

function safeJson(response) {
  try {
    return response.json();
  } catch {
    return null;
  }
}

/** Waits until a harness service proves it is ours. 'silent': no answer. 'impostor': something else holds the port. */
async function waitForHarness(target, entry, token, handle, pollMs) {
  const deadline = Date.now() + entry.ready.timeoutSeconds * 1000;
  let wrongAnswer = false;
  let accepted = false;
  while (Date.now() < deadline) {
    const nonce = randomBytes(16).toString('hex');
    try {
      const response = await httpCall(target, { path: entry.ready.path, headers: { [HARNESS_NONCE_HEADER]: nonce }, timeoutMs: 2000 });
      if (response.status === 200 && safeJson(response)?.proof === harnessProof(token, nonce)) return 'ready';
      wrongAnswer = true;
    } catch (error) {
      if (error.kind === 'timeout') accepted = true;
    }
    if ((wrongAnswer || accepted) && !(await handle.running())) return 'impostor';
    await delay(pollMs);
  }
  return wrongAnswer ? 'impostor' : 'silent';
}

async function waitForService(target, ready, handle, pollMs) {
  const deadline = Date.now() + ready.timeoutSeconds * 1000;
  let lastLook = Date.now();
  while (Date.now() < deadline) {
    try {
      const response = await httpCall(target, { path: ready.path, timeoutMs: 2000 });
      if (response.status === ready.status) return true;
    } catch {
      // not there yet
    }
    // Looking costs a command in a container run, so not on every turn.
    if (handle.kind === 'process' || Date.now() - lastLook >= 1000) {
      lastLook = Date.now();
      if (!(await handle.running())) return false;
    }
    await delay(pollMs);
  }
  return false;
}

/**
 * Starts the service and every harness service.
 * @returns {Promise<{ ok: true, service: object, targets: { service: object, harness: Map<string, object> }, handles: object[] }
 *                 | { ok: false, why: 'setup'|'harness'|'impostor'|'service', note: string, handles: object[] }>}
 */
async function startStack(ctx, envOverride) {
  const { suite, settings } = ctx;
  const handles = [];
  const targets = { service: null, harness: new Map() };
  const failed = (why, note) => ({ ok: false, why, note, handles });
  ctx.round += 1;
  // A suite with no service: nothing keeps running between the checks; each t.cli is its own command.
  if (!suite.service) return { ok: true, service: null, targets, handles };
  // The variables of the task's runtime reach the service as they reach every command (runtimes.mjs).
  const runtimeEnv = settings.runtimeEnv ?? {};

  if (settings.sandbox !== 'docker') {
    const base = minimalEnv(ctx.home(), settings.parentEnv ?? process.env);
    const urls = {};
    for (const entry of suite.harness) {
      const port = await freePort();
      const command = entry.start.replaceAll(HARNESS_MOUNT, shellQuote(suite.harnessDir));
      const handle = await startDetached({ name: `harness-${entry.name}`, command, cwd: suite.harnessDir, env: { ...base, PORT: String(port) }, secretEnv: { [HARNESS_TOKEN_ENV]: ctx.token } }, { sandbox: 'none' });
      handles.push(handle);
      handle.role = `harness:${entry.name}`;
      if (!handle.started) return failed('harness', `harness ${entry.name} could not be started: ${handle.error}`);
      const target = { host: LOCAL_HOST, port };
      const state = await waitForHarness(target, entry, ctx.token, handle, ctx.pollMs);
      if (state !== 'ready') return failed(state === 'impostor' ? 'impostor' : 'harness', `harness ${entry.name} was not ready (${state})`);
      targets.harness.set(entry.name, target);
      urls[entry.urlEnv] = `http://${LOCAL_HOST}:${port}`;
    }
    const port = await freePort();
    const env = { ...base, ...runtimeEnv, ...suite.service.env, ...paramsEnv(ctx.serviceParams), ...envOverride, ...urls, PORT: String(port) };
    const service = await startDetached({ name: 'service', command: suite.service.start, cwd: ctx.scratchDir, env }, { sandbox: 'none' });
    handles.push(service);
    service.role = 'service';
    targets.service = { host: LOCAL_HOST, port };
    if (!service.started || !(await waitForService(targets.service, suite.service.ready, service, ctx.pollMs))) return failed('service', 'the service was not ready');
    return { ok: true, service, targets, handles };
  }

  // Containers. The student's container comes first: the others join its network.
  const name = `rx-bb-${process.pid}-${ctx.round}`;
  const socketDir = join(ctx.workDir, `s${ctx.round}`);
  mkdirSync(socketDir, { recursive: true });
  // The relay runs under another user and must be able to make its sockets here. The folder above is ours alone.
  chmodSync(socketDir, 0o777);
  const sockets = [{ key: 'service', port: suite.service.port }, ...suite.harness.map((entry) => ({ key: `h-${entry.name}`, port: entry.port }))];
  if (sockets.some(({ key }) => Buffer.byteLength(join(socketDir, `${key}.sock`)) > SOCKET_PATH_MAX)) return failed('setup', 'the folder for the relay sockets has too long a path');
  const sideUser = settings.uid === SIDE_USER_ID ? SIDE_USER_ID - 1 : SIDE_USER_ID;
  const sideImage = suite.harnessImage ?? DEFAULT_HARNESS_IMAGE;
  const urls = Object.fromEntries(suite.harness.map((entry) => [entry.urlEnv, `http://${LOCAL_HOST}:${entry.port}`]));
  const options = { ...settings, exec: ctx.exec };

  // The service gets exactly the variables the studio's manifest and checks name, and the addresses
  // of the harness services. Nothing from this machine's environment. See CONTAINER_ENV_ALLOWED.
  const serviceEnv = { ...runtimeEnv, ...suite.service.env, ...paramsEnv(ctx.serviceParams), ...envOverride, ...urls, PORT: String(suite.service.port) };
  const service = await startDetached({
    name,
    command: suite.service.start,
    env: serviceEnv,
    allowEnv: Object.keys(serviceEnv),
    docker: { network: 'none', mounts: [{ host: ctx.scratchDir, container: '/work' }], workdir: '/work' },
  }, options);
  handles.push(service);
  service.role = 'service';
  if (!service.started) return failed('setup', `the container of the service could not be started: ${service.error}`);

  const relay = await startDetached({
    name: `${name}-relay`,
    command: ['node', RELAY_MOUNT, ...sockets.map(({ key, port }) => `${SOCKET_MOUNT}/${key}.sock=${port}`)],
    docker: { image: sideImage, network: `container:${name}`, uid: sideUser, gid: sideUser, readOnlyRoot: true, mounts: [{ host: RELAY_FILE, container: RELAY_MOUNT, readOnly: true }, { host: socketDir, container: SOCKET_MOUNT }] },
  }, options);
  handles.push(relay);
  relay.role = 'relay';
  if (!relay.started) return failed('setup', `the relay container could not be started: ${relay.error}`);

  const harnessHandles = new Map();
  for (const entry of suite.harness) {
    const handle = await startDetached({
      name: `${name}-h-${entry.name}`,
      command: entry.start,
      env: { PORT: String(entry.port) },
      secretEnv: { [HARNESS_TOKEN_ENV]: ctx.token },
      allowEnv: [HARNESS_TOKEN_ENV],
      docker: { image: sideImage, network: `container:${name}`, uid: sideUser, gid: sideUser, readOnlyRoot: true, workdir: HARNESS_MOUNT, mounts: [{ host: suite.harnessDir, container: HARNESS_MOUNT, readOnly: true }] },
    }, options);
    handles.push(handle);
    handle.role = `harness:${entry.name}`;
    if (!handle.started) return failed('harness', `the container of harness ${entry.name} could not be started: ${handle.error}`);
    harnessHandles.set(entry.name, handle);
  }

  const relayDeadline = Date.now() + ctx.relayWaitMs;
  const socketOf = (key) => join(socketDir, `${key}.sock`);
  while (!sockets.every(({ key }) => existsSync(socketOf(key)))) {
    if (Date.now() >= relayDeadline) return failed('setup', 'the relay did not open its sockets');
    await delay(ctx.pollMs);
  }
  for (const entry of suite.harness) {
    const target = { socketPath: socketOf(`h-${entry.name}`) };
    const state = await waitForHarness(target, entry, ctx.token, harnessHandles.get(entry.name), ctx.pollMs);
    if (state !== 'ready') return failed(state === 'impostor' ? 'impostor' : 'harness', `harness ${entry.name} was not ready (${state})`);
    targets.harness.set(entry.name, target);
  }
  targets.service = { socketPath: socketOf('service') };
  if (!(await waitForService(targets.service, suite.service.ready, service, ctx.pollMs))) return failed('service', 'the service was not ready');
  return { ok: true, service, targets, handles };
}

/**
 * After a failed check: is the service still there? A process that has ended is not always reported
 * as ended in the same instant, so a service that no longer answers is looked at a second time.
 */
async function serviceAlive(ctx) {
  if (!ctx.stack?.ok) return false;
  const { service, targets } = ctx.stack;
  if (!service) return true;
  if (!(await service.running())) return false;
  try {
    await httpCall(targets.service, { path: ctx.suite.service.ready.path, timeoutMs: 1000 });
    return true;
  } catch (error) {
    if (error.kind === 'timeout') return true; // slow or stuck, but there
  }
  for (let turn = 0; turn < 5; turn++) {
    await delay(100);
    if (!(await service.running())) return false;
  }
  return true;
}

/** Stops a stack and keeps what its processes printed, for the owner only. */
async function stopStack(ctx, stack) {
  if (!stack) return;
  for (const handle of stack.handles) {
    let text = '';
    try {
      text = await handle.output();
    } catch {
      // the output is a convenience; stopping matters more
    }
    if (!text) continue;
    if (handle.role === 'service') ctx.debug.service.output = `${ctx.debug.service.output}${text}`.slice(-SERVICE_OUTPUT_CHARS);
    else if (handle.role?.startsWith('harness:')) {
      const key = handle.role.slice('harness:'.length);
      ctx.debug.harness[key] = `${ctx.debug.harness[key] ?? ''}${text}`.slice(-SERVICE_OUTPUT_CHARS);
    } else ctx.debug.relay = `${ctx.debug.relay ?? ''}${text}`.slice(-SERVICE_OUTPUT_CHARS);
  }
  await stopDetached(stack.handles);
}

async function runCheck(ctx, file, check) {
  const budgetMs = ctx.suite.checkTimeoutSeconds * 1000;
  const state = { open: true, slept: 0, timedOut: false };
  const open = () => {
    if (!state.open) throw new Error('This check has ended. Nothing more can be asked of the service from it.');
  };
  const stack = () => {
    if (!ctx.stack?.ok) throw new Error('The service is not running.');
    return ctx.stack;
  };
  const limited = (options = {}) => ({ ...options, timeoutMs: Math.min(Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_REQUEST_TIMEOUT_MS, budgetMs) });
  const t = {
    assert,
    // This copy's values (task.json params), or an empty object: a check asserts against these, not fixed numbers.
    params: ctx.params ?? Object.freeze({}),
    request(options) {
      open();
      if (!ctx.suite.service) throw new Error('This suite has no service: reach the submission with t.cli.');
      return httpCall(stack().targets.service, limited(options));
    },
    harness(name) {
      open();
      return {
        request(options = {}) {
          open();
          const target = stack().targets.harness.get(name);
          if (!target) throw new Error(`The manifest has no harness service named "${name}".`);
          return httpCall(target, limited({ ...options, headers: { ...(options.headers ?? {}), [HARNESS_TOKEN_HEADER]: ctx.token } }));
        },
      };
    },
    parallel(count, fn) {
      open();
      if (!Number.isInteger(count) || count < 1 || count > 500) throw new Error('parallel() takes a count from 1 to 500.');
      return Promise.all(Array.from({ length: count }, (_, index) => Promise.resolve().then(() => fn(index))));
    },
    async sleep(ms) {
      open();
      if (!Number.isFinite(ms) || ms < 0) throw new Error('sleep() takes a number of milliseconds.');
      if (state.slept + ms > budgetMs) throw new Error('This check asked to sleep for longer than its time limit.');
      state.slept += ms;
      await delay(ms);
    },
    async restart({ env = {} } = {}) {
      open();
      for (const [key, value] of Object.entries(env)) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string' || key === 'PORT' || RUNNER_ENV.test(key)) throw new Error('restart() takes environment variables as text, and never PORT or a variable of the runner.');
      await stopStack(ctx, ctx.stack);
      ctx.stack = await startStack(ctx, env);
      if (!ctx.stack.ok) {
        ctx.debug.events.push(`${file}: restart failed: ${ctx.stack.note}`);
        ctx.lost = ctx.stack.why === 'service' ? 'restart' : ctx.stack.why;
        throw new Error('The service did not come back after the restart.');
      }
    },
    async cli(command, { timeoutMs = budgetMs } = {}) {
      open();
      const refusal = refuseCommand(command);
      if (refusal) throw new Error(refusal);
      // The same runner as every other command that executes the student's code, and never with the network.
      // A command gets this copy's values the way a service does (RX_PARAMS and each upper-case name).
      const values = paramsEnv(ctx.serviceParams);
      const withValues = Object.keys(values).length ? { env: values, allowEnv: Object.keys(values) } : {};
      const result = await ctx.run(command, { cwd: ctx.scratchDir, timeoutMs: Math.min(timeoutMs, budgetMs), network: false, ...withValues });
      return { code: result.code, stdout: result.stdout, stderr: result.stderr };
    },
    note(text) {
      if (ctx.debug.notes.length < 200) ctx.debug.notes.push({ file, check: check.name, text: String(text).slice(0, 500) });
    },
  };
  let timer;
  const started = Date.now();
  try {
    await Promise.race([
      Promise.resolve().then(() => check.run(t)),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          state.timedOut = true;
          reject(new Error(`The check did not finish within ${ctx.suite.checkTimeoutSeconds} seconds.`));
        }, budgetMs);
      }),
    ]);
    return { status: 'pass', timedOut: false, durationMs: Date.now() - started };
  } catch (error) {
    if (ctx.debug.failures.length < 200) ctx.debug.failures.push({ file, check: check.name, message: String(error?.message ?? error).slice(0, 500) });
    return { status: 'fail', timedOut: state.timedOut, durationMs: Date.now() - started };
  } finally {
    clearTimeout(timer);
    state.open = false;
  }
}

function numeric(criterion) {
  return Number(criterion.slice(1));
}

function namesOf(failed) {
  const shown = failed.slice(0, NAMES_SHOWN).join('; ');
  return failed.length > NAMES_SHOWN ? `${shown}; and ${failed.length - NAMES_SHOWN} more` : shown;
}

function buildCriteria(suite, files) {
  const ids = [...new Set(suite.tests.flatMap((test) => test.criteria))].sort((a, b) => numeric(a) - numeric(b));
  return ids.map((criterion) => {
    const parts = files
      .map((file) => ({ file, checks: file.checks.filter((check) => check.criteria.includes(criterion)) }))
      .filter((part) => part.checks.length > 0 || (part.file.whole && part.file.criteria.includes(criterion)));
    const failing = parts.filter((part) => part.file.whole || part.checks.some((check) => check.status !== 'pass'));
    if (failing.length === 0) {
      const count = parts.reduce((sum, part) => sum + part.checks.length, 0);
      return { criterion, status: 'pass', detail: evidence(`${count} of ${count} checks passed. Checked: ${parts.map((part) => part.file.title).join('; ')}.`, DETAIL_MAX) };
    }
    const reasons = failing.map(({ file, checks }) => {
      if (file.whole) return file.reason;
      const failed = checks.filter((check) => check.status !== 'pass').map((check) => check.name);
      return `${file.title}: ${file.prefix ? `${file.prefix} ` : ''}${failed.length} of ${checks.length} checks did not pass: ${namesOf(failed)}.`;
    });
    return { criterion, status: 'fail', detail: evidence([...new Set(reasons)].join(' '), DETAIL_MAX) };
  });
}

function fault(summary, debug) {
  return finish({ heldout: { mode: BLACKBOX_MODE, total: 0, passed: 0, criteria: [] }, check: { id: 'heldout_tests', status: 'neutral', summary, durationMs: 0 }, files: [] }, debug);
}

/** `debug` is for the owner of the verifier. It is not listed with the other fields, so it is left out of JSON and of copies. */
function finish(result, debug) {
  Object.defineProperty(result, 'debug', { value: debug, enumerable: false, writable: false });
  return result;
}

function publicFile(file) {
  const failed = file.checks.filter((check) => check.status !== 'pass').map((check) => check.name);
  const total = file.checks.length;
  let reason = file.reason;
  if (!file.whole && failed.length > 0) reason = `${file.prefix ? `${file.prefix} ` : ''}${failed.length} of ${total} checks did not pass: ${namesOf(failed)}.`;
  return {
    file: file.file,
    title: file.title,
    criteria: file.criteria,
    status: file.whole || failed.length > 0 ? 'fail' : 'pass',
    total,
    passed: total - failed.length,
    failedTitles: failed,
    timedOut: file.checks.some((check) => check.timedOut),
    durationMs: file.durationMs,
    reason,
  };
}

/**
 * Runs a black-box suite against the scratch copy.
 *
 * @param {{ suite: object, scratchDir: string, run: Function, exec?: Function, workDir?: string,
 *           options?: { pollMs?: number, relayWaitMs?: number } }} input
 *   `suite` comes from loadHeldout. `run` is a runner from sandbox.mjs: its kind chooses the target.
 *   `exec` replaces the program runner for the docker commands. `workDir` is a folder of the
 *   verifier's own for the relay sockets; a temporary one is made and removed when it is not given.
 * @returns {Promise<{ heldout: { mode: 'black_box', total: number, passed: number, criteria: object[] }, check: object, files: object[], debug: object }>}
 */
export async function runBlackbox({ suite, scratchDir, run, exec, workDir, options = {} }) {
  const settings = run?.settings ?? { sandbox: run?.sandbox === 'docker' ? 'docker' : 'none', image: run?.image ?? '' };
  const debug = { mode: BLACKBOX_MODE, sandbox: settings.sandbox, service: { output: '' }, harness: {}, notes: [], failures: [], events: [] };
  const started = Date.now();

  // Our own files first. A check file that cannot be loaded is a fault on our side, found before anything is started.
  const loaded = [];
  for (const test of suite.tests) {
    let checks;
    try {
      checks = await loadChecks(join(suite.dir, test.file));
    } catch (error) {
      debug.events.push(`${test.file}: ${String(error?.message ?? error).slice(0, 300)}`);
      return fault('The held-out checks for this task are not set up correctly, so they were not run. This is a fault on the studio\'s side, not in the submission.', debug);
    }
    const outside = checks.flatMap((check) => check.criteria ?? []).filter((criterion) => !test.criteria.includes(criterion));
    if (outside.length > 0) {
      debug.events.push(`${test.file}: a check names ${outside[0]}, which the manifest does not list for this file`);
      return fault('The held-out checks for this task are not set up correctly, so they were not run. This is a fault on the studio\'s side, not in the submission.', debug);
    }
    loaded.push({ ...test, checks: checks.map((check) => ({ name: check.name, criteria: check.criteria ?? test.criteria, run: check.run, status: 'fail', timedOut: false })), whole: false, prefix: '', reason: '', durationMs: 0 });
  }

  let ownWorkDir = null;
  let homeDir = null;
  const ctx = {
    suite,
    scratchDir,
    run,
    settings,
    exec: exec ?? settings.exec,
    token: randomBytes(24).toString('hex'),
    debug,
    round: 0,
    stack: null,
    lost: '',
    params: options.params ?? null,
    // The service gets the same values as the checks. Only heldout/prove.mjs gives it others, to show that an
    // answer written for one copy fails on another.
    serviceParams: options.serviceParams === undefined ? options.params ?? null : options.serviceParams,
    pollMs: options.pollMs ?? 100,
    relayWaitMs: options.relayWaitMs ?? 30_000,
    home: () => settings.home?.() ?? (homeDir ??= mkdtempSync(join(tmpdir(), 'rx-home-'))),
    workDir: '',
  };
  if (settings.sandbox === 'docker') {
    if (workDir) {
      mkdirSync(workDir, { recursive: true });
      ctx.workDir = mkdtempSync(join(workDir, 'bb-'));
    } else {
      ctx.workDir = mkdtempSync(join(tmpdir(), 'rxbb-'));
    }
    ownWorkDir = ctx.workDir;
    chmodSync(ctx.workDir, 0o700);
  }

  let verdict = null; // set when the run ends before every file was tried
  try {
    for (const [index, file] of loaded.entries()) {
      // Every file starts from a fresh service and fresh harness services.
      await stopStack(ctx, ctx.stack);
      ctx.lost = '';
      const fileStart = Date.now();
      ctx.stack = await startStack(ctx, {});
      if (!ctx.stack.ok) {
        debug.events.push(`${file.file}: ${ctx.stack.note}`);
        if (ctx.stack.why === 'setup' || ctx.stack.why === 'harness') {
          verdict = 'fault';
          break;
        }
        const reason = ctx.stack.why === 'impostor' ? IMPOSTOR_DETAIL : notReadyDetail(suite.service);
        if (index === 0 || ctx.stack.why === 'impostor') {
          // Nothing can be learned from the other files either, and waiting once more for each would only take time.
          for (const each of loaded.slice(index)) Object.assign(each, { whole: true, reason });
          verdict = ctx.stack.why;
          break;
        }
        Object.assign(file, { whole: true, reason, durationMs: Date.now() - fileStart });
        continue;
      }
      let stopped = false;
      for (const check of file.checks) {
        if (stopped) continue;
        const outcome = await runCheck(ctx, file.file, check);
        check.status = outcome.status;
        check.timedOut = outcome.timedOut;
        if (outcome.status === 'pass') continue;
        if (ctx.lost === 'setup' || ctx.lost === 'harness') break;
        // A failed check, and no service any more: the checks after it would only fail for the same reason.
        if (!(await serviceAlive(ctx))) {
          stopped = true;
          file.prefix = ctx.lost === 'restart' ? NOT_BACK_PREFIX : STOPPED_PREFIX;
          debug.events.push(`${file.file}: the service was gone after "${check.name}"`);
        }
      }
      file.durationMs = Date.now() - fileStart;
      if (ctx.lost === 'setup' || ctx.lost === 'harness') {
        verdict = 'fault';
        break;
      }
    }
  } finally {
    await stopStack(ctx, ctx.stack);
    ctx.stack = null;
    if (ownWorkDir) rmSync(ownWorkDir, { recursive: true, force: true });
    if (homeDir) rmSync(homeDir, { recursive: true, force: true });
  }

  if (verdict === 'fault') return fault('A test service on the studio\'s side did not start, so the held-out checks were not run. This is a fault on the studio\'s side, not in the submission.', debug);

  const files = loaded.map(publicFile);
  const criteria = buildCriteria(suite, loaded);
  const total = files.reduce((sum, file) => sum + file.total, 0);
  const passed = files.reduce((sum, file) => sum + file.passed, 0);
  const failedCriteria = criteria.filter((item) => item.status === 'fail').map((item) => item.criterion);
  let summary;
  if (verdict === 'service') summary = `The held-out checks were not run: the service did not answer on its port within ${suite.service.ready.timeoutSeconds} seconds.`;
  else if (verdict === 'impostor') summary = 'The held-out checks were not run: something in the submission answered on a port of the studio\'s own test services.';
  else if (failedCriteria.length === 0) summary = `${passed} of ${total} held-out checks passed. Every criterion they cover is met: ${criteria.map((item) => item.criterion).join(', ')}.`;
  else summary = `${passed} of ${total} held-out checks passed. Not met: ${failedCriteria.join(', ')}.`;
  return finish({
    heldout: { mode: BLACKBOX_MODE, total, passed, criteria },
    check: { id: 'heldout_tests', status: failedCriteria.length === 0 ? 'pass' : 'fail', summary, durationMs: Date.now() - started },
    files,
  }, debug);
}
