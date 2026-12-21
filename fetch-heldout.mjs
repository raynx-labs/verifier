#!/usr/bin/env node
// Fetches the held-out tests of one task from the platform. The first thing the `check` job does,
// before any of the student's code runs.
//
//   node fetch-heldout.mjs --platform <url> --task-id <RX-101> --sha <commit> --task <task.json>
//        --target <folder> --status <file> [--manifest-out <file>] [--expect-workflow <org/repo/.github/workflows/verify.yml>]
//
// --manifest-out: first ask the platform for its copy of task.json (rx-task/1) and write it there.
// When it arrives it is the task, and the repository's task.json given with --task is not trusted.
// When the platform holds none, --task is used and the report will say so.
//
// --task is read as data only: the held-out key it declares. When it declares none, nothing is
// fetched. The tests are written under <target>/<key>/. <target> and <file> must be outside the
// student's checkout and outside anything a container sees ($RUNNER_TEMP in the workflow).
//
// It prints counts only. The identity token and the content of the tests are never printed.
//
// Exit code 0 when the status file was written, whatever it says: a failed fetch is reported by
// run.mjs as `heldout_tests` = `fail`, so the report is still made and sent. 1 when the status
// file could not be written, 64 when the command line is wrong.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fetchHeldout, writeFetchStatus } from './lib/heldout-fetch.mjs';

const USAGE = 'Usage: node fetch-heldout.mjs --platform <url> --task-id <RX-101> --sha <commit> --task <task.json> --target <folder> --status <file> [--manifest-out <file>] [--expect-workflow <org/repo/.github/workflows/verify.yml>]';
const OPTIONS = {
  '--platform': 'platformUrl', '--task-id': 'taskId', '--sha': 'sha', '--task': 'taskPath',
  '--target': 'target', '--status': 'statusPath', '--expect-workflow': 'expectWorkflowRef', '--manifest-out': 'manifestOut',
};
const REQUIRED = ['--platform', '--task-id', '--sha', '--task', '--target', '--status'];

/** Reads the command line. Returns `{ options }` or `{ problem }`. */
export function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split(/=(.*)/s);
    const key = OPTIONS[flag];
    if (!key) return { problem: `"${argv[i]}" is not an option of this command` };
    const value = inline ?? argv[++i];
    if (value === undefined || value === '') return { problem: `${flag} needs a value` };
    options[key] = value;
  }
  for (const flag of REQUIRED) if (!options[OPTIONS[flag]]) return { problem: `${flag} is missing` };
  return { options };
}

function readTask(path) {
  try {
    const bytes = readFileSync(path);
    if (bytes.length > 1024 * 1024) return null;
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    return null;
  }
}

/** Runs the command and returns the exit code. Everything it needs from outside can be handed in. */
export async function main(argv, { env = process.env, fetch = globalThis.fetch, log = console.log, sleep } = {}) {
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
  const status = await fetchHeldout({
    platformUrl: options.platformUrl,
    taskId: options.taskId,
    sha: options.sha,
    task: readTask(options.taskPath),
    target: resolve(options.target),
    ...(options.manifestOut ? { manifestOut: resolve(options.manifestOut) } : {}),
    env,
    fetch,
    ...(options.expectWorkflowRef ? { expectWorkflowRef: options.expectWorkflowRef } : {}),
    ...(sleep ? { sleep } : {}),
  });
  try {
    writeFetchStatus(options.statusPath, status);
  } catch (error) {
    log(`The status of the fetch could not be written (${error?.code ?? 'error'}). The verifier will not run the held-out tests.`);
    return 1;
  }
  // The task id comes from the caller. It is printed only when it is a plain id, so it cannot carry a workflow command.
  const task = /^RX-\d{1,7}$/.test(status.taskId) ? status.taskId : 'this task';
  if (status.manifest?.state === 'fetched') log(`task.json for ${task}: the studio's copy, version ${status.manifest.version}.`);
  else if (status.manifest?.state === 'missing') log(`task.json for ${task}: the platform holds no copy, so the repository's file is used and the work will go to a person.`);
  else if (status.manifest) log(`task.json for ${task}: the studio's copy could not be had (${status.manifest.code}), so the repository's file is used and the work will go to a person.`);
  if (status.state === 'not_declared') log(`Held-out tests for ${task}: the task declares none, so nothing was fetched.`);
  else if (status.state === 'fetched') log(`Held-out tests for ${task}: version ${status.version}, ${status.files} files, ${status.bytes} bytes.`);
  else log(`Held-out tests for ${task} were not fetched (${status.code}): ${status.reason} The report will say so.`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
