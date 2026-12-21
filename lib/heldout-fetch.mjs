// Held-out bundles: the studio's hidden tests for one task, fetched from the platform at the start
// of the `check` job, before any of the student's code runs.
//
// The verifier repository holds only worked samples (keys starting `sample-`). The real tests of a
// task are a bundle on the platform, schema `rx-heldout/1`. The platform hands a bundle only to the
// verifier's own job: the request carries a GitHub identity token whose audience is
// `<origin>#heldout=<taskId>@<sha>`, and the platform checks the workflow, the ref, the repository
// and the commit in it.
//
// What this module promises:
//   - The token and the bundle never reach a log, an error message or a status file. Only counts do.
//   - The SHA-256 of the bytes received is compared with the `x-rx-bundle-sha256` header before
//     anything is parsed.
//   - The bundle is checked in full before one file is written: plain relative paths only, no `..`,
//     no duplicates, modes 420 or 493 only, every size cap. It is written under a new folder
//     `<target>/<taskKey>/`, never through a link, never over something that is already there.
//   - The result is a small status file outside the checkout. run.mjs reads it with
//     `--heldout-status` and turns any failure into `heldout_tests` = `fail`. A task that declares
//     held-out tests is never passed because its tests could not be fetched.

import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { emptyResult, isValidKey } from './heldout.mjs';
import { decodeClaims, heldoutAudienceFor, platformOrigin, requestOidcToken, taskAudienceFor } from './post.mjs';

export const HELDOUT_BUNDLE_PATH = '/api/heldout-bundle';
export const BUNDLE_SCHEMA = 'rx-heldout/1';
export const FETCH_STATUS_SCHEMA = 'rx-heldout-fetch/1';
export const SHA_HEADER = 'x-rx-bundle-sha256';
export const VERSION_HEADER = 'x-rx-bundle-version';
/** The studio's copy of task.json (rx-task/1): the address, its headers and its size cap. */
export const TASK_MANIFEST_PATH = '/api/task-manifest';
export const MANIFEST_SCHEMA = 'rx-task/1';
export const MANIFEST_SHA_HEADER = 'x-rx-manifest-sha256';
export const MANIFEST_VERSION_HEADER = 'x-rx-manifest-version';
export const MANIFEST_MAX_BYTES = 512 * 1024;

/** The caps of the contract. The platform applies the same ones when a bundle is uploaded. */
export const BUNDLE_LIMITS = Object.freeze({
  bundleBytes: 1_572_864, // the whole bundle JSON
  files: 300,
  fileBytes: 1_048_576, // one file, decoded
  totalBytes: 1_048_576, // all files, decoded
  pathChars: 240,
  segments: 8,
  harnessBytes: 16_384, // the JSON text of `harness`
});

const SAFE_PATH = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MODES = new Set([0o644, 0o755]);
const SHA1_HEX = /^[0-9a-f]{40}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const TASK_ID = /^RX-\d{1,7}$/;
const TIMEOUT_MS = 30_000;
const PAUSE_MS = 2_000;
const STATUS_MAX_BYTES = 8 * 1024;
/** Answers worth another try. A refusal is final. Only a fetch that was served counts against the platform's 3 per run attempt. */
const RETRY_STATUSES = new Set([500, 502, 503, 504]);
/** How many more tries after the first, with a pause that grows threefold each time: 2 s, 6 s, 18 s. */
const RETRIES = 3;

/** A bundle that cannot be used. `code` is one word for the status file; the message is a plain sentence. */
export class BundleError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const plainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Lower-case hex SHA-256 of the bytes. */
export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function checkPath(path, where) {
  if (typeof path !== 'string' || path === '') throw new BundleError('BAD_PATH', `${where} has no path.`);
  if (path.length > BUNDLE_LIMITS.pathChars) throw new BundleError('BAD_PATH', `${where} has a path longer than ${BUNDLE_LIMITS.pathChars} characters.`);
  if (isAbsolute(path) || path.startsWith('/') || path.includes('\\')) throw new BundleError('BAD_PATH', `${where} has an absolute path or a backslash.`);
  const segments = path.split('/');
  if (segments.includes('..') || segments.includes('.')) throw new BundleError('BAD_PATH', `${where} has a path with "." or "..".`);
  if (!SAFE_PATH.test(path)) throw new BundleError('BAD_PATH', `${where} has a path with characters that are not allowed.`);
  if (segments.length > BUNDLE_LIMITS.segments) throw new BundleError('BAD_PATH', `${where} has a path deeper than ${BUNDLE_LIMITS.segments} folders.`);
}

/**
 * Reads and checks a bundle. Nothing is written.
 *
 * @param {Buffer|string} bytes the bundle JSON as received
 * @returns {{ taskKey: string, files: { path: string, mode: number, data: Buffer }[], harness: object|null, bytes: number, fileBytes: number }}
 * @throws {BundleError} with a message that names the problem and never quotes the content
 */
export function parseBundle(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes ?? ''), 'utf8');
  if (buffer.length > BUNDLE_LIMITS.bundleBytes) throw new BundleError('TOO_LARGE', `The bundle is larger than ${BUNDLE_LIMITS.bundleBytes} bytes.`);
  let bundle;
  try {
    bundle = JSON.parse(buffer.toString('utf8'));
  } catch {
    throw new BundleError('NOT_JSON', 'The bundle is not valid JSON.');
  }
  if (!plainObject(bundle)) throw new BundleError('SCHEMA', 'The bundle is not a JSON object.');
  for (const key of Object.keys(bundle)) if (!['schema', 'taskKey', 'files', 'harness'].includes(key)) throw new BundleError('SCHEMA', `The bundle has a field the schema does not know: ${key.slice(0, 40)}.`);
  if (bundle.schema !== BUNDLE_SCHEMA) throw new BundleError('SCHEMA', `The bundle's schema is not ${BUNDLE_SCHEMA}.`);
  if (!isValidKey(bundle.taskKey)) throw new BundleError('BAD_KEY', 'The bundle\'s taskKey is not a valid key.');
  if (bundle.taskKey.startsWith('sample-')) throw new BundleError('BAD_KEY', 'The bundle\'s taskKey starts with "sample-", which is kept for the worked samples.');
  if (!Array.isArray(bundle.files) || bundle.files.length === 0) throw new BundleError('SCHEMA', 'The bundle lists no files.');
  if (bundle.files.length > BUNDLE_LIMITS.files) throw new BundleError('TOO_LARGE', `The bundle has more than ${BUNDLE_LIMITS.files} files.`);

  const files = [];
  const seen = new Set();
  let total = 0;
  for (const [index, entry] of bundle.files.entries()) {
    const where = `File ${index + 1} of the bundle`;
    if (!plainObject(entry)) throw new BundleError('SCHEMA', `${where} is not an object.`);
    for (const key of Object.keys(entry)) if (!['path', 'mode', 'base64'].includes(key)) throw new BundleError('SCHEMA', `${where} has a field the schema does not know.`);
    checkPath(entry.path, where);
    const folded = entry.path.toLowerCase();
    if (seen.has(folded)) throw new BundleError('DUPLICATE', `${where} has the same path as another file.`);
    seen.add(folded);
    if (!MODES.has(entry.mode)) throw new BundleError('BAD_MODE', `${where} has a mode other than 420 or 493.`);
    if (typeof entry.base64 !== 'string' || !BASE64.test(entry.base64)) throw new BundleError('BAD_BASE64', `${where} is not standard base64.`);
    const data = Buffer.from(entry.base64, 'base64');
    if (data.length > BUNDLE_LIMITS.fileBytes) throw new BundleError('TOO_LARGE', `${where} is larger than ${BUNDLE_LIMITS.fileBytes} bytes.`);
    total += data.length;
    if (total > BUNDLE_LIMITS.totalBytes) throw new BundleError('TOO_LARGE', `The files of the bundle are larger than ${BUNDLE_LIMITS.totalBytes} bytes together.`);
    files.push({ path: entry.path, mode: entry.mode, data });
  }
  // A path may not be a folder of another path: "a" and "a/b" cannot both be files.
  for (const { path } of files) {
    const parts = path.toLowerCase().split('/');
    for (let i = 1; i < parts.length; i++) {
      if (seen.has(parts.slice(0, i).join('/'))) throw new BundleError('DUPLICATE', 'The bundle has a file whose path is also used as a folder.');
    }
  }
  if (!files.some((f) => f.path === 'manifest.json')) throw new BundleError('SCHEMA', 'The bundle has no manifest.json at its root.');

  let harness = null;
  if (bundle.harness !== undefined) {
    if (!plainObject(bundle.harness)) throw new BundleError('SCHEMA', 'The bundle\'s harness is not a JSON object.');
    if (Buffer.byteLength(JSON.stringify(bundle.harness), 'utf8') > BUNDLE_LIMITS.harnessBytes) throw new BundleError('TOO_LARGE', `The bundle's harness is larger than ${BUNDLE_LIMITS.harnessBytes} bytes.`);
    harness = bundle.harness;
  }
  return { taskKey: bundle.taskKey, files, harness, bytes: buffer.length, fileBytes: total };
}

/** A real folder, not a link. Made when it is missing. */
function realFolder(path, { create }) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    stat = null;
  }
  if (stat === null) {
    if (!create) return false;
    mkdirSync(path, { recursive: true, mode: 0o700 });
    stat = lstatSync(path);
  }
  if (stat.isSymbolicLink()) throw new BundleError('UNSAFE_TARGET', 'The folder for the held-out tests is a link. Nothing was written.');
  if (!stat.isDirectory()) throw new BundleError('UNSAFE_TARGET', 'The folder for the held-out tests is not a folder. Nothing was written.');
  return true;
}

/**
 * Writes a checked bundle to `<root>/<taskKey>/`. The key folder must not exist yet, and nothing is
 * written through a link: every folder is made here, every file is created new (`wx`).
 *
 * @param {ReturnType<typeof parseBundle>} bundle
 * @param {string} root an absolute folder outside the student's checkout
 * @returns {{ dir: string, files: number, bytes: number }}
 */
export function unpackBundle(bundle, root) {
  if (typeof root !== 'string' || !isAbsolute(root)) throw new BundleError('UNSAFE_TARGET', 'The folder for the held-out tests must be an absolute path.');
  realFolder(root, { create: true });
  const dir = join(root, bundle.taskKey);
  let existing = null;
  try {
    existing = lstatSync(dir);
  } catch {
    existing = null;
  }
  if (existing) throw new BundleError('UNSAFE_TARGET', existing.isSymbolicLink() ? 'A link is already where the held-out tests go. Nothing was written.' : 'Something is already where the held-out tests go. Nothing was written.');
  mkdirSync(dir, { mode: 0o700 });
  try {
    for (const file of bundle.files) {
      const parts = file.path.split('/');
      let folder = dir;
      for (const part of parts.slice(0, -1)) {
        folder = join(folder, part);
        if (!realFolder(folder, { create: false })) mkdirSync(folder, { mode: 0o755 });
      }
      const target = join(dir, ...parts);
      writeFileSync(target, file.data, { flag: 'wx', mode: 0o600 });
      chmodSync(target, file.mode);
    }
    chmodSync(dir, 0o755);
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    if (error instanceof BundleError) throw error;
    throw new BundleError('WRITE_FAILED', `The held-out tests could not be written (${error?.code ?? 'error'}). Nothing was kept.`);
  }
  return { dir, files: bundle.files.length, bytes: bundle.fileBytes };
}

/** A fetch that did not give a bundle. `code` is the platform's error code or one of ours. */
export class FetchError extends Error {
  constructor(code, message, { status = null, retryable = false } = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

/** Plain sentences for the platform's error codes. The platform's own message is never repeated. */
const REASONS = {
  BAD_TOKEN: 'The platform did not accept the identity token.',
  CLAIMS_MISMATCH: 'The platform refused the request: the identity token does not match this task, its repository, this commit or the studio\'s workflow.',
  NO_BUNDLE: 'The platform holds no held-out tests for this task.',
  NO_MANIFEST: 'The platform holds no copy of task.json for this task.',
  SCHEMA: 'The platform did not understand the request.',
  FETCH_LIMIT: 'This run has already fetched the held-out tests as often as the platform allows.',
  RATE_LIMITED: 'The platform asked to wait before the next request.',
  VERIFIER_NOT_CONFIGURED: 'The platform is not set up to hand out held-out tests.',
  KEYS_UNAVAILABLE: 'The platform could not check the identity token just now.',
};

async function readCapped(response, cap) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > cap) {
    await response.body?.cancel?.().catch(() => {});
    return null;
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

function errorCode(bytes) {
  try {
    const code = JSON.parse(bytes.toString('utf8'))?.error?.code;
    return typeof code === 'string' && /^[A-Z][A-Z_]{1,40}$/.test(code) ? code : null;
  } catch {
    return null;
  }
}

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * One signed request to the platform: a fresh identity token with the given audience, a POST of the
 * task id and the commit, and an answer whose bytes must hash to the value in `shaHeader`.
 *
 * @returns {Promise<{ bytes: Buffer, sha256: string, version: number }>}
 * @throws {FetchError} never with the token or the body in its message
 */
async function fetchSigned({ platformUrl, taskId, sha, audienceOf, path, shaHeader, versionHeader, cap, what, env, fetch, expectWorkflowRef, retries, pauseMs, timeoutMs, sleep }) {
  let origin;
  let audience;
  try {
    origin = platformOrigin(platformUrl);
    audience = audienceOf(origin, taskId, sha);
  } catch (error) {
    throw new FetchError('BAD_INPUT', `The request could not be made: ${error.message}.`);
  }
  const target = `${origin}${path}`;
  const body = JSON.stringify({ taskId, sha });
  let failure = null;
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    if (attempt > 1) await sleep(pauseMs * 3 ** (attempt - 2));
    let token;
    try {
      token = await requestOidcToken({ audience, env, fetch, timeoutMs });
    } catch (error) {
      failure = new FetchError('NO_IDENTITY', `No identity token could be had: ${error.message}.`, { retryable: Boolean(error.retryable) });
      if (!error.retryable) throw failure;
      continue;
    }
    let claims;
    try {
      claims = decodeClaims(token);
    } catch {
      throw new FetchError('NO_IDENTITY', 'The identity token could not be read, so it was not sent.');
    }
    if (claims.aud !== audience) throw new FetchError('NO_IDENTITY', 'The identity token was issued for another audience, so it was not sent.');
    if (expectWorkflowRef && !String(claims.job_workflow_ref ?? '').includes(expectWorkflowRef)) throw new FetchError('NO_IDENTITY', 'This job was not started by the expected workflow, so the token was not sent.');

    let response;
    try {
      response = await fetch(target, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (/redirect/i.test(`${error?.message ?? ''} ${error?.cause?.message ?? ''}`)) throw new FetchError('REDIRECT', 'The platform answered with a redirect. A redirect is never followed with an identity token.');
      failure = new FetchError('UNREACHABLE', error?.name === 'TimeoutError' ? `The platform did not answer within ${timeoutMs} ms.` : 'The platform could not be reached.', { retryable: true });
      continue;
    }
    if (response.status >= 300 && response.status < 400) throw new FetchError('REDIRECT', 'The platform answered with a redirect. A redirect is never followed with an identity token.', { status: response.status });
    if (response.status !== 200) {
      const code = errorCode((await readCapped(response, 16 * 1024).catch(() => null)) ?? Buffer.alloc(0));
      failure = new FetchError(code ?? `HTTP_${response.status}`, REASONS[code] ?? `The platform answered with status ${response.status}.`, { status: response.status, retryable: RETRY_STATUSES.has(response.status) || (response.status === 429 && code === 'RATE_LIMITED') });
      if (!failure.retryable) throw failure;
      continue;
    }
    const expected = String(response.headers.get(shaHeader) ?? '').trim();
    const version = String(response.headers.get(versionHeader) ?? '').trim();
    if (!SHA256_HEX.test(expected)) throw new FetchError('NO_HASH', `The platform's answer has no ${shaHeader} header, so the ${what} cannot be checked.`, { status: 200 });
    if (!/^[1-9]\d{0,8}$/.test(version)) throw new FetchError('NO_VERSION', `The platform's answer has no ${versionHeader} header with a whole number.`, { status: 200 });
    let bytes;
    try {
      bytes = await readCapped(response, cap);
    } catch {
      failure = new FetchError('UNREACHABLE', 'The answer of the platform broke off.', { retryable: true });
      continue;
    }
    if (bytes === null) throw new FetchError('TOO_LARGE', `The ${what} is larger than ${cap} bytes.`, { status: 200 });
    const actual = sha256Hex(bytes);
    if (actual !== expected) throw new FetchError('HASH_MISMATCH', `The ${what} received does not have the SHA-256 the platform announced.`, { status: 200 });
    return { bytes, sha256: actual, version: Number(version) };
  }
  throw new FetchError(failure?.code ?? 'UNREACHABLE', `${failure?.message ?? 'The platform could not be reached.'} Tried ${retries + 1} times.`, { status: failure?.status ?? null });
}

/**
 * Asks the platform for the bundle of one task at one commit.
 *
 * @param {{ platformUrl: string, taskId: string, sha: string, env?: object, fetch?: typeof globalThis.fetch,
 *           expectWorkflowRef?: string, retries?: number, pauseMs?: number, timeoutMs?: number, sleep?: (ms: number) => Promise<void> }} input
 * @returns {Promise<{ bytes: Buffer, sha256: string, version: number }>} the bytes as received, after the hash was checked
 * @throws {FetchError} never with the token or the body in its message
 */
export async function requestBundle({ platformUrl, taskId, sha, env = process.env, fetch = globalThis.fetch, expectWorkflowRef, retries = RETRIES, pauseMs = PAUSE_MS, timeoutMs = TIMEOUT_MS, sleep = wait }) {
  return fetchSigned({ platformUrl, taskId, sha, audienceOf: heldoutAudienceFor, path: HELDOUT_BUNDLE_PATH, shaHeader: SHA_HEADER, versionHeader: VERSION_HEADER, cap: BUNDLE_LIMITS.bundleBytes, what: 'bundle', env, fetch, expectWorkflowRef, retries, pauseMs, timeoutMs, sleep });
}

/**
 * Asks the platform for its copy of the task's task.json (rx-task/1): the file the studio handed
 * out, kept on the platform so that the repository's copy never vouches for itself.
 *
 * @returns {Promise<{ bytes: Buffer, sha256: string, version: number, task: object }>}
 * @throws {FetchError} NO_MANIFEST when the platform holds none; BAD_MANIFEST when the copy is not a task.json for this task
 */
export async function requestManifest({ platformUrl, taskId, sha, env = process.env, fetch = globalThis.fetch, expectWorkflowRef, retries = RETRIES, pauseMs = PAUSE_MS, timeoutMs = TIMEOUT_MS, sleep = wait }) {
  const got = await fetchSigned({ platformUrl, taskId, sha, audienceOf: taskAudienceFor, path: TASK_MANIFEST_PATH, shaHeader: MANIFEST_SHA_HEADER, versionHeader: MANIFEST_VERSION_HEADER, cap: MANIFEST_MAX_BYTES, what: 'copy of task.json', env, fetch, expectWorkflowRef, retries, pauseMs, timeoutMs, sleep });
  let task;
  try {
    task = JSON.parse(got.bytes.toString('utf8'));
  } catch {
    throw new FetchError('BAD_MANIFEST', 'The platform\'s copy of task.json is not valid JSON.', { status: 200 });
  }
  if (!plainObject(task)) throw new FetchError('BAD_MANIFEST', 'The platform\'s copy of task.json is not a JSON object.', { status: 200 });
  if (task.taskId !== taskId) throw new FetchError('BAD_MANIFEST', 'The platform\'s copy of task.json is for another task.', { status: 200 });
  return { ...got, task };
}

/** The held-out key task.json declares, '' when it declares none. */
export function declaredKey(task) {
  const key = task?.heldout?.key;
  return typeof key === 'string' ? key : key === undefined || key === null ? '' : String(key);
}

/**
 * The whole fetch, as the workflow runs it. Never throws for a failure it can describe: it returns a
 * status, which the caller writes to a file for run.mjs.
 *
 * - With `manifestOut`, the studio's copy of task.json is asked for first (rx-task/1) and written
 *   there. When it arrives, it is the task: its held-out key decides what is fetched, and the
 *   repository's task.json is not trusted for anything. When the platform holds none, or it cannot
 *   be had, the repository's task.json is used and the status says so; the platform then never
 *   accepts the work without a person.
 * - The task declares no held-out key: nothing more is fetched, state `not_declared`.
 * - Otherwise the bundle is fetched, checked, compared with the declared key and unpacked under
 *   `<target>/<taskKey>/`: state `fetched`. Anything else: state `failed` with a plain reason.
 *
 * @param {{ platformUrl: string, taskId: string, sha: string, task: object, target: string, manifestOut?: string, env?: object,
 *           fetch?: typeof globalThis.fetch, expectWorkflowRef?: string, retries?: number, pauseMs?: number, sleep?: Function }} input
 * @returns {Promise<{ schema: string, taskId: string, sha: string, state: 'fetched'|'not_declared'|'failed', taskKey: string,
 *                     version?: number, files?: number, bytes?: number, code?: string, reason?: string,
 *                     manifest?: { state: 'fetched'|'missing'|'failed', version?: number, sha256?: string, code?: string, reason?: string } }>}
 */
export async function fetchHeldout({ platformUrl, taskId, sha, task, target, manifestOut, env = process.env, fetch = globalThis.fetch, expectWorkflowRef, retries, pauseMs, sleep }) {
  const base = { schema: FETCH_STATUS_SCHEMA, taskId: String(taskId ?? ''), sha: String(sha ?? ''), state: 'failed', taskKey: '' };
  const bad = (code, reason) => ({ ...base, state: 'failed', code, reason });
  if (!TASK_ID.test(base.taskId)) return bad('BAD_INPUT', 'The task id is not an id such as RX-101.');
  if (!SHA1_HEX.test(base.sha)) return bad('BAD_INPUT', 'The commit is not 40 lower-case hexadecimal characters.');
  const extra = { ...(retries !== undefined ? { retries } : {}), ...(pauseMs !== undefined ? { pauseMs } : {}), ...(sleep ? { sleep } : {}) };

  let effective = task;
  let manifest;
  if (manifestOut) {
    try {
      const got = await requestManifest({ platformUrl, taskId, sha, env, fetch, expectWorkflowRef, ...extra });
      mkdirSync(dirname(resolve(manifestOut)), { recursive: true });
      writeFileSync(manifestOut, got.bytes, { mode: 0o644 });
      effective = got.task;
      manifest = { state: 'fetched', version: got.version, sha256: got.sha256 };
    } catch (error) {
      if (error instanceof FetchError && error.code === 'NO_MANIFEST') manifest = { state: 'missing' };
      else manifest = { state: 'failed', code: error instanceof FetchError ? error.code : 'ERROR', reason: error instanceof FetchError ? error.message : 'The copy of task.json could not be had.' };
    }
  }
  const key = declaredKey(effective);
  const status = { ...base, taskKey: key, ...(manifest ? { manifest } : {}) };
  const failed = (code, reason) => ({ ...status, state: 'failed', code, reason });
  if (!plainObject(effective)) return failed('BAD_TASK', 'task.json could not be read as a JSON object.');
  if (effective.taskId !== taskId) return failed('BAD_TASK', 'task.json is for another task than this run.');
  if (key === '') return { ...status, state: 'not_declared' };
  if (!isValidKey(key)) return failed('BAD_TASK', 'task.json names a held-out key that is not valid.');

  let received;
  try {
    received = await requestBundle({ platformUrl, taskId, sha, env, fetch, expectWorkflowRef, ...extra });
  } catch (error) {
    if (error instanceof FetchError) return failed(error.code, error.message);
    return failed('ERROR', 'The fetch stopped on an error of its own.');
  }
  let bundle;
  try {
    bundle = parseBundle(received.bytes);
    if (bundle.taskKey !== key) throw new BundleError('WRONG_KEY', 'The bundle is for another held-out key than the one task.json declares.');
    const written = unpackBundle(bundle, target);
    return { ...status, state: 'fetched', version: received.version, files: written.files, bytes: written.bytes };
  } catch (error) {
    if (error instanceof BundleError) return { ...failed(error.code, error.message), version: received.version };
    return failed('ERROR', 'The bundle could not be unpacked.');
  }
}

/** Writes the status where run.mjs will read it. The file holds counts and plain sentences, never content. */
export function writeFetchStatus(path, status) {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(path, `${JSON.stringify(status, null, 2)}\n`, { mode: 0o644 });
}

/** Reads a status file. Null when it is missing, too large, not JSON or not a status. */
export function readFetchStatus(path) {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > STATUS_MAX_BYTES) return null;
    const status = JSON.parse(readFileSync(path, 'utf8'));
    if (!plainObject(status) || status.schema !== FETCH_STATUS_SCHEMA || !['fetched', 'not_declared', 'failed'].includes(status.state)) return null;
    return status;
  } catch {
    return null;
  }
}

/** Fetch failures that are no fault of the submission: the platform or the network did not answer. */
const INFRA_FETCH_CODES = new Set(['UNREACHABLE', 'NO_IDENTITY', 'RATE_LIMITED', 'KEYS_UNAVAILABLE', 'INTERNAL', 'WRITE_FAILED']);

/**
 * The held-out stage for a fetch that failed for a reason outside the submission: a fail with
 * `infra`, so the platform asks for a new run and blames nothing on the work. Null for any other status.
 */
export function infraFetchResult(status) {
  if (status?.state !== 'failed' || typeof status.code !== 'string') return null;
  if (!INFRA_FETCH_CODES.has(status.code) && !/^HTTP_5\d\d$/.test(status.code)) return null;
  const text = String(status.reason ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 150);
  const result = emptyResult('fail', `Not run: the held-out tests could not be fetched from the platform.${text ? ` ${text}` : ''} Run the check again.`);
  result.check.infra = true;
  return result;
}

/** Put first, because a summary is cut at 300 characters. */
const NOT_PASSED = 'Counted as not passed until the administrator rules.';

function notFetched(reason) {
  const text = String(reason ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 170);
  return emptyResult('fail', `${NOT_PASSED} The held-out tests could not be fetched from the platform, so they were not run.${text ? ` ${text}` : ''}`);
}

/**
 * Compares what fetch-heldout.mjs wrote with the task and the commit of this run.
 * Used only when run.mjs is given `--heldout-status`, that is when held-out bundles come from the platform.
 *
 * @param {object|null} status from readFetchStatus
 * @param {{ task: object, sha: string }} run
 * @returns {object|null} a `fail` result for the held-out stage, or null when the stage may run
 */
export function fetchedHeldoutProblem(status, { task, sha }) {
  const key = declaredKey(task);
  if (key === '') {
    // The platform holds tests for this task, and task.json no longer declares them.
    if (status?.state === 'fetched') return notFetched('task.json declares no held-out tests, and the platform holds them for this task.');
    return null;
  }
  if (status === null || status === undefined) return notFetched('The fetch left no readable status.');
  if (status.sha !== sha || status.taskId !== task.taskId) return notFetched('The fetch was made for another commit or another task.');
  if (status.state === 'failed') return notFetched(status.reason);
  if (status.state !== 'fetched') return notFetched('task.json declares held-out tests, and the fetch did not ask for them.');
  if (status.taskKey !== key) return notFetched('The tests fetched are for another held-out key than the one task.json declares.');
  return null;
}

/**
 * With bundles from the platform, a held-out stage that did not run is never neutral: `neutral`
 * would let the submission through with no criterion checked. It becomes `fail` with the same
 * summary, and the platform holds the work for the administrator's ruling.
 */
export function requireHeldoutRun(result) {
  if (result?.check?.status === 'neutral') result.check = { ...result.check, status: 'fail', summary: `${NOT_PASSED} ${result.check.summary}` };
  return result;
}
