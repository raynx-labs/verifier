// The live stage for infrastructure tasks: build the student's image, start their Compose stack or a
// throwaway kind cluster, wait for readiness, run a control, run the task's actions and read-only
// assertions, tear everything down. It all happens inside the CI runner; nothing here connects to
// any company service.
//
// Every external command goes through ONE injectable runner: runner(file, args, { cwd, timeoutMs, env, input }).
// No shell ever sees a command string from a plan. The plan is tokenised here into a file and its
// arguments, and the single pipe that is allowed is done by handing the first command's output to
// the second as its input. Quoting tricks therefore cannot chain a second command.
//
// See docs/infra-live.md for the plan format and the reasoning.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { RUNNER_ENV } from './sandbox.mjs';

export const MODES = ['image', 'compose', 'kind'];
export const PLAN_VARIABLES = ['IMAGE', 'NAMESPACE', 'CLUSTER', 'PROJECT'];
export const DETAIL_MAX = 300;
export const DEFAULT_TIMEOUTS = { buildSeconds: 600, upSeconds: 300, totalSeconds: 1200, readySeconds: 150, actionSeconds: 60, assertionSeconds: 30, teardownSeconds: 120, preflightSeconds: 30 };

/** Metadata of the two findings this stage can produce. rules/infra-live.mjs turns them into rules. */
export const LIVE_RULES = Object.freeze({
  assertionFailed: Object.freeze({
    id: 'infra.live-assertion-failed',
    category: 'infra',
    severity: 'major',
    blocking: true,
    title: 'A live check of the running system did not hold',
    why: 'The verifier started your system in a throwaway environment and read its state. What it read does not match what the task asks for, so the criterion is not met in a real run.',
    fix: 'Start the system on your machine the way the task README shows, run the same read command, and change your files until it gives the expected answer.',
  }),
  runRefused: Object.freeze({
    id: 'infra.live-run-refused',
    category: 'infra',
    severity: 'major',
    blocking: true,
    title: 'The live check was not run because a file asks for access to the host machine',
    why: 'A privileged container, a host path, the host network or the container socket lets a workload leave its sandbox. The verifier does not start such a system, so none of the live criteria could be checked.',
    fix: 'Remove the host access from the file named here. If the task truly needs it, say so in your task channel before you submit.',
  }),
});

// ---------------------------------------------------------------------------------------------
// Reading a command line without a shell
// ---------------------------------------------------------------------------------------------

/**
 * Splits a plan command into argument lists, one per side of the (single, optional) pipe.
 * Quotes work as in a shell: single quotes keep everything, double quotes keep spaces.
 * Variables ($IMAGE, $NAMESPACE, $CLUSTER, $PROJECT) are replaced outside single quotes.
 * @returns {{ segments: string[][], error: string|null }}
 */
export function tokenise(command, variables = {}) {
  const fail = (error) => ({ segments: [], error });
  if (typeof command !== 'string' || command.trim() === '') return fail('the command is empty');
  if (/[\r\n]/.test(command)) return fail('the command must be on one line');
  if (/[\u0000-\u0008\u000e-\u001f\u007f\u2028\u2029]/.test(command)) return fail('the command contains a control character');
  const segments = [[]];
  let current = null;
  let i = 0;
  const flush = () => {
    if (current !== null) segments[segments.length - 1].push(current);
    current = null;
  };
  const expand = (text) => {
    let problem = null;
    const out = text.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (whole, name) => {
      if (!PLAN_VARIABLES.includes(name)) {
        problem = `it uses $${name}; only ${PLAN_VARIABLES.map((v) => `$${v}`).join(', ')} can be used`;
        return whole;
      }
      if (typeof variables[name] !== 'string' || variables[name] === '') {
        problem = `it uses $${name}, which this plan does not define`;
        return whole;
      }
      return variables[name];
    });
    if (!problem && /\$[({]/.test(out)) problem = 'it uses $( or ${, which only a shell understands';
    return { out, problem };
  };
  while (i < command.length) {
    const c = command[i];
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      if (end === -1) return fail('a single quote is not closed');
      current = (current ?? '') + command.slice(i + 1, end);
      i = end + 1;
    } else if (c === '"') {
      const end = command.indexOf('"', i + 1);
      if (end === -1) return fail('a double quote is not closed');
      const inner = command.slice(i + 1, end);
      if (/[`\\]/.test(inner)) return fail('backticks and backslashes are not allowed inside double quotes; use single quotes');
      const { out, problem } = expand(inner);
      if (problem) return fail(problem);
      current = (current ?? '') + out;
      i = end + 1;
    } else if (/\s/.test(c)) {
      // Any kind of space ends an argument. (The word scan below stops at the same characters, so it always moves on.)
      flush();
      i++;
    } else if (c === '|') {
      if (command[i + 1] === '|') return fail('"||" is not allowed: a plan command is one command');
      flush();
      segments.push([]);
      i++;
    } else {
      let j = i;
      while (j < command.length && !/[\s'"|]/.test(command[j])) j++;
      const plain = command.slice(i, j);
      const bad = /[;&`<>\\]/.exec(plain);
      if (bad) return fail(`"${bad[0]}" is not allowed outside quotes: a plan command is one command, with no redirection`);
      const { out, problem } = expand(plain);
      if (problem) return fail(problem);
      current = (current ?? '') + out;
      i = j;
    }
  }
  flush();
  if (segments.some((s) => s.length === 0)) return fail(segments.length > 1 ? 'one side of the pipe is empty' : 'the command is empty');
  if (segments.length > 2) return fail('only one pipe is allowed');
  return { segments, error: null };
}

function variablesOf(plan) {
  const v = {};
  if (typeof plan?.image?.tag === 'string') v.IMAGE = plan.image.tag;
  if (typeof plan?.kind?.namespace === 'string') v.NAMESPACE = plan.kind.namespace;
  if (typeof plan?.kind?.clusterName === 'string') v.CLUSTER = plan.kind.clusterName;
  if (typeof plan?.compose?.project === 'string') v.PROJECT = plan.compose.project;
  return v;
}

// ---------------------------------------------------------------------------------------------
// Allow-lists
// ---------------------------------------------------------------------------------------------

const KUBECTL_READ = ['get', 'describe', 'logs', 'rollout status', 'rollout history', 'wait', 'top', 'auth can-i', 'version'];
const KUBECTL_ACT = ['apply', 'set', 'rollout restart', 'rollout undo', 'scale', 'delete pod', 'patch', 'annotate', 'label'];
const DOCKER_READ = ['inspect', 'ps', 'images', 'logs', 'compose ps', 'compose logs', 'compose config', 'compose top'];
const DOCKER_ACT = ['compose up', 'compose restart', 'compose stop', 'compose kill', 'compose start', 'compose pause', 'compose unpause', 'kill', 'restart', 'stop', 'start'];
const FILTERS = ['grep', 'wc', 'head', 'tail', 'sort', 'uniq', 'jq', 'awk', 'cut'];
const KUBECTL_VALUE_FLAGS = new Set(['-n', '--namespace', '--request-timeout']);
const KUBECTL_FORBIDDEN_FLAGS = ['--kubeconfig', '--server', '-s', '--token', '--as', '--as-group', '--context', '--cluster', '--user', '--certificate-authority', '--client-key', '--client-certificate', '--insecure-skip-tls-verify'];
const COMPOSE_VALUE_FLAGS = new Set(['-p', '--project-name', '-f', '--file', '--profile', '--env-file', '--project-directory']);
const FILE_FLAGS = new Set(['-f', '--filename', '-k', '--kustomize', '--from-file', '--env-file', '--file', '--project-directory', '--patch-file']);

function hostAllowed(host) {
  const h = host.toLowerCase();
  if (h === 'localhost' || h === '[::1]' || /^127(\.\d{1,3}){3}$/.test(h)) return true;
  if (/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(h) && !/^\d+$/.test(h)) return true; // a service name such as "web"
  return /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.(svc|svc\.cluster\.local|cluster\.local)$/.test(h);
}

/** Checks an address written with or without "http://". Returns a problem or null. */
function addressProblem(text) {
  const m = /^(?:([a-z][a-z0-9+.-]*):\/\/)?(\[[0-9a-f:]+\]|[^/:?#\s]+)(?::\d+)?(?:[/?#].*)?$/i.exec(text);
  if (!m) return `"${text}" is not an address this stage understands`;
  if (m[1] && !/^https?$/i.test(m[1])) return `"${text}" uses ${m[1]}://; only http and https are allowed`;
  if (!hostAllowed(m[2])) return `"${text}" points outside the test environment; only localhost, 127.0.0.1 and service names inside the cluster or stack are allowed`;
  return null;
}

function pathProblem(value) {
  if (value === '-' || value === '') return null;
  if (value.startsWith('/') || value.startsWith('~') || /^[A-Za-z]:[\\/]/.test(value)) return `"${value}" is an absolute path; plan commands may only name files inside the checkout`;
  if (value.split(/[\\/]/).includes('..')) return `"${value}" leaves the checkout`;
  return null;
}

function flagName(token) {
  return token.startsWith('--') ? token.split('=')[0] : token.startsWith('-') ? token.slice(0, 2) : '';
}

/** The value of the option at argv[i], whether it is written "--file=x", "--file x", "-fx" or "-f x". */
function flagValue(argv, i) {
  const token = argv[i];
  if (token.startsWith('--')) return token.includes('=') ? token.slice(token.indexOf('=') + 1) : argv[i + 1];
  return token.length > 2 ? token.slice(2) : argv[i + 1];
}

/** Checks that apply to every command of a plan, whatever its kind. */
function commonProblem(argv) {
  if (argv.some((t) => t === 'sudo' || /(^|\/)sudo$/.test(t))) return 'it uses sudo';
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    for (const m of token.matchAll(/[a-z][a-z0-9+.-]*:\/\/[^\s'",)}\]]+/gi)) {
      const problem = addressProblem(m[0]);
      if (problem) return problem;
    }
    if ((argv[0] === 'kubectl' || argv[0] === 'docker') && FILE_FLAGS.has(flagName(token))) {
      const value = flagValue(argv, i);
      const problem = typeof value === 'string' ? pathProblem(value) : null;
      if (problem) return problem;
    }
  }
  return null;
}

/** "get", "rollout status", "compose ps" ...: the verb of a kubectl or docker command, flags skipped. */
function verbOf(argv) {
  const tool = argv[0];
  const words = [];
  const valueFlags = tool === 'kubectl' ? KUBECTL_VALUE_FLAGS : COMPOSE_VALUE_FLAGS;
  for (let i = 1; i < argv.length && words.length < 2; i++) {
    const token = argv[i];
    if (token.startsWith('-')) {
      if (valueFlags.has(token)) i++;
      continue;
    }
    words.push(token);
    if (tool === 'kubectl' && !['rollout', 'auth', 'delete'].includes(words[0])) break;
    if (tool === 'docker' && words[0] !== 'compose') break;
  }
  if (tool === 'kubectl' && words[0] === 'delete') return /^pods?(\/|$)/.test(words[1] ?? '') ? 'delete pod' : `delete ${words[1] ?? ''}`.trim();
  return words.join(' ');
}

function kubectlFlagProblem(argv) {
  for (const token of argv.slice(1)) {
    const name = token.startsWith('--') ? token.split('=')[0] : token;
    if (KUBECTL_FORBIDDEN_FLAGS.includes(name)) return `kubectl may not be pointed at another cluster or identity (${name})`;
  }
  return null;
}

const optionOn = (token, names) => names.includes(token.split('=')[0]) && token.split('=')[1] !== 'false';
const watches = (token) => optionOn(token, ['-w', '--watch', '--watch-only']);
/** -f, --follow, --follow=true, or a bundle of short options with f in it, after "logs". */
const follows = (token) => optionOn(token, ['-f', '--follow']) || /^-[A-Za-z]*f[A-Za-z]*$/.test(token);

// curl and wget may only fetch and show. Their options are an allow-list: both tools have far too
// many ways to send, save or re-route a request for a list of forbidden ones to stay complete.
const CURL_PLAIN = new Set(['--fail', '--fail-with-body', '--silent', '--show-error', '--head', '--include', '--location', '--verbose', '--compressed', '--no-buffer', '--retry-connrefused', '--retry-all-errors', '--ipv4', '--ipv6']);
const CURL_VALUE = new Set(['-H', '--header', '-m', '--max-time', '--connect-timeout', '-w', '--write-out', '--retry', '--retry-delay', '--retry-max-time', '-A', '--user-agent', '-X', '--request', '-o', '--output']);
const CURL_LETTERS = /^-[fsSIiLvN46]+$/;

function curlProblem(argv) {
  let urls = 0;
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('-')) {
      urls++;
      const problem = addressProblem(token);
      if (problem) return problem;
      continue;
    }
    let name = token;
    let value;
    if (token.startsWith('--') && token.includes('=')) {
      name = token.slice(0, token.indexOf('='));
      value = token.slice(token.indexOf('=') + 1);
    } else if (!token.startsWith('--') && token.length > 2 && CURL_VALUE.has(token.slice(0, 2))) {
      name = token.slice(0, 2); // -XGET, -m5
      value = token.slice(2);
    }
    if (CURL_VALUE.has(name)) {
      if (value === undefined) value = argv[++i];
      if (typeof value !== 'string') return `curl option ${name} needs a value`;
      if (name === '-X' || name === '--request') {
        if (!/^(GET|HEAD)$/.test(value)) return 'curl may only send GET or HEAD in a read-only check';
      } else if (name === '-o' || name === '--output') {
        if (value !== '/dev/null') return `curl option ${name} may only name /dev/null in a read-only check, so that it writes no file`;
      } else if (value.startsWith('@') || /%output\s*\{/.test(value)) {
        return `curl option ${name} may not read or write a file in a read-only check`;
      }
      continue;
    }
    if (value === undefined && (CURL_PLAIN.has(name) || CURL_LETTERS.test(token))) continue;
    return `curl option ${name} is not allowed in a read-only check`;
  }
  return urls === 0 ? 'curl needs an address' : null;
}

function wgetProblem(argv) {
  const NO_FILE = 'wget must print to the screen (-qO-) or only test the address (--spider), so that it writes no file';
  let urls = 0;
  let prints = false;
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('-')) {
      urls++;
      const problem = addressProblem(token);
      if (problem) return problem;
    } else if (['-q', '--quiet', '-S', '--server-response', '-nv', '--no-verbose'].includes(token)) {
      // shows more or less; changes nothing
    } else if (['-qO-', '-O-', '--output-document=-', '--spider'].includes(token)) {
      prints = true;
    } else if (['-O', '-qO', '--output-document'].includes(token)) {
      if (argv[++i] !== '-') return NO_FILE;
      prints = true;
    } else if (['-T', '-t', '--timeout', '--tries'].includes(token)) {
      if (!/^\d+$/.test(argv[++i] ?? '')) return `wget option ${token} needs a number`;
    } else if (!/^(--timeout|--tries)=\d+$/.test(token) && !/^-[Tt]\d+$/.test(token)) {
      return `wget option ${token.split('=')[0]} is not allowed in a read-only check`;
    }
  }
  if (!prints) return NO_FILE;
  return urls === 0 ? 'wget needs an address' : null;
}

function readOnlyProblem(argv) {
  const tool = argv[0];
  if (tool === 'kubectl') {
    const flags = kubectlFlagProblem(argv);
    if (flags) return flags;
    const verb = verbOf(argv);
    if (!KUBECTL_READ.includes(verb)) return `"kubectl ${verb || '(nothing)'}" is not a read-only command. Allowed: ${KUBECTL_READ.join(', ')}`;
    if (argv.some((t) => watches(t) || (verb === 'logs' && follows(t)))) return 'it would keep watching and never finish';
    return null;
  }
  if (tool === 'docker') {
    const verb = verbOf(argv);
    if (!DOCKER_READ.includes(verb)) return `"docker ${verb || '(nothing)'}" is not a read-only command. Allowed: ${DOCKER_READ.join(', ')}`;
    if (/logs$/.test(verb) && argv.slice(argv.indexOf('logs') + 1).some(follows)) return 'it would keep following the log and never finish';
    return null;
  }
  if (tool === 'curl') return curlProblem(argv);
  if (tool === 'wget') return wgetProblem(argv);
  return `"${tool}" is not on the read-only list. A check starts with kubectl, docker, curl or wget`;
}

/** What each filter may be given. A filter only reads what the first command printed: no files, no writing. */
const FILTER_RULES = {
  grep: { letters: 'cEFivxwoqn', valueFlags: ['-e', '-m'], long: ['--count', '--invert-match', '--ignore-case', '--extended-regexp', '--fixed-strings', '--line-regexp', '--word-regexp', '--only-matching', '--quiet'], positionals: 1 },
  wc: { letters: 'lwcm', valueFlags: [], long: ['--lines', '--words', '--bytes', '--chars'], positionals: 0 },
  head: { letters: '', valueFlags: ['-n', '-c'], long: [], positionals: 0, digits: true },
  tail: { letters: '', valueFlags: ['-n', '-c'], long: [], positionals: 0, digits: true },
  sort: { letters: 'rnufbV', valueFlags: ['-k', '-t'], long: ['--reverse', '--numeric-sort', '--unique'], positionals: 0 },
  uniq: { letters: 'cdui', valueFlags: [], long: ['--count', '--repeated', '--unique', '--ignore-case'], positionals: 0 },
  cut: { letters: 's', valueFlags: ['-d', '-f', '-c', '-b'], long: [], positionals: 0, attached: true },
  jq: { letters: 'recjsSMn', valueFlags: [], long: ['--raw-output', '--exit-status', '--compact-output', '--join-output', '--slurp', '--sort-keys', '--monochrome-output', '--null-input'], positionals: 1 },
  awk: { letters: '', valueFlags: ['-F', '-v'], long: [], positionals: 1, attached: true },
};

function filterProblem(argv) {
  const tool = argv[0];
  const rule = FILTER_RULES[tool];
  if (!rule) return `the command after the pipe must be one of: ${FILTERS.join(', ')}`;
  const positional = [];
  let patternByFlag = false;
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('-') || token === '-' || /^-\d+$/.test(token)) {
      if (/^-\d+$/.test(token) && rule.digits) continue; // head -5
      positional.push(token);
      continue;
    }
    if (token.startsWith('--')) {
      const name = token.split('=')[0];
      if (rule.long.includes(name)) continue;
      if (tool === 'grep' && name === '--max-count' && token.includes('=')) continue;
      if (tool === 'jq' && (name === '--arg' || name === '--argjson')) {
        i += 2;
        continue;
      }
      return `${tool} option ${name} is not allowed: the filter may only read what the first command printed`;
    }
    if (rule.valueFlags.includes(token)) {
      if (tool === 'grep' && token === '-e') patternByFlag = true;
      i++;
      continue;
    }
    if (rule.attached && rule.valueFlags.includes(token.slice(0, 2))) continue; // cut -d, -f1 and awk -F,
    if ((tool === 'head' || tool === 'tail') && /^-[nc][+-]?\d+$/.test(token)) continue;
    if (new RegExp(`^-[${rule.letters}]+$`).test(token) && rule.letters) continue;
    return `${tool} option ${token} is not allowed: the filter may only read what the first command printed`;
  }
  const allowed = patternByFlag ? 0 : rule.positionals;
  if (positional.length > allowed) return `${tool} may not read a file here: it filters what the first command printed`;
  if ((tool === 'grep' && !patternByFlag && positional.length === 0) || ((tool === 'jq' || tool === 'awk') && positional.length === 0)) return `${tool} needs ${tool === 'grep' ? 'a pattern' : 'a program'}`;
  if (tool === 'awk' && /system|getline|\||>|close\s*\(|ENVIRON|ARGV|ARGC|PROCINFO|SYMTAB|FUNCTAB|@/.test(positional[0])) return 'the awk program may only select and print; it may not run commands, read the environment, or read or write files';
  if (tool === 'jq' && /\benv\b|\$ENV|input_filename|\binputs?\b|\b(import|include)\b|\$__prog/.test(positional[0])) return 'the jq filter may not read the environment or other inputs';
  return null;
}

const HOST_WORDS = /privileged|host(Path|Network|PID|IPC|Users)|\.sock\b|allowPrivilegeEscalation|capabilities|cap[_-]add|procMount/i;

function actionProblem(argv) {
  const tool = argv[0];
  if (tool === 'kubectl') {
    const flags = kubectlFlagProblem(argv);
    if (flags) return flags;
    const verb = verbOf(argv);
    if (!KUBECTL_ACT.includes(verb)) return `"kubectl ${verb || '(nothing)'}" is not an allowed action. Allowed: ${KUBECTL_ACT.join(', ')}`;
  } else if (tool === 'docker') {
    const verb = verbOf(argv);
    if (!DOCKER_ACT.includes(verb)) return `"docker ${verb || '(nothing)'}" is not an allowed action. Allowed: ${DOCKER_ACT.join(', ')}`;
    if (argv.some((t) => /^(--privileged|--cap-add|--device|--pid|--network=host|--net=host|-v|--volume|--mount)/.test(t))) return 'a docker action may not add privileges, devices or mounts';
  } else {
    return `"${tool}" is not on the action list. An action starts with kubectl or docker`;
  }
  if (argv.slice(1).some((t) => HOST_WORDS.test(t))) return 'an action may not give a workload access to the host machine';
  // An action may never name a file outside the checkout, in any position.
  for (const token of argv.slice(1)) {
    if (token.startsWith('-') && !token.includes('=')) continue;
    const value = token.startsWith('-') ? token.slice(token.indexOf('=') + 1) : token;
    if (/^[[{"]/.test(value)) continue; // an inline patch or selector, not a path
    if (value.startsWith('/') || value.startsWith('~') || value.split(/[\\/]/).includes('..')) return `"${value}" names a path outside the checkout`;
  }
  return null;
}

/**
 * Checks one command of a plan.
 * @param {'read'|'action'} kind
 * @returns {{ segments: string[][], problem: string|null }}
 */
export function checkCommand(command, kind, variables = {}) {
  const { segments, error } = tokenise(command, variables);
  if (error) return { segments: [], problem: error };
  for (const argv of segments) {
    const common = commonProblem(argv);
    if (common) return { segments, problem: common };
  }
  if (kind === 'action') {
    if (segments.length > 1) return { segments, problem: 'an action may not use a pipe' };
    return { segments, problem: actionProblem(segments[0]) };
  }
  const first = readOnlyProblem(segments[0]);
  if (first) return { segments, problem: first };
  return { segments, problem: segments[1] ? filterProblem(segments[1]) : null };
}

// ---------------------------------------------------------------------------------------------
// Plan validation
// ---------------------------------------------------------------------------------------------

const NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const IMAGE_TAG = /^[a-z0-9][a-z0-9._/-]{0,127}:[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const EXPECT_KEYS = ['exitCode', 'stdout', 'matches', 'atLeast', 'atMost'];

function unknownKeys(object, known, where, problems) {
  for (const key of Object.keys(object ?? {})) if (!known.includes(key)) problems.push(`${where} has an unknown key "${key}". Known keys: ${known.join(', ')}.`);
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function relativePathProblem(value, where) {
  if (typeof value !== 'string' || value.trim() === '') return `${where} must be a path inside the checkout.`;
  const p = pathProblem(value);
  return p ? `${where}: ${p}.` : null;
}

function expectProblems(expect, where, problems) {
  if (expect === undefined) return;
  if (!isObject(expect)) {
    problems.push(`${where}.expect must be an object.`);
    return;
  }
  unknownKeys(expect, EXPECT_KEYS, `${where}.expect`, problems);
  if (expect.exitCode !== undefined && !Number.isInteger(expect.exitCode)) problems.push(`${where}.expect.exitCode must be a whole number.`);
  if (expect.stdout !== undefined && typeof expect.stdout !== 'string') problems.push(`${where}.expect.stdout must be text.`);
  for (const key of ['atLeast', 'atMost']) if (expect[key] !== undefined && (typeof expect[key] !== 'number' || !Number.isFinite(expect[key]))) problems.push(`${where}.expect.${key} must be a number.`);
  if (expect.matches !== undefined) {
    if (typeof expect.matches !== 'string') problems.push(`${where}.expect.matches must be a regular expression written as text.`);
    else {
      try {
        new RegExp(expect.matches, 'm');
      } catch (error) {
        problems.push(`${where}.expect.matches is not a valid regular expression: ${error.message}.`);
      }
    }
  }
}

function secondsProblem(value, where, problems, max = 3600) {
  if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > max)) problems.push(`${where} must be a number of seconds between 1 and ${max}.`);
}

function controlList(plan) {
  if (plan.control === undefined || plan.control === null) return [];
  return Array.isArray(plan.control) ? plan.control : [plan.control];
}

/**
 * Checks a plan before anything is started.
 * @returns {string[]} problems in plain words; an empty list means the plan can run
 */
export function validateInfraPlan(plan) {
  const problems = [];
  if (!isObject(plan)) return ['The infra plan must be an object.'];
  unknownKeys(plan, ['mode', 'harness', 'image', 'compose', 'kind', 'ready', 'control', 'actions', 'assertions', 'timeouts'], 'The plan', problems);
  // `harness` names the company's folder of harness files for this task. The caller turns it into a path (harnessDir).
  if (plan.harness !== undefined && (typeof plan.harness !== 'string' || !NAME.test(plan.harness))) problems.push('harness must be the short lower-case name of the task\'s harness folder.');
  if (!MODES.includes(plan.mode)) problems.push(`The plan's mode must be one of: ${MODES.join(', ')}.`);

  if (plan.image !== undefined) {
    if (!isObject(plan.image)) problems.push('image must be an object.');
    else {
      unknownKeys(plan.image, ['context', 'dockerfile', 'tag', 'extraTags', 'run'], 'image', problems);
      for (const key of ['context', 'dockerfile']) {
        const p = relativePathProblem(plan.image[key] ?? (key === 'context' ? '.' : 'Dockerfile'), `image.${key}`);
        if (p) problems.push(p);
      }
      if (typeof plan.image.tag !== 'string' || !IMAGE_TAG.test(plan.image.tag)) problems.push('image.tag must look like name:tag, in lower case, with an explicit tag.');
      else if (/:latest$/.test(plan.image.tag)) problems.push('image.tag may not be "latest": the cluster would try to pull it from a registry.');
      for (const extra of plan.image.extraTags ?? []) if (typeof extra !== 'string' || !IMAGE_TAG.test(extra) || /:latest$/.test(extra)) problems.push(`image.extraTags entry "${extra}" must look like name:tag and may not be "latest".`);
      if (plan.image.extraTags !== undefined && !Array.isArray(plan.image.extraTags)) problems.push('image.extraTags must be a list.');
      if (plan.image.run !== undefined) {
        const run = plan.image.run;
        if (!isObject(run)) problems.push('image.run must be an object.');
        else {
          unknownKeys(run, ['name', 'ports', 'env'], 'image.run', problems);
          if (typeof run.name !== 'string' || !NAME.test(run.name)) problems.push('image.run.name must be a short lower-case name.');
          for (const port of run.ports ?? []) if (typeof port !== 'string' || !/^127\.0\.0\.1:\d{2,5}:\d{1,5}$/.test(port)) problems.push(`image.run.ports entry "${port}" must look like 127.0.0.1:18080:8080, so the port is open on this machine only.`);
          for (const [key, value] of Object.entries(run.env ?? {})) {
            if (!/^[A-Z_][A-Z0-9_]*$/.test(key) || typeof value !== 'string') problems.push(`image.run.env "${key}" must be an upper-case name with a text value.`);
            else if (RUNNER_ENV.test(key)) problems.push(`image.run.env "${key}" is a name of the runner's own variables, which never reach a container.`);
          }
          if (plan.mode !== 'image') problems.push('image.run is only used in image mode.');
        }
      }
    }
  }
  if (plan.mode === 'image' && plan.image === undefined) problems.push('Image mode needs an image section.');

  if (plan.mode === 'compose') {
    if (!isObject(plan.compose)) problems.push('Compose mode needs a compose section.');
    else {
      unknownKeys(plan.compose, ['file', 'project', 'harnessFiles'], 'compose', problems);
      const p = relativePathProblem(plan.compose.file, 'compose.file');
      if (p) problems.push(p);
      if (typeof plan.compose.project !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,40}$/.test(plan.compose.project)) problems.push('compose.project must be a short lower-case name.');
      harnessNames(plan.compose.harnessFiles, 'compose.harnessFiles', problems);
    }
  } else if (plan.compose !== undefined) problems.push('A compose section is only used in compose mode.');

  if (plan.mode === 'kind') {
    if (!isObject(plan.kind)) problems.push('Kind mode needs a kind section.');
    else {
      unknownKeys(plan.kind, ['clusterName', 'manifests', 'namespace', 'loadImage', 'nodeImage', 'harnessManifests', 'allowKinds'], 'kind', problems);
      if (typeof plan.kind.clusterName !== 'string' || !NAME.test(plan.kind.clusterName)) problems.push('kind.clusterName must be a short lower-case name.');
      if (typeof plan.kind.namespace !== 'string' || !NAME.test(plan.kind.namespace)) problems.push('kind.namespace must be a short lower-case name.');
      else if (/^kube-/.test(plan.kind.namespace)) problems.push('kind.namespace may not be one of the cluster\'s own namespaces.');
      if (!Array.isArray(plan.kind.manifests) || plan.kind.manifests.length === 0) problems.push('kind.manifests must list at least one file or folder of the checkout.');
      else for (const m of plan.kind.manifests) {
        const p = relativePathProblem(m, `kind.manifests entry "${m}"`);
        if (p) problems.push(p);
      }
      if (plan.kind.loadImage !== undefined && typeof plan.kind.loadImage !== 'boolean') problems.push('kind.loadImage must be true or false.');
      if (plan.kind.loadImage === true && plan.image === undefined) problems.push('kind.loadImage is true but the plan has no image section.');
      if (plan.kind.nodeImage !== undefined && plan.kind.nodeImage !== '' && (typeof plan.kind.nodeImage !== 'string' || !/^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+)?(@sha256:[a-f0-9]{64})?$/.test(plan.kind.nodeImage))) problems.push('kind.nodeImage must be an image reference.');
      harnessNames(plan.kind.harnessManifests, 'kind.harnessManifests', problems);
      if (plan.kind.allowKinds !== undefined) {
        if (!Array.isArray(plan.kind.allowKinds)) problems.push('kind.allowKinds must be a list of kinds, such as Role.');
        else for (const k of plan.kind.allowKinds) if (typeof k !== 'string' || !RISKY_KINDS.includes(k)) problems.push(`kind.allowKinds entry "${k}" is not one of the kinds this stage holds back: ${RISKY_KINDS.join(', ')}.`);
      }
    }
  } else if (plan.kind !== undefined) problems.push('A kind section is only used in kind mode.');

  const variables = variablesOf(plan);
  const commandProblem = (step, kind, where) => {
    if (!isObject(step)) {
      problems.push(`${where} must be an object.`);
      return;
    }
    if (typeof step.run !== 'string') {
      problems.push(`${where} needs a "run" command.`);
      return;
    }
    const { problem } = checkCommand(step.run, kind, variables);
    if (problem) problems.push(`${where} cannot be run: ${problem}.`);
    secondsProblem(step.timeoutSeconds, `${where}.timeoutSeconds`, problems);
    secondsProblem(step.settleSeconds, `${where}.settleSeconds`, problems, 300);
  };

  if (plan.ready !== undefined && !Array.isArray(plan.ready)) problems.push('ready must be a list.');
  (Array.isArray(plan.ready) ? plan.ready : []).forEach((step, index) => {
    const where = `ready step ${index + 1}`;
    unknownKeys(isObject(step) ? step : {}, ['run', 'timeoutSeconds', 'harness', 'title'], where, problems);
    commandProblem(step, 'read', where);
  });

  const controls = controlList(plan);
  if (controls.length === 0) problems.push('The plan needs a control: one read-only check that must hold before anything is changed.');
  controls.forEach((step, index) => {
    const where = controls.length > 1 ? `control ${index + 1}` : 'The control';
    unknownKeys(isObject(step) ? step : {}, ['title', 'run', 'expect', 'timeoutSeconds', 'settleSeconds'], where, problems);
    commandProblem(step, 'read', where);
    if (isObject(step)) {
      if (typeof step.title !== 'string' || step.title.trim() === '') problems.push(`${where} needs a title.`);
      expectProblems(step.expect, where, problems);
    }
  });

  const actionIds = new Set();
  if (plan.actions !== undefined && !Array.isArray(plan.actions)) problems.push('actions must be a list.');
  (Array.isArray(plan.actions) ? plan.actions : []).forEach((step, index) => {
    const where = `action ${isObject(step) && typeof step.id === 'string' ? `"${step.id}"` : index + 1}`;
    unknownKeys(isObject(step) ? step : {}, ['id', 'title', 'run', 'timeoutSeconds'], where, problems);
    commandProblem(step, 'action', where);
    if (isObject(step)) {
      if (typeof step.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(step.id)) problems.push(`${where} needs an id made of lower-case letters, digits and hyphens.`);
      else if (actionIds.has(step.id)) problems.push(`Two actions share the id "${step.id}".`);
      else actionIds.add(step.id);
    }
  });

  const assertionIds = new Set();
  if (!Array.isArray(plan.assertions) || plan.assertions.length === 0) problems.push('The plan needs at least one assertion.');
  (Array.isArray(plan.assertions) ? plan.assertions : []).forEach((step, index) => {
    const where = `assertion ${isObject(step) && typeof step.id === 'string' ? `"${step.id}"` : index + 1}`;
    unknownKeys(isObject(step) ? step : {}, ['id', 'criterion', 'title', 'run', 'expect', 'after', 'timeoutSeconds', 'settleSeconds'], where, problems);
    commandProblem(step, 'read', where);
    if (!isObject(step)) return;
    if (typeof step.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(step.id)) problems.push(`${where} needs an id.`);
    else if (assertionIds.has(step.id)) problems.push(`Two assertions share the id "${step.id}".`);
    else assertionIds.add(step.id);
    if (typeof step.criterion !== 'string' || !/^C\d+$/.test(step.criterion)) problems.push(`${where} must name the criterion it checks, such as C1.`);
    if (typeof step.title !== 'string' || step.title.trim() === '') problems.push(`${where} needs a title the contributor can read.`);
    if (step.after !== undefined && !actionIds.has(step.after)) problems.push(`${where} runs after "${step.after}", which is not an action of this plan.`);
    expectProblems(step.expect, where, problems);
  });

  if (plan.timeouts !== undefined) {
    if (!isObject(plan.timeouts)) problems.push('timeouts must be an object.');
    else {
      unknownKeys(plan.timeouts, ['buildSeconds', 'upSeconds', 'totalSeconds'], 'timeouts', problems);
      for (const key of ['buildSeconds', 'upSeconds', 'totalSeconds']) secondsProblem(plan.timeouts[key], `timeouts.${key}`, problems, 3600);
    }
  }
  return problems;
}

function harnessNames(list, where, problems) {
  if (list === undefined) return;
  if (!Array.isArray(list)) {
    problems.push(`${where} must be a list of file names.`);
    return;
  }
  for (const name of list) if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/.test(name) || name.split('/').includes('..')) problems.push(`${where} entry "${name}" must be a plain file name inside the task's harness folder.`);
}

// ---------------------------------------------------------------------------------------------
// The driver's own look for host access. The caller passes the rule engine's list as `dangerous`;
// this second look means a forgotten argument can never start an unsafe system.
// ---------------------------------------------------------------------------------------------

const HOST_ACCESS = [
  { re: /["']?privileged["']?\s*:\s*["']?true\b/i, what: 'a privileged container' },
  { re: /["']?hostPath["']?\s*:/, what: 'a hostPath volume' },
  { re: /["']?host(Network|PID|IPC)["']?\s*:\s*["']?true\b/, what: 'the host network or process space' },
  { re: /docker\.sock|containerd\.sock|crio\.sock/, what: 'the container runtime socket' },
  { re: /^\s*["']?(network_mode|pid|ipc|userns_mode)["']?\s*:\s*["']?host\b/, what: 'the host network or process space', composeOnly: true },
  { re: /^\s*["']?(cap_add|devices|device_cgroup_rules)["']?\s*:/, what: 'extra kernel capabilities or devices', composeOnly: true },
  { re: /^\s*-\s*["']?(\/|~|\.\.\/)[^:'"\s]*:[^\s]/, what: 'a folder of the host machine mounted into a container', composeOnly: true },
  { re: /^\s*["']?source["']?\s*:\s*["']?(\/|~|\.\.\/)/, what: 'a folder of the host machine mounted into a container', composeOnly: true },
  { re: /^\s*-?\s*["']?(context|dockerfile|file|env_file|path|additional_contexts|build|extends)["']?\s*:\s*["']?(\/|~|\.\.(\/|["']?\s*$))/, what: 'a file or folder outside the checkout', composeOnly: true },
  { re: /^\s*-\s*["']?(\/|~|\.\.\/)[^\s:'"]*["']?\s*$/, what: 'a file or folder outside the checkout', composeOnly: true },
  { re: /["']?allowPrivilegeEscalation["']?\s*:\s*["']?true\b/, what: 'privilege escalation' },
  { re: /["']?(add)["']?\s*:\s*\[?\s*["']?(SYS_ADMIN|NET_ADMIN|SYS_PTRACE|ALL)\b/, what: 'extra kernel capabilities' },
];

// Kinds that hand out rights over the cluster or reach the node. A pod that may create pods can
// create a privileged one while it runs, which no reading of the files would show. A task that
// needs one of these names it in kind.allowKinds.
const RISKY_KINDS = ['ClusterRole', 'ClusterRoleBinding', 'Role', 'RoleBinding', 'PersistentVolume', 'MutatingWebhookConfiguration', 'ValidatingWebhookConfiguration', 'ValidatingAdmissionPolicy', 'ValidatingAdmissionPolicyBinding', 'APIService', 'CertificateSigningRequest', 'CSIDriver', 'RuntimeClass', 'Node'];
const KIND_VALUE = /(?:^|[\s{,\-])["']?kind["']?\s*:\s*["']?([A-Za-z]+)\b/g;

/** Files an action of the plan would hand to kubectl or Compose (-f, -k, --patch-file). */
function actionFiles(plan) {
  const out = [];
  for (const action of Array.isArray(plan?.actions) ? plan.actions : []) {
    const { segments, error } = tokenise(action?.run, variablesOf(plan));
    if (error) continue;
    const argv = segments[0];
    for (let i = 1; i < argv.length; i++) {
      if (!['-f', '--file', '--filename', '-k', '--kustomize', '--patch-file'].includes(flagName(argv[i]))) continue;
      const value = flagValue(argv, i);
      if (typeof value === 'string' && value !== '' && value !== '-' && !pathProblem(value)) out.push(value);
    }
  }
  return out;
}

function listFilesUnder(root, relative) {
  const full = join(root, relative);
  let stat;
  try {
    stat = statSync(full);
  } catch {
    return [];
  }
  if (stat.isFile()) return [relative.replace(/\\/g, '/')];
  if (!stat.isDirectory()) return [];
  const out = [];
  for (const name of readdirSync(full).sort()) {
    if (name.startsWith('.')) continue;
    const child = `${relative.replace(/\/+$/, '')}/${name}`.replace(/^\.\//, '');
    out.push(...listFilesUnder(root, child));
  }
  return out;
}

/** Files of the checkout that the plan would hand to Compose or to the cluster. */
function deliverableFiles(plan, repoDir) {
  const data = (paths) => paths.flatMap((p) => listFilesUnder(repoDir, p)).filter((f) => /\.(ya?ml|json)$/i.test(f));
  const own = plan.mode === 'compose' ? [plan.compose.file] : plan.mode === 'kind' ? data(plan.kind.manifests) : [];
  return [...new Set([...own, ...data(actionFiles(plan))])];
}

/**
 * @returns {{ file: string, line: number, what: string }[]}
 */
export function scanForHostAccess(plan, repoDir) {
  const found = [];
  for (const file of deliverableFiles(plan, repoDir)) {
    let text;
    try {
      text = readFileSync(join(repoDir, file), 'utf8');
    } catch {
      continue;
    }
    const allowed = plan.kind?.allowKinds ?? [];
    text.split(/\r?\n/).forEach((raw, index) => {
      const line = raw.replace(/(^|\s)#.*$/, '');
      for (const rule of HOST_ACCESS) {
        if (rule.composeOnly && plan.mode !== 'compose') continue;
        if (rule.re.test(line)) {
          found.push({ file, line: index + 1, what: rule.what });
          return;
        }
      }
      if (plan.mode !== 'kind') return;
      for (const m of line.matchAll(KIND_VALUE)) {
        if (RISKY_KINDS.includes(m[1]) && !allowed.includes(m[1])) {
          found.push({ file, line: index + 1, what: `an object of kind ${m[1]}` });
          return;
        }
      }
    });
  }
  return found;
}

function mainFileOf(plan, repoDir) {
  if (plan.mode === 'compose') return plan.compose.file;
  if (plan.mode === 'kind') {
    const files = deliverableFiles(plan, repoDir);
    return files.find((f) => /deploy/i.test(f)) ?? files[0] ?? plan.kind.manifests[0];
  }
  return plan.image?.dockerfile ?? 'Dockerfile';
}

/** A path of the plan must exist and must not lead out of the checkout through a link. */
function resolveInside(repoDir, relative) {
  const full = join(repoDir, relative);
  if (!existsSync(full)) return { problem: `${relative} was not found in the checkout` };
  let root;
  let real;
  try {
    root = realpathSync(repoDir);
    real = realpathSync(full);
  } catch {
    return { problem: `${relative} could not be read` };
  }
  if (real !== root && !real.startsWith(root + sep)) return { problem: `${relative} is a link that leads out of the checkout` };
  return { problem: null };
}

/** The first file the plan would hand over that is really a link to somewhere outside the checkout, or null. */
function escapingPath(plan, repoDir) {
  const top = plan.mode === 'compose' ? [plan.compose.file] : plan.mode === 'kind' ? plan.kind.manifests : [];
  for (const path of [...top, ...actionFiles(plan), ...deliverableFiles(plan, repoDir)]) {
    const { problem } = resolveInside(repoDir, path);
    if (problem) return problem;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------------------------

const SECRET_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE|API_?KEY|ACCESS_?KEY|_KEY$|^ACTIONS_|^GITHUB_/i;

/** The environment every command gets: a path, a home, the scratch kubeconfig. No tokens, no CI secrets. */
export function minimalEnv(env, scratchDir) {
  const out = {
    PATH: env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: env.HOME || scratchDir,
    KUBECONFIG: join(scratchDir, 'kubeconfig'),
  };
  if (env.DOCKER_HOST) out.DOCKER_HOST = env.DOCKER_HOST;
  return out;
}

function cut(text, max = DETAIL_MAX) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 3).trimEnd()}...`;
}

/** Cuts at a word boundary and adds nothing, for use inside a title. */
function shorten(text, max) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim().replace(/[.\s]+$/, '');
  if (flat.length <= max) return flat;
  const head = flat.slice(0, max);
  return (head.includes(' ') ? head.slice(0, head.lastIndexOf(' ')) : head).replace(/[.,;:\s]+$/, '');
}

/** The end of long output is where errors are. */
function tail(text, max = 220) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `...${flat.slice(flat.length - (max - 3)).trimStart()}`;
}

/**
 * Compares what a command gave with what the plan expects.
 * With no expectation at all, the command must exit with 0.
 * @returns {{ ok: boolean, detail: string }}
 */
export function checkExpectation(expect, outcome) {
  const e = expect && Object.keys(expect).length ? expect : { exitCode: 0 };
  const shown = outcome.stdout.trim();
  if (outcome.timedOut) return { ok: false, detail: `The command did not finish in time. Output so far: ${cut(shown, 120) || '(none)'}` };
  if (outcome.readFailed) return { ok: false, detail: `The command that reads the system failed with exit code ${outcome.readCode}: ${tail(outcome.stderr || shown, 160) || '(no output)'}` };
  if (e.exitCode !== undefined && outcome.code !== e.exitCode) return { ok: false, detail: `Expected exit code ${e.exitCode}, got ${outcome.code}. ${tail(outcome.stderr || shown, 160)}`.trim() };
  // When the answer is wrong and the command also complained, its complaint is the useful part.
  const note = outcome.code !== 0 && String(outcome.stderr ?? '').trim() ? ` The command exited with code ${outcome.code}: ${tail(outcome.stderr, 120)}` : '';
  if (e.stdout !== undefined && shown !== e.stdout.trim()) return { ok: false, detail: `Expected "${cut(e.stdout, 80)}", got "${cut(shown, 120)}".${note}` };
  // Matched against the output without the line break at its end, so that "^$" style patterns cannot match the empty last line.
  if (e.matches !== undefined && !new RegExp(e.matches, 'm').test(shown)) return { ok: false, detail: `Expected output matching ${cut(e.matches, 80)}, got "${cut(shown, 120)}".${note}` };
  if (e.atLeast !== undefined || e.atMost !== undefined) {
    const value = /^-?\d+(\.\d+)?$/.test(shown) ? Number(shown) : NaN;
    if (Number.isNaN(value)) return { ok: false, detail: `Expected a number, got "${cut(shown, 120)}".${note}` };
    if (e.atLeast !== undefined && value < e.atLeast) return { ok: false, detail: `Expected at least ${e.atLeast}, got ${value}.` };
    if (e.atMost !== undefined && value > e.atMost) return { ok: false, detail: `Expected at most ${e.atMost}, got ${value}.` };
  }
  return { ok: true, detail: shown === '' ? 'As expected.' : `As expected: ${cut(shown, 120)}` };
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The real runner, used by the workflow. It is never called in the tests.
 * No shell: `file` is started directly with `args`.
 */
export function defaultRunner(file, args, { cwd, timeoutMs = 60_000, env = {}, input } = {}) {
  return new Promise((resolve) => {
    const LIMIT = 4 * 1024 * 1024;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    let child;
    try {
      child = spawn(file, args, { cwd, env, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: 127, stdout: '', stderr: String(error.message), timedOut: false, missing: true });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      if (stdout.length < LIMIT) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < LIMIT) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => done({ code: error.code === 'ENOENT' ? 127 : 1, stdout, stderr: stderr || String(error.message), timedOut, missing: error.code === 'ENOENT' }));
    child.on('close', (code) => done({ code: code ?? (timedOut ? 124 : 1), stdout, stderr, timedOut }));
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

/**
 * Runs the live stage.
 *
 * @param {{
 *   plan: object|undefined,            task.json "infra" (company-authored)
 *   repoDir: string,                   the student's checkout (or a scratch copy of it)
 *   runner?: Function,                 runner(file, args, { cwd, timeoutMs, env, input }) -> { code, stdout, stderr, timedOut }
 *   dangerous?: { file: string, line: number, what: string }[],   host access found by the static rules
 *   clock?: () => number,              milliseconds; injectable so durations are deterministic in tests
 *   scratchDir: string,                a folder outside the checkout for the kubeconfig
 *   harnessDir?: string|null,          the company's folder with harness manifests for this task
 *   env?: Record<string,string|undefined>,   where PATH, HOME and DOCKER_HOST are read from
 *   sleep?: (ms: number) => Promise<void>,
 *   log?: (line: string) => void
 * }} input
 */
export async function runInfraLive({ plan, repoDir, runner = defaultRunner, dangerous = [], clock = Date.now, scratchDir, harnessDir = null, env = process.env, sleep = defaultSleep, log = () => {} }) {
  const started = clock();
  const stages = [];
  const commands = [];
  let mainFile = '';
  const finish = (status, summary, extra = {}) => ({
    status, summary, durationMs: clock() - started, stages,
    control: { status: 'skipped', detail: '' }, assertions: [], criteria: [], refused: [], mainFile, commands,
    ...extra,
  });

  if (plan === undefined || plan === null) return finish('skipped', 'This task has no live infrastructure check.');
  const problems = validateInfraPlan(plan);
  if (problems.length) {
    stages.push({ id: 'plan', status: 'neutral', durationMs: 0, detail: cut(problems.join(' ')) });
    return finish('neutral', `The live check could not run because the task's plan is not valid: ${cut(problems[0], 200)}`);
  }
  if (typeof repoDir !== 'string' || typeof scratchDir !== 'string') {
    stages.push({ id: 'plan', status: 'neutral', durationMs: 0, detail: 'The verifier did not say where the checkout and the scratch folder are.' });
    return finish('neutral', 'The live check could not run: the verifier did not say where the checkout and the scratch folder are.');
  }
  mainFile = mainFileOf(plan, repoDir);

  // Nothing is started when a file asks for host access. No command runs at all.
  const refused = [];
  for (const item of [...dangerous, ...scanForHostAccess(plan, repoDir)]) {
    if (!item || typeof item.file !== 'string') continue;
    if (!refused.some((r) => r.file === item.file && r.line === item.line)) refused.push({ file: item.file, line: Math.max(1, Math.trunc(item.line ?? 1)), what: String(item.what ?? 'host access') });
  }
  refused.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
  if (refused.length) {
    const where = refused.slice(0, 5).map((r) => `${r.file} line ${r.line} (${r.what})`).join('; ');
    stages.push({ id: 'safety', status: 'fail', durationMs: 0, detail: cut(`Not started. ${where}`) });
    return finish('fail', `The live check was not run: ${refused.length === 1 ? 'a file asks' : `${refused.length} places ask`} for access to the host machine (${cut(where, 160)}).`, { refused });
  }

  const timeouts = { ...DEFAULT_TIMEOUTS, ...(plan.timeouts ?? {}) };
  const variables = variablesOf(plan);
  const cleanEnv = minimalEnv(env, scratchDir);
  const hidden = Object.entries(env).filter(([key, value]) => SECRET_NAME.test(key) && typeof value === 'string' && value.length >= 8).map(([, value]) => value);
  const scrub = (text) => hidden.reduce((t, secret) => t.split(secret).join('[hidden]'), String(text ?? ''));
  let outOfTime = false;

  /** One external command. Everything goes through here. */
  const exec = async (file, args, { timeoutSeconds, input, ignoreBudget = false } = {}) => {
    let timeoutMs = Math.round((timeoutSeconds ?? 60) * 1000);
    if (!ignoreBudget) {
      const left = timeouts.totalSeconds * 1000 - (clock() - started);
      if (left <= 0) {
        outOfTime = true;
        return { code: 124, stdout: '', stderr: '', timedOut: true };
      }
      timeoutMs = Math.min(timeoutMs, left);
    }
    commands.push([file, ...args].join(' '));
    log(`$ ${[file, ...args].join(' ')}`);
    const options = { cwd: repoDir, timeoutMs, env: { ...cleanEnv } };
    if (input !== undefined) options.input = input;
    const r = (await runner(file, args, options)) ?? {};
    return {
      code: Number.isInteger(r.code) ? r.code : 1,
      stdout: scrub(r.stdout), stderr: scrub(r.stderr),
      timedOut: Boolean(r.timedOut), missing: Boolean(r.missing) || r.code === 127,
    };
  };

  /** A command written in the plan: tokenised here, never given to a shell. */
  const execPlan = async (step, kind, defaultSeconds) => {
    if (step.settleSeconds) await sleep(Math.round(step.settleSeconds * 1000));
    const { segments } = checkCommand(step.run, kind, variables);
    const timeoutSeconds = step.timeoutSeconds ?? defaultSeconds;
    const first = await exec(segments[0][0], segments[0].slice(1), { timeoutSeconds });
    if (segments.length === 1) return first;
    // The pipe. A failed read must never look like "nothing found", so the filter only runs on a successful read.
    if (first.timedOut) return { ...first, stdout: '' };
    if (first.code !== 0) return { code: first.code, stdout: '', stderr: first.stderr, timedOut: false, readFailed: true, readCode: first.code };
    return exec(segments[1][0], segments[1].slice(1), { timeoutSeconds: 15, input: first.stdout });
  };

  const stage = async (id, work) => {
    const t = clock();
    let out;
    try {
      out = await work();
    } catch (error) {
      out = { status: 'neutral', detail: `The harness stopped with an error: ${cut(scrub(error?.message ?? String(error)), 200)}`, threw: true };
    }
    // A step cut short by the overall budget says nothing about the student's work.
    if (outOfTime && out.status === 'fail') out = { status: 'neutral', detail: `The ${timeouts.totalSeconds} second budget of the live check ran out here.` };
    stages.push({ id, status: out.status, durationMs: clock() - t, detail: cut(scrub(out.detail ?? '')) });
    return out;
  };
  const why = (r) => (r.timedOut ? 'It did not finish in time.' : tail(r.stderr || r.stdout) || `Exit code ${r.code}.`);

  const live = { container: false, compose: false, cluster: false };
  const compose = plan.mode === 'compose' ? ['compose', '-p', plan.compose.project, '-f', plan.compose.file] : null;
  const harnessFiles = plan.mode === 'compose' ? plan.compose.harnessFiles ?? [] : plan.mode === 'kind' ? plan.kind.harnessManifests ?? [] : [];
  const kubeconfig = cleanEnv.KUBECONFIG;

  const body = async () => {
    // 1. Preflight: the tools must be there. A missing tool is our problem, not the student's.
    const pre = await stage('preflight', async () => {
      try {
        mkdirSync(scratchDir, { recursive: true });
      } catch {
        return { status: 'neutral', detail: 'The scratch folder could not be created.' };
      }
      const checks = [['docker', ['version']]];
      if (plan.mode === 'compose') checks.push(['docker', ['compose', 'version']]);
      if (plan.mode === 'kind') checks.push(['kind', ['version']], ['kubectl', ['version', '--client']]);
      for (const [file, args] of checks) {
        const r = await exec(file, args, { timeoutSeconds: timeouts.preflightSeconds });
        if (r.code !== 0 || r.timedOut) return { status: 'neutral', detail: `"${[file, ...args].join(' ')}" did not work on this runner. ${why(r)}` };
      }
      if (harnessFiles.length) {
        if (!harnessDir) return { status: 'neutral', detail: 'The plan names harness files, but the verifier was not told where they are.' };
        for (const name of harnessFiles) if (!existsSync(join(harnessDir, name))) return { status: 'neutral', detail: `The harness file ${name} is missing from the verifier.` };
      }
      return { status: 'pass', detail: 'The tools this check needs are present.' };
    });
    if (pre.status !== 'pass') return { status: 'neutral', summary: `The live check could not run on this runner. ${pre.detail}` };

    // 2. Build.
    const build = await stage('build', async () => {
      if (plan.image) {
        const dockerfile = plan.image.dockerfile ?? 'Dockerfile';
        const context = plan.image.context ?? '.';
        for (const path of [dockerfile, context]) {
          const { problem } = resolveInside(repoDir, path);
          if (problem) return { status: 'fail', detail: `The image was not built: ${problem}.` };
        }
        const r = await exec('docker', ['build', '-t', plan.image.tag, '-f', dockerfile, context], { timeoutSeconds: timeouts.buildSeconds });
        if (r.missing) return { status: 'neutral', detail: `docker could not be started. ${why(r)}` };
        if (r.code !== 0 || r.timedOut) return { status: 'fail', detail: r.timedOut ? `The image did not build within ${timeouts.buildSeconds} seconds.` : `The image did not build. ${why(r)}` };
        for (const extra of plan.image.extraTags ?? []) {
          const t = await exec('docker', ['tag', plan.image.tag, extra], { timeoutSeconds: 30 });
          if (t.code !== 0 || t.timedOut) return { status: 'neutral', detail: `The built image could not be given the tag ${extra}. ${why(t)}` };
        }
        return { status: 'pass', detail: `Built ${plan.image.tag}.` };
      }
      if (plan.mode === 'compose') {
        const { problem } = resolveInside(repoDir, plan.compose.file);
        if (problem) return { status: 'fail', detail: `The stack was not built: ${problem}.` };
        const r = await exec('docker', [...compose, 'build'], { timeoutSeconds: timeouts.buildSeconds });
        if (r.code !== 0 || r.timedOut) return { status: 'fail', detail: r.timedOut ? `The stack did not build within ${timeouts.buildSeconds} seconds.` : `The stack did not build. ${why(r)}` };
        return { status: 'pass', detail: 'Built the images of the stack.' };
      }
      return { status: 'skipped', detail: 'This plan builds no image.' };
    });
    if (build.status === 'fail') return { status: 'fail', summary: `The live check failed at the build. ${build.detail}` };
    if (build.status === 'neutral') return { status: 'neutral', summary: `The live check could not judge the work. ${build.detail}` };

    // 3. Start.
    const start = await stage('start', async () => {
      if (plan.mode === 'image') {
        if (!plan.image.run) return { status: 'skipped', detail: 'The plan inspects the image without starting it.' };
        const run = plan.image.run;
        const args = ['run', '-d', '--name', run.name, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '256', '--memory', '512m'];
        for (const port of run.ports ?? []) args.push('-p', port);
        for (const [key, value] of Object.entries(run.env ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))) args.push('-e', `${key}=${value}`);
        args.push(plan.image.tag);
        live.container = true;
        const r = await exec('docker', args, { timeoutSeconds: timeouts.upSeconds });
        if (r.code !== 0 || r.timedOut) return { status: 'fail', detail: `The container did not start. ${why(r)}` };
        return { status: 'pass', detail: `Started the container ${run.name}.` };
      }
      if (plan.mode === 'compose') {
        const escape = escapingPath(plan, repoDir);
        if (escape) return { status: 'fail', detail: `The stack was not started: ${escape}.` };
        const files = [...compose];
        for (const name of harnessFiles) files.push('-f', join(harnessDir, name));
        live.compose = true;
        const r = await exec('docker', [...files, 'up', '-d', '--wait'], { timeoutSeconds: timeouts.upSeconds });
        if (r.code !== 0 || r.timedOut) return { status: 'fail', detail: r.timedOut ? `The stack was not healthy within ${timeouts.upSeconds} seconds.` : `The stack did not come up healthy. ${why(r)}` };
        return { status: 'pass', detail: 'The stack is up and its health checks pass.' };
      }
      // kind
      const escape = escapingPath(plan, repoDir);
      if (escape) return { status: 'fail', detail: `The manifests were not applied: ${escape}.` };
      const create = ['create', 'cluster', '--name', plan.kind.clusterName, '--kubeconfig', kubeconfig, '--wait', '120s'];
      if (plan.kind.nodeImage) create.push('--image', plan.kind.nodeImage);
      live.cluster = true;
      let r = await exec('kind', create, { timeoutSeconds: timeouts.upSeconds });
      if (r.code !== 0 || r.timedOut) return { status: 'neutral', detail: `The throwaway cluster could not be created. ${why(r)}` };
      if (plan.kind.loadImage && plan.image) {
        r = await exec('kind', ['load', 'docker-image', plan.image.tag, ...(plan.image.extraTags ?? []), '--name', plan.kind.clusterName], { timeoutSeconds: timeouts.upSeconds });
        if (r.code !== 0 || r.timedOut) return { status: 'neutral', detail: `The image could not be loaded into the cluster. ${why(r)}` };
      }
      if (plan.kind.namespace !== 'default') {
        r = await exec('kubectl', ['create', 'namespace', plan.kind.namespace], { timeoutSeconds: 30 });
        if (r.code !== 0 || r.timedOut) return { status: 'neutral', detail: `The namespace could not be created. ${why(r)}` };
      }
      for (const m of plan.kind.manifests) {
        r = await exec('kubectl', ['apply', '-n', plan.kind.namespace, '-f', m], { timeoutSeconds: 60 });
        if (r.code !== 0 || r.timedOut) return { status: 'fail', detail: `The cluster did not accept ${m}. ${why(r)}` };
      }
      return { status: 'pass', detail: `Applied ${plan.kind.manifests.join(', ')} in the namespace ${plan.kind.namespace}.` };
    });
    if (start.status === 'fail') return { status: 'fail', summary: `The live check failed at the start. ${start.detail}` };
    if (start.status === 'neutral') return { status: 'neutral', summary: `The live check could not judge the work. ${start.detail}` };

    // 4. The company's own harness objects (a prober, for instance). Kind only: Compose takes them as extra files above.
    if (plan.mode === 'kind' && harnessFiles.length) {
      const harness = await stage('harness', async () => {
        for (const name of harnessFiles) {
          const r = await exec('kubectl', ['apply', '-n', plan.kind.namespace, '-f', join(harnessDir, name)], { timeoutSeconds: 60 });
          if (r.code !== 0 || r.timedOut) return { status: 'neutral', detail: `The harness file ${name} could not be applied. ${why(r)}` };
        }
        return { status: 'pass', detail: `Applied ${harnessFiles.length === 1 ? 'the harness file' : `${harnessFiles.length} harness files`}.` };
      });
      if (harness.status !== 'pass') return { status: 'neutral', summary: `The live check could not judge the work. ${harness.detail}` };
    }

    // 5. Readiness.
    const ready = await stage('ready', async () => {
      for (const [index, step] of (plan.ready ?? []).entries()) {
        const r = await execPlan(step, 'read', timeouts.readySeconds);
        if (r.code !== 0 || r.timedOut || r.readFailed) {
          const label = step.title ?? `Readiness step ${index + 1}`;
          return { status: step.harness ? 'neutral' : 'fail', detail: `${label} did not succeed. ${why(r)}` };
        }
      }
      return { status: 'pass', detail: (plan.ready ?? []).length ? 'The system reported ready.' : 'The plan has no readiness step.' };
    });
    if (ready.status === 'fail') return { status: 'fail', summary: `The live check failed: the system did not become ready. ${ready.detail}` };
    if (ready.status === 'neutral') return { status: 'neutral', summary: `The live check could not judge the work. ${ready.detail}` };

    // 6. The control, before anything is changed. If it does not hold on the untouched system,
    //    the harness cannot tell a fault from noise, so nothing is judged.
    let control = { status: 'pass', detail: '' };
    const controlStage = await stage('control', async () => {
      const notes = [];
      for (const step of controlList(plan)) {
        const r = await execPlan(step, 'read', timeouts.assertionSeconds);
        const verdict = checkExpectation(step.expect, r);
        if (!verdict.ok) {
          control = { status: 'fail', detail: cut(scrub(`${step.title}: ${verdict.detail}`)) };
          return { status: 'neutral', detail: control.detail };
        }
        notes.push(`${step.title}: ${verdict.detail}`);
      }
      control = { status: 'pass', detail: cut(scrub(notes.join(' '))) };
      return { status: 'pass', detail: control.detail };
    });
    if (controlStage.threw) control = { status: 'fail', detail: controlStage.detail };
    if (controlStage.status !== 'pass') {
      return { status: 'neutral', control, summary: 'The live check could not judge the work: the control did not hold on the untouched system, so a failure could not be told from noise.' };
    }

    // 7. Actions and assertions.
    const assertions = [];
    let harnessFault = null;
    const judge = async (step) => {
      const r = await execPlan(step, 'read', timeouts.assertionSeconds);
      const verdict = checkExpectation(step.expect, r);
      assertions.push({ id: step.id, criterion: step.criterion, title: step.title, status: verdict.ok ? 'pass' : 'fail', detail: cut(scrub(verdict.detail)) });
    };
    for (const action of plan.actions ?? []) {
      const acted = await stage(`action:${action.id}`, async () => {
        const r = await execPlan(action, 'action', timeouts.actionSeconds);
        if (r.code !== 0 || r.timedOut) return { status: 'neutral', detail: `${action.title ?? action.id} could not be carried out. ${why(r)}` };
        return { status: 'pass', detail: `${action.title ?? action.id}: done.` };
      });
      if (acted.status !== 'pass') {
        harnessFault = acted.detail;
        break;
      }
      const judged = await stage(`assertions:${action.id}`, async () => {
        const mine = plan.assertions.filter((a) => a.after === action.id);
        for (const step of mine) await judge(step);
        return { status: 'pass', detail: `${mine.length} read after ${action.id}.` };
      });
      if (judged.threw) {
        harnessFault = judged.detail;
        break;
      }
    }
    if (!harnessFault) {
      const judged = await stage('assertions', async () => {
        const rest = plan.assertions.filter((a) => a.after === undefined);
        for (const step of rest) await judge(step);
        return { status: 'pass', detail: `${rest.length} read at the end.` };
      });
      if (judged.threw) harnessFault = judged.detail;
    }
    if (harnessFault) return { status: 'neutral', control, summary: `The live check could not judge the work. ${harnessFault}` };
    // Keep the plan's order in the report, whatever order the checks ran in.
    const order = new Map(plan.assertions.map((a, index) => [a.id, index]));
    assertions.sort((a, b) => order.get(a.id) - order.get(b.id));
    const criteria = [];
    for (const a of assertions) {
      let entry = criteria.find((c) => c.criterion === a.criterion);
      if (!entry) criteria.push((entry = { criterion: a.criterion, status: 'pass', failed: [], total: 0 }));
      entry.total++;
      if (a.status === 'fail') {
        entry.status = 'fail';
        entry.failed.push(a);
      }
    }
    criteria.sort((a, b) => Number(a.criterion.slice(1)) - Number(b.criterion.slice(1)));
    const shaped = criteria.map((c) => ({
      criterion: c.criterion,
      status: c.status,
      detail: cut(c.status === 'pass' ? `${c.total === 1 ? 'The live check' : `All ${c.total} live checks`} for this criterion held.` : c.failed.map((a) => `${a.title}: ${a.detail}`).join(' ')),
    }));
    const failed = assertions.filter((a) => a.status === 'fail');
    return failed.length
      ? { status: 'fail', control, assertions, criteria: shaped, summary: `The live check failed: ${failed.length} of ${assertions.length} assertions did not hold (${failed.map((a) => a.id).join(', ')}).` }
      : { status: 'pass', control, assertions, criteria: shaped, summary: `The live check passed: all ${assertions.length} assertions held after a clean control run.` };
  };

  let outcome;
  try {
    outcome = await body();
    if (outOfTime) {
      outcome = { status: 'neutral', control: outcome.control, summary: `The live check ran out of its ${timeouts.totalSeconds} second budget before it could finish, so the work was not judged.` };
    }
  } catch (error) {
    outcome = { status: 'neutral', summary: `The live check stopped with an error in the harness: ${cut(scrub(error?.message ?? String(error)), 200)}` };
  } finally {
    // 8. Teardown, always. A failure here is reported and never changes the verdict.
    if (live.container || live.compose || live.cluster) {
      const t = clock();
      let status = 'pass';
      let detail = 'Everything this check started was removed.';
      try {
        let r;
        if (live.container) r = await exec('docker', ['rm', '-f', plan.image.run.name], { timeoutSeconds: timeouts.teardownSeconds, ignoreBudget: true });
        else if (live.compose) r = await exec('docker', [...compose, 'down', '-v', '--remove-orphans'], { timeoutSeconds: timeouts.teardownSeconds, ignoreBudget: true });
        else r = await exec('kind', ['delete', 'cluster', '--name', plan.kind.clusterName, '--kubeconfig', kubeconfig], { timeoutSeconds: timeouts.teardownSeconds, ignoreBudget: true });
        if (r.code !== 0 || r.timedOut) {
          status = 'fail';
          detail = `Cleaning up did not succeed. ${why(r)}`;
        }
      } catch (error) {
        status = 'fail';
        detail = `Cleaning up stopped with an error: ${cut(scrub(error?.message ?? String(error)), 200)}`;
      }
      stages.push({ id: 'teardown', status, durationMs: clock() - t, detail: cut(scrub(detail)) });
    }
  }
  return finish(outcome.status, cut(outcome.summary, 400), {
    control: outcome.control ?? { status: 'skipped', detail: '' },
    assertions: outcome.assertions ?? [],
    criteria: outcome.criteria ?? [],
  });
}

// ---------------------------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------------------------

function fallbackMainFile(plan) {
  if (plan?.mode === 'compose') return plan.compose?.file ?? 'compose.yaml';
  if (plan?.mode === 'kind') return plan.kind?.manifests?.[0] ?? 'k8s';
  return plan?.image?.dockerfile ?? 'Dockerfile';
}

/**
 * What a result gives rise to, before the rule metadata is added. Shared by infraFindings()
 * and by the two rules in rules/infra-live.mjs, so both always say the same thing.
 * @returns {{ rule: 'assertionFailed'|'runRefused', file: string, line: number, evidence: string, title: string }[]}
 */
export function liveFindingItems(result, plan) {
  if (!result || typeof result !== 'object') return [];
  const items = [];
  for (const r of result.refused ?? []) {
    items.push({ rule: 'runRefused', file: r.file, line: r.line, evidence: `${r.file} line ${r.line}: ${r.what}`, title: shorten(`The live check was not run: this file asks for ${r.what}`, 110) });
  }
  if (result.status === 'fail') {
    const file = result.mainFile || fallbackMainFile(plan);
    for (const a of result.assertions ?? []) {
      if (a.status !== 'fail') continue;
      items.push({ rule: 'assertionFailed', file, line: 1, evidence: `${a.title}. ${a.detail}`, title: `Live check ${a.id} for ${a.criterion} did not hold: ${shorten(a.title, 64)}` });
    }
  }
  return items;
}

/** Findings in the contract's shape for a live result. */
export function infraFindings(result, plan) {
  return liveFindingItems(result, plan).map((item) => {
    const meta = LIVE_RULES[item.rule];
    return {
      rule: meta.id, category: meta.category, severity: meta.severity, blocking: meta.blocking,
      title: item.title, file: item.file, line: item.line, endLine: item.line,
      evidence: cut(item.evidence, 240), why: meta.why, fix: meta.fix,
    };
  });
}
