#!/usr/bin/env node
// Sends a finished report to the platform. Runs in the `post` job, which holds `id-token: write`
// and never checks out or runs the student's code.
//
//   node post.mjs --report <report.json> --platform <url> [--expect-workflow <org/repo/.github/workflows/verify.yml>]
//        [--expect-sha256 <hex>]
//
// --expect-sha256 is the SHA-256 the check job gave as a job output for the report it wrote. The
// file is refused, and nothing is sent, when its bytes hash to anything else.
//
// Exit code 0 when the platform took the report (200) or already holds it (409), 1 otherwise.
// The identity token is never printed.

import { pathToFileURL } from 'node:url';
import { postReport } from './lib/post.mjs';

const USAGE = 'Usage: node post.mjs --report <report.json> --platform <url> [--expect-workflow <org/repo/.github/workflows/verify.yml>] [--expect-sha256 <hex>]';
const OPTIONS = { '--report': 'reportPath', '--platform': 'platformUrl', '--expect-workflow': 'expectWorkflowRef', '--expect-sha256': 'expectSha256' };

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
  if (!options.reportPath) return { problem: '--report is missing' };
  if (!options.platformUrl) return { problem: '--platform is missing' };
  if (options.expectSha256 !== undefined && !/^[0-9a-fA-F]{64}$/.test(options.expectSha256)) return { problem: '--expect-sha256 must be 64 hexadecimal characters' };
  return { options };
}

/** Runs the command and returns the exit code. Everything it needs from outside can be handed in. */
export async function main(argv, { env = process.env, fetch = globalThis.fetch, log = console.log, sleep } = {}) {
  if (argv.includes('--help') || argv.includes('-h')) {
    log(USAGE);
    return 0;
  }
  const { options, problem } = parseArgs(argv);
  if (problem) {
    log(`Not sent: ${problem}.`);
    log(USAGE);
    return 1;
  }
  try {
    const result = await postReport({ ...options, env, fetch, log, ...(sleep ? { sleep } : {}) });
    if (result.accepted) log(`Sent. The platform took the report${result.reportId ? ` as ${result.reportId}` : ''}.`);
    else if (result.duplicate) log('Nothing to do. The platform already holds this report.');
    else if (result.status === 409) log(`Not kept: ${result.message}`);
    else log(`Not accepted. The platform answered with status ${result.status}: ${result.message}`);
    return result.ok ? 0 : 1;
  } catch (error) {
    log(`Not sent: ${error?.message ?? 'an unknown problem'}.`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
