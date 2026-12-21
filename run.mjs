#!/usr/bin/env node
// The verifier's command line. Writes report.json (the body `rx-verify/1`) and report.md.
//
//   node verifier/run.mjs --repo <checkout> --task <task.json> --base <base sha> --out <report.json>
//        [--md <report.md>] [--sandbox none|docker] [--image <image>] [--heldout-root <dir>] [--harness-root <dir>] [--heldout-status <file>]
//        [--no-commands] [--no-heldout] [--infra-live] [--task-sha256 <hex>] [--task-manifest <file>] [--task-id <RX-...>]
//        [--repository <owner/name>] [--run-id <id>] [--run-attempt <n>] [--ref <refs/...>] [--sha <commit>]
//        [--allow-uncontained]
//
// --repository, --run-id, --run-attempt and --ref default to GITHUB_REPOSITORY, GITHUB_RUN_ID,
// GITHUB_RUN_ATTEMPT and GITHUB_REF. --base defaults to the task's baseRef, then the first commit.
//
// --heldout-status names the status file fetch-heldout.mjs wrote. With it, the held-out tests come
// from the platform, and a task that declares them gets `heldout_tests` = `fail` when they could not
// be fetched, are for another key, or did not run. Without it, --heldout-root is read as it is.
//
// --task-manifest names where fetch-heldout.mjs wrote the studio's copy of task.json (rx-task/1).
// When that file is there it is the task, and --task (the repository's own file) is only compared
// with it: any difference is a blocking integrity finding. When it is not there, --task is used and
// the report says so, which keeps the platform from accepting the work without a person.
//
// Exit codes: 0 a report was written (whatever it found), 2 the run itself failed and no report was
// written, 64 the command line is wrong. Findings never change the exit code.
//
// What it prints is short on purpose: the counts and where the report is. The output of the
// student's commands and of the held-out tests is never printed.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { VerifyError, verify } from './lib/pipeline.mjs';
import { GitError } from './lib/git.mjs';

const USAGE = 'Usage: node verifier/run.mjs --repo <checkout> --task <task.json> [--base <sha>] --out <report.json> [--md <report.md>] [--sandbox none|docker] [--image <name>] [--heldout-root <dir>] [--harness-root <dir>] [--heldout-status <file>] [--no-commands] [--no-heldout] [--infra-live] [--task-sha256 <hex>] [--task-manifest <file>] [--task-id <id>] [--repository <owner/name>] [--run-id <id>] [--run-attempt <n>] [--ref <ref>] [--sha <commit>] [--allow-uncontained]';

const VALUE_FLAGS = {
  '--repo': 'repo', '--task': 'taskPath', '--base': 'base', '--out': 'out', '--md': 'md',
  '--sandbox': 'sandbox', '--image': 'image', '--heldout-root': 'heldoutRoot', '--harness-root': 'harnessRoot', '--heldout-status': 'heldoutStatus',
  '--task-sha256': 'taskSha256', '--task-manifest': 'taskManifest', '--task-id': 'taskId', '--repository': 'repository', '--run-id': 'runId', '--run-attempt': 'runAttempt', '--ref': 'ref', '--sha': 'sha',
};
const SWITCHES = { '--no-commands': ['commands', false], '--no-heldout': ['heldout', false], '--infra-live': ['infraLive', true], '--allow-uncontained': ['allowUncontained', true] };

/** Reads the command line. Returns `{ options }` or `{ problem }`. */
export function parseArgs(argv) {
  const options = { commands: true, heldout: true, infraLive: false, allowUncontained: false };
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split(/=(.*)/s);
    if (SWITCHES[flag] && inline === undefined) {
      const [key, value] = SWITCHES[flag];
      options[key] = value;
      continue;
    }
    const key = VALUE_FLAGS[flag];
    if (!key) return { problem: `"${argv[i]}" is not an option of this command` };
    const value = inline ?? argv[++i];
    if (value === undefined || value === '') return { problem: `${flag} needs a value` };
    options[key] = value;
  }
  for (const [flag, key] of [['--repo', 'repo'], ['--task', 'taskPath'], ['--out', 'out']]) if (!options[key]) return { problem: `${flag} is missing` };
  options.sandbox ??= 'none';
  if (!['none', 'docker'].includes(options.sandbox)) return { problem: '--sandbox must be none or docker' };
  if (options.taskSha256 !== undefined && !/^[0-9a-fA-F]{64}$/.test(options.taskSha256)) return { problem: '--task-sha256 must be 64 hexadecimal characters' };
  if (options.runAttempt !== undefined && !/^[1-9]\d*$/.test(options.runAttempt)) return { problem: '--run-attempt must be a whole number from 1' };
  return { options };
}

/** Runs the command and returns the exit code. Everything it needs from outside can be handed in. */
export async function main(argv, { env = process.env, log = console.log, exec, infraRunner, clock, now } = {}) {
  if (argv.includes('--help') || argv.includes('-h')) {
    log(USAGE);
    return 0;
  }
  const { options, problem } = parseArgs(argv);
  if (problem) {
    log(`Not run: ${problem}.`);
    log(USAGE);
    return 64;
  }
  const started = Date.now();
  let result;
  try {
    result = await verify({
      repo: options.repo,
      taskPath: resolve(options.taskPath),
      base: options.base ?? null,
      ...(options.heldoutRoot ? { heldoutRoot: resolve(options.heldoutRoot) } : {}),
      ...(options.harnessRoot ? { harnessRoot: resolve(options.harnessRoot) } : {}),
      ...(options.heldoutStatus ? { heldoutStatus: resolve(options.heldoutStatus) } : {}),
      sandbox: options.sandbox,
      image: options.image ?? null,
      allowUncontained: options.allowUncontained,
      commands: options.commands,
      heldout: options.heldout,
      infraLive: options.infraLive,
      taskSha256: options.taskSha256 ?? null,
      taskManifest: options.taskManifest ? resolve(options.taskManifest) : null,
      expectTaskId: options.taskId ?? null,
      identity: {
        ...(options.repository ? { repository: options.repository } : {}),
        ...(options.runId ? { runId: options.runId } : {}),
        ...(options.runAttempt ? { runAttempt: Number(options.runAttempt) } : {}),
        ...(options.ref ? { ref: options.ref } : {}),
        ...(options.sha ? { sha: options.sha } : {}),
      },
      env,
      log,
      ...(exec ? { exec } : {}),
      ...(infraRunner ? { infraRunner } : {}),
      ...(clock ? { clock } : {}),
      ...(now ? { now } : {}),
    });
  } catch (error) {
    if (error instanceof VerifyError || error instanceof GitError) {
      log(`The verifier could not finish, and no report was written: ${error.message}`);
      return 2;
    }
    log(`The verifier stopped on an error of its own, and no report was written: ${error?.stack ?? error}`);
    return 2;
  }

  const out = resolve(options.out);
  const md = resolve(options.md ?? join(dirname(out), 'report.md'));
  mkdirSync(dirname(out), { recursive: true });
  mkdirSync(dirname(md), { recursive: true });
  writeFileSync(out, `${JSON.stringify(result.body, null, 2)}\n`);
  writeFileSync(md, result.markdown);

  const v = result.verdict;
  const statuses = result.body.checks.map((c) => `${c.id} ${c.status}`).join(', ');
  log(`Report written to ${out} and ${md}.`);
  log(`Commit ${result.body.sha.slice(0, 12)} against ${result.body.baseSha.slice(0, 12)}: ${result.body.findings.length} findings shown (${result.notes.findingsFound} found), ${v.blocking} blocking${result.body.truncated ? ', shortened' : ''}.`);
  log(`Checks: ${statuses}.`);
  log(`Held-out: ${result.body.heldout.passed} of ${result.body.heldout.total} checks passed (${result.body.heldout.mode}).`);
  log(`Finished in ${Date.now() - started} ms.`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
