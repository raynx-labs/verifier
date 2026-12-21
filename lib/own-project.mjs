// The own project stage. An intern proposes a tool of their own with numbered requirements (R1..Rn)
// and benchmarks (B1..Bn), then builds it in their own repository, which starts from the task
// package. There are no held-out tests for an own project: the work is judged on its own tests and
// benchmarks, run here by the verifier, with no model and nothing self-reported.
//
// What is checked, in this order:
//   1. Each requirement has a test that names it: its id as a whole word in a test file.
//   2. The tests fail on the base (the first commit, the package with no code) and pass on the head.
//      The head result is the unit_tests command the commands stage ran. For the base, the files of
//      the base commit are written to a second scratch folder, the head's test files are laid over
//      them, and the install and unit_tests commands run there with the same runner.
//   3. Each benchmark command runs on the head scratch copy, without the network, for at most 300 s.
//      The value is the last line `rx-bench: <number>` it prints; with no such line and a time unit,
//      the median wall time of three runs; otherwise nothing is measured and the benchmark fails.
//   4. The bar of the project's type (cli, frontend, mobile, tool).
//
// The rules in ../rules/own-project.mjs turn what failed into findings. Nothing here throws on a
// failed command: only a task.json that does not describe an own project correctly stops the run.

import { copyFileSync, lstatSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { writeCommitTo } from './git.mjs';
import { NEVER_COPIED, installBlockers, isFetchOnlyInstall, refuseCommand } from './sandbox.mjs';

export const OWN_PROJECT_KIND = 'own_project';
export const OWN_PROJECT_TYPES = Object.freeze(['cli', 'frontend', 'mobile', 'tool']);
export const BENCHMARK_OPS = Object.freeze(['<=', '<', '>=', '>']);
export const OWN_STATUSES = Object.freeze(['pass', 'fail', 'not_run']);
export const MEASURE_HOWS = Object.freeze(['printed', 'wall_time', 'none']);
/** Time units the verifier can measure itself, as milliseconds per unit. */
export const TIME_UNITS = Object.freeze({ ms: 1, s: 1000 });
export const BENCHMARK_SECONDS = 300;
/** --help and an unknown option answer at once; a CLI that waits this long is stuck. */
export const PROBE_SECONDS = 120;
export const WALL_TIME_RUNS = 3;
export const MAX_REQUIREMENTS = 60;
export const MAX_BENCHMARKS = 60;
const DEFAULT_COMMAND_SECONDS = 600;
export const RX_BENCH_LINE = /^rx-bench:\s*(-?\d+(\.\d+)?)\s*$/;
export const UNKNOWN_OPTION = '--rx-no-such-option';
const REQUIREMENT_ID = /^R\d{1,4}$/;
const BENCHMARK_ID = /^B\d{1,4}$/;

export const OWN_RULE_IDS = Object.freeze({
  untested: 'tests.own-requirement-untested',
  passOnBase: 'tests.own-tests-pass-on-base',
  failOnHead: 'tests.own-tests-fail-on-head',
  benchmarkFailed: 'tests.own-benchmark-failed',
  benchmarkMissed: 'tests.own-benchmark-missed',
  typeBar: 'tests.own-type-bar',
});

/** The words of each rule. The rules file and the findings both use these. */
export const OWN_TEXT = Object.freeze({
  [OWN_RULE_IDS.untested]: {
    title: 'A requirement of the project has no test that names it',
    why: 'Each requirement needs a test that shows it works. The verifier finds that test by the requirement id written in a test file.',
    fix: "Name the requirement in a test, for example `test('R2: exits with code 2 on an unclosed quote', ...)`.",
  },
  [OWN_RULE_IDS.passOnBase]: {
    title: 'The tests pass on the first commit, before the project had any code',
    why: 'The tests passed with the code of the first commit, so they do not check anything the project added.',
    fix: "Write tests that call the project's code and check its results. Run them on your first commit to see them fail there.",
  },
  [OWN_RULE_IDS.failOnHead]: {
    title: 'The tests fail on the latest commit',
    why: 'An own project is judged on its own tests. They have to pass on the commit you push.',
    fix: 'Run the test command on your machine, repair the code or the test that fails, and push again.',
  },
  [OWN_RULE_IDS.benchmarkFailed]: {
    title: 'A benchmark command did not run to the end',
    why: `The verifier runs each benchmark command itself, without the network, for at most ${BENCHMARK_SECONDS} seconds. This one ended with an error or ran out of time, so nothing was measured.`,
    fix: `Run the benchmark command from a fresh clone with the network off and repair what stops it. Keep it under ${BENCHMARK_SECONDS} seconds.`,
  },
  [OWN_RULE_IDS.benchmarkMissed]: {
    title: 'A benchmark did not meet its target',
    why: 'The verifier ran the benchmark command itself and compared the number it measured with the target in your proposal.',
    fix: 'Improve the part of the code the benchmark measures, run the benchmark again on your machine, and push when it meets the target.',
  },
  [OWN_RULE_IDS.typeBar]: {
    title: 'The project does not meet the bar for its type',
    why: 'Every own project meets a small bar for its type: a CLI answers --help and refuses an unknown option, a front end builds and passes its accessibility check, a mobile app builds, and a tool passes its tests and benchmarks.',
    fix: 'Read the title of the finding, repair that one point, and push again.',
  },
});

/** Words for each item of a type's bar: the title of its finding and what to do. */
const BAR_TEXT = {
  cli_help: { title: 'The CLI does not print help for --help', fix: 'Make `<run> --help` print how to use the CLI and exit with code 0.' },
  cli_error_exit: { title: 'The CLI does not refuse an unknown option', fix: 'Make the CLI print what went wrong and exit with a code other than 0 when it gets an option it does not know.' },
  linux: { title: 'The CLI was not checked on Linux', fix: 'The official run is on Linux. Ask for an official run.' },
  build: { title: 'The build did not pass', fix: 'Run the build command from a fresh clone with the network off and repair what fails.' },
  a11y: { title: 'The accessibility check did not pass', fix: 'Run the accessibility command on your machine and repair what it reports, such as missing labels, low contrast or images with no alt text.' },
  tests: { title: 'The unit tests of the tool did not pass', fix: 'Run the test command on your machine, repair what fails, and push again.' },
  benchmark: { title: 'The tool does not meet all of its benchmarks', fix: 'A tool needs at least one benchmark, and every benchmark has to meet its target.' },
  type: { title: 'The project type is not one the verifier knows', fix: 'Ask the studio to correct the type of the project on the platform.' },
};

const TYPE_NAMES = { cli: 'CLI', frontend: 'Front end', mobile: 'Mobile', tool: 'Tool' };

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const short = (command) => String(command ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);

export function isOwnProject(task) {
  return task?.kind === OWN_PROJECT_KIND;
}

/**
 * What is wrong with the `ownProject` block of an own project's task.json, or null when it is usable.
 * A mistake here is the studio's (AutoQC approved the proposal), so the run stops on it.
 */
export function ownProjectProblem(task) {
  const own = task?.ownProject;
  if (!own || typeof own !== 'object' || Array.isArray(own)) return 'an own project needs an "ownProject" object.';
  if (!OWN_PROJECT_TYPES.includes(own.type)) return `ownProject.type must be one of ${OWN_PROJECT_TYPES.join(', ')}.`;
  if (!Array.isArray(own.requirements) || own.requirements.length === 0) return 'ownProject.requirements must list at least one requirement.';
  if (own.requirements.length > MAX_REQUIREMENTS) return `ownProject.requirements may list at most ${MAX_REQUIREMENTS} requirements.`;
  const seen = new Set();
  for (const [i, r] of own.requirements.entries()) {
    if (!r || typeof r.id !== 'string' || !REQUIREMENT_ID.test(r.id)) return `ownProject.requirements[${i}].id must look like R1.`;
    if (seen.has(r.id)) return `ownProject.requirements lists ${r.id} twice.`;
    seen.add(r.id);
    if (typeof r.text !== 'string') return `ownProject.requirements[${i}].text must be text.`;
  }
  if (!Array.isArray(own.benchmarks)) return 'ownProject.benchmarks must be a list.';
  if (own.benchmarks.length > MAX_BENCHMARKS) return `ownProject.benchmarks may list at most ${MAX_BENCHMARKS} benchmarks.`;
  for (const [i, b] of own.benchmarks.entries()) {
    const at = `ownProject.benchmarks[${i}]`;
    if (!b || typeof b.id !== 'string' || !BENCHMARK_ID.test(b.id)) return `${at}.id must look like B1.`;
    if (seen.has(b.id)) return `ownProject.benchmarks lists ${b.id} twice.`;
    seen.add(b.id);
    if (typeof b.command !== 'string' || b.command.trim() === '') return `${at}.command must be a command.`;
    if (!b.target || !BENCHMARK_OPS.includes(b.target.op)) return `${at}.target.op must be one of ${BENCHMARK_OPS.join(' ')}.`;
    if (typeof b.target.value !== 'number' || !Number.isFinite(b.target.value)) return `${at}.target.value must be a number.`;
    if (typeof b.target.unit !== 'string' || b.target.unit.trim() === '' || b.target.unit.length > 20) return `${at}.target.unit must be a unit such as ms, MB or req/s.`;
  }
  for (const key of ['run', 'a11y']) if (own[key] !== undefined && typeof own[key] !== 'string') return `ownProject.${key} must be text.`;
  return null;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Per requirement, the number of test files whose text names its id as a whole word (case-sensitive).
 * @returns {{ id: string, text: string, tests: number, status: 'pass'|'fail' }[]}
 */
export function requirementCoverage(project, requirements) {
  const tests = project.files((f) => f.isTest && !f.isPackageFile);
  return (requirements ?? []).map((r) => {
    const word = new RegExp(`\\b${escapeRegExp(r.id)}\\b`);
    const count = tests.filter((f) => word.test(f.text)).length;
    return { id: r.id, text: String(r.text ?? ''), tests: count, status: count > 0 ? 'pass' : 'fail' };
  });
}

/** The number on the last stdout line `rx-bench: <number>`, or null when there is none. */
export function printedValue(stdout) {
  let value = null;
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const m = RX_BENCH_LINE.exec(line.replace(/\r$/, ''));
    if (m) value = Number(m[1]);
  }
  return value !== null && Number.isFinite(value) ? value : null;
}

export function meetsTarget(measured, op, value) {
  if (typeof measured !== 'number' || !Number.isFinite(measured)) return false;
  if (op === '<=') return measured <= value;
  if (op === '<') return measured < value;
  if (op === '>=') return measured >= value;
  if (op === '>') return measured > value;
  return false;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const round = (n) => Math.round(n * 1000) / 1000;

function failure(result, seconds) {
  if (result.timedOut) return `did not finish within ${seconds} seconds`;
  if (result.code !== 0) return `ended with exit code ${result.code ?? 'none'}${result.error ? ` (${String(result.error).slice(0, 80)})` : ''}`;
  return null;
}

/**
 * Lays the head's test files over a folder that holds the base commit, at the same paths.
 * Only regular files of the checkout are copied; a path in a folder the scratch copy leaves out is skipped.
 */
export function layTestFiles(repo, project, destDir) {
  const root = resolve(repo);
  const dest = resolve(destDir);
  const laid = [];
  for (const file of project.files((f) => f.isTest && !f.isPackageFile)) {
    if (NEVER_COPIED.includes(file.path.split('/')[0])) continue;
    const source = resolve(root, file.path);
    const target = resolve(dest, file.path);
    const inSource = relative(root, source);
    const inDest = relative(dest, target);
    if (inSource.startsWith('..') || isAbsolute(inSource) || inDest.startsWith('..') || isAbsolute(inDest)) continue;
    let stat;
    try {
      stat = lstatSync(source);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    rmSync(target, { recursive: true, force: true });
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
    laid.push(file.path);
  }
  return laid;
}

async function runBenchmark(benchmark, { runner, cwd }) {
  const { id, command, target } = benchmark;
  const entry = { id, op: target.op, target: target.value, unit: target.unit, measured: null, how: 'none', status: 'fail', command, detail: '' };
  const refused = refuseCommand(command);
  if (refused) {
    entry.detail = `\`${short(command)}\` was not run. ${refused}`;
    entry.failed = true;
    return entry;
  }
  const timeoutMs = BENCHMARK_SECONDS * 1000;
  const first = await runner(command, { cwd, network: false, timeoutMs });
  const problem = failure(first, BENCHMARK_SECONDS);
  if (problem) {
    entry.detail = `\`${short(command)}\` ${problem}.`;
    entry.failed = true;
    return entry;
  }
  const printed = printedValue(first.stdout);
  if (printed !== null) {
    entry.measured = printed;
    entry.how = 'printed';
  } else if (Object.hasOwn(TIME_UNITS, target.unit)) {
    const times = [first.durationMs ?? 0];
    for (let run = 1; run < WALL_TIME_RUNS; run++) {
      const again = await runner(command, { cwd, network: false, timeoutMs });
      const failed = failure(again, BENCHMARK_SECONDS);
      if (failed) {
        entry.detail = `\`${short(command)}\` ${failed} on run ${run + 1} of ${WALL_TIME_RUNS}.`;
        entry.failed = true;
        return entry;
      }
      times.push(again.durationMs ?? 0);
    }
    entry.measured = round(median(times) / TIME_UNITS[target.unit]);
    entry.how = 'wall_time';
  } else {
    entry.detail = `No line \`rx-bench: <number>\` in the output of \`${short(command)}\`, and ${target.unit} is not a time the verifier can measure.`;
    entry.unmeasured = true;
    return entry;
  }
  entry.status = meetsTarget(entry.measured, target.op, target.value) ? 'pass' : 'fail';
  entry.detail = `Measured ${entry.measured} ${target.unit}, target ${target.op} ${target.value} ${target.unit}.`;
  return entry;
}

async function probe(runner, command, cwd, seconds) {
  const refused = refuseCommand(command);
  if (refused) return { refused };
  return runner(command, { cwd, network: false, timeoutMs: seconds * 1000 });
}

async function typeBar(own, { runner, cwd, ran, commandResults, commands, benchmarks, platform }) {
  const notRun = (id) => ({ id, status: 'not_run', summary: 'Not run in this run: the verifier was started without the task commands.' });
  const items = [];
  if (own.type === 'cli') {
    const run = String(own.run ?? '').trim();
    if (!ran) items.push(notRun('cli_help'), notRun('cli_error_exit'));
    else if (!run) {
      items.push({ id: 'cli_help', status: 'fail', summary: 'The proposal names no command that starts the CLI, so --help could not be tried.' });
      items.push({ id: 'cli_error_exit', status: 'fail', summary: 'The proposal names no command that starts the CLI, so an unknown option could not be tried.' });
    } else {
      const help = await probe(runner, `${run} --help`, cwd, PROBE_SECONDS);
      if (help.refused) items.push({ id: 'cli_help', status: 'fail', summary: `\`${short(run)} --help\` was not run. ${help.refused}` });
      else {
        const problem = failure(help, PROBE_SECONDS);
        if (problem) items.push({ id: 'cli_help', status: 'fail', summary: `\`${short(run)} --help\` ${problem}.` });
        else if (String(help.stdout ?? '').trim() === '') items.push({ id: 'cli_help', status: 'fail', summary: `\`${short(run)} --help\` exited with code 0 and printed nothing on standard output.` });
        else items.push({ id: 'cli_help', status: 'pass', summary: `\`${short(run)} --help\` exited with code 0 and printed help.` });
      }
      const bad = await probe(runner, `${run} ${UNKNOWN_OPTION}`, cwd, PROBE_SECONDS);
      if (bad.refused) items.push({ id: 'cli_error_exit', status: 'fail', summary: `\`${short(run)} ${UNKNOWN_OPTION}\` was not run. ${bad.refused}` });
      else if (bad.timedOut) items.push({ id: 'cli_error_exit', status: 'fail', summary: `\`${short(run)} ${UNKNOWN_OPTION}\` did not finish within ${PROBE_SECONDS} seconds.` });
      else if (bad.code === 0) items.push({ id: 'cli_error_exit', status: 'fail', summary: `\`${short(run)} ${UNKNOWN_OPTION}\` exited with code 0. An unknown option needs an error exit.` });
      else items.push({ id: 'cli_error_exit', status: 'pass', summary: `\`${short(run)} ${UNKNOWN_OPTION}\` exited with code ${bad.code ?? 'none'}.` });
    }
    if (!ran) items.push(notRun('linux'));
    else if (platform === 'linux') items.push({ id: 'linux', status: 'pass', summary: 'The checks ran on a Linux machine.' });
    else items.push({ id: 'linux', status: 'not_run', summary: `This run was on ${platform}. The official run is on Linux.` });
  } else if (own.type === 'frontend' || own.type === 'mobile') {
    if (!commands.build) items.push({ id: 'build', status: 'fail', summary: 'The project has no build command.' });
    else if (!ran) items.push(notRun('build'));
    else if (commandResults.build?.status === 'pass') items.push({ id: 'build', status: 'pass', summary: `\`${short(commands.build)}\` passed.` });
    else items.push({ id: 'build', status: 'fail', summary: commandResults.build ? `\`${short(commands.build)}\` did not pass. See the build check.` : `\`${short(commands.build)}\` was not run.` });
    if (own.type === 'frontend') {
      const a11y = String(own.a11y ?? '').trim();
      if (!a11y) items.push({ id: 'a11y', status: 'fail', summary: 'The project has no accessibility check command.' });
      else if (!ran) items.push(notRun('a11y'));
      else {
        const result = await probe(runner, a11y, cwd, BENCHMARK_SECONDS);
        if (result.refused) items.push({ id: 'a11y', status: 'fail', summary: `\`${short(a11y)}\` was not run. ${result.refused}` });
        else {
          const problem = failure(result, BENCHMARK_SECONDS);
          items.push(problem ? { id: 'a11y', status: 'fail', summary: `\`${short(a11y)}\` ${problem}.` } : { id: 'a11y', status: 'pass', summary: `\`${short(a11y)}\` exited with code 0.` });
        }
      }
    }
  } else if (own.type === 'tool') {
    if (!ran) items.push(notRun('tests'));
    else if (commandResults.unit_tests?.status === 'pass') items.push({ id: 'tests', status: 'pass', summary: 'The unit tests passed on the latest commit.' });
    else items.push({ id: 'tests', status: 'fail', summary: commandResults.unit_tests ? 'The unit tests did not pass on the latest commit.' : 'The unit tests were not run.' });
    if (benchmarks.length === 0) items.push({ id: 'benchmark', status: 'fail', summary: 'The tool has no benchmark.' });
    else if (!ran) items.push(notRun('benchmark'));
    else {
      const met = benchmarks.filter((b) => b.status === 'pass').length;
      items.push({ id: 'benchmark', status: met === benchmarks.length ? 'pass' : 'fail', summary: `${met} of ${plural(benchmarks.length, 'benchmark')} met.` });
    }
  } else {
    items.push({ id: 'type', status: 'fail', summary: `The type "${String(own.type).slice(0, 20)}" is not one the verifier knows.` });
  }
  return items;
}

/** One line for the `own_project` check, at most 300 characters. */
export function ownProjectSummary(result, { ran }) {
  const reqs = result.requirements;
  const covered = reqs.filter((r) => r.status === 'pass').length;
  const parts = [`${covered} of ${plural(reqs.length, 'requirement')} ${reqs.length === 1 ? 'has' : 'have'} tests`];
  if (!ran) return `Not run in this run: the verifier was started without the task commands. ${parts[0]}.`.slice(0, 300);
  const { onBase, onHead } = result.tests;
  const base = onBase === 'fail' ? 'tests fail on the first commit' : onBase === 'pass' ? 'tests pass on the first commit' : 'tests not run on the first commit';
  const head = onHead === 'pass' ? 'pass now' : onHead === 'fail' ? 'fail now' : 'were not run now';
  parts.push(`${base} and ${head}`);
  const met = result.benchmarks.filter((b) => b.status === 'pass').length;
  parts.push(result.benchmarks.length ? `${met} of ${plural(result.benchmarks.length, 'benchmark')} met` : 'no benchmarks');
  const missed = result.typeBar.filter((t) => t.status !== 'pass').map((t) => t.id);
  const name = TYPE_NAMES[result.type] ?? 'Type';
  parts.push(missed.length ? `${name} bar not met (${missed.join(', ')})` : `${name} bar met`);
  const text = `${parts.join('; ')}.`;
  return (text.charAt(0).toUpperCase() + text.slice(1)).slice(0, 300);
}

/**
 * Runs the stage.
 *
 * @param {{
 *   task: object, project: import('./project.mjs').Project, repo: string, baseSha: string,
 *   copyDir: string|null, baseDir: string|null, runner: Function|null, runCommands: boolean,
 *   commandResults: Record<string, { status: string }>, commands: { install: string, build: string, unitTests: string },
 *   platform?: string,
 * }} input
 *   `copyDir` is the head scratch copy the commands stage used; `baseDir` an empty folder for the base.
 * @returns {Promise<{ ownProject: object, check: object }>} `ownProject` carries, beside the report's
 *   fields, the words the findings need (requirement text, benchmark commands and details); the report keeps only its own fields.
 */
export async function runOwnProject({ task, project, repo, baseSha, copyDir, baseDir, runner, runCommands, commandResults = {}, commands = {}, platform = process.platform }) {
  const own = task.ownProject;
  const ran = Boolean(runCommands && runner && copyDir);
  const requirements = requirementCoverage(project, own.requirements);

  // 2. Tests on the base and on the head.
  const tests = { base: baseSha, onBase: 'not_run', onHead: 'not_run', command: commands.unitTests ?? '', baseDetail: '', headDetail: '' };
  if (ran) {
    const head = commandResults.unit_tests?.status;
    tests.onHead = head === 'pass' ? 'pass' : head === 'fail' ? 'fail' : 'not_run';
    tests.headDetail = head === 'fail' ? `\`${short(commands.unitTests)}\` did not pass on the latest commit. See the unit tests check.` : '';
    const refused = commands.unitTests ? refuseCommand(commands.unitTests) : 'The task has no unit tests command.';
    if (refused) tests.baseDetail = `Not run on the first commit. ${refused}`;
    else if (baseDir) {
      writeCommitTo(repo, baseSha, baseDir, { skipTop: NEVER_COPIED });
      const laid = layTestFiles(repo, project, baseDir);
      if (commands.install && !refuseCommand(commands.install)) {
        const online = isFetchOnlyInstall(commands.install) && installBlockers(baseDir, commands.install).length === 0;
        await runner(commands.install, { cwd: baseDir, network: online, allowNetwork: online, timeoutMs: DEFAULT_COMMAND_SECONDS * 1000 });
      }
      const seconds = Number(task.commands?.unit_tests?.timeoutSeconds) > 0 ? Number(task.commands.unit_tests.timeoutSeconds) : DEFAULT_COMMAND_SECONDS;
      const result = await runner(commands.unitTests, { cwd: baseDir, network: false, timeoutMs: seconds * 1000 });
      const problem = failure(result, seconds);
      tests.onBase = problem ? 'fail' : 'pass';
      tests.baseDetail = problem
        ? `\`${short(commands.unitTests)}\` ${problem} on the first commit ${baseSha.slice(0, 12)}, as it should.`
        : `\`${short(commands.unitTests)}\` passed on the first commit ${baseSha.slice(0, 12)} with ${plural(laid.length, 'test file')} of the latest commit laid over it.`;
    }
  }

  // 3. Benchmarks.
  const benchmarks = [];
  for (const benchmark of own.benchmarks ?? []) {
    if (!ran) {
      benchmarks.push({ id: benchmark.id, op: benchmark.target.op, target: benchmark.target.value, unit: benchmark.target.unit, measured: null, how: 'none', status: 'not_run', command: benchmark.command, detail: 'Not run in this run.' });
      continue;
    }
    benchmarks.push(await runBenchmark(benchmark, { runner, cwd: copyDir }));
  }

  // 4. The type's bar.
  const bar = await typeBar(own, { runner, cwd: copyDir, ran, commandResults, commands, benchmarks, platform });

  const passed = ran
    && requirements.length > 0 && requirements.every((r) => r.status === 'pass')
    && tests.onBase === 'fail' && tests.onHead === 'pass'
    && benchmarks.every((b) => b.status === 'pass')
    && bar.every((t) => t.status === 'pass');
  const ownProject = { type: own.type, passed, judgedOn: 'own_tests', requirements, tests, benchmarks, typeBar: bar };
  const check = { id: 'own_project', status: !ran ? 'neutral' : passed ? 'pass' : 'fail', summary: ownProjectSummary(ownProject, { ran }), durationMs: 0 };
  return { ownProject, check };
}

/** Where a finding about an id points: its line in .studio/requirements.json, else task.json. */
function placeOf(project, id) {
  const file = ['.studio/requirements.json', 'task.json'].find((p) => project?.has?.(p)) ?? '.studio/requirements.json';
  const lines = project?.file?.(file)?.lines ?? [];
  const index = id ? lines.findIndex((line) => line.includes(`"${id}"`)) : -1;
  return { file, line: index >= 0 ? index + 1 : 1 };
}

/**
 * The findings the stage's result calls for, one rule id each. `own` is runOwnProject's `ownProject`
 * (or the report's field with the extra words left out: the findings then use shorter evidence).
 * @returns {{ rule: string, title: string, file: string, line: number, evidence: string, why: string, fix: string }[]}
 */
export function ownProjectFindings(own, { project = null, task = null } = {}) {
  if (!own) return [];
  const out = [];
  const add = (rule, id, title, evidence, fix) => {
    const text = OWN_TEXT[rule];
    out.push({ rule, ...placeOf(project, id), title, evidence: String(evidence || title), why: text.why, fix: fix ?? text.fix });
  };
  const textOf = (id) => own.requirements?.find((r) => r.id === id)?.text ?? task?.ownProject?.requirements?.find((r) => r.id === id)?.text ?? '';
  for (const r of own.requirements ?? []) {
    if (r.status === 'fail') add(OWN_RULE_IDS.untested, r.id, `Requirement ${r.id} has no test that names it`, `${r.id}: ${textOf(r.id)}`.trim());
  }
  if (own.tests?.onBase === 'pass') add(OWN_RULE_IDS.passOnBase, null, OWN_TEXT[OWN_RULE_IDS.passOnBase].title, own.tests.baseDetail || `The tests passed on the first commit ${String(own.tests.base ?? '').slice(0, 12)}.`);
  if (own.tests?.onHead === 'fail') add(OWN_RULE_IDS.failOnHead, null, OWN_TEXT[OWN_RULE_IDS.failOnHead].title, own.tests.headDetail || 'The unit tests did not pass on the latest commit.');
  for (const b of own.benchmarks ?? []) {
    if (b.status !== 'fail') continue;
    if (b.failed) add(OWN_RULE_IDS.benchmarkFailed, b.id, `Benchmark ${b.id} did not run to the end`, b.detail);
    else if (b.how === 'none') {
      add(OWN_RULE_IDS.benchmarkMissed, b.id, `Benchmark ${b.id} printed no number the verifier can read`, b.detail || `No line \`rx-bench: <number>\` in the output, and ${b.unit} is not a time the verifier can measure.`,
        `Print the result as a line \`rx-bench: <number>\` on standard output, with the number in ${b.unit}.`);
    } else add(OWN_RULE_IDS.benchmarkMissed, b.id, `Benchmark ${b.id} did not meet its target`, `Measured ${b.measured} ${b.unit}, target ${b.op} ${b.target} ${b.unit}`);
  }
  for (const item of own.typeBar ?? []) {
    if (item.status !== 'fail') continue;
    const words = BAR_TEXT[item.id] ?? { title: OWN_TEXT[OWN_RULE_IDS.typeBar].title, fix: OWN_TEXT[OWN_RULE_IDS.typeBar].fix };
    add(OWN_RULE_IDS.typeBar, 'type', words.title, item.summary, words.fix);
  }
  return out;
}

