// Held-out tests: tests the student never sees. A suite is a folder <root>/<key>/. In the workflow the
// root is where fetch-heldout.mjs unpacked the task's bundle from the platform; the verifier
// repository's own heldout/ holds worked samples only. The report carries which acceptance criteria passed and a short reason for each
// that did not. It never carries test code or test output.
//
// A suite says in its manifest how it is run, and the result repeats it as `heldout.mode`:
//
//   black_box   the student's service runs as its own process and is tested from outside. The checks
//               run in the verifier's process and nothing of ours is placed next to the student's
//               code. This is the default choice for a new task. See blackbox.mjs.
//   in_process  the test files are copied into a scratch copy of the checkout for the run, executed
//               by a test runner there, and deleted afterwards. The student's code shares a process
//               with the tests, so this is the weaker mode. It is for pure libraries that have no
//               process boundary to test across.
//   none        the task has no held-out tests.

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { BLACKBOX_MODE, DEFAULT_CHECK_TIMEOUT_SECONDS, DEFAULT_READY_SECONDS, harnessUrlEnv, runBlackbox } from './blackbox.mjs';
import { RUNNER_ENV, refuseCommand } from './sandbox.mjs';
import { PARAMS_FILE, taskParams } from './params.mjs';
import { evidence, sha256, stripComments } from './text.mjs';

export const HELDOUT_SCHEMA = 'rx-heldout/1';
export const HELDOUT_MODES = Object.freeze(['black_box', 'in_process', 'none']);
export const IN_PROCESS_MODE = 'in_process';
export const HARNESS_FOLDER = 'harness';
export const DEFAULT_COPY_TO = '__rx_heldout__';
export const DEFAULT_TIMEOUT_SECONDS = 120;
export const DETAIL_MAX = 300;
export const KEY_PATTERN = /^[a-z0-9][a-z0-9-]{1,60}$/;

export const HELDOUT_RULE_ID = 'tests.heldout-criterion-failed';
export const HELDOUT_TITLE = 'An acceptance criterion is not met by the tests the studio runs itself';
export const HELDOUT_WHY = 'The studio runs its own tests for each criterion on the exact commit you pushed. They try more cases than the tests in your package, and at least one of them did not pass here.';
export const HELDOUT_FIX = 'Read the criterion again and try the cases around it yourself: empty input, wrong input, the limits, and several requests at the same time. Fix the behaviour named in the title, then push again.';

const SAFE_PATH = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/;
const SAFE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,60}$/;
const CRITERION = /^C[1-9]\d{0,2}$/;

export class HeldoutError extends Error {
  /** @param {'missing'|'invalid'} code */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function isValidKey(key) {
  return typeof key === 'string' && KEY_PATTERN.test(key);
}

function safeRelative(path) {
  return typeof path === 'string' && SAFE_PATH.test(path) && !isAbsolute(path) && !normalize(path).startsWith('..');
}

const HARNESS_NAME = /^[a-z][a-z0-9-]{0,30}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const READY_PATH = /^\/[A-Za-z0-9_\-./]*$/;
const IMAGE_NAME = /^[\w][\w.\-/:@]*$/;

function isPort(value) {
  return Number.isInteger(value) && value >= 1024 && value <= 65535;
}

function readyOf(ready, where, problems, defaults) {
  const path = ready?.path ?? defaults.path;
  const status = ready?.status ?? 200;
  const timeoutSeconds = ready?.timeoutSeconds ?? DEFAULT_READY_SECONDS;
  if (typeof path !== 'string' || !READY_PATH.test(path)) problems.push(`${where}.ready.path must be a plain path that starts with "/"`);
  if (!Number.isInteger(status) || status < 100 || status > 599) problems.push(`${where}.ready.status must be an HTTP status number`);
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds > 300) problems.push(`${where}.ready.timeoutSeconds must be a number of seconds up to 300`);
  return { path, status, timeoutSeconds };
}

function startOf(start, where, problems) {
  if (typeof start !== 'string' || start.trim() === '' || start.length > 300 || /[\r\n]/.test(start)) problems.push(`${where}.start must be one command line`);
  else if (refuseCommand(start)) problems.push(`${where}.start is refused: ${refuseCommand(start)}`);
  return String(start ?? '');
}

/** The parts of a manifest that only a black-box suite has. */
function blackboxParts(manifest, dir, problems) {
  for (const field of ['copyTo', 'support']) if (manifest?.[field] !== undefined) problems.push(`${field} belongs to an in-process suite: a black-box suite copies nothing into the submission`);
  const service = manifest?.service;
  const checkTimeout = () => {
    const seconds = manifest?.checkTimeoutSeconds ?? DEFAULT_CHECK_TIMEOUT_SECONDS;
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 600) problems.push('checkTimeoutSeconds must be a number of seconds up to 600');
    return seconds;
  };
  // "service": null, said on purpose: the checks reach the submission only through t.cli, and no
  // harness service can join a service that is not there.
  if (service === null) {
    if (manifest?.harness !== undefined) problems.push('harness services join the network of the service: a suite with "service": null has none');
    if (manifest?.harnessImage !== undefined) problems.push('harnessImage is for harness services: a suite with "service": null has none');
    return { service: null, harness: [], checkTimeoutSeconds: checkTimeout(), harnessImage: null, harnessDir: join(dir, HARNESS_FOLDER) };
  }
  const env = {};
  if (!service || typeof service !== 'object') problems.push('service must say how the contributor\'s service is started');
  const start = startOf(service?.start, 'service', problems);
  if (!isPort(service?.port)) problems.push('service.port must be a port number from 1024 to 65535');
  for (const [name, value] of Object.entries(service?.env ?? {})) {
    if (!ENV_NAME.test(name) || typeof value !== 'string') problems.push(`service.env.${name} must be a plain name with a text value`);
    else if (name === 'PORT') problems.push('service.env must not set PORT: the verifier chooses the port');
    else if (RUNNER_ENV.test(name)) problems.push(`service.env must not set ${name}: that name belongs to the runner and never reaches a container`);
    else env[name] = value;
  }
  const ready = readyOf(service?.ready, 'service', problems, { path: '/' });
  const harness = [];
  const ports = new Set([service?.port]);
  const names = new Set();
  if (manifest?.harness !== undefined && !Array.isArray(manifest.harness)) problems.push('harness must be a list of services');
  for (const [index, entry] of (Array.isArray(manifest?.harness) ? manifest.harness : []).entries()) {
    const where = `harness[${index}]`;
    if (typeof entry?.name !== 'string' || !HARNESS_NAME.test(entry.name)) {
      problems.push(`${where}.name must be a short lower-case name`);
      continue;
    }
    if (names.has(entry.name)) problems.push(`${where}.name "${entry.name}" is used twice`);
    names.add(entry.name);
    if (!safeRelative(entry.file) || !entry.file.startsWith(`${HARNESS_FOLDER}/`)) problems.push(`${where}.file must be a plain path inside the folder ${HARNESS_FOLDER}/`);
    else if (!isFile(join(dir, entry.file))) problems.push(`${where}.file "${entry.file}" does not exist`);
    if (!isPort(entry.port)) problems.push(`${where}.port must be a port number from 1024 to 65535`);
    else if (ports.has(entry.port)) problems.push(`${where}.port ${entry.port} is used twice`);
    ports.add(entry.port);
    const urlEnv = harnessUrlEnv(entry.name);
    if (urlEnv in env) problems.push(`service.env must not set ${urlEnv}: the verifier fills it in with the address of the harness service "${entry.name}"`);
    harness.push({ name: entry.name, file: String(entry.file ?? ''), start: startOf(entry.start, where, problems), port: entry.port, urlEnv, ready: readyOf(entry.ready, where, problems, { path: '/__ready' }) });
  }
  const checkTimeoutSeconds = checkTimeout();
  if (manifest?.harnessImage !== undefined && (typeof manifest.harnessImage !== 'string' || !IMAGE_NAME.test(manifest.harnessImage))) problems.push('harnessImage must be an image name');
  return { service: { start, port: service?.port, env, ready }, harness, checkTimeoutSeconds, harnessImage: manifest?.harnessImage ?? null, harnessDir: join(dir, HARNESS_FOLDER) };
}

/**
 * Reads and checks heldout/<key>/manifest.json.
 *
 * @returns {{ key: string, dir: string, mode: 'black_box'|'in_process',
 *             tests: { file: string, criteria: string[], expect: number|null, title: string }[],
 *             copyTo?: string, support?: string[],
 *             service?: { start: string, port: number, env: Record<string,string>, ready: { path: string, status: number, timeoutSeconds: number } } | null,
 *             harness?: { name: string, file: string, start: string, port: number, urlEnv: string, ready: object }[],
 *             checkTimeoutSeconds?: number, harnessImage?: string|null, harnessDir?: string }}
 *   A manifest without "mode" is an in-process suite: that is what every suite was before the mode existed.
 * @throws {HeldoutError} code 'missing' when the folder or manifest is not there, 'invalid' when it is wrong.
 */
export function loadHeldout(heldoutRoot, key) {
  if (!isValidKey(key)) throw new HeldoutError('invalid', `The held-out key "${String(key).slice(0, 80)}" is not valid. A key is 2 to 61 lower-case letters, digits and hyphens.`);
  const dir = join(heldoutRoot, key);
  const manifestPath = join(dir, 'manifest.json');
  if (!existsSync(manifestPath)) throw new HeldoutError('missing', `No held-out tests are stored under the key "${key}".`);
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    throw new HeldoutError('invalid', `heldout/${key}/manifest.json is not valid JSON: ${error.message}`);
  }
  const problems = [];
  if (manifest?.schema !== HELDOUT_SCHEMA) problems.push(`schema must be "${HELDOUT_SCHEMA}"`);
  const mode = manifest?.mode ?? IN_PROCESS_MODE;
  if (mode !== BLACKBOX_MODE && mode !== IN_PROCESS_MODE) problems.push('mode must be "black_box" or "in_process"');
  const blackbox = mode === BLACKBOX_MODE;
  const copyTo = manifest?.copyTo ?? DEFAULT_COPY_TO;
  if (!blackbox && (typeof copyTo !== 'string' || !SAFE_NAME.test(copyTo) || ['qc', 'hooks', 'src', 'tests', 'test', 'node_modules'].includes(copyTo))) problems.push('copyTo must be one plain folder name that a project would not use itself');
  const tests = [];
  const seen = new Set();
  if (!Array.isArray(manifest?.tests) || manifest.tests.length === 0) problems.push('tests must list at least one test file');
  for (const [index, entry] of (Array.isArray(manifest?.tests) ? manifest.tests : []).entries()) {
    const where = `tests[${index}]`;
    if (!safeRelative(entry?.file)) {
      problems.push(`${where}.file must be a plain path inside the folder`);
      continue;
    }
    if (seen.has(entry.file)) problems.push(`${where}.file "${entry.file}" is listed twice`);
    seen.add(entry.file);
    if (!isFile(join(dir, entry.file))) problems.push(`${where}.file "${entry.file}" does not exist`);
    if (blackbox && !/\.m?js$/.test(entry.file)) problems.push(`${where}.file must be a JavaScript module: the verifier imports it`);
    if (blackbox && entry.file.startsWith(`${HARNESS_FOLDER}/`)) problems.push(`${where}.file must not be inside ${HARNESS_FOLDER}/: that folder is shown to the harness services`);
    if (!Array.isArray(entry.criteria) || entry.criteria.length === 0 || entry.criteria.some((c) => typeof c !== 'string' || !CRITERION.test(c))) problems.push(`${where}.criteria must list criteria such as "C1"`);
    if (blackbox && entry.expect !== undefined) problems.push(`${where}.expect belongs to an in-process suite: a black-box file is counted by the checks it exports`);
    if (!blackbox && entry.expect !== undefined && (!Number.isInteger(entry.expect) || entry.expect < 1)) problems.push(`${where}.expect must be a whole number of checks, 1 or more`);
    if (typeof entry.title !== 'string' || entry.title.trim() === '' || entry.title.length > 120) problems.push(`${where}.title must be a short sentence the contributor will read`);
    const feedback = feedbackOf(entry, where, problems);
    tests.push({ file: entry.file, criteria: [...new Set(entry.criteria ?? [])], expect: entry.expect ?? null, title: String(entry.title ?? '').trim(), ...(feedback ? { feedback } : {}) });
  }
  if (blackbox) {
    const parts = blackboxParts(manifest, dir, problems);
    if (problems.length) throw new HeldoutError('invalid', `heldout/${key}/manifest.json: ${problems.join('; ')}.`);
    return { key, dir, mode, tests, ...parts };
  }
  for (const field of ['service', 'harness', 'checkTimeoutSeconds', 'harnessImage']) if (manifest?.[field] !== undefined) problems.push(`${field} belongs to a black-box suite: say "mode": "black_box" to use it`);
  const support = [];
  for (const [index, file] of (manifest?.support ?? []).entries()) {
    if (!safeRelative(file)) problems.push(`support[${index}] must be a plain path inside the folder`);
    else if (!isFile(join(dir, file))) problems.push(`support[${index}] "${file}" does not exist`);
    else if (seen.has(file)) problems.push(`support[${index}] "${file}" is also listed as a test`);
    else support.push(file);
  }
  if (manifest?.support !== undefined && !Array.isArray(manifest.support)) problems.push('support must be a list of file names');
  if (problems.length) throw new HeldoutError('invalid', `heldout/${key}/manifest.json: ${problems.join('; ')}.`);
  return { key, dir, mode, copyTo, tests, support };
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

const number = (text, re) => {
  let last = null;
  for (const m of text.matchAll(re)) last = Number(m[1]);
  return last;
};

/**
 * Reads the totals a test runner printed. Understands node:test (TAP), pytest, jest, vitest,
 * cargo test and go test -v.
 * @returns {{ runner: 'tap'|'pytest'|'jest'|'vitest'|'cargo'|'go', total: number, passed: number, failed: number, failedNames: string[], passedNames?: string[] } | null}
 *   null when no known summary is in the text. `passedNames` is given for TAP and go test -v only: the other runners do not list passing checks by default.
 */
export function parseTestOutput(output) {
  const text = String(output ?? '').replace(/\u001b\[[0-9;]*m/g, '');

  const tapTotal = number(text, /^# tests (\d+)\s*$/gm);
  if (tapTotal !== null) {
    const passed = number(text, /^# pass (\d+)\s*$/gm) ?? 0;
    const failed = (number(text, /^# fail (\d+)\s*$/gm) ?? 0) + (number(text, /^# cancelled (\d+)\s*$/gm) ?? 0);
    // The reporter writes "#" and "\" inside a name as "\#" and "\\"; a bare " # " starts a directive such as SKIP.
    const name = (m) => m[1].replace(/\\([#\\])/g, '$1').trim();
    const failedNames = [...text.matchAll(/^\s*not ok \d+ - ((?:\\.|[^#\\\n])*?)\s*(?:#.*)?$/gm)].map(name);
    const passedNames = [...text.matchAll(/^\s*ok \d+ - ((?:\\.|[^#\\\n])*?)\s*(?:#.*)?$/gm)].map(name);
    return { runner: 'tap', total: tapTotal, passed, failed, failedNames: unique(failedNames), passedNames: unique(passedNames) };
  }

  const jest = /^Tests:\s+(.+?),?\s*(\d+) total\s*$/m.exec(text);
  if (jest) {
    const part = (word) => Number(new RegExp(`(\\d+) ${word}`).exec(jest[1])?.[1] ?? 0);
    const failedNames = [...text.matchAll(/^\s*[✕×] (.+?)(?: \(\d+ ?m?s\))?\s*$/gm)].map((m) => m[1].trim());
    return { runner: 'jest', total: Number(jest[2]), passed: part('passed'), failed: part('failed'), failedNames: unique(failedNames) };
  }

  const vitest = /^\s*Tests\s+(.+?)\s*\((\d+)\)\s*$/m.exec(text);
  if (vitest) {
    const part = (word) => Number(new RegExp(`(\\d+) ${word}`).exec(vitest[1])?.[1] ?? 0);
    const failedNames = [
      ...[...text.matchAll(/^\s*[✕×] (.+?)(?: \d+ ?m?s)?\s*$/gm)].map((m) => m[1].trim()),
      ...[...text.matchAll(/^\s*FAIL\s+\S+ > (.+?)\s*$/gm)].map((m) => m[1].split(' > ').pop().trim()),
    ];
    return { runner: 'vitest', total: Number(vitest[2]), passed: part('passed'), failed: part('failed'), failedNames: unique(failedNames) };
  }

  const pytest = /^=+ (.*\b\d+ (?:passed|failed|errors?)\b.*?) in [\d.]+s.*=+\s*$/m.exec(text) ?? /^(\d+ (?:passed|failed|errors?)\b.*?) in [\d.]+s/m.exec(text);
  if (pytest) {
    const part = (word) => Number(new RegExp(`(\\d+) ${word}`).exec(pytest[1])?.[1] ?? 0);
    const passed = part('passed');
    const failed = part('failed') + part('errors?');
    const other = part('skipped') + part('xfailed') + part('xpassed');
    const failedNames = [...text.matchAll(/^(?:FAILED|ERROR) (\S+)/gm)].map((m) => m[1].split('::').pop());
    return { runner: 'pytest', total: passed + failed + other, passed, failed, failedNames: unique(failedNames) };
  }

  // cargo test: one "test result:" line per test binary (unit tests, each file in tests/, doc tests).
  const cargo = [...text.matchAll(/^test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored;/gm)];
  if (cargo.length) {
    const sum = (i) => cargo.reduce((n, m) => n + Number(m[i]), 0);
    const failedNames = [...text.matchAll(/^test (\S+) \.\.\. FAILED\s*$/gm)].map((m) => m[1]);
    return { runner: 'cargo', total: sum(1) + sum(2) + sum(3), passed: sum(1), failed: sum(2), failedNames: unique(failedNames) };
  }

  // go test -v: one "--- PASS:", "--- FAIL:" or "--- SKIP:" line per top-level test. Without -v Go
  // prints only the failures, so the output gives no count then.
  if (/^=== RUN\s/m.test(text)) {
    const results = [...text.matchAll(/^--- (PASS|FAIL|SKIP): (\S+)/gm)];
    if (results.length) {
      const of = (word) => results.filter((m) => m[1] === word).map((m) => m[2]);
      return { runner: 'go', total: results.length, passed: of('PASS').length, failed: of('FAIL').length, failedNames: unique(of('FAIL')), passedNames: unique(of('PASS')) };
    }
  }
  return null;
}

/**
 * The public words of a held-out test file, for the person whose work fails it (optional in the
 * manifest): `checks`, one sentence on what behaviour is checked; `expected`, the expected behaviour
 * as a phrase; `hint`, a nudge toward the cause; and `observed`, a phrase with {n} that the verifier
 * fills with a whole number the test prints on a line of its own as "rx-observed: <n>"
 * (node's TAP reporter passes it on as "# rx-observed: <n>"). Code under test runs in the same
 * process and could print such a line too: at most one whole number gets through, never text. None of them may carry the
 * test's inputs: they are written by the author, and the verifier adds only counts.
 */
export const FEEDBACK_MAX = 200;
function feedbackOf(entry, where, problems) {
  const out = {};
  for (const key of ['checks', 'expected', 'hint', 'observed']) {
    const value = entry?.[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.trim() === '' || value.length > FEEDBACK_MAX || /[\r\n]/.test(value)) {
      problems.push(`${where}.${key} must be one line of at most ${FEEDBACK_MAX} characters`);
      continue;
    }
    if (key === 'observed' && !value.includes('{n}')) {
      problems.push(`${where}.observed must hold {n}, where the verifier puts the number the test prints`);
      continue;
    }
    out[key] = value.trim();
  }
  return Object.keys(out).length ? out : null;
}

/** The number a test printed as "rx-observed: <n>" (TAP: "# rx-observed: <n>"), the first one only. Only a whole number gets through. */
export function observedNumber(stdout) {
  const m = /^# rx-observed: (\d{1,9})\s*$/m.exec(String(stdout ?? ''));
  return m ? Number(m[1]) : null;
}

/** What a person whose work failed a criterion reads, made only of the author's public words and counts. */
function feedbackFor(failed) {
  const first = failed.find(({ test }) => test.feedback) ?? failed[0];
  const fb = first.test.feedback;
  if (!fb) return null;
  const { result } = first;
  const counted = result.total > 0 && result.passed < result.total && !result.timedOut && /checks did not pass/.test(result.reason)
    ? `${result.total - result.passed} of ${result.total} checks did not pass`
    : String(result.reason ?? '').replace(/\.$/, '');
  const observed = fb.observed && Number.isInteger(result.observedN) ? fb.observed.replaceAll('{n}', String(result.observedN)) : counted;
  return { ...(fb.checks ? { checks: fb.checks } : {}), ...(fb.expected ? { expected: fb.expected } : {}), observed: evidence(observed, FEEDBACK_MAX), ...(fb.hint ? { hint: fb.hint } : {}) };
}

function unique(list) {
  return [...new Set(list)];
}

/**
 * The names an author gave the checks in a held-out test file. Only these may appear in a report.
 * A failing name is read from the test output, and the code under test shares a process with the
 * tests, so it could print anything there, including the test file itself. Names not in this set are dropped.
 */
export function knownCheckNames(source) {
  const names = new Set();
  for (const m of String(source).matchAll(/\b(?:test|it|describe|suite)(?:\.\w+)?\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\\n])+)\1/g)) names.add(m[2].replace(/\\(['"`\\])/g, '$1'));
  for (const m of String(source).matchAll(/^\s*(?:async\s+)?def\s+(test_\w+)\s*\(/gm)) names.add(m[1]);
  return names;
}

/** Checks named in the test file that the TAP output mentions neither as passed nor as failed. */
function missingNames(known, parsed) {
  const reported = new Set([...(parsed.passedNames ?? []), ...(parsed.failedNames ?? [])]);
  return [...known].filter((name) => !name.includes('${') && !reported.has(name));
}

/** How many of the checks named in the test file the TAP output reports at all, and how many as passed. */
function reportedNames(known, parsed) {
  const passedSet = new Set(parsed.passedNames ?? []);
  const failedSet = new Set(parsed.failedNames ?? []);
  const names = [...known];
  return { reported: names.filter((n) => passedSet.has(n) || failedSet.has(n)).length, passed: names.filter((n) => passedSet.has(n) && !failedSet.has(n)).length };
}

function cap(text, max = DETAIL_MAX) {
  return evidence(text, max);
}

function numeric(criterion) {
  return Number(criterion.slice(1));
}

/** `debug` is for the owner of the verifier. It is not listed with the other fields, so JSON and copies leave it out. */
function withDebug(result, debug) {
  Object.defineProperty(result, 'debug', { value: debug, enumerable: false, writable: false });
  return result;
}

/** A result with no criteria: the stage did not run its tests. Exported for the fetch of held-out bundles. */
export function emptyResult(status, summary, mode = 'none') {
  return withDebug({ heldout: { mode, total: 0, passed: 0, criteria: [] }, check: { id: 'heldout_tests', status, summary, durationMs: 0 }, files: [] }, { mode, events: [summary] });
}

function criteriaFrom(tests, fileResults) {
  const ids = unique(tests.flatMap((t) => t.criteria)).sort((a, b) => numeric(a) - numeric(b));
  return ids.map((criterion) => {
    const mine = tests.filter((t) => t.criteria.includes(criterion));
    const results = mine.map((t) => ({ test: t, result: fileResults.find((r) => r.file === t.file) }));
    const failed = results.filter((r) => r.result.status !== 'pass');
    if (failed.length === 0) {
      const checks = results.reduce((sum, r) => sum + r.result.total, 0);
      return { criterion, status: 'pass', detail: cap(`${checks} of ${checks} checks passed. Checked: ${mine.map((t) => t.title).join('; ')}.`) };
    }
    const reasons = failed.map(({ test, result }) => `${test.title}: ${result.reason}`);
    const feedback = feedbackFor(failed);
    return { criterion, status: 'fail', detail: cap(reasons.join(' ')), ...(feedback ? { feedback } : {}) };
  });
}

function fill(template, file, copyTo) {
  return template.replaceAll('{file}', file).replaceAll('{dir}', copyTo);
}

/**
 * Runs the task's held-out tests on a scratch copy of the checkout.
 *
 * @param {{ task: object, heldoutRoot: string, scratchDir: string,
 *           run: (command: string, options: { cwd: string, timeoutMs?: number, network?: boolean, env?: Record<string,string> }) => Promise<{ code: number|null, stdout: string, stderr: string, timedOut: boolean, durationMs: number }>,
 *           exec?: Function, workDir?: string, blackbox?: { pollMs?: number, relayWaitMs?: number } }} input
 * `run` is a runner from sandbox.mjs. A black-box suite reads the kind of sandbox from it and starts
 * the service the same way. `exec` replaces the program runner for the docker commands of a black-box
 * suite, and `workDir` is a folder of the verifier's own for its relay sockets; both are optional.
 * @returns {Promise<{
 *   heldout: { mode: 'black_box'|'in_process'|'none', total: number, passed: number, criteria: { criterion: string, status: 'pass'|'fail', detail: string }[] },
 *   check: { id: 'heldout_tests', status: 'pass'|'fail'|'neutral'|'skipped', summary: string, durationMs: number },
 *   files: { file: string, title: string, criteria: string[], status: 'pass'|'fail', total: number, passed: number, failedTitles: string[], timedOut: boolean, durationMs: number, reason: string }[],
 *   debug: object
 * }>}
 * `heldout` is the object the report carries. Criteria that no held-out file covers are left out of it.
 * `debug` is for the owner of the verifier only: it can hold what the service printed. It is a
 * hidden field, so turning the result into JSON, or copying it with `{ ...result }`, leaves it out.
 * The held-out tests never get the network, whatever the task file says.
 */
export async function runHeldout({ task, heldoutRoot, scratchDir, run, exec, workDir, blackbox = {} }) {
  const config = task?.heldout;
  if (!config || config.key === undefined || config.key === null || config.key === '') return emptyResult('skipped', 'This task has no held-out tests.');

  // A mistake in the task or in the verifier repository is ours, not the student's: neutral, never fail.
  if (!isValidKey(config.key)) return emptyResult('neutral', 'The task names a held-out key that is not valid, so the studio could not run its own tests. This is a fault in the task, not in the submission.');
  // This copy's own values, from the studio's task.json. Wrong ones are the studio's fault: neutral.
  const params = taskParams(task);
  if (params === undefined) return emptyResult('neutral', 'The values the task gives this copy are not valid, so the studio could not run its own tests. This is a fault in the task, not in the submission.');
  let suite;
  try {
    suite = loadHeldout(heldoutRoot, config.key);
  } catch (error) {
    if (!(error instanceof HeldoutError)) throw error;
    const what = error.code === 'missing' ? `No held-out tests are stored under the key "${config.key}"` : 'The held-out tests for this task are not set up correctly';
    const result = emptyResult('neutral', `${what}, so they were not run. This is a fault on the studio's side, not in the submission.`);
    result.debug.events.push(error.message);
    return result;
  }
  if (suite.mode === BLACKBOX_MODE) return runBlackbox({ suite, scratchDir, run, exec, workDir, options: { ...blackbox, params } });
  if (typeof config.command !== 'string' || !config.command.includes('{file}')) return emptyResult('neutral', 'The task has no usable command for the held-out tests, so they were not run. This is a fault in the task, not in the submission.', IN_PROCESS_MODE);

  const copyDir = join(scratchDir, suite.copyTo);
  if (existsSync(copyDir)) {
    const reason = `The submission already contains a folder named ${suite.copyTo}. That name is kept for the studio's own tests, so they were not run. Remove the folder and push again.`;
    const files = suite.tests.map((t) => ({ file: t.file, title: t.title, criteria: t.criteria, status: 'fail', total: t.expect ?? 1, passed: 0, failedTitles: [], timedOut: false, durationMs: 0, reason }));
    const criteria = unique(suite.tests.flatMap((t) => t.criteria)).sort((a, b) => numeric(a) - numeric(b)).map((criterion) => ({ criterion, status: 'fail', detail: cap(reason) }));
    return withDebug({
      heldout: { mode: IN_PROCESS_MODE, total: files.reduce((sum, f) => sum + f.total, 0), passed: 0, criteria },
      check: { id: 'heldout_tests', status: 'fail', summary: `The held-out tests were not run: the submission contains a folder named ${suite.copyTo}.`, durationMs: 0 },
      files,
    }, { mode: IN_PROCESS_MODE, events: ['the submission already holds the folder kept for the held-out tests'] });
  }

  const timeoutSeconds = Number.isFinite(config.timeoutSeconds) && config.timeoutSeconds > 0 ? config.timeoutSeconds : DEFAULT_TIMEOUT_SECONDS;
  const all = [...suite.tests.map((t) => t.file), ...suite.support];
  const originals = new Map(all.map((file) => [file, readFileSync(join(suite.dir, file))]));
  // The copy's values sit beside the tests, placed and checked like them (tests read ./params.json).
  if (params) originals.set(PARAMS_FILE, Buffer.from(JSON.stringify(params)));
  const hashes = new Map([...originals].map(([file, bytes]) => [file, sha256(bytes)]));
  const place = () => {
    for (const [file, bytes] of originals) {
      const target = join(copyDir, file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes);
    }
  };
  const intact = () => {
    for (const [file, hash] of hashes) {
      try {
        if (sha256(readFileSync(join(copyDir, file))) !== hash) return false;
      } catch {
        return false;
      }
    }
    return true;
  };

  const files = [];
  const outputs = [];
  try {
    for (const test of suite.tests) {
      // Fresh copies before every file: code under test that ran a moment ago must not be able to
      // rewrite the tests that run next.
      rmSync(copyDir, { recursive: true, force: true });
      place();
      const relativeFile = `${suite.copyTo}/${test.file}`;
      // Never the network, whatever the task file says: these commands execute the student's code.
      const result = await run(fill(config.command, relativeFile, suite.copyTo), { cwd: scratchDir, timeoutMs: timeoutSeconds * 1000, network: false });
      outputs.push({ file: test.file, code: result.code, timedOut: Boolean(result.timedOut), output: `${result.stdout ?? ''}${result.stderr ?? ''}`.slice(-2000) });
      // The standard output is read first. A summary on the error stream only counts when the standard
      // output has none (jest prints its summary there), so it can never replace the real one.
      const parsed = parseTestOutput(result.stdout) ?? parseTestOutput(result.stderr);
      const known = knownCheckNames(originals.get(test.file).toString('utf8'));
      const failedTitles = (parsed?.failedNames ?? []).filter((name) => known.has(name));
      const unnamed = (parsed?.failedNames ?? []).length - failedTitles.length;
      const untouched = intact();

      let status = 'pass';
      let reason = '';
      let total = test.expect ?? parsed?.total ?? 1;
      let passed = 0;
      if (!untouched) {
        status = 'fail';
        reason = 'the studio\'s test files were changed while the tests ran, so the result does not count.';
      } else if (result.timedOut) {
        status = 'fail';
        reason = `the tests did not finish within ${timeoutSeconds} ${timeoutSeconds === 1 ? 'second' : 'seconds'}.`;
      } else if (test.expect !== null && parsed === null) {
        status = 'fail';
        reason = `ran 0 of ${test.expect} checks: the tests stopped before reporting a result.`;
      } else if (test.expect !== null && parsed.total !== test.expect) {
        status = 'fail';
        // With node:test only checks the author named are counted: a file that ends early is itself
        // reported as one passing "test", and that is not a check.
        const named = parsed.runner === 'tap' ? reportedNames(known, parsed) : null;
        const ran = Math.min(named ? named.reported : parsed.total, test.expect);
        reason = `ran ${ran} of ${test.expect} checks: the tests stopped early or reported a different number of checks.`;
        passed = parsed.total < test.expect ? Math.min(named ? named.passed : 0, ran) : 0;
      } else if (parsed !== null && (parsed.failed > 0 || parsed.passed !== parsed.total)) {
        status = 'fail';
        total = test.expect ?? parsed.total;
        passed = Math.min(parsed.passed, total);
        const count = total - passed;
        const names = failedTitles.slice(0, 4).join('; ');
        const more = Math.max(0, failedTitles.length - 4) + Math.max(0, unnamed);
        reason = names ? `${count} of ${total} checks did not pass: ${names}${more > 0 ? `; and ${more} more` : ''}.` : `${count} of ${total} checks did not pass.`;
      } else if (parsed?.runner === 'tap' && missingNames(known, parsed).length > 0) {
        // The totals look right, but checks the author wrote never reported. A file that ends early
        // still counts as one passing "test" for the runner, so the totals alone are not proof.
        const missing = missingNames(known, parsed).length;
        status = 'fail';
        passed = Math.max(0, total - missing);
        reason = `ran ${Math.max(0, total - missing)} of ${total} checks: the tests stopped early or reported a different set of checks.`;
      } else if (result.code !== 0) {
        status = 'fail';
        passed = 0;
        reason = parsed === null ? 'the tests ended with an error before reporting a result.' : 'the tests reported success but ended with an error, so the result does not count.';
      } else {
        passed = total;
      }
      const observedN = test.feedback?.observed && status === 'fail' ? observedNumber(result.stdout) : null;
      files.push({ file: test.file, title: test.title, criteria: test.criteria, status, total, passed, failedTitles, timedOut: result.timedOut, durationMs: result.durationMs, reason, ...(observedN !== null ? { observedN } : {}) });
    }
  } finally {
    rmSync(copyDir, { recursive: true, force: true });
  }

  const criteria = criteriaFrom(suite.tests, files);
  const total = files.reduce((sum, f) => sum + f.total, 0);
  const passed = files.reduce((sum, f) => sum + f.passed, 0);
  const failedCriteria = criteria.filter((c) => c.status === 'fail').map((c) => c.criterion);
  const durationMs = files.reduce((sum, f) => sum + f.durationMs, 0);
  const summary = failedCriteria.length === 0
    ? `${passed} of ${total} held-out checks passed. Every criterion they cover is met: ${criteria.map((c) => c.criterion).join(', ')}.`
    : `${passed} of ${total} held-out checks passed. Not met: ${failedCriteria.join(', ')}.`;
  return withDebug({ heldout: { mode: IN_PROCESS_MODE, total, passed, criteria }, check: { id: 'heldout_tests', status: failedCriteria.length === 0 ? 'pass' : 'fail', summary, durationMs }, files }, { mode: IN_PROCESS_MODE, sandbox: run?.sandbox ?? 'none', outputs, events: [] });
}

/** Line (1-based) of a criterion in PROBLEM.md, written there as `- **C1** text`. 1 when not found. */
export function criterionLine(problemText, criterion) {
  if (typeof problemText !== 'string') return 1;
  const lines = problemText.split(/\r?\n/);
  const re = new RegExp(`^\\s*(?:[-*+]|\\d+[.)])?\\s*\\**${criterion}\\**(?![0-9])`);
  const at = lines.findIndex((line) => re.test(line));
  return at === -1 ? 1 : at + 1;
}

/**
 * One finding per criterion the held-out tests found unmet, in the report's finding shape.
 * Accepts the result of runHeldout or the report's `heldout` object.
 *
 * @param {{ heldout?: { criteria: object[] }, criteria?: object[] } | null | undefined} result
 * @param {{ criteria?: { id: string, text: string }[] }} task
 * @param {{ problemText?: string|null, problemFile?: string }} [options]
 */
export function heldoutFindings(result, task = {}, { problemText = null, problemFile = 'PROBLEM.md' } = {}) {
  const criteria = result?.heldout?.criteria ?? result?.criteria ?? [];
  const findings = [];
  for (const item of criteria) {
    if (item?.status !== 'fail' || typeof item.criterion !== 'string') continue;
    const text = (task?.criteria ?? []).find((c) => c?.id === item.criterion)?.text;
    const line = criterionLine(problemText, item.criterion);
    const detail = String(item.detail ?? '').trim();
    // The headline is the author's title of the first failing test file; a hand-made result may only have the detail.
    const failedFile = (result?.files ?? []).find((f) => f.status === 'fail' && (f.criteria ?? []).includes(item.criterion));
    const headline = failedFile?.title ?? (detail.includes(':') ? detail.slice(0, detail.indexOf(':')) : '');
    findings.push({
      rule: HELDOUT_RULE_ID,
      category: 'tests',
      severity: 'major',
      blocking: true,
      title: evidence(headline ? `Criterion ${item.criterion} is not met: ${headline}` : `Criterion ${item.criterion} is not met`, 110),
      file: problemFile,
      line,
      endLine: line,
      evidence: evidence(text ? `${item.criterion} ${text}` : `Criterion ${item.criterion}`),
      why: detail ? `The studio's own tests for this criterion did not pass. What they found: ${detail}` : HELDOUT_WHY,
      fix: HELDOUT_FIX,
    });
  }
  return findings;
}

const TAMPER_PATTERNS = [
  { re: /\b(?:NODE_TEST_CONTEXT|NODE_TEST_WORKER_ID|JEST_WORKER_ID|VITEST_WORKER_ID|VITEST_POOL_ID|PYTEST_CURRENT_TEST)\b/, what: 'checks whether a test runner started it', langs: ['js', 'python'] },
  { re: /\b(?:assert|expect)\s*(?:\.\s*\w+\s*)+=(?![=>])/, what: 'replaces a function of the assertion library', langs: ['js'] },
  { re: /Object\s*\.\s*(?:defineProperty|defineProperties|assign|setPrototypeOf)\s*\(\s*(?:assert|expect)\b/, what: 'replaces a function of the assertion library', langs: ['js'] },
  { re: /process\s*\.\s*(?:stdout|stderr)\s*\.\s*write\s*=(?![=>])/, what: 'replaces the function that writes the test output', langs: ['js'] },
  { re: /process\s*\.\s*(?:exit|reallyExit|emit|exitCode)\s*=(?![=>])\s*(?:\(|function|async|0\b)/, what: 'changes how the process ends', langs: ['js'] },
  { re: /\bAsyncResource\s*\.\s*prototype\b|\brunInAsyncScope\s*=(?![=>])/, what: 'changes the inner parts of the test runner', langs: ['js'] },
  { re: /(?:from\s+|require\s*\(\s*|import\s*\(\s*)['"](?:node:)?test['"]/, what: 'loads the test runner from application code', langs: ['js'] },
  { re: /\.outcome\s*=\s*['"]passed['"]/, what: 'rewrites a test result to passed', langs: ['python'], tests: true },
  { re: /\bos\s*\.\s*_exit\s*\(/, what: 'ends the process without letting the tests report', langs: ['python'] },
];

// A file with one of these names takes the place of a part of the test runner when the tests start.
const SHADOW_FILES = [
  { re: /(^|\/)(?:pytest|_pytest|pluggy|unittest)(?:\.py|\/__init__\.py)$/, what: 'has the name of a module of the test runner, so Python would load it in place of the real one' },
  { re: /(^|\/)(?:sitecustomize|usercustomize)\.py$/, what: 'is loaded by Python before anything else, including the tests' },
];

/**
 * Places where a submission's own code reaches for the test run instead of being tested by it.
 *
 * The held-out tests load the student's code into the test process. Code that shares a process with
 * its tests can change what the tests see. This scan cannot prove that nothing of the kind happens;
 * it finds the direct, readable ways of doing it, so that they are on the record.
 *
 * @param {import('./project.mjs').Project} project
 * @param {{ copyTo?: string }} [options]
 * @returns {{ file: string, line: number, evidence: string, what: string }[]}
 */
export function tamperSignals(project, { copyTo = DEFAULT_COPY_TO } = {}) {
  const hits = [];
  const folder = new RegExp(copyTo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  for (const file of project.files()) {
    const shadow = SHADOW_FILES.find((entry) => entry.re.test(file.path));
    if (shadow) hits.push({ file: file.path, line: 1, evidence: file.path, what: shadow.what });
    if (file.isPackageFile || file.isGenerated) continue;
    if (!['js', 'python', 'shell', 'json', 'yaml'].includes(file.lang)) continue;
    const code = file.lang === 'js' || file.lang === 'python' || file.lang === 'shell' ? stripComments(file.text, file.lang === 'js' ? 'js' : 'python').split('\n') : file.lines;
    code.forEach((line, index) => {
      if (folder.test(line)) {
        hits.push({ file: file.path, line: index + 1, evidence: file.line(index + 1), what: `names the folder ${copyTo}, which is kept for the studio's own tests` });
        return;
      }
      for (const pattern of TAMPER_PATTERNS) {
        if (!pattern.langs.includes(file.lang)) continue;
        if (file.isTest && !pattern.tests) continue;
        if (pattern.re.test(line)) {
          hits.push({ file: file.path, line: index + 1, evidence: file.line(index + 1), what: pattern.what });
          break;
        }
      }
    });
    // process.exit(...) as a top-level statement of a module that is not a command-line file
    if (file.lang === 'js' && !file.isTest && !file.isCli && file.ast) {
      for (const statement of file.ast.statements) {
        const text = statement.getText(file.ast);
        if (/^process\s*\.\s*exit\s*\(/.test(text)) {
          const line = file.ast.getLineAndCharacterOfPosition(statement.getStart(file.ast)).line + 1;
          if (!hits.some((h) => h.file === file.path && h.line === line)) hits.push({ file: file.path, line, evidence: file.line(line), what: 'ends the process as soon as the file is loaded' });
        }
      }
    }
  }
  return hits.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
}
