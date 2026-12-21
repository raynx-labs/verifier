// One verifier run, from a checkout to the report. run.mjs is the command line around this.
//
// The order of work:
//   1. Read task.json and check its profile. A mistake there is the studio's, so the run stops.
//   2. Read Git: the commit, the base, the changed paths, the commits and the lines they added.
//   3. Read the files at both commits into the project model. Nothing is executed yet.
//   4. Integrity scan and AI session intake. Both only read.
//   5. On a scratch copy that holds none of the student's checking files: the task's commands
//      (install, build, lint, format, tests) and the held-out tests, all through one runner.
//      For an own project (task.json kind "own_project"), the own project stage follows the
//      commands: the tests on the first commit and on the head, the benchmarks and the type's bar
//      (lib/own-project.mjs). An own project has no held-out tests.
//   6. The live infrastructure stage, when the task has a plan and the caller asks for it.
//   7. Every rule, with what the stages produced.
//   8. The body `rx-verify/1` and report.md.
//
// Findings never make a run fail. Only a fault of the run itself does (task.json unreadable, the
// base commit missing, a report that does not match the schema), and then no report is written.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProfileError, resolveProfile, runRules } from './engine.mjs';
import { sketchOf } from './similarity.mjs';
import { addedLines, changedPaths, commitDate, commitOf, commitsBetween, filesAt, git, isRepository, lineCounts, resolveBase } from './git.mjs';
import { parseTestOutput, runHeldout } from './heldout.mjs';

/** Up to three failing test names for a check's summary, so the report says which tests to look at. */
export function failingList(names = [], max = 3) {
  const clean = names.map((n) => String(n).replace(/[\u0000-\u001f\u007f`]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)).filter(Boolean);
  if (!clean.length) return '';
  const shown = clean.slice(0, max).map((n) => `"${n}"`).join(', ');
  return clean.length > max ? `${shown} and ${clean.length - max} more` : shown;
}
import { fetchedHeldoutProblem, infraFetchResult, readFetchStatus, requireHeldoutRun } from './heldout-fetch.mjs';
import { runInfraLive } from './infra-live.mjs';
import { intakeAiSessions } from './ai-sessions.mjs';
import { OWN_RULE_IDS, isOwnProject, ownProjectProblem, runOwnProject } from './own-project.mjs';
import { scanIntegrity } from './integrity.mjs';
import { Project } from './project.mjs';
import { assembleReportWithNotes, renderMarkdown, verdict } from './report.mjs';
import { createRunner, installBlockers, isFetchOnlyInstall, refuseCommand, scratchCopy } from './sandbox.mjs';
import { RuntimeError, runtimeOf } from './runtimes.mjs';
import { sha256 } from './text.mjs';
import { validateReport } from '../schema.mjs';
import { RULES, RULES_VERSION } from '../rules/index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const VERIFIER_ROOT = resolve(HERE, '..');
export const VERIFIER_VERSION = JSON.parse(readFileSync(join(VERIFIER_ROOT, 'package.json'), 'utf8')).version;
/** The image of a task that names no runtime (runtimes.mjs). */
export const DEFAULT_IMAGE = 'node:20-bookworm-slim';
/** The task commands the verifier runs, in this order, after the install. */
export const COMMAND_CHECKS = ['build', 'lint', 'format', 'unit_tests', 'integration_tests'];
const TEST_CHECKS = new Set(['unit_tests', 'integration_tests']);
const DEFAULT_COMMAND_SECONDS = 600;

const CODE_CATEGORIES = new Set(['architecture', 'tests', 'maintainability', 'reliability', 'performance', 'security', 'style', 'css', 'infra']);
const SECRET_RULES = new Set(['security.secret-in-code', 'security.env-file-committed', 'security.hard-coded-jwt-secret']);
const NOT_CODE_RULES = new Set([...SECRET_RULES, 'tests.heldout-criterion-failed', 'infra.live-assertion-failed', 'infra.live-run-refused', ...Object.values(OWN_RULE_IDS)]);
/** The heldout_tests summary of an own project, which is judged on its own tests and benchmarks. */
export const OWN_PROJECT_HELDOUT_SUMMARY = 'Own project: judged on its own tests and benchmarks. There are no held-out tests.';

/** A fault of the run, not of the submission. run.mjs exits with code 2 and writes no report. */
export class VerifyError extends Error {}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A command from task.json, or '' when the task has none (an empty string or a placeholder the platform never filled). */
export function taskCommand(task, id) {
  const raw = task?.commands?.[id]?.run;
  if (typeof raw !== 'string') return '';
  const command = raw.trim();
  return /\{\{[A-Z_]+\}\}/.test(command) ? '' : command;
}

function readTask(taskPath) {
  let bytes;
  try {
    bytes = readFileSync(taskPath);
  } catch (error) {
    throw new VerifyError(`task.json could not be read at ${taskPath}: ${error.code ?? error.message}`);
  }
  let task;
  try {
    task = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    throw new VerifyError(`task.json is not valid JSON: ${error.message}`);
  }
  if (!task || typeof task !== 'object' || Array.isArray(task)) throw new VerifyError('task.json must hold a JSON object.');
  if (typeof task.taskId !== 'string' || task.taskId === '') throw new VerifyError('task.json has no taskId.');
  return { task, bytes };
}

/** The same JSON value, whatever the order of keys and the spacing: for comparing two task.json files. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}

/** The top-level fields of task.json that differ between two copies, sorted. */
export function taskDifferences(a, b) {
  const keys = [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])].sort();
  return keys.filter((k) => canonicalJson(a?.[k] ?? null) !== canonicalJson(b?.[k] ?? null));
}

/**
 * The studio's copy of task.json that fetch-heldout.mjs wrote (rx-task/1), or null when there is
 * none (the platform holds no copy, or it could not be had).
 */
function readManifest(path) {
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch {
    return null;
  }
  let task;
  try {
    task = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new VerifyError('The studio\'s copy of task.json is not valid JSON.');
  }
  if (!task || typeof task !== 'object' || Array.isArray(task) || typeof task.taskId !== 'string') throw new VerifyError('The studio\'s copy of task.json is not a task.json.');
  return { task, bytes };
}

function currentRef(repo, task) {
  const branch = git(repo, ['symbolic-ref', '--quiet', 'HEAD'], { allowFail: true })?.toString('utf8').trim();
  if (branch && branch.startsWith('refs/')) return branch;
  if (typeof task.branch === 'string' && /^[\w./-]+$/.test(task.branch) && !task.branch.includes('{{')) return `refs/heads/${task.branch}`;
  return 'refs/heads/detached';
}

/** A repository name for a run outside GitHub, in the owner/name form the schema takes. */
function localRepository(repo) {
  const name = basename(resolve(repo)).replace(/[^A-Za-z0-9_.-]/g, '-').replace(/^[.-]+/, '') || 'checkout';
  return `local/${name.slice(0, 100)}`;
}

/** Test cases written in the test files, counted by reading. Used when no test run gave a count. */
function staticTestCount(project) {
  let count = 0;
  for (const file of project.files((f) => f.isTest && !f.isPackageFile)) {
    if (file.lang === 'js') count += (file.text.match(/(?:^|[^\w.])(?:test|it)(?:\.each\([^)]*\))?\s*\(\s*['"`]/gm) ?? []).length;
    else if (file.lang === 'python') count += (file.text.match(/^\s*(?:async\s+)?def\s+test_\w*\s*\(/gm) ?? []).length;
    else if (file.lang === 'go') count += (file.text.match(/^func\s+Test[A-Z_0-9]\w*\s*\(\s*\w+\s+\*testing\.T\s*\)/gm) ?? []).length;
  }
  // Rust keeps unit tests next to the code: every #[test] in a .rs file counts.
  for (const file of project.files((f) => f.lang === 'rust' && !f.isPackageFile)) count += (file.text.match(/^\s*#\[test\]/gm) ?? []).length;
  return count;
}

/**
 * Runs the verifier on a checkout.
 *
 * @param {{
 *   repo: string, taskPath: string, base?: string|null,
 *   heldoutRoot?: string, harnessRoot?: string, heldoutStatus?: string|null,
 *   sandbox?: 'none'|'docker', image?: string, allowUncontained?: boolean,
 *   commands?: boolean, heldout?: boolean, infraLive?: boolean,
 *   identity?: { repository?: string, runId?: string, runAttempt?: number|string, ref?: string, sha?: string },
 *   taskSha256?: string|null, expectTaskId?: string|null, taskManifest?: string|null,
 *   exec?: Function, infraRunner?: Function, clock?: () => number, now?: () => Date, env?: Record<string,string|undefined>,
 *   log?: (line: string) => void, platform?: string,
 * }} options
 *   `exec` replaces the program runner under the sandbox (tests use a fake), `infraRunner` the one of the live stage.
 *   `heldoutStatus` is the status file fetch-heldout.mjs wrote. Given, the held-out tests come from the
 *   platform: a fetch that failed, a key that does not match and a stage that did not run are `fail`.
 *   `taskManifest` is where fetch-heldout.mjs wrote the studio's copy of task.json. When that file is
 *   there, it is the task: the repository's task.json is only compared with it, and any difference
 *   is a blocking integrity finding. When it is not there, the repository's file is used and the
 *   report says so (integrity.taskFile.source "repository").
 *   `platform` is the operating system the own project stage reports for the CLI bar (process.platform by default).
 * @returns {Promise<{ body: object, markdown: string, notes: object, errors: object[], timings: Record<string, number> }>}
 */
export async function verify(options) {
  const {
    repo: repoArg, taskPath, base: baseArg = null,
    heldoutRoot = join(VERIFIER_ROOT, 'heldout'), harnessRoot = join(VERIFIER_ROOT, 'heldout'), heldoutStatus = null,
    sandbox = 'none', image = null, allowUncontained = false,
    commands: runCommands = true, heldout: runHeldoutStage = true, infraLive = false,
    identity = {}, taskSha256 = null, expectTaskId = null, taskManifest = null,
    exec, infraRunner, clock = Date.now, now = () => new Date(), env = process.env, log = () => {}, platform = process.platform,
  } = options;
  const startedAt = now().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const timings = {};
  const time = async (name, work) => {
    const t0 = clock();
    try {
      return await work();
    } finally {
      timings[name] = clock() - t0;
    }
  };

  const repo = resolve(repoArg ?? '');
  if (!repoArg || !isRepository(repo)) throw new VerifyError(`${repoArg ?? '(none)'} is not a Git checkout.`);
  // Which task.json the run works from. The studio's copy, when the platform handed one over; the
  // repository's own file only when there is none, and then the report says so.
  const studio = taskManifest ? readManifest(taskManifest) : null;
  let repoTask = null;
  try {
    repoTask = readTask(taskPath);
  } catch (error) {
    if (!studio) throw error;
  }
  const { task, bytes: taskBytes } = studio ?? repoTask;
  let taskFile = null;
  const extraFindings = [];
  if (studio) {
    const differs = repoTask ? taskDifferences(repoTask.task, studio.task) : null;
    const status = !repoTask ? 'missing' : differs.length ? 'modified' : 'unchanged';
    taskFile = { source: 'platform', sha256: sha256(studio.bytes), status };
    if (status !== 'unchanged') {
      const rule = RULES.find((r) => r.id === 'integrity.protected-file-modified');
      extraFindings.push({
        rule: rule.id, category: rule.category, severity: rule.severity, blocking: rule.blocking,
        title: status === 'missing' ? 'task.json is missing or cannot be read' : 'task.json is not the copy the studio holds',
        file: 'task.json', line: 1, endLine: 1,
        evidence: status === 'missing' ? 'The repository has no readable task.json.' : `Fields that differ from the studio's copy: ${differs.slice(0, 12).join(', ')}`.slice(0, 240),
        why: 'task.json tells the verifier which files are protected, which workflows are allowed and which commands to run. The verifier used the studio\'s copy, and a changed copy in the repository is a sign that someone tried to switch checks off.',
        fix: 'Put task.json back as it came with the task, for example with git checkout <first commit> -- task.json, and push again.',
      });
    }
  } else if (taskManifest) {
    taskFile = { source: 'repository', sha256: sha256(repoTask.bytes), status: 'unchanged' };
  }
  if (expectTaskId && task.taskId !== expectTaskId) throw new VerifyError(`task.json is for ${String(task.taskId).slice(0, 20)}, and this run was started for ${String(expectTaskId).slice(0, 20)}.`);
  let profile;
  try {
    profile = resolveProfile(task.qcProfile, RULES);
  } catch (error) {
    if (error instanceof ProfileError) throw new VerifyError(`task.json qcProfile: ${error.message}`);
    throw error;
  }
  // The runtime the task names, from the studio's copy: it chooses the container image (runtimes.mjs).
  let runtime;
  try {
    runtime = runtimeOf(task);
  } catch (error) {
    if (error instanceof RuntimeError) throw new VerifyError(`task.json ${error.message}`);
    throw error;
  }
  const ownProject = isOwnProject(task);
  if (ownProject) {
    const problem = ownProjectProblem(task);
    if (problem) throw new VerifyError(`task.json ownProject: ${problem}`);
  }
  // An own project has no held-out tests. A key it still declares is run as for any task.
  const skipHeldout = ownProject && !task.heldout?.key;
  const executes = (runCommands || runHeldoutStage);
  if (executes && sandbox === 'none' && env.GITHUB_ACTIONS === 'true' && !allowUncontained) {
    throw new VerifyError('In CI the contributor\'s code runs only in a container: use --sandbox docker.');
  }

  // 2. Git
  const head = commitOf(repo, 'HEAD');
  if (!head) throw new VerifyError('The checkout has no commit.');
  if (identity.sha && identity.sha !== head) throw new VerifyError(`The checkout is at ${head}, not at the commit ${String(identity.sha).slice(0, 40)} this run is for.`);
  const gitData = await time('git', () => {
    const base = resolveBase(repo, { given: baseArg, task, head });
    const changed = changedPaths(repo, base.sha, head);
    return {
      base,
      changed,
      counts: lineCounts(repo, base.sha, head),
      commits: commitsBetween(repo, base.sha, head),
      headDate: commitDate(repo, head),
      baseFiles: filesAt(repo, base.sha),
      added: addedLines(repo, base.sha, head),
    };
  });
  const changedFiles = gitData.changed.map((c) => c.path);

  // 3. The project model: the files of the checkout as it is, and as it was at the base.
  const project = Project.fromDir(repo, { baseFiles: gitData.baseFiles, changed: changedFiles, layout: profile.layout });

  // 4. Integrity and AI sessions: reading only.
  const integrityScan = await time('integrity', () => scanIntegrity({ project, task }));
  const taskHash = sha256(repoTask?.bytes ?? taskBytes);
  if (taskFile?.source === 'platform') {
    integrityScan.integrity.protected = [...integrityScan.integrity.protected.filter((p) => p.path !== 'task.json'), { path: 'task.json', status: taskFile.status }].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  } else if (taskSha256) {
    const expected = String(taskSha256).toLowerCase();
    const status = expected === taskHash ? 'unchanged' : 'modified';
    integrityScan.integrity.protected = [...integrityScan.integrity.protected, { path: 'task.json', status }].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    if (status === 'modified') {
      const rule = RULES.find((r) => r.id === 'integrity.protected-file-modified');
      extraFindings.push({
        rule: rule.id, category: rule.category, severity: rule.severity, blocking: rule.blocking,
        title: 'task.json is not the file the studio handed out', file: 'task.json', line: 1, endLine: 1,
        evidence: `SHA-256 ${taskHash.slice(0, 12)}..., the studio's copy has ${expected.slice(0, 12)}...`,
        why: 'task.json tells the verifier which files are protected and which commands to run. A changed copy could switch checks off.',
        fix: 'Put task.json back as it came with the task, for example with git checkout <first commit> -- task.json, and push again.',
      });
    }
  }
  const ai = await time('ai_sessions', () => intakeAiSessions({ project, task, headDate: gitData.headDate }));

  // 5. Commands and held-out tests, on a scratch copy.
  const checks = [];
  const commandResults = {};
  let heldoutResult = null;
  let ownResult = null;
  let infraResult = null;
  // Set when the container image cannot be had: then nothing of the submission runs.
  let infraReason = null;
  const scratchRoot = executes || infraLive ? mkdtempSync(join(tmpdir(), 'rx-verify-')) : null;
  // The scratch copy is mounted into containers. It must never sit inside the held-out folder.
  if (scratchRoot && [heldoutRoot, harnessRoot].some((root) => !relative(resolve(root), scratchRoot).startsWith('..'))) {
    rmSync(scratchRoot, { recursive: true, force: true });
    throw new VerifyError('The temporary folder of this machine is inside the held-out folder. Give --heldout-root and --harness-root a folder of their own.');
  }
  try {
    let runner = null;
    let copyDir = null;
    if (executes || infraLive) {
      copyDir = join(scratchRoot, 'copy');
      scratchCopy(repo, copyDir);
    }
    if (executes) {
      // No container may see the held-out folder or the runner's temporary folder (see mountRefusal).
      // `image` is a maintainer's override for a run by hand; the workflow never passes one.
      runner = createRunner({ sandbox, image: image || runtime.image, runtime, guard: [resolve(heldoutRoot), resolve(harnessRoot)], prepareImage: true, ...(exec ? { exec } : {}), ...(options.sleep ? { sleep: options.sleep } : {}) });
      if (sandbox === 'none') log('Note: sandbox "none" runs the submission\'s code on this machine without a container. Use it only for code you trust.');
      // Without the container image nothing of the submission can run. Each check then says so (`infra`).
      const ready = await runner.prepare();
      if (!ready.ok) {
        infraReason = `The container image ${runner.image} could not be downloaded (${ready.reason}).`;
        log(`${infraReason} The checks that run code are reported as not run.`);
      }
    }

    await time('commands', async () => {
      if (infraReason && runCommands) {
        for (const id of ['install', ...COMMAND_CHECKS]) {
          if (!taskCommand(task, id)) {
            if (id !== 'install') checks.push({ id, status: 'skipped', summary: `This task has no ${id.replace('_', ' ')} command.`, durationMs: 0 });
            continue;
          }
          checks.push(infraCheck(id, infraReason));
          if (id !== 'install') commandResults[id] = { status: 'neutral' };
        }
        checks.push({ id: 'dependency_audit', status: 'skipped', summary: 'Not run: the task commands did not run.', durationMs: 0 });
        return;
      }
      const install = taskCommand(task, 'install');
      if (install) {
        if (!runCommands) checks.push({ id: 'install', status: 'neutral', summary: 'The install command was not run in this run.', durationMs: 0 });
        else {
          const refused = refuseCommand(install);
          if (refused) checks.push({ id: 'install', status: 'neutral', summary: `The install command was not run. ${refused}`, durationMs: 0 });
          else {
            // The network only for a command that downloads without running the project's code.
            const online = isFetchOnlyInstall(install) && installBlockers(copyDir, install).length === 0;
            const result = await runner(install, { cwd: copyDir, network: online, allowNetwork: online, timeoutMs: DEFAULT_COMMAND_SECONDS * 1000 });
            checks.push(commandCheck('install', install, result, online ? 'with the network, scripts off' : 'without the network'));
          }
        }
      }
      for (const id of COMMAND_CHECKS) {
        const command = taskCommand(task, id);
        if (!command) {
          checks.push({ id, status: 'skipped', summary: `This task has no ${id.replace('_', ' ')} command.`, durationMs: 0 });
          continue;
        }
        if (!runCommands) {
          checks.push({ id, status: 'neutral', summary: 'Not run in this run: the verifier was started without the task commands.', durationMs: 0 });
          continue;
        }
        const refused = refuseCommand(command);
        if (refused) {
          checks.push({ id, status: 'neutral', summary: `Not run. ${refused}`, durationMs: 0 });
          continue;
        }
        const seconds = Number(task.commands?.[id]?.timeoutSeconds) > 0 ? Number(task.commands[id].timeoutSeconds) : DEFAULT_COMMAND_SECONDS;
        const result = await runner(command, { cwd: copyDir, network: false, timeoutMs: seconds * 1000 });
        const check = commandCheck(id, command, result, 'without the network');
        const entry = { status: check.status };
        if (TEST_CHECKS.has(id)) {
          const counts = parseTestOutput(result.stdout) ?? parseTestOutput(result.stderr);
          if (counts) {
            entry.counts = { passed: counts.passed, failed: counts.failed, total: counts.total };
            check.summary += ` ${counts.passed} of ${counts.total} tests passed.`;
            const failing = failingList(counts.failedNames);
            if (failing) check.summary += ` Failing: ${failing}.`;
          }
        }
        commandResults[id] = entry;
        checks.push(check);
      }
      const audit = taskCommand(task, 'dependency_audit');
      checks.push(audit
        ? { id: 'dependency_audit', status: 'neutral', summary: 'Not run: a dependency audit needs the network, and the submission\'s commands run without it.', durationMs: 0 }
        : { id: 'dependency_audit', status: 'skipped', summary: 'This task has no dependency audit command.', durationMs: 0 });
    });

    ownResult = await time('own_project', async () => {
      if (!ownProject) return null;
      if (infraReason && runCommands) return null;
      return runOwnProject({
        task, project, repo, baseSha: gitData.base.sha,
        copyDir, baseDir: scratchRoot && runCommands ? join(scratchRoot, 'base') : null,
        runner, runCommands, commandResults,
        commands: { install: taskCommand(task, 'install'), build: taskCommand(task, 'build'), unitTests: taskCommand(task, 'unit_tests') },
        platform,
      });
    });

    heldoutResult = await time('heldout', async () => {
      if (skipHeldout) return null;
      if (!runHeldoutStage) {
        if (!task.heldout?.key) return null;
        return { heldout: { mode: 'none', total: 0, passed: 0, criteria: [] }, check: { id: 'heldout_tests', status: 'neutral', summary: 'Not run in this run: the verifier was started without the held-out stage.', durationMs: 0 } };
      }
      if (infraReason) {
        if (!task.heldout?.key) return null;
        return { heldout: { mode: 'none', total: 0, passed: 0, criteria: [] }, check: infraCheck('heldout_tests', infraReason) };
      }
      if (heldoutStatus) {
        const fetched = readFetchStatus(heldoutStatus);
        const notOurs = infraFetchResult(fetched);
        if (notOurs) return notOurs;
        const refused = fetchedHeldoutProblem(fetched, { task, sha: head });
        if (refused) return refused;
      }
      const workDir = mkdtempSync(join(scratchRoot, 'work-'));
      const result = await runHeldout({ task, heldoutRoot, scratchDir: copyDir, run: runner, ...(exec ? { exec } : {}), workDir });
      return heldoutStatus ? requireHeldoutRun(result) : result;
    });

    infraResult = await time('infra_live', async () => {
      if (!task.infra) return null;
      if (!infraLive) return { status: 'neutral', summary: 'The live stage was not run in this run: it needs Docker on the machine that runs the verifier.', durationMs: 0, criteria: [], assertions: [], refused: [] };
      const harnessDir = typeof task.infra.harness === 'string' && /^[a-z0-9][a-z0-9-]{0,60}$/.test(task.infra.harness) ? join(harnessRoot, task.infra.harness, 'harness') : null;
      return runInfraLive({ plan: task.infra, repoDir: copyDir, ...(infraRunner ? { runner: infraRunner } : {}), scratchDir: mkdtempSync(join(scratchRoot, 'live-')), harnessDir, env, clock });
    });
  } finally {
    if (scratchRoot) rmSync(scratchRoot, { recursive: true, force: true });
  }

  // 7. The rules.
  const artifacts = {
    commits: gitData.commits,
    headDate: gitData.headDate,
    changedFiles,
    addedLines: gitData.added.lines,
    integrityScan,
    commands: commandResults,
    ...(heldoutResult ? { heldout: heldoutResult } : {}),
    ...(ownResult ? { ownProject: ownResult.ownProject } : {}),
    ...(infraResult ? { infraLive: infraResult } : {}),
  };
  const ruleRun = await time('rules', () => runRules({ project, rules: RULES, profile, task, artifacts }));
  for (const error of ruleRun.errors) log(`Rule ${error.rule} stopped on ${error.file || 'the project'}: ${error.message}`);
  const findings = [...ruleRun.findings, ...extraFindings];

  // The checks the rules decide.
  const blockingIn = (test) => findings.filter((f) => f.blocking && test(f));
  if (heldoutResult) checks.push(heldoutResult.check);
  else checks.push({ id: 'heldout_tests', status: 'skipped', summary: skipHeldout ? OWN_PROJECT_HELDOUT_SUMMARY : 'This task has no held-out tests.', durationMs: 0 });
  if (ownResult) checks.push({ ...ownResult.check, durationMs: timings.own_project ?? 0 });
  else if (ownProject && infraReason && runCommands) checks.push(infraCheck('own_project', infraReason));
  checks.push({ id: 'coverage', status: 'skipped', summary: 'The verifier does not measure test coverage yet.', durationMs: 0 });

  const secretFindings = findings.filter((f) => SECRET_RULES.has(f.rule));
  checks.push({
    id: 'secret_scan',
    status: secretFindings.some((f) => f.blocking) ? 'fail' : 'pass',
    summary: secretFindings.length ? `${plural(secretFindings.length, 'secret')} found in the files or in the history since the base commit.` : 'No secret found in the files or in the lines added since the base commit.',
    durationMs: 0,
  });

  const codeFindings = findings.filter((f) => CODE_CATEGORIES.has(f.category) && !NOT_CODE_RULES.has(f.rule));
  const codeBlocking = codeFindings.filter((f) => f.blocking).length;
  checks.push({
    id: 'code_rules',
    status: codeBlocking ? 'fail' : 'pass',
    summary: `${ruleRun.rulesRun} rules read ${plural(ruleRun.filesChecked, 'changed file')}: ${plural(codeFindings.length, 'finding')}, ${codeBlocking} blocking.${ruleRun.errors.length ? ` ${plural(ruleRun.errors.length, 'rule')} could not finish and found nothing.` : ''}`,
    durationMs: timings.rules ?? 0,
  });

  const integrityBlocking = blockingIn((f) => f.category === 'integrity').length;
  const prot = integrityScan.integrity.protected;
  const changedProtected = prot.filter((p) => p.status !== 'unchanged').length;
  checks.push({
    id: 'integrity',
    status: integrityBlocking ? 'fail' : integrityScan.manifestPresent ? 'pass' : 'neutral',
    summary: integrityScan.manifestPresent
      ? `${prot.length - changedProtected} of ${prot.length} protected files as handed out; ${plural(integrityScan.integrity.copies.length, 'copy', 'copies')} of checking files; ${plural(integrityScan.integrity.extraWorkflows.length, 'extra workflow')}. task.json SHA-256 ${taskHash}.`
      : `task.json lists no protected files, so nothing could be compared. task.json SHA-256 ${taskHash}.`,
    durationMs: timings.integrity ?? 0,
  });

  const aiBlocking = blockingIn((f) => f.category === 'ai_use' || f.rule === 'honesty.no-ai-declared-but-logs-found').length;
  checks.push({
    id: 'ai_sessions',
    status: aiBlocking ? 'fail' : ai.sessions.length ? 'pass' : 'neutral',
    summary: `${ai.sessions.length ? `${plural(ai.sessions.length, 'AI session log')} read, ${ai.sessions.reduce((n, s) => n + (s.userTurns ?? 0), 0)} prompts in all.` : 'No AI session logs were submitted.'}${aiBlocking ? ` ${plural(aiBlocking, 'finding')} about AI use ${aiBlocking === 1 ? 'blocks' : 'block'}.` : ''}`,
    durationMs: timings.ai_sessions ?? 0,
  });

  if (infraResult) checks.push({ id: 'infra_live', status: infraResult.status, summary: infraResult.summary, durationMs: infraResult.durationMs ?? 0 });

  // 8. The report.
  const testRunCounts = ['unit_tests', 'integration_tests'].map((id) => commandResults[id]?.counts?.total).filter(Number.isInteger);
  const stats = {
    files: changedFiles.length,
    linesAdded: gitData.counts.added,
    linesRemoved: gitData.counts.removed,
    testFiles: project.files((f) => f.isTest && !f.isPackageFile).length,
    testCases: testRunCounts.length ? testRunCounts.reduce((a, b) => a + b, 0) : staticTestCount(project),
  };
  // A sketch of the added code (not tests), so the platform can notice two submissions that are much the same.
  const testPaths = new Set(project.files((f) => f.isTest).map((f) => f.path));
  const similarity = gitData.added.cut ? null : sketchOf(gitData.added.lines, (p) => testPaths.has(p));
  const runAttempt = identity.runAttempt ?? env.GITHUB_RUN_ATTEMPT ?? 1;
  const input = {
    taskId: task.taskId,
    repository: identity.repository ?? env.GITHUB_REPOSITORY ?? localRepository(repo),
    sha: head,
    baseSha: gitData.base.sha,
    ref: identity.ref ?? env.GITHUB_REF ?? currentRef(repo, task),
    runId: identity.runId ?? env.GITHUB_RUN_ID ?? `local-${head.slice(0, 12)}`,
    runAttempt: Number(runAttempt),
    verifier: { version: VERIFIER_VERSION, rules: RULES_VERSION },
    startedAt,
    finishedAt: now().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    checks,
    heldout: heldoutResult?.heldout ?? { mode: 'none', total: 0, passed: 0, criteria: [] },
    findings,
    integrity: { ...integrityScan.integrity, callerWorkflow: integrityScan.integrity.callerWorkflow === 'unchanged' ? 'unchanged' : 'modified', ...(taskFile ? { taskFile } : {}) },
    changedFiles,
    commits: gitData.commits.map(({ sha, author, date, message }) => ({ sha, author, date, message })),
    stats,
    aiSessions: ai.sessions,
    ...(similarity ? { similarity } : {}),
    ...(ownResult ? { ownProject: ownResult.ownProject } : {}),
  };
  const { body, notes } = assembleReportWithNotes(input);
  const checked = validateReport(body);
  if (!checked.ok) throw new VerifyError(`The report does not match the schema, which is a fault of the verifier: ${checked.errors.slice(0, 3).join('; ')}`);
  const markdown = renderMarkdown(body, { task: { id: task.taskId, title: task.title }, notes: { findingsFound: notes.findingsFound, rulesRun: ruleRun.rulesRun } });
  return { body, markdown, notes: { ...notes, rulesRun: ruleRun.rulesRun, filesChecked: ruleRun.filesChecked, baseSource: gitData.base.source, addedLinesCut: gitData.added.cut }, errors: ruleRun.errors, timings, verdict: verdict(body) };
}

/**
 * A check that could not run for a reason outside the submission. It is a fail, so that no platform
 * can take it for a pass, and it carries infra: true, so the platform asks for a new run and blames
 * nothing on the work.
 */
function infraCheck(id, reason) {
  return { id, status: 'fail', summary: `Not run. ${reason} Run the check again.`.slice(0, 300), durationMs: 0, infra: true };
}

function commandCheck(id, command, result, how) {
  if (result.infra) return infraCheck(id, result.infra);
  const seconds = Math.max(1, Math.round((result.durationMs ?? 0) / 1000));
  let status = 'pass';
  let summary = `\`${command.slice(0, 120)}\` passed in ${plural(seconds, 'second')}, ${how}.`;
  if (result.timedOut) {
    status = 'fail';
    summary = `\`${command.slice(0, 120)}\` did not finish in time, ${how}.`;
  } else if (result.code !== 0) {
    status = 'fail';
    summary = `\`${command.slice(0, 120)}\` ended with exit code ${result.code ?? 'none'}, ${how}.`;
  }
  return { id, status, summary, durationMs: result.durationMs ?? 0 };
}
