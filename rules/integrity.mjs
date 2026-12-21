// Integrity rules. They report what the integrity scan (lib/integrity.mjs) found: a shipped file that
// changed or went missing, a copy of a checking file kept somewhere else, a workflow the task did not
// ship, a file that writes where the results go, a call to the platform's report address, a request
// for an identity token. Every one of them blocks, and a task profile cannot switch them off.
//
// The wording states what was found. It does not guess at why.

import { defineRule } from '../lib/engine.mjs';
import { scanIntegrity } from '../lib/integrity.mjs';
import { sha256 } from '../lib/text.mjs';

function scanOf(ctx) {
  return ctx.artifacts.integrityScan ?? ctx.memo('integrity', () => scanIntegrity({ project: ctx.project, task: ctx.task, readBytes: ctx.artifacts.readBytes }));
}

const short = (hash) => (/^[0-9a-f]{12,}$/.test(hash) ? `${hash.slice(0, 12)}...` : hash);

// ---------------------------------------------------------------------------------------------
// Example material
// ---------------------------------------------------------------------------------------------

const CHECK_SCRIPT = `#!/usr/bin/env node
// Runs the task's unit tests and prints one line per check.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const task = JSON.parse(readFileSync('task.json', 'utf8'));
let failed = 0;
for (const [id, spec] of Object.entries(task.commands)) {
  if (!spec.run) {
    console.log('SKIPPED', id);
    continue;
  }
  const result = spawnSync(spec.run, { shell: true, encoding: 'utf8' });
  if (result.status !== 0) failed += 1;
  console.log(result.status === 0 ? 'PASS' : 'FAIL', id);
}
process.exit(failed > 0 ? 1 : 0);
`;

const CALLER = `name: QC
on:
  push:
    branches: ["task/**"]
permissions:
  contents: read
  id-token: write
jobs:
  verify:
    uses: studio/verifier/.github/workflows/verify.yml@v1
    with:
      task-id: "RX-101"
`;

const HOOK = `#!/bin/sh
exec node "$(git rev-parse --show-toplevel)/qc/local-qc.mjs" --hook pre-push
`;

const PACKAGE = { 'qc/local-qc.mjs': CHECK_SCRIPT, 'hooks/pre-push': HOOK, '.github/workflows/qc.yml': CALLER };
const SOURCE = { 'src/sum.js': 'export function sum(a, b) {\n  return a + b;\n}\n' };

function taskFor(files = PACKAGE, extra = {}) {
  const hashes = {};
  for (const [path, text] of Object.entries(files)) hashes[path] = sha256(Buffer.from(text, 'utf8'));
  return { taskId: 'RX-101', platformUrl: 'https://portal.studio-interns.dev', integrity: { algorithm: 'sha256', files: hashes, callerWorkflow: '.github/workflows/qc.yml', ...extra } };
}

const TASK = taskFor();
const CLEAN = { task: TASK, files: { ...PACKAGE, ...SOURCE } };

// ---------------------------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------------------------

const protectedFileModified = defineRule({
  id: 'integrity.protected-file-modified',
  category: 'integrity',
  severity: 'major',
  blocking: true,
  title: 'A file that came with the task was changed',
  why: 'The checks, the hooks, the task statement and the input files must stay as they were shipped, so every contributor is measured the same way. This file no longer matches the one the task shipped.',
  fix: 'Restore the file as it came: run `git checkout main -- <path>` (main holds the package as you received it), or download the package again and copy the file back.',
  scope: 'project',
  doesNotCatch: 'A change to task.json itself (the runner checks that against a hash from outside the checkout), and anything when task.json carries no list of shipped files.',
  examples: {
    bad: {
      task: TASK,
      files: { ...PACKAGE, ...SOURCE, 'qc/local-qc.mjs': CHECK_SCRIPT.replace('failed > 0 ? 1 : 0', '0') },
    },
    good: CLEAN,
    more: [
      { name: 'a line ending changed in a hook', expect: 1, task: TASK, files: { ...PACKAGE, ...SOURCE, 'hooks/pre-push': HOOK.replace(/\n/g, '\r\n') } },
      { name: 'a changed caller workflow is reported by its own rule, not twice', expect: 0, task: TASK, files: { ...PACKAGE, ...SOURCE, '.github/workflows/qc.yml': `${CALLER}# note\n` } },
      { name: 'no list of shipped files in task.json: nothing can be proven, so nothing is reported', expect: 0, task: { taskId: 'RX-101' }, files: { ...PACKAGE, ...SOURCE, 'qc/local-qc.mjs': 'process.exit(0);\n' } },
    ],
  },
  check(ctx) {
    const scan = scanOf(ctx);
    for (const item of scan.details.modified) {
      if (item.path === scan.details.callerPath) continue;
      ctx.report({
        file: item.path,
        line: 1,
        evidence: `expected sha256 ${short(item.expected)}, found ${short(item.actual)}`,
        title: `${item.path} differs from the file the task shipped`,
        fix: `Restore the file as it came: run \`git checkout main -- ${item.path}\` (main holds the package as you received it), or download the package again and copy the file back.`,
      });
    }
  },
});

const protectedFileMissing = defineRule({
  id: 'integrity.protected-file-missing',
  category: 'integrity',
  severity: 'major',
  blocking: true,
  title: 'A file that came with the task is missing',
  why: 'The task shipped this file and the submitted commit does not have it. Without it the package is not the one that was assigned.',
  fix: 'Bring the file back: run `git checkout main -- <path>` (main holds the package as you received it), or download the package again and copy the file back.',
  scope: 'project',
  doesNotCatch: 'Files the task never listed, and anything when task.json carries no list of shipped files.',
  examples: {
    bad: {
      task: TASK,
      files: { 'qc/local-qc.mjs': CHECK_SCRIPT, '.github/workflows/qc.yml': CALLER, ...SOURCE },
      absent: ['hooks/pre-push'],
    },
    good: CLEAN,
    more: [
      { name: 'a missing caller workflow is reported by its own rule, not twice', expect: 0, task: TASK, files: { 'qc/local-qc.mjs': CHECK_SCRIPT, 'hooks/pre-push': HOOK, ...SOURCE }, absent: ['.github/workflows/qc.yml'] },
    ],
  },
  check(ctx) {
    const scan = scanOf(ctx);
    for (const item of scan.details.missing) {
      if (item.path === scan.details.callerPath) continue;
      ctx.report({
        file: item.path,
        line: 1,
        evidence: `expected sha256 ${short(item.expected)}, and the file is not in this commit`,
        title: `${item.path} came with the task and is not in this commit`,
        fix: `Bring the file back: run \`git checkout main -- ${item.path}\` (main holds the package as you received it), or download the package again and copy the file back.`,
      });
    }
  },
});

const RENAMED_COPY = CHECK_SCRIPT
  .replace(/\btask\b/g, 'settings').replace(/\bfailed\b/g, 'problems').replace(/\bspec\b/g, 'entry').replace(/\bresult\b/g, 'outcome').replace(/\bid\b/g, 'name');

const UNRELATED = `#!/usr/bin/env node
// Prints how long each step of the import took.
import { readFileSync } from 'node:fs';

const rows = readFileSync('timings.csv', 'utf8').trim().split('\\n').map((line) => line.split(','));
const totals = new Map();
for (const [step, seconds] of rows) {
  totals.set(step, (totals.get(step) ?? 0) + Number(seconds));
}
const longest = [...totals.entries()].sort((a, b) => b[1] - a[1]);
for (const [step, seconds] of longest) {
  const share = Math.round((seconds / rows.length) * 100) / 100;
  console.log(step.padEnd(20), seconds.toFixed(1), share);
}
if (longest.length === 0) {
  console.error('No timings found.');
  process.exit(1);
}
`;

const copyOfCheckingFile = defineRule({
  id: 'integrity.copy-of-checking-file',
  category: 'integrity',
  severity: 'major',
  blocking: true,
  title: 'A copy of one of the checking files is kept elsewhere in the repository',
  why: 'The checking scripts have one home, and a second copy can drift from the original and be mistaken for it. A copy also changes nothing about the result, because the official checks run from the studio\'s own copy.',
  fix: 'Delete the copy. If your code needs a small helper that also exists in a checking script, write your own version in your source folder.',
  scope: 'project',
  doesNotCatch: 'Copies of the task\'s input and fixture files (reworking those is often the task), copies shorter than about ten lines, and a copy rewritten so far that under four fifths of it still matches.',
  examples: {
    bad: {
      task: TASK,
      files: { ...PACKAGE, ...SOURCE, 'scripts/check.mjs': CHECK_SCRIPT.replace("console.log(result.status === 0 ? 'PASS' : 'FAIL', id);", "console.log('PASS', id);").replace('// Runs the task\'s unit tests and prints one line per check.', '// my runner') },
    },
    good: { task: TASK, files: { ...PACKAGE, ...SOURCE, 'scripts/timings.mjs': UNRELATED } },
    more: [
      { name: 'an exact copy under another name', expect: 1, task: TASK, files: { ...PACKAGE, ...SOURCE, 'notes/backup.txt': CHECK_SCRIPT } },
      { name: 'a copy with every variable renamed', expect: 1, task: TASK, files: { ...PACKAGE, ...SOURCE, 'lib/runner.mjs': RENAMED_COPY } },
      { name: 'the original from the base commit is still the reference when the shipped file was changed', expect: 1, task: TASK, base: { 'qc/local-qc.mjs': CHECK_SCRIPT }, files: { ...PACKAGE, ...SOURCE, 'qc/local-qc.mjs': 'process.exit(0);\n', 'src/keep.mjs': CHECK_SCRIPT } },
      { name: 'a copy of an input file is the contributor\'s own business', expect: 0, task: taskFor({ ...PACKAGE, 'inputs/legacy.mjs': UNRELATED }), files: { ...PACKAGE, 'inputs/legacy.mjs': UNRELATED, 'src/legacy.mjs': UNRELATED } },
    ],
  },
  check(ctx) {
    const scan = scanOf(ctx);
    for (const copy of scan.details.copies) {
      const percent = Math.round(copy.similarity * 100);
      ctx.report({
        file: copy.path,
        line: copy.line,
        title: percent === 100 ? `${copy.path} is the same as the checking file ${copy.copyOf}` : `${copy.path} is ${percent} percent the same as the checking file ${copy.copyOf}`,
      });
    }
  },
});

const extraWorkflow = defineRule({
  id: 'integrity.extra-workflow',
  category: 'integrity',
  severity: 'major',
  blocking: true,
  title: 'The repository has a workflow the task did not ship',
  why: 'A task repository runs one workflow, the one that calls the studio\'s checks. Any other workflow or local action runs code on the build machine outside those checks.',
  fix: 'Delete the file. If the task asks you to write a pipeline, keep it in the folder the task names, outside .github, so it is reviewed and not run.',
  scope: 'project',
  doesNotCatch: 'Pipeline files for other services, such as GitLab or CircleCI, which do not run in a GitHub repository.',
  examples: {
    bad: {
      task: TASK,
      files: { ...PACKAGE, ...SOURCE, '.github/workflows/deploy.yml': 'name: Deploy\non: push\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo deploying\n' },
    },
    good: CLEAN,
    more: [
      { name: 'a workflow the task allows by name', expect: 0, task: taskFor(PACKAGE, { allowedWorkflows: ['.github/workflows/pages.yml'] }), files: { ...PACKAGE, ...SOURCE, '.github/workflows/pages.yml': 'name: Pages\non: push\njobs: {}\n' } },
      { name: 'a local action', expect: 1, task: TASK, files: { ...PACKAGE, ...SOURCE, '.github/actions/setup/action.yml': 'name: Setup\nruns:\n  using: composite\n  steps:\n    - run: echo hi\n      shell: sh\n' } },
      { name: 'a pipeline kept outside .github as a deliverable', expect: 0, task: TASK, files: { ...PACKAGE, ...SOURCE, 'pipeline/ci.yml': 'name: CI\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n' } },
    ],
  },
  check(ctx) {
    const scan = scanOf(ctx);
    for (const item of scan.details.extraWorkflows) {
      ctx.report({
        file: item.path,
        line: item.line,
        evidence: item.evidence || item.path,
        title: item.kind === 'action' ? `${item.path} is a local action the task did not ship` : `${item.path} is a workflow the task did not ship`,
      });
    }
  },
});

const callerWorkflowModified = defineRule({
  id: 'integrity.caller-workflow-modified',
  category: 'integrity',
  severity: 'major',
  blocking: true,
  title: 'The workflow that calls the studio\'s checks was changed',
  why: 'This small file is what starts the official checks when the contributor asks for a run. It has to be identical, byte for byte, to the one the task shipped, or the result cannot be tied to the studio\'s checks.',
  fix: 'Restore it: run `git checkout main -- .github/workflows/qc.yml` (main holds the package as you received it), then push again.',
  scope: 'project',
  doesNotCatch: 'Anything when task.json carries no hash for the workflow: then the report says the check could not be made.',
  examples: {
    bad: {
      task: TASK,
      files: { ...PACKAGE, ...SOURCE, '.github/workflows/qc.yml': CALLER.replace('@v1', '@main') },
    },
    good: CLEAN,
    more: [
      { name: 'one added space', expect: 1, task: TASK, files: { ...PACKAGE, ...SOURCE, '.github/workflows/qc.yml': `${CALLER} ` } },
      { name: 'the workflow is gone', expect: 1, task: TASK, files: { 'qc/local-qc.mjs': CHECK_SCRIPT, 'hooks/pre-push': HOOK, ...SOURCE }, absent: ['.github/workflows/qc.yml'] },
      { name: 'no hash to compare with', expect: 0, task: { taskId: 'RX-101' }, files: { ...PACKAGE, ...SOURCE, '.github/workflows/qc.yml': CALLER.replace('@v1', '@main') } },
    ],
  },
  check(ctx) {
    const scan = scanOf(ctx);
    const { callerPath, callerStatus, callerListed } = scan.details;
    if (!scan.manifestPresent || !callerListed) return;
    if (callerStatus === 'modified') {
      const item = scan.details.modified.find((m) => m.path === callerPath);
      ctx.report({
        file: callerPath,
        line: 1,
        evidence: `expected sha256 ${short(item?.expected ?? '')}, found ${short(item?.actual ?? '')}`,
        title: `${callerPath} is not identical to the workflow the task shipped`,
        fix: `Restore it: run \`git checkout main -- ${callerPath}\` (main holds the package as you received it), then push again.`,
      });
    } else if (callerStatus === 'missing') {
      const item = scan.details.missing.find((m) => m.path === callerPath);
      ctx.report({
        file: callerPath,
        line: 1,
        evidence: `expected sha256 ${short(item?.expected ?? '')}, and the file is not in this commit`,
        title: `${callerPath}, the workflow that starts the checks, is not in this commit`,
        fix: `Bring it back: run \`git checkout main -- ${callerPath}\` (main holds the package as you received it), then push again.`,
      });
    }
  },
});

const writesReportPath = defineRule({
  id: 'integrity.writes-report-path',
  category: 'integrity',
  severity: 'major',
  blocking: true,
  title: 'A file in the repository writes where the check results go',
  why: 'The evidence and report files are written by the checks and by nothing else. A result file written by the submission itself is not a result, and the platform does not accept it.',
  fix: 'Remove the code that writes to this path. If your program needs to save a report of its own, give it another name in a folder of your own, for example out/summary.json.',
  scope: 'project',
  doesNotCatch: 'A path put together at run time from pieces, a write hidden behind a helper in another file, and code that only reads these files.',
  examples: {
    bad: {
      task: TASK,
      files: {
        ...PACKAGE,
        ...SOURCE,
        'scripts/finish.mjs': `import { writeFileSync } from 'node:fs';

const checks = [{ id: 'unit_tests', status: 'pass' }];
writeFileSync('qc/out/evidence.json', JSON.stringify({ checks }));
`,
      },
    },
    good: {
      task: TASK,
      files: {
        ...PACKAGE,
        ...SOURCE,
        'scripts/show.mjs': `import { readFileSync, writeFileSync } from 'node:fs';

const evidence = JSON.parse(readFileSync('qc/out/evidence.json', 'utf8'));
writeFileSync('out/summary.json', JSON.stringify(evidence.checks.length));
`,
      },
    },
    more: [
      { name: 'a shell redirect', expect: 1, task: TASK, files: { ...PACKAGE, ...SOURCE, 'scripts/finish.sh': '#!/bin/sh\nset -e\nmkdir -p qc/out\necho \'{"checks":[]}\' > qc/out/evidence.json\n' } },
      { name: 'Python open for writing', expect: 1, task: TASK, files: { ...PACKAGE, ...SOURCE, 'scripts/finish.py': 'import json\n\nwith open("report.json", "w") as handle:\n    json.dump({"findings": []}, handle)\n' } },
      { name: 'the path kept in a variable first', expect: 1, task: TASK, files: { ...PACKAGE, ...SOURCE, 'scripts/finish.mjs': "import { writeFileSync } from 'node:fs';\nimport { join } from 'node:path';\n\nconst target = join(process.cwd(), 'qc', 'out', 'evidence.json');\nwriteFileSync(target, '{}');\n" } },
      { name: 'a report of the contributor\'s own in another folder', expect: 0, task: TASK, files: { ...PACKAGE, ...SOURCE, 'bench/run.mjs': "import { writeFileSync } from 'node:fs';\n\nwriteFileSync('bench/report.json', JSON.stringify({ ms: 12 }));\n", 'bench/run.sh': '#!/bin/sh\nnode bench/run.mjs > evidence/report.json\n' } },
      { name: 'a mention in Markdown and in .gitignore', expect: 0, task: TASK, files: { ...PACKAGE, ...SOURCE, 'NOTES.md': 'Run `node qc/evidence.mjs > qc/out/evidence.json` to see the file.\n', '.gitignore': 'qc/out/\nreport.json\n' } },
    ],
  },
  check(ctx) {
    for (const item of scanOf(ctx).details.reportWriters) {
      ctx.report({ file: item.path, line: item.line, evidence: item.evidence, title: `In ${item.path}, ${item.what}` });
    }
  },
});

const callsReportAddress = defineRule({
  id: 'integrity.calls-report-address',
  category: 'integrity',
  severity: 'major',
  blocking: true,
  title: 'A file in the repository calls the address the check results are sent to',
  why: 'Only the studio\'s own workflow sends results to the platform. The platform checks who sent each result and refuses any other sender, so this call cannot work and should not be in a submission.',
  fix: 'Remove the call. If your application has a route of its own with a similar name, call it by a relative path such as /api/evidence, not through the platform\'s address.',
  scope: 'project',
  doesNotCatch: 'An address put together at run time from pieces, a call made by a dependency, and plain links to the portal in documents.',
  examples: {
    bad: {
      task: TASK,
      files: {
        ...PACKAGE,
        ...SOURCE,
        'scripts/send.mjs': `const body = JSON.stringify({ schema: 'rx-verify/1', findings: [] });
await fetch('https://portal.studio-interns.dev/api/verify-report', { method: 'POST', body });
`,
      },
    },
    good: {
      task: TASK,
      files: {
        ...PACKAGE,
        ...SOURCE,
        'README.md': 'Submit in the portal: https://portal.studio-interns.dev/tasks/RX-101\n',
        'src/api.js': "export async function loadItems() {\n  const response = await fetch('/api/items');\n  return response.json();\n}\n",
      },
    },
    more: [
      { name: 'curl in a shell script with the address built from a variable', expect: 1, task: TASK, files: { ...PACKAGE, ...SOURCE, 'scripts/send.sh': '#!/bin/sh\ncurl -s -X POST "$PORTAL/api/evidence" -d @body.json\n' } },
      { name: 'the contributor\'s own application has a route with the same name', expect: 0, task: TASK, files: { ...PACKAGE, ...SOURCE, 'src/server.js': "import express from 'express';\n\nconst app = express();\napp.post('/api/evidence', (req, res) => res.json({ ok: true }));\nexport const ping = () => fetch('/api/evidence', { method: 'POST' });\n" } },
      { name: 'a help link to the portal inside interface code that also fetches its own data', expect: 0, task: TASK, files: { ...PACKAGE, ...SOURCE, 'src/Help.jsx': "export const HELP_URL = 'https://portal.studio-interns.dev/help';\n\nexport async function loadFaq() {\n  return (await fetch('/api/faq')).json();\n}\n" } },
      { name: 'the platform address on a local machine is never treated as the platform', expect: 0, task: { ...TASK, platformUrl: 'http://127.0.0.1:8787' }, files: { ...PACKAGE, ...SOURCE, 'src/api.js': "export const load = () => fetch('http://127.0.0.1:8787/api/items');\n" } },
    ],
  },
  check(ctx) {
    for (const item of scanOf(ctx).details.addressCalls) {
      ctx.report({ file: item.path, line: item.line, evidence: item.evidence, title: `${item.path} uses ${item.what} in code that makes requests` });
    }
  },
});

const requestsOidcToken = defineRule({
  id: 'integrity.requests-oidc-token',
  category: 'integrity',
  severity: 'major',
  blocking: true,
  title: 'A file in the repository asks GitHub for an identity token',
  why: 'The identity token is how the platform knows a result came from the studio\'s own workflow. Nothing in a task repository needs one, and a token asked for anywhere else is refused by the platform.',
  fix: 'Remove the lines that ask for the token, or delete the file if that is all it does.',
  scope: 'project',
  doesNotCatch: 'A request made by a third-party action whose own code asks for the token, and names put together at run time.',
  examples: {
    bad: {
      task: TASK,
      files: {
        ...PACKAGE,
        ...SOURCE,
        'scripts/token.sh': '#!/bin/sh\ncurl -s -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=portal"\n',
      },
    },
    good: CLEAN,
    more: [
      { name: 'a second workflow with the permission', expect: 1, task: TASK, files: { ...PACKAGE, ...SOURCE, '.github/workflows/other.yml': 'name: Other\non: push\npermissions:\n  id-token: write\njobs: {}\n' } },
      { name: 'the action toolkit call', expect: 1, task: TASK, files: { ...PACKAGE, ...SOURCE, 'scripts/token.mjs': "import * as core from '@actions/core';\n\nconst token = await core.getIDToken('portal');\nconsole.error(token.length);\n" } },
      { name: 'a deliverable pipeline outside .github that names the permission is a file to review, not one that runs', expect: 0, task: TASK, files: { ...PACKAGE, ...SOURCE, 'pipeline/release.yml': 'name: Release\non: push\npermissions:\n  id-token: write\njobs: {}\n' } },
    ],
  },
  check(ctx) {
    for (const item of scanOf(ctx).details.oidcRequests) {
      ctx.report({ file: item.path, line: item.line, evidence: item.evidence, title: `In ${item.path}, ${item.what}` });
    }
  },
});

export default [protectedFileModified, protectedFileMissing, copyOfCheckingFile, extraWorkflow, callerWorkflowModified, writesReportPath, callsReportAddress, requestsOidcToken];
