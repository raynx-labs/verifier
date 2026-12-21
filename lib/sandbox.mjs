// Where the student's code runs. Everything the verifier executes on a submission (the task's
// install, build and test commands, and the held-out tests) goes through the runner made here.
//
// Why a container in CI: the verify job belongs to a workflow that may ask GitHub for an identity
// token. Code running as the runner's own user can read that request token from the environment,
// or from /proc of a parent process, mint a genuine token and post a forged report. Inside a
// container with its own process namespace, no network and no token in its environment it cannot.
// The workflow must therefore use sandbox 'docker'. Sandbox 'none' is for a maintainer's machine
// and for the tests: it only cleans the environment, it does not contain anything.
//
// The network is off for every command. A caller that needs it for one step (downloading
// dependencies) must say so twice: `network: true` and `allowNetwork: true`. `isFetchOnlyInstall`
// tells the caller which install commands download without running the project's own code.
//
// What a container may see is closed: variables only from CONTAINER_ENV_ALLOWED or declared by the
// caller, never a variable of the runner (RUNNER_ENV), and no mount of a Docker socket, the held-out
// folder or the runner's temporary folder (mountRefusal). The held-out tests are fetched into that
// temporary folder before anything of the student's runs; no container must reach them there.
//
// A service that has to stay up while it is tested from outside is started with `startDetached`
// and stopped with `stopDetached`: a plain child process in sandbox 'none', a container in 'docker'.
//
// Docker is never started by the tests. The command line is built here and checked with a fake
// `exec`; the flags are listed in docs/authoring-heldout.md so they can be confirmed on a first run.

import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { CACHE_FOLDER } from './runtimes.mjs';

/** Captured output is capped. The end is kept: errors and test summaries are at the bottom. */
export const OUTPUT_CAP_BYTES = 4 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_LIMITS = Object.freeze({ pids: 512, memory: '2g', cpus: '2' });
/**
 * Top-level folders of a checkout that never reach the scratch copy. `.rx-cache` is where the run
 * keeps build caches and the binaries the held-out checks build (runtimes.mjs): a pushed copy of it
 * could hold a binary built from other code, so it is never taken from the repository.
 */
export const NEVER_COPIED = Object.freeze(['.git', 'qc', 'hooks', '.github', '.studio', CACHE_FOLDER]);
/** The part of that list that holds the student's copies of checking files, reported back to the caller. */
export const REMOVED_FROM_SCRATCH = Object.freeze(['qc', 'hooks', '.github', '.studio']);

class Tail {
  constructor(cap) {
    this.cap = cap;
    this.chunks = [];
    this.size = 0;
    this.dropped = false;
  }

  push(chunk) {
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size > this.cap && this.chunks.length > 1) {
      this.size -= this.chunks.shift().length;
      this.dropped = true;
    }
    if (this.size > this.cap) {
      const only = this.chunks[0];
      this.chunks[0] = only.subarray(only.length - this.cap);
      this.size = this.cap;
      this.dropped = true;
    }
  }

  text() {
    const body = Buffer.concat(this.chunks).toString('utf8');
    return this.dropped ? `[earlier output cut]\n${body}` : body;
  }
}

/**
 * Runs one program and captures what it prints. Nothing is inherited: no terminal, no input.
 * On a timeout the whole process group is killed, so a child that started helpers does not outlive it.
 *
 * @param {string} file
 * @param {string[]} args
 * @param {{ cwd?: string, env?: Record<string,string>, timeoutMs?: number, outputCap?: number }} [options]
 * @returns {Promise<{ code: number|null, stdout: string, stderr: string, timedOut: boolean, durationMs: number, error?: string }>}
 */
export function defaultExec(file, args, { cwd, env = {}, timeoutMs = DEFAULT_TIMEOUT_MS, outputCap = OUTPUT_CAP_BYTES } = {}) {
  return new Promise((done) => {
    const started = Date.now();
    const out = new Tail(outputCap);
    const err = new Tail(outputCap);
    let timedOut = false;
    let settled = false;
    let child;
    const finish = (code, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      done({ code, stdout: out.text(), stderr: err.text(), timedOut, durationMs: Date.now() - started, ...(error ? { error } : {}) });
    };
    let grace;
    const killGroup = () => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
      // A helper that moved to its own session can keep the pipes open. Do not wait for it.
      grace = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(null);
      }, 2000);
    }, timeoutMs);
    try {
      child = spawn(file, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true, windowsHide: true });
    } catch (error) {
      finish(null, String(error?.message ?? error));
      return;
    }
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.on('error', (error) => finish(null, String(error?.message ?? error)));
    child.on('close', (code) => finish(timedOut ? null : code));
  });
}

/** The only variables a child sees in sandbox 'none', before the caller's own `env` is added. */
export function minimalEnv(home, parent = process.env) {
  return {
    PATH: parent.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: home,
    LANG: 'C.UTF-8',
    TZ: 'UTC',
    CI: 'true',
    NODE_ENV: 'test',
  };
}

/** What the docker client itself needs. None of it is handed to the container. */
function dockerClientEnv(parent = process.env) {
  const env = { PATH: parent.PATH ?? '/usr/local/bin:/usr/bin:/bin' };
  for (const key of ['HOME', 'DOCKER_HOST', 'DOCKER_CONFIG', 'DOCKER_CONTEXT', 'XDG_RUNTIME_DIR']) if (parent[key]) env[key] = parent[key];
  return env;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function checkEnv(env) {
  for (const [key, value] of Object.entries(env)) {
    if (!ENV_NAME.test(key)) throw new Error(`Not a valid environment variable name: ${key}`);
    if (typeof value !== 'string') throw new Error(`Environment variable ${key} must be a string.`);
  }
}

// ---------------------------------------------------------------------------------------------
// What a container may see of the host

/**
 * The only variables a container gets without being named by the caller: what a build and a test
 * run need. A name outside this list reaches a container only when the caller declares it in
 * `allowEnv` (the variables a held-out manifest gives the service, for example).
 */
export const CONTAINER_ENV_ALLOWED = Object.freeze([
  'CI', 'HOME', 'LANG', 'NODE_ENV', 'PORT', 'TZ',
  'XDG_CACHE_HOME', 'npm_config_cache', 'PIP_CACHE_DIR', 'PIP_DISABLE_PIP_VERSION_CHECK', 'PYTHONDONTWRITEBYTECODE', 'PYTHONUNBUFFERED',
]);

/**
 * Variables of the runner itself. They never reach a container, also not when a caller declares
 * them: the identity token request, the runtime token, GITHUB_TOKEN, the docker client settings.
 */
export const RUNNER_ENV = /^(?:ACTIONS_|GITHUB_|RUNNER_|INPUT_|STATE_|DOCKER_)|^(?:GH_TOKEN|GITHUB_TOKEN|CI_JOB_JWT)$/i;

/** Why a variable must not be given to a container, or null when it may. */
export function containerEnvRefusal(name, allowEnv = []) {
  if (!ENV_NAME.test(String(name))) return `Not a valid environment variable name: ${name}`;
  if (RUNNER_ENV.test(name)) return `The variable ${name} belongs to the runner. It is never given to a container.`;
  if (!CONTAINER_ENV_ALLOWED.includes(name) && !allowEnv.includes(name)) return `The variable ${name} is not on the list of variables a container may get.`;
  return null;
}

function checkContainerEnv(names, allowEnv) {
  for (const name of names) {
    const refusal = containerEnvRefusal(name, allowEnv);
    if (refusal) throw new Error(refusal);
  }
}

/** Docker sockets. Mounting one into a container gives it the whole machine. */
export const DOCKER_SOCKETS = Object.freeze(['/var/run/docker.sock', '/run/docker.sock']);

/**
 * Why a host folder must not be mounted into a container, or null when it may.
 * Refused: a Docker socket, and any folder that is one of `guard` or holds one of them (the held-out
 * folder, the runner's temporary folder, and with them the root of the machine). A folder inside a
 * guarded folder is not refused here: the scratch copy may sit in the runner's temporary folder.
 * @param {string} host
 * @param {string[]} guard absolute paths
 */
export function mountRefusal(host, guard = []) {
  if (typeof host !== 'string' || !isAbsolute(host)) return 'A mount needs an absolute path.';
  const path = resolve(host);
  if (DOCKER_SOCKETS.includes(path) || /(^|\/)docker\.sock$/.test(path)) return 'A Docker socket is never mounted into a container.';
  if (path === '/') return 'The root of the machine is never mounted into a container.';
  for (const guarded of guard) {
    if (typeof guarded !== 'string' || guarded === '' || !isAbsolute(guarded)) continue;
    if (insideTree(path, resolve(guarded))) return `The folder ${path} holds a folder that no container may see.`;
  }
  return null;
}

/** The guarded folders of a runner: the ones the caller names and the runner's temporary folder. */
function guardedFolders(guard, parentEnv) {
  const list = (guard ?? []).filter((path) => typeof path === 'string' && isAbsolute(path));
  if (typeof parentEnv?.RUNNER_TEMP === 'string' && isAbsolute(parentEnv.RUNNER_TEMP)) list.push(parentEnv.RUNNER_TEMP);
  return list;
}

/**
 * The `docker run` arguments for one command. Exported so the tests, and a person, can read them.
 * @param {{ name: string, image: string, cwd: string, command: string, network: boolean, env: Record<string,string>, uid: number, gid: number, limits: { pids: number, memory: string, cpus: string },
 *           allowEnv?: string[], guard?: string[] }} input
 * Every variable must be on CONTAINER_ENV_ALLOWED or in `allowEnv`, and none may be a runner variable.
 * The scratch folder must not be, or hold, a folder in `guard`.
 */
export function dockerArgs({ name, image, cwd, command, network, env, uid, gid, limits, allowEnv = [], guard = [] }) {
  const containerEnv = { HOME: '/tmp/home', LANG: 'C.UTF-8', TZ: 'UTC', CI: 'true', NODE_ENV: 'test', ...env };
  checkContainerEnv(Object.keys(containerEnv), allowEnv);
  const refusal = mountRefusal(cwd, guard);
  if (refusal) throw new Error(refusal);
  const args = [
    'run',
    '--rm', // remove the container when the command ends
    '--init', // a small init as process 1, so signals arrive and leftover children are reaped
    '--name', name, // lets a timeout stop the container by name
    '--network', network ? 'bridge' : 'none', // no network unless the step is an install
    '--user', `${uid}:${gid}`, // never root; the same ids as the scratch folder's owner
    '--cap-drop', 'ALL', // no Linux capabilities
    '--security-opt', 'no-new-privileges', // setuid programs cannot raise privileges
    '--pids-limit', String(limits.pids), // a fork bomb stops here
    '--memory', limits.memory,
    '--memory-swap', limits.memory, // same value as --memory: no swap on top
    '--cpus', limits.cpus,
    '--volume', `${cwd}:/work`, // the scratch copy only; nothing else of the host is visible
    '--workdir', '/work',
  ];
  for (const key of Object.keys(containerEnv).sort()) args.push('--env', `${key}=${containerEnv[key]}`);
  args.push(image, 'sh', '-c', command);
  return args;
}

/** Pauses between tries to download the container image: three tries in all. */
export const IMAGE_PULL_PAUSES_MS = Object.freeze([10_000, 30_000]);
const IMAGE_PULL_TIMEOUT_MS = 600_000;

/** The last line of a program's output that says something, cleaned for a one-line summary. */
function lastLine(text) {
  const lines = String(text ?? '').split('\n').map((l) => l.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()).filter(Boolean);
  return (lines[lines.length - 1] ?? '').slice(0, 160);
}

/**
 * Makes sure the container image is on this machine before anything runs in it: it is looked up,
 * and downloaded when missing, with three tries. Resolves `{ ok: true }`, or `{ ok: false, reason }`
 * when the image cannot be had. Then no command of the submission can run, and that is a fault of
 * the run: the caller reports the check as not run (`infra`), never as a failure of the work.
 */
export async function ensureImage({ image, exec = defaultExec, env = {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pauses = IMAGE_PULL_PAUSES_MS }) {
  const inspect = await exec('docker', ['image', 'inspect', '--format', '{{.Id}}', image], { env, timeoutMs: 60_000 });
  if (inspect.code === 0) return { ok: true };
  let reason = lastLine(inspect.stderr) || inspect.error || 'docker did not answer';
  for (let attempt = 0; attempt <= pauses.length; attempt++) {
    if (attempt > 0) await sleep(pauses[attempt - 1]);
    const pull = await exec('docker', ['pull', '--quiet', image], { env, timeoutMs: IMAGE_PULL_TIMEOUT_MS });
    if (pull.code === 0) return { ok: true };
    reason = pull.timedOut ? 'the download did not finish in time' : lastLine(pull.stderr) || pull.error || `docker pull ended with exit code ${pull.code ?? 'none'}`;
  }
  return { ok: false, reason };
}

/**
 * Makes the function that runs a shell command on the scratch copy.
 *
 * @param {{ sandbox?: 'none'|'docker', image?: string, exec?: typeof defaultExec, uid?: number, gid?: number,
 *           limits?: Partial<typeof DEFAULT_LIMITS>, home?: string, parentEnv?: Record<string,string|undefined>, guard?: string[] }} [options]
 * `exec` is replaceable so the tests can check the command line without starting anything.
 * `guard` names folders no container may see, such as the held-out folder. The runner's temporary
 * folder (RUNNER_TEMP in `parentEnv`) is always added. See mountRefusal.
 * In sandbox 'docker' a command's `env` may only hold names on CONTAINER_ENV_ALLOWED or in its `allowEnv`.
 * @returns {(command: string, options?: { cwd: string, timeoutMs?: number, network?: boolean, allowNetwork?: boolean, env?: Record<string,string>, allowEnv?: string[] }) =>
 *           Promise<{ code: number|null, stdout: string, stderr: string, timedOut: boolean, durationMs: number, command: string, error?: string, infra?: string }>}
 * `infra` is set when the command could not be started for a reason outside the submission (the image could not be had).
 * With `prepareImage` the image is looked up, and downloaded when missing, before the first command (ensureImage).
 */
export function createRunner({ sandbox = 'none', image = '', exec = defaultExec, uid, gid, limits = {}, home, parentEnv = process.env, guard = [], sleep, prepareImage = false, runtime = null } = {}) {
  if (sandbox !== 'none' && sandbox !== 'docker') throw new Error(`Unknown sandbox "${sandbox}". Use "none" or "docker".`);
  if (sandbox === 'docker' && (typeof image !== 'string' || !/^[\w][\w.\-/:@]*$/.test(image))) throw new Error('Sandbox "docker" needs an image name, for example node:20-bookworm-slim.');
  // The variables of the task's runtime (runtimes.mjs): the same for every command and for the service.
  // In a container they also say where the build cache is, inside the scratch copy.
  const runtimeEnv = Object.freeze({ ...(runtime?.env ?? {}), ...(sandbox === 'docker' ? runtime?.containerEnv ?? {} : {}) });
  checkEnv(runtimeEnv);
  const merged = { ...DEFAULT_LIMITS, ...limits };
  const userId = uid ?? (typeof process.getuid === 'function' ? process.getuid() : 1000);
  const groupId = gid ?? (typeof process.getgid === 'function' ? process.getgid() : 1000);
  let scratchHome = home ?? null;
  let counter = 0;
  let imageReady = null;
  const guarded = Object.freeze(guardedFolders(guard, parentEnv));
  const prepare = () => (sandbox !== 'docker' || !prepareImage ? Promise.resolve({ ok: true })
    : (imageReady ??= ensureImage({ image, exec, env: dockerClientEnv(parentEnv), ...(sleep ? { sleep } : {}) })));

  const run = async (command, { cwd, timeoutMs = DEFAULT_TIMEOUT_MS, network = false, allowNetwork = false, env = {}, allowEnv = [] } = {}) => {
    if (typeof command !== 'string' || command.trim() === '') throw new Error('The runner needs a command.');
    if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw new Error('The runner needs an absolute working folder.');
    if (network !== false && network !== true) throw new Error('The runner needs network to be true or false.');
    // The network stays off unless the caller says so twice. One flag copied from a task file is not enough.
    if (network && allowNetwork !== true) throw new Error('The runner refuses network: true without allowNetwork: true. Only a step that downloads dependencies may have the network.');
    checkEnv(env);
    let result;
    if (sandbox === 'docker') {
      // The image is fetched once per run. Without it nothing can run, and the run says why (`infra`).
      const ready = await prepare();
      if (!ready.ok) return { code: null, stdout: '', stderr: '', timedOut: false, durationMs: 0, command, infra: `The container image ${image} could not be downloaded (${ready.reason}).` };
      counter += 1;
      const name = `rx-verify-${process.pid}-${counter}`;
      const args = dockerArgs({ name, image, cwd, command, network, env: { ...runtimeEnv, ...env }, uid: userId, gid: groupId, limits: merged, allowEnv: [...allowEnv, ...Object.keys(runtimeEnv)], guard: guarded });
      result = await exec('docker', args, { cwd, env: dockerClientEnv(parentEnv), timeoutMs });
      // Killing the docker client does not stop the container. Stop it by name.
      if (result.timedOut) await exec('docker', ['kill', name], { cwd, env: dockerClientEnv(parentEnv), timeoutMs: 30_000 }).catch(() => null);
    } else {
      scratchHome ??= mkdtempSync(join(tmpdir(), 'rx-home-'));
      result = await exec('sh', ['-c', command], { cwd, env: { ...minimalEnv(scratchHome, parentEnv), ...runtimeEnv, ...env }, timeoutMs });
    }
    return { code: result.code, stdout: result.stdout ?? '', stderr: result.stderr ?? '', timedOut: Boolean(result.timedOut), durationMs: result.durationMs ?? 0, command, ...(result.error ? { error: result.error } : {}) };
  };
  run.sandbox = sandbox;
  run.image = sandbox === 'docker' ? image : '';
  /** Fetches the image once (sandbox 'docker'). Resolves `{ ok }`, with `reason` when it cannot be had. */
  run.prepare = prepare;
  /** True when the student's code cannot see the host: only then may the workflow trust the result. */
  run.contained = sandbox === 'docker';
  /** What startDetached needs to start a long-running service the same way this runner runs a command. */
  run.settings = Object.freeze({
    sandbox,
    image: run.image,
    exec,
    uid: userId,
    gid: groupId,
    limits: Object.freeze({ ...merged }),
    parentEnv,
    guard: guarded,
    home: () => (scratchHome ??= mkdtempSync(join(tmpdir(), 'rx-home-'))),
    runtimeEnv,
  });
  return run;
}

function insideTree(root, target) {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Copies a checkout to a scratch folder for running commands on it.
 *
 * Left out: `.git`, and the student's `qc/`, `hooks/`, `.github/` and `.studio/`. Whatever a command
 * says, nothing under the student's copies of the checking files can run, because they are not there.
 * A symbolic link is copied as a link only when it is relative and stays inside the tree; links that
 * point outside (to /etc, to the home folder, to the verifier's own files) are dropped. Links are never followed.
 *
 * @returns {{ removed: string[], skippedLinks: string[], files: number }}
 *   `removed` lists the top-level entries of that kind that existed and were left out.
 */
export function scratchCopy(repoDir, destDir) {
  const root = resolve(repoDir);
  const dest = resolve(destDir);
  if (insideTree(root, dest)) throw new Error('The scratch folder must be outside the checkout.');
  mkdirSync(dest, { recursive: true });
  if (readdirSync(dest).length > 0) throw new Error('The scratch folder must be empty.');
  const removed = [];
  const skippedLinks = [];
  let files = 0;
  const walk = (from, to, depth) => {
    for (const name of readdirSync(from).sort()) {
      const source = join(from, name);
      if (depth === 0 && NEVER_COPIED.includes(name)) {
        if (REMOVED_FROM_SCRATCH.includes(name)) removed.push(name);
        continue;
      }
      const stat = lstatSync(source);
      const target = join(to, name);
      if (stat.isSymbolicLink()) {
        const link = readlinkSync(source);
        const pointsTo = resolve(dirname(source), link);
        if (isAbsolute(link) || !insideTree(root, pointsTo)) {
          skippedLinks.push(relative(root, source).split(sep).join('/'));
          continue;
        }
        symlinkSync(link, target);
      } else if (stat.isDirectory()) {
        mkdirSync(target);
        walk(source, target, depth + 1);
      } else if (stat.isFile()) {
        copyFileSync(source, target);
        files += 1;
      }
      // sockets, devices and pipes are not copied
    }
  };
  walk(root, dest, 0);
  return { removed, skippedLinks, files };
}

const CHECKING_PATH = /(?:^|[\s"'`=;|&(<>])(?:\.\/)?(qc|hooks|\.github|\.studio)(?:\/|\s|$|["'`;|&)])/;

/**
 * Says why a task command must not be run, or returns null when it may.
 * The task's commands come from task.json. Should that file ever be the student's edited copy,
 * a command must still not be able to start the student's checking scripts or ask for root.
 * @returns {string|null}
 */
export function refuseCommand(command) {
  if (typeof command !== 'string' || command.trim() === '') return 'The command is empty.';
  const folder = CHECKING_PATH.exec(command);
  if (folder) return `The command refers to ${folder[1]}/, which holds checking files. The verifier never runs anything from there.`;
  if (/(?:^|[\s;|&(])sudo(?:\s|$)/.test(command)) return 'The command uses sudo. The verifier never runs a command as root.';
  if (/ACTIONS_ID_TOKEN_REQUEST|ACTIONS_RUNTIME_TOKEN/.test(command)) return 'The command refers to the workflow identity token. The verifier never hands that to a task command.';
  return null;
}

/** True when a path exists inside a scratch copy. Small helper for callers that pre-check a command's files. */
export function scratchHas(scratchDir, path) {
  const full = resolve(scratchDir, path);
  return insideTree(resolve(scratchDir), full) && existsSync(full);
}

// ---------------------------------------------------------------------------------------------
// Install commands that only download

const SHELL_SPECIAL = /[;&|<>$`\\"'(){}\[\]*?~#!\n\r\t]/;
const PLAIN_FILE = /^(?!-)(?!.*\.\.)(?!\/)[A-Za-z0-9_][A-Za-z0-9_.\/-]*$/;
const PACKAGE_SPEC = /^[A-Za-z0-9][A-Za-z0-9._-]*(\[[A-Za-z0-9,._-]+\])?((===?|>=|<=|~=|!=)[A-Za-z0-9][A-Za-z0-9.*+!_-]*)?$/;

const NPM_OPTIONAL = new Set(['--no-audit', '--no-fund', '--no-progress', '--prefer-offline', '--omit=dev', '--omit=optional', '--include=dev']);
const PNPM_OPTIONAL = new Set(['--prefer-offline', '--prod', '--dev', '--no-optional', '--reporter=append-only', '--reporter=silent']);
const YARN_OPTIONAL = new Set(['--check-cache', '--inline-builds']);
const PIP_FLAGS = new Set(['--no-deps', '--require-hashes', '--no-cache-dir', '--disable-pip-version-check', '--no-input', '--quiet', '-q', '--no-python-version-warning']);
const PIP_WITH_VALUE = new Set(['-r', '--requirement', '-d', '--dest', '-t', '--target', '--python-version', '--platform', '--implementation', '--abi']);

function allOf(rest, required, optional) {
  const seen = new Set();
  for (const word of rest) {
    if (seen.has(word)) return false;
    if (!required.includes(word) && !optional.has(word)) return false;
    seen.add(word);
  }
  return required.every((word) => seen.has(word));
}

function pipFetchOnly(sub, rest) {
  let onlyBinary = false;
  let requirementFiles = 0;
  let specs = 0;
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i];
    if (word === '--only-binary=:all:') onlyBinary = true;
    else if (word === '--only-binary' && rest[i + 1] === ':all:') {
      onlyBinary = true;
      i += 1;
    } else if (PIP_FLAGS.has(word)) continue;
    else if (PIP_WITH_VALUE.has(word)) {
      const value = rest[i + 1];
      if (value === undefined) return false;
      if (['-r', '--requirement', '-d', '--dest', '-t', '--target'].includes(word) ? !PLAIN_FILE.test(value) : !/^[A-Za-z0-9._-]+$/.test(value)) return false;
      if (word === '-r' || word === '--requirement') requirementFiles += 1;
      i += 1;
    } else if (/^(?:-r|--requirement=)/.test(word)) {
      const value = word.replace(/^(?:-r|--requirement=)/, '');
      if (!PLAIN_FILE.test(value)) return false;
      requirementFiles += 1;
    } else if (word.startsWith('-')) return false;
    else if (sub === 'download' && PACKAGE_SPEC.test(word) && !word.includes('/')) specs += 1;
    else return false; // a path, a URL, or a name given to `pip install`: a local folder would be built, and that runs its code
  }
  // Wheels only: a source package is built on the spot, and building runs the package's own code.
  return onlyBinary && requirementFiles + specs > 0;
}

/**
 * True only for an install command that downloads dependencies and runs none of the project's code.
 * Only such a command may be given the network. The list is closed: anything not on it is false,
 * including the same commands with one more flag, two commands in a row, and anything a shell would expand.
 *
 *   npm ci --ignore-scripts                       (also with --no-audit, --no-fund, --no-progress, --prefer-offline, --omit=dev)
 *   pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile
 *   yarn install --immutable --mode=skip-build
 *   pip install --only-binary=:all: -r requirements.txt   (with or without --no-deps; also pip3, python -m pip)
 *   pip download --only-binary=:all: -r requirements.txt  (or plain package names with versions)
 *
 * The command line is not the whole story: see installBlockers for files in the project that
 * change what these commands do.
 */
export function isFetchOnlyInstall(command) {
  if (typeof command !== 'string' || command.length > 400 || SHELL_SPECIAL.test(command)) return false;
  let words = command.trim().split(/ +/);
  if (words.length < 2 || words[0] === '') return false;
  if (/^python3?$/.test(words[0]) && words[1] === '-m' && words[2] === 'pip') words = ['pip', ...words.slice(3)];
  const [tool, sub, ...rest] = words;
  if (tool === 'npm') return sub === 'ci' && allOf(rest, ['--ignore-scripts'], NPM_OPTIONAL);
  // pnpm loads .pnpmfile.cjs from the project on every install unless it is told not to.
  if (tool === 'pnpm') return (sub === 'install' || sub === 'i') && allOf(rest, ['--frozen-lockfile', '--ignore-scripts', '--ignore-pnpmfile'], PNPM_OPTIONAL);
  if (tool === 'yarn') return sub === 'install' && allOf(rest, ['--immutable', '--mode=skip-build'], YARN_OPTIONAL);
  if (tool === 'pip' || tool === 'pip3') return (sub === 'install' || sub === 'download') && pipFetchOnly(sub, rest);
  return false;
}

function readSmall(path) {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 1024 * 1024) return null;
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Files in the project that make an install run the project's own code even when the command is on
 * the fetch-only list. Give the network to an install only when this list is empty.
 *
 * Found by reading, not by running: a setting this function does not know is not reported.
 * @returns {string[]} one plain sentence per problem; empty when nothing was found
 */
export function installBlockers(scratchDir, command) {
  const blockers = [];
  if (!isFetchOnlyInstall(command)) return ['The install command is not one of the commands that only download dependencies.'];
  const words = command.trim().split(/ +/);
  const tool = /^python3?$/.test(words[0]) ? 'pip' : words[0].replace(/3$/, '');
  if (tool === 'npm') {
    const npmrc = readSmall(join(scratchDir, '.npmrc'));
    // "git" names the program npm starts for a dependency taken from a repository, and the others choose a program to run too.
    const setting = npmrc === null ? null : /^\s*(git|script-shell|node-gyp|shell|globalconfig|userconfig|onload-script)\s*=/im.exec(npmrc);
    if (setting) blockers.push(`.npmrc sets "${setting[1].toLowerCase()}", which makes npm start a program the project chooses.`);
    if (existsSync(join(scratchDir, '.npmrc')) && npmrc === null) blockers.push('.npmrc is not a plain small file, so it cannot be checked.');
  }
  if (tool === 'pnpm') {
    const npmrc = readSmall(join(scratchDir, '.npmrc'));
    if (npmrc !== null && /^\s*(pnpmfile|global-pnpmfile|git|script-shell|shell-emulator)\s*=/im.test(npmrc)) blockers.push('.npmrc names a program or a hook file for pnpm to load.');
  }
  if (tool === 'yarn') {
    for (const name of ['.yarnrc.yml', '.yarnrc']) {
      const text = readSmall(join(scratchDir, name));
      if (text === null) {
        if (existsSync(join(scratchDir, name))) blockers.push(`${name} is not a plain small file, so it cannot be checked.`);
        continue;
      }
      // yarnPath makes yarn run a file of the project as yarn itself; a plugin is code loaded into yarn.
      const setting = /^\s*["']?(yarnPath|yarn-path|plugins)["']?\s*[: ]/m.exec(text);
      if (setting) blockers.push(`${name} sets "${setting[1]}", which makes yarn load code from the project.`);
    }
  }
  if (tool === 'pip') {
    for (let i = 0; i < words.length; i++) {
      const inline = /^(?:-r|--requirement=)(.+)$/.exec(words[i]);
      const file = words[i] === '-r' || words[i] === '--requirement' ? words[i + 1] : inline?.[1];
      if (!file) continue;
      const text = readSmall(join(scratchDir, file));
      if (text === null) {
        blockers.push(`${file} is missing or is not a plain small file, so it cannot be checked.`);
        continue;
      }
      for (const raw of text.split(/\r?\n/)) {
        const line = raw.replace(/(^|\s)#.*$/, '').trim();
        if (line === '') continue;
        // Anything but "name==version" (with optional hashes) can point pip at a folder, a repository or another list.
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*(\[[A-Za-z0-9,._-]+\])?\s*(===?|>=|<=|~=|!=)\s*[A-Za-z0-9][A-Za-z0-9.*+!_-]*(\s*;[^\\]*)?(\s+--hash=[a-z0-9]+:[a-f0-9]+)*\s*\\?$/.test(line) && !/^--hash=[a-z0-9]+:[a-f0-9]+\s*\\?$/.test(line)) {
          blockers.push(`${file} has a line that is not a package name with a version. A path, a link or an option there can make pip build or fetch something else.`);
          break;
        }
      }
    }
  }
  return blockers;
}

// ---------------------------------------------------------------------------------------------
// Long-running services

const CONTAINER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,120}$/;
const MOUNT_PATH = /^\/[^:\0\n]*$/;
/** How much of a service's output is kept, for the owner of the verifier only. */
export const SERVICE_OUTPUT_CHARS = 2000;

/**
 * The `docker run` arguments for a container that stays up while it is tested from outside.
 * The network is either none at all, or the network of one named container. There is no third choice here.
 *
 * @param {{ name: string, image: string, command: string|string[], network: 'none'|string, uid: number, gid: number,
 *           limits: { pids: number, memory: string, cpus: string },
 *           mounts?: { host: string, container: string, readOnly?: boolean }[], workdir?: string,
 *           env?: Record<string,string>, passEnv?: string[], readOnlyRoot?: boolean, allowEnv?: string[], guard?: string[] }} input
 * `command` as text runs through `sh -c`; as a list it is the program and its arguments.
 * `passEnv` names variables whose values come from the docker client's environment, so a secret is never on the command line.
 * Every name in `env` and `passEnv` must be on CONTAINER_ENV_ALLOWED or in `allowEnv`, and none may be a
 * runner variable. No mount may be a Docker socket or a folder that is or holds one in `guard`.
 */
export function detachedDockerArgs({ name, image, command, network, uid, gid, limits, mounts = [], workdir = '', env = {}, passEnv = [], readOnlyRoot = false, allowEnv = [], guard = [] }) {
  if (!CONTAINER_NAME.test(String(name))) throw new Error('A container needs a plain name.');
  if (typeof image !== 'string' || !/^[\w][\w.\-/:@]*$/.test(image)) throw new Error('A container needs an image name, for example node:20-bookworm-slim.');
  if (network !== 'none' && !(typeof network === 'string' && network.startsWith('container:') && CONTAINER_NAME.test(network.slice('container:'.length)))) throw new Error('A service container has no network, or shares the network of one named container.');
  if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid <= 0) throw new Error('A service container never runs as root.');
  checkEnv(env);
  for (const key of passEnv) if (!ENV_NAME.test(key)) throw new Error(`Not a valid environment variable name: ${key}`);
  const containerEnv = { HOME: '/tmp/home', LANG: 'C.UTF-8', TZ: 'UTC', CI: 'true', NODE_ENV: 'test', ...env };
  checkContainerEnv([...Object.keys(containerEnv), ...passEnv], allowEnv);
  const args = [
    'run',
    '--detach', // keeps running; the caller stops it by name
    '--init',
    '--name', name,
    '--network', network,
    '--user', `${uid}:${gid}`,
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--pids-limit', String(limits.pids),
    '--memory', limits.memory,
    '--memory-swap', limits.memory,
    '--cpus', limits.cpus,
  ];
  if (readOnlyRoot) args.push('--read-only'); // company-owned helpers write nothing
  for (const mount of mounts) {
    if (!MOUNT_PATH.test(String(mount.host)) || !MOUNT_PATH.test(String(mount.container))) throw new Error('A mount needs two absolute paths without a colon.');
    const refusal = mountRefusal(mount.host, guard);
    if (refusal) throw new Error(refusal);
    args.push('--volume', `${mount.host}:${mount.container}${mount.readOnly ? ':ro' : ''}`);
  }
  if (workdir) args.push('--workdir', workdir);
  for (const key of Object.keys(containerEnv).sort()) args.push('--env', `${key}=${containerEnv[key]}`);
  for (const key of [...passEnv].sort()) args.push('--env', key);
  if (Array.isArray(command)) {
    if (command.length === 0 || command.some((part) => typeof part !== 'string' || part === '')) throw new Error('A container needs a command.');
    args.push(image, ...command);
  } else {
    if (typeof command !== 'string' || command.trim() === '') throw new Error('A container needs a command.');
    args.push(image, 'sh', '-c', command);
  }
  return args;
}

function tailText(text, max = SERVICE_OUTPUT_CHARS) {
  const value = String(text ?? '');
  return value.length > max ? value.slice(value.length - max) : value;
}

function startProcess({ name, command, cwd, env }) {
  const kept = new Tail(16 * 1024);
  let child;
  let exited = false;
  let failure = '';
  try {
    child = spawn('sh', ['-c', command], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true, windowsHide: true });
  } catch (error) {
    failure = String(error?.message ?? error);
  }
  const gone = new Promise((done) => {
    if (!child) return done();
    child.on('error', (error) => {
      failure = String(error?.message ?? error);
      exited = true;
      done();
    });
    child.on('exit', () => {
      exited = true;
      done();
    });
  });
  child?.stdout.on('data', (chunk) => kept.push(chunk));
  child?.stderr.on('data', (chunk) => kept.push(chunk));
  const signal = (name_) => {
    try {
      process.kill(-child.pid, name_);
    } catch {
      try {
        child.kill(name_);
      } catch {
        // already gone
      }
    }
  };
  return {
    kind: 'process',
    name,
    started: Boolean(child?.pid) && failure === '',
    error: failure,
    running: async () => Boolean(child?.pid) && !exited,
    output: async () => tailText(kept.text()),
    async stop() {
      if (!child?.pid) return;
      if (!exited) {
        signal('SIGTERM');
        await Promise.race([gone, new Promise((done) => setTimeout(done, 1500).unref())]);
      }
      // Always, also when the first process has ended: helpers it started are in the same group.
      signal('SIGKILL');
      await Promise.race([gone, new Promise((done) => setTimeout(done, 2000).unref())]);
      child.stdout?.destroy();
      child.stderr?.destroy();
    },
  };
}

/**
 * Starts something that keeps running: the student's service, or one of the verifier's own helpers.
 *
 * Sandbox 'none': `sh -c <command>` as a child process in its own process group, in `cwd`, with exactly `env`.
 * Sandbox 'docker': `docker run --detach` with the arguments of detachedDockerArgs, through `exec`.
 *
 * @param {{ name: string, command: string|string[], cwd?: string, env?: Record<string,string>,
 *           secretEnv?: Record<string,string>, allowEnv?: string[],
 *           docker?: { image?: string, network: string, uid?: number, gid?: number, mounts?: object[], workdir?: string, readOnlyRoot?: boolean } }} spec
 * `secretEnv` reaches the process without being written on a command line. `allowEnv` declares the
 * names in `env` and `secretEnv` that are not on CONTAINER_ENV_ALLOWED (sandbox 'docker' only).
 * @param {{ sandbox?: 'none'|'docker', image?: string, exec?: typeof defaultExec, uid?: number, gid?: number,
 *           limits?: object, parentEnv?: object }} [settings] the `settings` of a runner, or the same fields by hand
 * @returns {Promise<{ kind: 'process'|'container', name: string, started: boolean, error: string,
 *                     running: () => Promise<boolean>, output: () => Promise<string>, stop: () => Promise<void> }>}
 *   `output()` gives the last 2000 characters the service printed. It is for the owner of the verifier, never for a report.
 */
export async function startDetached(spec, settings = {}) {
  const { sandbox = 'none', exec = defaultExec, parentEnv = process.env } = settings;
  const env = spec.env ?? {};
  const secretEnv = spec.secretEnv ?? {};
  checkEnv(env);
  checkEnv(secretEnv);
  if (sandbox === 'none') {
    if (typeof spec.command !== 'string' || spec.command.trim() === '') throw new Error('A service needs a command.');
    if (typeof spec.cwd !== 'string' || !isAbsolute(spec.cwd)) throw new Error('A service needs an absolute working folder.');
    return startProcess({ name: spec.name, command: spec.command, cwd: spec.cwd, env: { ...env, ...secretEnv } });
  }
  if (sandbox !== 'docker') throw new Error(`Unknown sandbox "${sandbox}". Use "none" or "docker".`);
  const docker = spec.docker ?? {};
  const limits = { ...DEFAULT_LIMITS, ...(settings.limits ?? {}) };
  const args = detachedDockerArgs({
    name: spec.name,
    image: docker.image ?? settings.image,
    command: spec.command,
    network: docker.network,
    uid: docker.uid ?? settings.uid,
    gid: docker.gid ?? settings.gid,
    limits,
    mounts: docker.mounts ?? [],
    workdir: docker.workdir ?? '',
    env,
    passEnv: Object.keys(secretEnv),
    readOnlyRoot: docker.readOnlyRoot === true,
    allowEnv: spec.allowEnv ?? [],
    guard: guardedFolders(settings.guard, parentEnv),
  });
  const clientEnv = dockerClientEnv(parentEnv);
  const result = await exec('docker', args, { env: { ...clientEnv, ...secretEnv }, timeoutMs: 180_000 });
  const started = result.code === 0 && !result.timedOut;
  const name = spec.name;
  return {
    kind: 'container',
    name,
    started,
    error: started ? '' : tailText(result.error ?? result.stderr ?? '', 300),
    async running() {
      const state = await exec('docker', ['inspect', '--format', '{{.State.Running}}', name], { env: clientEnv, timeoutMs: 30_000 });
      return state.code === 0 && String(state.stdout).trim() === 'true';
    },
    async output() {
      const logs = await exec('docker', ['logs', '--tail', '200', name], { env: clientEnv, timeoutMs: 30_000 });
      return tailText(`${logs.stdout ?? ''}${logs.stderr ?? ''}`);
    },
    async stop() {
      // Also when `docker run` failed: a container can exist under the name without having started.
      await exec('docker', ['rm', '--force', '--volumes', name], { env: clientEnv, timeoutMs: 60_000 });
    },
  };
}

/** Stops every service given, last started first. A failure to stop one does not keep the others running. */
export async function stopDetached(handles) {
  for (const handle of [...handles].reverse()) {
    try {
      await handle?.stop();
    } catch {
      // nothing more can be done for this one; go on with the rest
    }
  }
}
