// The rules behind the own project stage. The stage itself is lib/own-project.mjs; this file gives
// each of its findings a place in the rule list, so that they show in RULES.md and have examples like
// every other rule. Each rule reads `ctx.artifacts.ownProject`: the `ownProject` of runOwnProject.

import { defineRule } from '../lib/engine.mjs';
import { OWN_RULE_IDS, OWN_TEXT, ownProjectFindings } from '../lib/own-project.mjs';

const BASE_SHA = '1f3a9c0d2b7e4f6a8c1d3e5f7a9b0c2d4e6f8a1b';

const REQUIREMENTS_JSON = `{
  "type": "cli",
  "requirements": [
    { "id": "R1", "text": "Replaces every e-mail address in the input with [email]." },
    { "id": "R2", "text": "Exits with code 2 and prints the line number when the input file has an unclosed quote." }
  ],
  "benchmarks": [
    { "id": "B1", "measures": "Time to redact a 1 MB log file", "command": "node bench/redact.mjs", "target": { "op": "<=", "value": 200, "unit": "ms" } }
  ],
  "run": "node bin/redact.js"
}
`;

const TEST_BOTH = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../src/redact.js';

test('R1: replaces an e-mail address', () => {
  assert.equal(redact('mail asha@example.org now'), 'mail [email] now');
});

test('R2: exits with code 2 on an unclosed quote', () => {
  assert.deepEqual(redact.check('say "hi'), { code: 2, line: 1 });
});
`;

const TEST_R1_ONLY = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../src/redact.js';

test('R1: replaces an e-mail address', () => {
  assert.equal(redact('mail asha@example.org now'), 'mail [email] now');
});

test('an unclosed quote is an error', () => {
  assert.deepEqual(redact.check('say "hi'), { code: 2, line: 1 });
});
`;

const files = (test = TEST_BOTH) => ({ '.studio/requirements.json': REQUIREMENTS_JSON, 'tests/redact.test.mjs': test });

const requirements = (r2 = 1) => [
  { id: 'R1', text: 'Replaces every e-mail address in the input with [email].', tests: 1, status: 'pass' },
  { id: 'R2', text: 'Exits with code 2 and prints the line number when the input file has an unclosed quote.', tests: r2, status: r2 > 0 ? 'pass' : 'fail' },
];
const benchmark = (over = {}) => ({ id: 'B1', op: '<=', target: 200, unit: 'ms', measured: 143.2, how: 'printed', status: 'pass', command: 'node bench/redact.mjs', detail: 'Measured 143.2 ms, target <= 200 ms.', ...over });
const cliBar = (over = {}) => [
  { id: 'cli_help', status: 'pass', summary: '`node bin/redact.js --help` exited with code 0 and printed help.' },
  { id: 'cli_error_exit', status: 'pass', summary: '`node bin/redact.js --rx-no-such-option` exited with code 2.' },
  { id: 'linux', status: 'pass', summary: 'The checks ran on a Linux machine.' },
].map((item) => ({ ...item, ...(over[item.id] ?? {}) }));

/** A whole stage result, with what a case changes. */
function result({ r2 = 1, onBase = 'fail', onHead = 'pass', bench = benchmark(), bar = cliBar(), baseDetail = '', headDetail = '' } = {}) {
  return {
    ownProject: {
      type: 'cli', passed: false, judgedOn: 'own_tests',
      requirements: requirements(r2),
      tests: { base: BASE_SHA, onBase, onHead, command: 'npm test', baseDetail, headDetail },
      benchmarks: bench ? [bench] : [],
      typeBar: bar,
    },
  };
}

function ownRule(rule, examples, doesNotCatch) {
  const text = OWN_TEXT[rule];
  return defineRule({
    id: rule,
    category: 'tests',
    severity: 'major',
    blocking: true,
    title: text.title,
    why: text.why,
    fix: text.fix,
    scope: 'project',
    doesNotCatch,
    examples: {
      ...examples,
      more: [{ name: 'not an own project: no stage result', expect: 0, files: files() }, ...(examples.more ?? [])],
    },
    check(ctx) {
      const own = ctx.artifacts.ownProject;
      if (!own) return;
      for (const finding of ownProjectFindings(own, { project: ctx.project, task: ctx.task })) {
        if (finding.rule !== rule) continue;
        ctx.report({ file: finding.file, line: finding.line, endLine: finding.line, evidence: finding.evidence, title: finding.title, why: finding.why, fix: finding.fix });
      }
    },
  });
}

const requirementUntested = ownRule(OWN_RULE_IDS.untested, {
  bad: { files: files(TEST_R1_ONLY), artifacts: result({ r2: 0 }) },
  good: { files: files(), artifacts: result() },
  more: [{ name: 'two requirements with no test give two findings', expect: 2, files: files(), artifacts: { ownProject: { ...result().ownProject, requirements: requirements(0).map((r) => ({ ...r, tests: 0, status: 'fail' })) } } }],
}, 'Whether the test that names a requirement really checks it. A test named after R2 that asserts nothing still counts here; the base and head run and the other test rules look at what the tests do.');

const testsPassOnBase = ownRule(OWN_RULE_IDS.passOnBase, {
  bad: { files: files(), artifacts: result({ onBase: 'pass', baseDetail: `\`npm test\` passed on the first commit ${BASE_SHA.slice(0, 12)} with 1 test file of the latest commit laid over it.` }) },
  good: { files: files(), artifacts: result() },
  more: [{ name: 'the tests were not run on the base', expect: 0, files: files(), artifacts: result({ onBase: 'not_run', onHead: 'not_run' }) }],
}, 'Tests that fail on the first commit for a reason unrelated to the project, such as a missing package. Any failure there counts as a fail.');

const testsFailOnHead = ownRule(OWN_RULE_IDS.failOnHead, {
  bad: { files: files(), artifacts: result({ onHead: 'fail', headDetail: '`npm test` did not pass on the latest commit. See the unit tests check.' }) },
  good: { files: files(), artifacts: result() },
}, 'Tests that pass by luck, such as a test that depends on timing. One passing run on the latest commit is enough here.');

const benchmarkFailed = ownRule(OWN_RULE_IDS.benchmarkFailed, {
  bad: { files: files(), artifacts: result({ bench: benchmark({ measured: null, how: 'none', status: 'fail', failed: true, detail: '`node bench/redact.mjs` ended with exit code 1.' }) }) },
  good: { files: files(), artifacts: result() },
}, 'A benchmark that measures something other than what its proposal says. The number it prints is taken as it is.');

const benchmarkMissed = ownRule(OWN_RULE_IDS.benchmarkMissed, {
  bad: { files: files(), artifacts: result({ bench: benchmark({ measured: 312, status: 'fail', detail: 'Measured 312 ms, target <= 200 ms.' }) }) },
  good: { files: files(), artifacts: result() },
  more: [
    { name: 'a benchmark with no number and a unit that is not a time', expect: 1, files: files(), artifacts: result({ bench: benchmark({ unit: 'MB', measured: null, how: 'none', status: 'fail', unmeasured: true }) }) },
    { name: 'a benchmark that was not run', expect: 0, files: files(), artifacts: result({ bench: benchmark({ measured: null, how: 'none', status: 'not_run' }) }) },
  ],
}, 'Noise between runs. A time measured by the verifier is the median of three runs of the command, start-up included; print `rx-bench: <number>` for a value of your own.');

const typeBar = ownRule(OWN_RULE_IDS.typeBar, {
  bad: { files: files(), artifacts: result({ bar: cliBar({ cli_error_exit: { status: 'fail', summary: '`node bin/redact.js --rx-no-such-option` exited with code 0. An unknown option needs an error exit.' } }) }) },
  good: { files: files(), artifacts: result() },
  more: [
    { name: 'a run that was not on Linux is not a failure', expect: 0, files: files(), artifacts: result({ bar: cliBar({ linux: { status: 'not_run', summary: 'This run was on darwin. The official run is on Linux.' } }) }) },
    { name: 'each failed item is one finding', expect: 2, files: files(), artifacts: result({ bar: cliBar({ cli_help: { status: 'fail', summary: 'No help.' }, cli_error_exit: { status: 'fail', summary: 'Exit 0.' } }) }) },
  ],
}, 'How good the help text is, or whether the front end is pleasant to use. The bar checks a few facts a machine can confirm.');

export default [requirementUntested, testsPassOnBase, testsFailOnHead, benchmarkFailed, benchmarkMissed, typeBar];
