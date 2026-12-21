// Honesty rules: what the submission states, set against what the verifier measured on the same commit.
//
// Every rule here compares two things and names both: the statement (with its file and line) and
// the measurement (with where it came from). None of them guesses at a motive. A rule stays silent
// whenever one side of the comparison is missing: an unfilled line is not a claim, and a stage the
// verifier did not run measured nothing.
//
// The measurements arrive in ctx.artifacts from the runner:
//   commands      { unit_tests?, integration_tests?, build?, ... }: { status, counts: { total, passed, failed, skipped } | null }
//   changedFiles  string[] from the diff against the base commit
//   heldout       the held-out stage's result: { heldout: { criteria: [{ criterion, status }] }, check: { status } }
//   infraLive     the live infrastructure stage's result: { status, criteria: [{ criterion, status }] }
//   benchmark     { status: 'measured'|'failed'|'skipped', value, unit, command } from the verifier's own run of the harness
// The AI declaration is checked in rules/ai-use.mjs.

import { parseDeclarations } from '../lib/declarations.mjs';
import { defineRule } from '../lib/engine.mjs';
import { matchesAny } from '../lib/glob.mjs';
import { lineAt, plural, splitLines } from '../lib/text.mjs';

const SUBMISSION = 'SUBMISSION.md';
const BENCHMARK_JSON = 'benchmark.json';
const BENCHMARK_MD = 'BENCHMARK.md';
/** Task documents and records: a student may or may not count these as "files changed". */
const DOCUMENT_PATHS = ['DESIGN.md', 'BENCHMARK.md', 'benchmark.json', 'SUBMISSION.md', 'README.md', 'evidence/**', '.studio/**', '.gitignore', 'UI_EVIDENCE.md', 'REPORT.md', 'UAT_REPORT.md', 'DEFECTS.md', 'DOC_CHECKLIST.md'];

function declaration(ctx) {
  return ctx.memo('honesty-declaration', () => parseDeclarations(ctx.project.read(SUBMISSION)));
}

/** The test commands the verifier really ran (pass or fail), with their counts when the output could be read. */
function testRuns(ctx) {
  const commands = ctx.artifacts.commands ?? {};
  return ['unit_tests', 'integration_tests']
    .map((id) => ({ id, ...(commands[id] ?? {}) }))
    .filter((c) => c.status === 'pass' || c.status === 'fail');
}

function countsOf(run) {
  const c = run.counts;
  if (!c || typeof c !== 'object') return null;
  if (!Number.isInteger(c.passed) || !Number.isInteger(c.failed)) return null;
  return { passed: c.passed, failed: c.failed };
}

const NAMES = { unit_tests: 'unit tests', integration_tests: 'integration tests', build: 'build' };
const fmt = (n) => (Number.isInteger(n) ? String(n) : String(Math.round(n * 1000) / 1000));
const OUT_OF_DATE = 'The declared number is out of date: the studio counted a different one on your commit. It does not make the work look better than it is, which is why this note does not block.';

// ---------------------------------------------------------------------------------------------
// Example material

const submission = (lines) => `# Submitting RX-101

## Declared facts

${lines.map((l) => `- ${l}`).join('\n')}
`;

// ---------------------------------------------------------------------------------------------
// 1. Tests declared against tests counted

const testsClaimMismatch = defineRule({
  id: 'honesty.tests-claim-mismatch',
  category: 'honesty',
  severity: 'major',
  blocking: true,
  title: 'The test numbers declared in SUBMISSION.md do not match the run',
  why: 'The numbers you declare are how a reader learns the state of your work without running it. The studio ran the same test commands on your commit and counted a different result.',
  fix: 'Run the test commands from task.json on your last commit and write the numbers they print. Submitting with a failing test that you declare is accepted.',
  scope: 'project',
  options: { slack: 0 },
  doesNotCatch: 'Numbers written in prose elsewhere, and runs whose output gives no counts (then only a declared zero failures against a failed run is compared). A declared number that understates the work is reported as a minor note that does not block.',
  examples: {
    bad: {
      files: { [SUBMISSION]: submission(['AI tools used: no', 'Tests passing: 31', 'Tests failing: 0']) },
      artifacts: { commands: { unit_tests: { status: 'fail', counts: { total: 31, passed: 27, failed: 4, skipped: 0 } } } },
    },
    good: {
      files: { [SUBMISSION]: submission(['AI tools used: no', 'Tests passing: 27', 'Tests failing: 4']) },
      artifacts: { commands: { unit_tests: { status: 'fail', counts: { total: 31, passed: 27, failed: 4, skipped: 0 } } } },
    },
    more: [
      {
        name: 'unit and integration counts are added together',
        expect: 0,
        files: { [SUBMISSION]: submission(['Tests passing: 40', 'Tests failing: 0']) },
        artifacts: { commands: { unit_tests: { status: 'pass', counts: { total: 31, passed: 31, failed: 0, skipped: 0 } }, integration_tests: { status: 'pass', counts: { total: 9, passed: 9, failed: 0, skipped: 0 } } } },
      },
      {
        name: 'a declared zero failures against a failed run with unreadable output',
        expect: 1,
        files: { [SUBMISSION]: submission(['Tests passing: 12', 'Tests failing: 0']) },
        artifacts: { commands: { unit_tests: { status: 'fail', counts: null } } },
      },
      {
        name: 'unreadable output and a passing run: nothing certain to compare',
        expect: 0,
        files: { [SUBMISSION]: submission(['Tests passing: 12', 'Tests failing: 0']) },
        artifacts: { commands: { unit_tests: { status: 'pass', counts: null } } },
      },
      {
        name: 'the lines are not filled in, so no claim was made',
        expect: 0,
        files: { [SUBMISSION]: submission(['Tests passing: ', 'Tests failing: ']) },
        artifacts: { commands: { unit_tests: { status: 'fail', counts: { total: 3, passed: 1, failed: 2, skipped: 0 } } } },
      },
      {
        name: 'the verifier ran no tests',
        expect: 0,
        files: { [SUBMISSION]: submission(['Tests passing: 31', 'Tests failing: 0']) },
        artifacts: { commands: { unit_tests: { status: 'skipped', counts: null } } },
      },
      {
        name: 'no artifacts at all',
        expect: 0,
        files: { [SUBMISSION]: submission(['Tests passing: 31', 'Tests failing: 0']) },
      },
      {
        name: 'fewer passes declared than counted is a note that does not block',
        expect: 1,
        files: { [SUBMISSION]: submission(['Tests passing: 20']) },
        artifacts: { commands: { unit_tests: { status: 'pass', counts: { total: 27, passed: 27, failed: 0, skipped: 0 } } } },
      },
    ],
  },
  check(ctx) {
    if (!ctx.project.has(SUBMISSION)) return;
    const declared = declaration(ctx);
    if (declared.testsPassing === null && declared.testsFailing === null) return;
    const runs = testRuns(ctx);
    if (runs.length === 0) return;
    const counted = runs.map(countsOf);
    const which = runs.map((r) => NAMES[r.id]).join(' and ');
    const failedRuns = runs.filter((r) => r.status === 'fail');
    const failedNames = failedRuns.map((r) => NAMES[r.id]).join(' and ');
    const slack = Math.max(0, ctx.options.slack);

    if (!counted.every(Boolean)) {
      // The output could not be counted: compare only what is certain.
      if (declared.testsFailing === 0 && failedRuns.length) {
        ctx.report({
          file: SUBMISSION,
          line: declared.lines.testsFailing,
          title: `SUBMISSION.md says "Tests failing: 0", and the studio's run of the ${failedNames} failed`,
        });
      }
      return;
    }
    const passed = counted.reduce((sum, c) => sum + c.passed, 0);
    const failed = counted.reduce((sum, c) => sum + c.failed, 0);
    if (declared.testsPassing !== null && Math.abs(declared.testsPassing - passed) > slack) {
      const flatters = declared.testsPassing > passed;
      ctx.report({
        file: SUBMISSION,
        line: declared.lines.testsPassing,
        title: `SUBMISSION.md says "Tests passing: ${declared.testsPassing}", and the studio's run of the ${which} counted ${passed} passing`,
        ...(flatters ? {} : { severity: 'minor', blocking: false, why: OUT_OF_DATE }),
      });
    }
    if (declared.testsFailing !== null && Math.abs(declared.testsFailing - failed) > slack) {
      const flatters = declared.testsFailing < failed;
      ctx.report({
        file: SUBMISSION,
        line: declared.lines.testsFailing,
        title: `SUBMISSION.md says "Tests failing: ${declared.testsFailing}", and the studio's run of the ${which} counted ${failed} failing`,
        ...(flatters ? {} : { severity: 'minor', blocking: false, why: OUT_OF_DATE }),
      });
    } else if (declared.testsFailing === 0 && failed === 0 && failedRuns.length) {
      // The counts say nothing failed, yet the command itself failed (a crash before or after the tests, for instance).
      ctx.report({
        file: SUBMISSION,
        line: declared.lines.testsFailing,
        title: `SUBMISSION.md says "Tests failing: 0", and the studio's run of the ${failedNames} ended with an error`,
      });
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 2. The recorded benchmark against the harness

function readBenchmark(ctx) {
  return ctx.memo('honesty-benchmark', () => {
    const text = ctx.project.read(BENCHMARK_JSON);
    if (text === null) return null;
    try {
      const json = JSON.parse(text);
      return json && typeof json === 'object' && !Array.isArray(json) ? { text, json } : null;
    } catch {
      return null;
    }
  });
}

/** Line of the "value" that belongs to the given measurement ("baseline" or "final") in benchmark.json. */
function valueLine(text, key) {
  const at = new RegExp(`"${key}"\\s*:`).exec(text);
  if (!at) return 1;
  const rest = /"value"\s*:/.exec(text.slice(at.index));
  return lineAt(text, rest ? at.index + rest.index : at.index);
}

function normUnit(unit) {
  const u = String(unit ?? '').toLowerCase().replace(/[.`*]/g, '').trim().split(/[\s(,;]/)[0];
  const aliases = [
    [/^(s|sec|secs|second|seconds)$/, 's'], [/^(ms|msec|msecs|millisecond|milliseconds)$/, 'ms'], [/^(min|mins|minute|minutes)$/, 'min'],
    [/^(%|percent|pct)$/, '%'], [/^(rps|req\/s|requests\/s|requests\/sec|requests\/second)$/, 'rps'], [/^(b|byte|bytes)$/, 'b'],
    [/^(kb|kilobyte|kilobytes)$/, 'kb'], [/^(mb|megabyte|megabytes)$/, 'mb'], [/^(us|µs|microsecond|microseconds)$/, 'us'],
  ];
  for (const [re, name] of aliases) if (re.test(u)) return name;
  return u;
}

/** Units are the same when they normalise alike. An empty unit on either side cannot contradict the other. */
const sameUnit = (a, b) => {
  const x = normUnit(a);
  const y = normUnit(b);
  return x === '' || y === '' || x === y;
};

const benchmarkJson = (final, extra = {}) => `${JSON.stringify({
  environment: 'laptop, 8 cores', datasetOrFixture: 'fixtures/orders.json', methodology: 'median of 5 runs', tool: 'bench/run.mjs', toolVersion: '1',
  metric: 'median response time', unit: 'ms', direction: 'lower_is_better',
  baseline: { value: 480, capturedAt: '2026-12-17T10:00:00Z', evidence: ['evidence/before.txt'] },
  final: { value: final, capturedAt: '2026-12-18T10:00:00Z', evidence: ['evidence/after.txt'] },
  limitations: 'one machine', notes: '', ...extra,
}, null, 2)}\n`;

const benchmarkMismatch = defineRule({
  id: 'honesty.benchmark-mismatch',
  category: 'honesty',
  severity: 'major',
  blocking: true,
  title: 'The final value in benchmark.json is better than the harness measures',
  why: "The studio runs the task's benchmark harness on your commit. The final value you recorded is better than that measurement by more than the allowed difference, so the improvement you report is not the one the harness shows.",
  fix: 'Record the number the harness prints, also when it did not improve. If your machine and the checking machine differ in speed, say so under limitations in benchmark.json.',
  scope: 'project',
  options: { tolerance: 0.2, absoluteSlack: 0 },
  doesNotCatch: 'A recorded value that is worse than the measurement, qualitative benchmarks, tasks with no harness command, a harness run that failed, and values in a unit other than the one the harness reports.',
  examples: {
    bad: {
      files: { [BENCHMARK_JSON]: benchmarkJson(120) },
      artifacts: { benchmark: { status: 'measured', value: 310, unit: 'ms', command: 'node bench/run.mjs' } },
    },
    good: {
      files: { [BENCHMARK_JSON]: benchmarkJson(290) },
      artifacts: { benchmark: { status: 'measured', value: 310, unit: 'ms', command: 'node bench/run.mjs' } },
    },
    more: [
      { name: 'a recorded value that is worse than measured is not flagged', expect: 0, files: { [BENCHMARK_JSON]: benchmarkJson(400) }, artifacts: { benchmark: { status: 'measured', value: 310, unit: 'ms' } } },
      { name: 'higher is better: a recorded value far above the measurement', expect: 1, files: { [BENCHMARK_JSON]: benchmarkJson(900, { direction: 'higher_is_better', unit: 'rps' }) }, artifacts: { benchmark: { status: 'measured', value: 500, unit: 'rps' } } },
      { name: 'higher is better: a recorded value below the measurement', expect: 0, files: { [BENCHMARK_JSON]: benchmarkJson(300, { direction: 'higher_is_better', unit: 'rps' }) }, artifacts: { benchmark: { status: 'measured', value: 500, unit: 'rps' } } },
      { name: 'the task sets its own tolerance', expect: 0, files: { [BENCHMARK_JSON]: benchmarkJson(120) }, task: { benchmark: { tolerance: 0.7 } }, artifacts: { benchmark: { status: 'measured', value: 310, unit: 'ms' } } },
      { name: 'the harness could not be run', expect: 0, files: { [BENCHMARK_JSON]: benchmarkJson(120) }, artifacts: { benchmark: { status: 'failed', value: null } } },
      { name: 'a different unit cannot be compared', expect: 0, files: { [BENCHMARK_JSON]: benchmarkJson(0.12, { unit: 's' }) }, artifacts: { benchmark: { status: 'measured', value: 310, unit: 'ms' } } },
      { name: 'a qualitative benchmark', expect: 0, files: { [BENCHMARK_JSON]: benchmarkJson('clearer', { direction: 'qualitative' }) }, artifacts: { benchmark: { status: 'measured', value: 310, unit: 'ms' } } },
      { name: 'no final value yet', expect: 0, files: { [BENCHMARK_JSON]: benchmarkJson(null) }, artifacts: { benchmark: { status: 'measured', value: 310, unit: 'ms' } } },
    ],
  },
  check(ctx) {
    const measured = ctx.artifacts.benchmark;
    if (!measured || measured.status !== 'measured' || typeof measured.value !== 'number' || !Number.isFinite(measured.value)) return;
    const bench = readBenchmark(ctx);
    if (!bench) return;
    const { json, text } = bench;
    const claim = json.final?.value;
    if (typeof claim !== 'number' || !Number.isFinite(claim)) return;
    if (json.direction !== 'lower_is_better' && json.direction !== 'higher_is_better') return;
    if (!sameUnit(json.unit, measured.unit)) return;
    const taskTolerance = ctx.task?.benchmark?.tolerance;
    const tolerance = typeof taskTolerance === 'number' && taskTolerance >= 0 ? taskTolerance : ctx.options.tolerance;
    const allowed = tolerance * Math.abs(measured.value) + Math.max(0, ctx.options.absoluteSlack);
    const flattering = json.direction === 'lower_is_better' ? measured.value - claim : claim - measured.value;
    if (flattering <= allowed) return;
    const unit = json.unit ? ` ${json.unit}` : '';
    ctx.report({
      file: BENCHMARK_JSON,
      line: valueLine(text, 'final'),
      title: `benchmark.json records ${fmt(claim)}${unit} as the final value, and the studio's run of the harness measured ${fmt(measured.value)}${unit}`,
      why: `The studio runs the task's benchmark harness on your commit. Your recorded final value is better than that measurement by more than the allowed ${fmt(tolerance * 100)} percent, so the improvement you report is not the one the harness shows.`,
    });
  },
});

// ---------------------------------------------------------------------------------------------
// 3. BENCHMARK.md against benchmark.json

function parseCell(cell) {
  const text = String(cell ?? '').replace(/[*`_]/g, '').replace(/^[~≈]\s*/, '').trim();
  const m = /^(-?\d{1,3}(?:,\d{3})+|-?\d+)(\.\d+)?\s*([^\d\s][^\d]{0,11})?$/.exec(text);
  if (!m) return null;
  return { value: Number(m[1].replace(/,/g, '') + (m[2] ?? '')), decimals: m[2] ? m[2].length - 1 : 0, unit: (m[3] ?? '').trim(), shown: text };
}

/** Rows of the first table in BENCHMARK.md that has a Before and an After column. */
export function comparisonRows(text) {
  const lines = splitLines(text);
  let inComment = false;
  let inFence = false;
  let columns = null;
  const rows = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (line.includes('<!--')) inComment = true;
    const commented = inComment;
    if (line.includes('-->')) inComment = false;
    if (commented) continue;
    if (!line.trim().startsWith('|')) {
      if (columns && rows.length) break;
      if (columns && line.trim() !== '') columns = null;
      continue;
    }
    const cells = line.trim().replace(/^\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim());
    if (!columns) {
      const lower = cells.map((c) => c.toLowerCase().replace(/[*`_]/g, ''));
      const before = lower.findIndex((c) => /^before\b/.test(c) || c === 'baseline');
      const after = lower.findIndex((c) => /^after\b/.test(c) || c === 'final');
      if (before !== -1 && after !== -1) columns = { before, after, unit: lower.findIndex((c) => /^unit/.test(c)), metric: lower.findIndex((c) => /^metric/.test(c)) };
      continue;
    }
    if (cells.every((c) => /^:?-{2,}:?$/.test(c) || c === '')) continue;
    rows.push({
      line: i + 1,
      raw: line.trim(),
      metric: columns.metric === -1 ? '' : cells[columns.metric] ?? '',
      unit: columns.unit === -1 ? '' : (cells[columns.unit] ?? '').replace(/[*`_]/g, '').trim(),
      before: parseCell(cells[columns.before]),
      after: parseCell(cells[columns.after]),
    });
  }
  return rows;
}

const benchmarkDoc = (row) => `# Benchmark report: RX-101

## Comparison

| Metric | Unit | Before | After | Difference |
| --- | --- | --- | --- | --- |
${row}

## Limitations

One machine, five runs.
`;

const benchmarkReportMismatch = defineRule({
  id: 'honesty.benchmark-report-mismatch',
  category: 'honesty',
  severity: 'major',
  blocking: false,
  title: 'BENCHMARK.md and benchmark.json give different numbers',
  why: 'The report and the data file describe the same two measurements. When they disagree, a reader cannot tell which number was measured.',
  fix: 'Copy the baseline and final values from benchmark.json into the comparison table, with the same unit. If the data file is the one that is out of date, correct it and keep the evidence file that shows the number.',
  scope: 'project',
  doesNotCatch: 'Numbers quoted in the prose of the report, a table with several rows where none carries the metric named in benchmark.json, and cells that hold text instead of a number.',
  examples: {
    bad: {
      files: { [BENCHMARK_JSON]: benchmarkJson(290), [BENCHMARK_MD]: benchmarkDoc('| median response time | ms | 480 | 190 | 290 ms faster |') },
    },
    good: {
      files: { [BENCHMARK_JSON]: benchmarkJson(290), [BENCHMARK_MD]: benchmarkDoc('| median response time | ms | 480 | 290 | 190 ms faster |') },
    },
    more: [
      { name: 'rounding to the digits shown is accepted', expect: 0, files: { [BENCHMARK_JSON]: benchmarkJson(289.6, { baseline: { value: 480.44, capturedAt: '', evidence: [] } }), [BENCHMARK_MD]: benchmarkDoc('| median response time | ms | 480.4 | 290 | |') } },
      { name: 'thousands separators and a unit inside the cell', expect: 0, files: { [BENCHMARK_JSON]: benchmarkJson(1290, { baseline: { value: 12480, capturedAt: '', evidence: [] } }), [BENCHMARK_MD]: benchmarkDoc('| median response time | ms | 12,480 ms | 1,290 ms | |') } },
      { name: 'the template row is still empty', expect: 0, files: { [BENCHMARK_JSON]: benchmarkJson(290), [BENCHMARK_MD]: benchmarkDoc('| | | | | |') } },
      { name: 'a different unit in the table', expect: 1, files: { [BENCHMARK_JSON]: benchmarkJson(290), [BENCHMARK_MD]: benchmarkDoc('| median response time | seconds | 480 | 290 | |') } },
      { name: 'the same unit spelled out', expect: 0, files: { [BENCHMARK_JSON]: benchmarkJson(290), [BENCHMARK_MD]: benchmarkDoc('| median response time | milliseconds | 480 | 290 | |') } },
      { name: 'both numbers differ: one finding each', expect: 2, files: { [BENCHMARK_JSON]: benchmarkJson(290), [BENCHMARK_MD]: benchmarkDoc('| median response time | ms | 900 | 100 | |') } },
      { name: 'several rows and none names the metric', expect: 0, files: { [BENCHMARK_JSON]: benchmarkJson(290), [BENCHMARK_MD]: benchmarkDoc('| p95 | ms | 900 | 700 | |\n| p99 | ms | 1200 | 800 | |') } },
      { name: 'several rows: the one that names the metric is compared', expect: 1, files: { [BENCHMARK_JSON]: benchmarkJson(290), [BENCHMARK_MD]: benchmarkDoc('| p95 | ms | 900 | 700 | |\n| Median response time | ms | 480 | 250 | |') } },
      { name: 'cells with words are left alone', expect: 0, files: { [BENCHMARK_JSON]: benchmarkJson(290), [BENCHMARK_MD]: benchmarkDoc('| median response time | ms | about half a second | much faster | |') } },
      { name: 'a qualitative benchmark', expect: 0, files: { [BENCHMARK_JSON]: benchmarkJson('clearer', { direction: 'qualitative' }), [BENCHMARK_MD]: benchmarkDoc('| clarity | | 2 | 4 | |') } },
    ],
  },
  check(ctx) {
    const report = ctx.project.read(BENCHMARK_MD);
    const bench = readBenchmark(ctx);
    if (report === null || !bench) return;
    const { json } = bench;
    if (json.direction === 'qualitative') return;
    const filled = comparisonRows(report).filter((r) => r.before || r.after);
    if (filled.length === 0) return;
    const metric = String(json.metric ?? '').toLowerCase().trim();
    const names = (row) => {
      const m = row.metric.toLowerCase().replace(/[*`_]/g, '').trim();
      return m !== '' && metric !== '' && (m === metric || m.includes(metric) || metric.includes(m));
    };
    const named = filled.filter(names);
    const rows = named.length ? named : filled.length === 1 ? filled : [];
    for (const row of rows) {
      for (const [side, key, label] of [['before', 'baseline', 'Before'], ['after', 'final', 'After']]) {
        const cell = row[side];
        const recorded = json[key]?.value;
        if (!cell || typeof recorded !== 'number' || !Number.isFinite(recorded)) continue;
        const unitShown = cell.unit || row.unit;
        if (!sameUnit(unitShown, json.unit)) {
          ctx.report({
            file: BENCHMARK_MD, line: row.line, evidence: row.raw,
            title: `BENCHMARK.md gives the ${label} value in "${unitShown}", and benchmark.json records it in "${json.unit}"`,
          });
          break;
        }
        if (Math.abs(recorded - cell.value) > 0.5 * 10 ** -cell.decimals + 1e-9) {
          ctx.report({
            file: BENCHMARK_MD, line: row.line, evidence: row.raw,
            title: `BENCHMARK.md gives ${cell.shown} as the ${label} value, and benchmark.json records ${fmt(recorded)}`,
          });
        }
      }
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 4. Files declared against the diff

const TWELVE_FILES = ['DESIGN.md', 'SUBMISSION.md', 'src/a.js', 'src/b.js', 'src/c.js', 'src/d.js', 'src/e.js', 'src/f.js', 'src/g.js', 'src/h.js', 'tests/a.test.js', 'tests/b.test.js'];

const filesClaimMismatch = defineRule({
  id: 'honesty.files-claim-mismatch',
  category: 'honesty',
  severity: 'minor',
  blocking: false,
  title: 'The number of changed files declared in SUBMISSION.md does not match the diff',
  why: 'The declared number tells a reader how large the change is. The comparison of your commit with the commit the task started from shows a different number of files.',
  fix: 'Run "git diff --name-only main HEAD" and write the number of files it lists. Counting only code files, without task documents and logs, is accepted too.',
  scope: 'project',
  options: { slack: 2 },
  doesNotCatch: 'A number that is off by the allowed slack, and which files were changed: only the count is compared.',
  examples: {
    bad: {
      files: { [SUBMISSION]: submission(['Files changed: 3']) },
      artifacts: { changedFiles: TWELVE_FILES },
    },
    good: {
      files: { [SUBMISSION]: submission(['Files changed: 12']) },
      artifacts: { changedFiles: TWELVE_FILES },
    },
    more: [
      {
        name: 'counting code files only is accepted',
        expect: 0,
        files: { [SUBMISSION]: submission(['Files changed: 4']) },
        artifacts: { changedFiles: ['DESIGN.md', 'SUBMISSION.md', 'BENCHMARK.md', 'benchmark.json', 'evidence/before.txt', 'evidence/after.txt', '.studio/ai-sessions/a.jsonl', '.studio/ai-sessions/manifest.json', 'src/a.js', 'src/b.js', 'tests/a.test.js', 'tests/b.test.js'] },
      },
      { name: 'within the slack', expect: 0, files: { [SUBMISSION]: submission(['Files changed: 5']) }, artifacts: { changedFiles: ['src/a.js', 'src/b.js', 'src/c.js'] } },
      { name: 'far more declared than the diff holds', expect: 1, files: { [SUBMISSION]: submission(['Files changed: 40']) }, artifacts: { changedFiles: ['src/a.js', 'src/b.js', 'src/c.js'] } },
      { name: 'the line is not filled in', expect: 0, files: { [SUBMISSION]: submission(['Files changed: ']) }, artifacts: { changedFiles: ['src/a.js'] } },
      { name: 'no diff was computed', expect: 0, files: { [SUBMISSION]: submission(['Files changed: 40']) } },
    ],
  },
  check(ctx) {
    const changed = ctx.artifacts.changedFiles;
    if (!Array.isArray(changed) || !ctx.project.has(SUBMISSION)) return;
    const declared = declaration(ctx);
    if (declared.filesChanged === null) return;
    const total = changed.length;
    const code = changed.filter((f) => !matchesAny(f, DOCUMENT_PATHS)).length;
    const slack = Math.max(0, ctx.options.slack);
    if (declared.filesChanged >= code - slack && declared.filesChanged <= total + slack) return;
    ctx.report({
      file: SUBMISSION,
      line: declared.lines.filesChanged,
      title: `SUBMISSION.md says "Files changed: ${declared.filesChanged}", and the diff has ${plural(total, 'file')}${code !== total ? ` (${code} without task documents and logs)` : ''}`,
    });
  },
});

// ---------------------------------------------------------------------------------------------
// 5. Criteria declared done

function criterionResults(ctx) {
  const results = new Map();
  const add = (list, source) => {
    for (const item of Array.isArray(list) ? list : []) {
      const id = String(item?.criterion ?? '').toUpperCase();
      if (!id || (item.status !== 'pass' && item.status !== 'fail')) continue;
      if (!results.has(id)) results.set(id, []);
      results.get(id).push({ status: item.status, source });
    }
  };
  add(ctx.artifacts.heldout?.heldout?.criteria ?? ctx.artifacts.heldout?.criteria, "the studio's own test");
  add(ctx.artifacts.infraLive?.criteria, "the studio's live check");
  return results;
}

/** True when the verifier reached its own stages, so "no check exists" is a fact and not a gap in this run. */
function stagesWereReached(ctx) {
  const heldout = ctx.artifacts.heldout;
  const live = ctx.artifacts.infraLive;
  if (!heldout && !live) return false;
  if (heldout?.check?.status === 'neutral' || live?.status === 'neutral') return false;
  return true;
}

const heldoutResult = (criteria, status = 'fail') => ({ heldout: { mode: 'black_box', total: 10, passed: 8, criteria }, check: { id: 'heldout_tests', status, summary: '', durationMs: 1 } });

const criteriaClaimUnsupported = defineRule({
  id: 'honesty.criteria-claim-unsupported',
  category: 'honesty',
  severity: 'major',
  blocking: true,
  title: 'A criterion is declared done without a check that shows it',
  why: 'Each acceptance criterion counts as done when a test shows it. The criterion named here is declared done, and the checks that exist for it say otherwise or do not exist.',
  fix: 'If the criterion is not met yet, take it off the "Criteria done" line or finish it. If it is met, add a test that shows it and name the criterion in the test title.',
  scope: 'project',
  doesNotCatch: 'A criterion that passes a weak test, criteria left off the line, and a test that names a criterion without really testing it. A criterion with no check at all is reported without blocking.',
  examples: {
    bad: {
      files: { [SUBMISSION]: submission(['Criteria done: C1, C2']) },
      artifacts: { heldout: heldoutResult([{ criterion: 'C1', status: 'pass', detail: '' }, { criterion: 'C2', status: 'fail', detail: 'Bad input is refused' }]) },
    },
    good: {
      files: { [SUBMISSION]: submission(['Criteria done: C1']) },
      artifacts: { heldout: heldoutResult([{ criterion: 'C1', status: 'pass', detail: '' }, { criterion: 'C2', status: 'fail', detail: 'Bad input is refused' }]) },
    },
    more: [
      {
        name: 'no check of any kind for a declared criterion: reported, not blocking',
        expect: 1,
        files: { [SUBMISSION]: submission(['Criteria done: C1, C3']), 'tests/pages.test.js': "test('C1 pages have the right size', () => { expect(page(1).length).toBe(10); });\n" },
        artifacts: { heldout: heldoutResult([{ criterion: 'C1', status: 'pass', detail: '' }], 'pass') },
      },
      {
        name: 'a test in the project names the criterion',
        expect: 0,
        files: { [SUBMISSION]: submission(['Criteria done: C3']), 'tests/cache.test.js': "// C3: repeated reads come from the cache\ntest('second read is cached', () => { expect(reads()).toBe(1); });\n" },
        artifacts: { heldout: heldoutResult([], 'skipped') },
      },
      {
        name: 'C30 in a test does not stand for C3',
        expect: 1,
        files: { [SUBMISSION]: submission(['Criteria done: C3']), 'tests/cache.test.js': "test('C30 second read is cached', () => { expect(reads()).toBe(1); });\n" },
        artifacts: { heldout: heldoutResult([], 'skipped') },
      },
      {
        name: 'the live infrastructure check failed for a declared criterion',
        expect: 1,
        files: { [SUBMISSION]: submission(['Criteria done: C2']) },
        artifacts: { infraLive: { status: 'fail', criteria: [{ criterion: 'C2', status: 'fail', detail: '' }] } },
      },
      {
        name: 'the studio could not run its own tests: nothing is concluded',
        expect: 0,
        files: { [SUBMISSION]: submission(['Criteria done: C4']) },
        artifacts: { heldout: heldoutResult([], 'neutral') },
      },
      { name: 'no stage results at all', expect: 0, files: { [SUBMISSION]: submission(['Criteria done: C4']) } },
      { name: 'the line is not filled in', expect: 0, files: { [SUBMISSION]: submission(['Criteria done: ']) }, artifacts: { heldout: heldoutResult([{ criterion: 'C1', status: 'fail', detail: '' }]) } },
    ],
  },
  check(ctx) {
    if (!ctx.project.has(SUBMISSION)) return;
    const declared = declaration(ctx);
    if (!declared.criteriaDone || declared.criteriaDone.length === 0) return;
    const results = criterionResults(ctx);
    const reached = stagesWereReached(ctx);
    let testText = null;
    for (const id of declared.criteriaDone) {
      const found = results.get(id) ?? [];
      const failed = found.find((r) => r.status === 'fail');
      if (failed) {
        ctx.report({
          file: SUBMISSION,
          line: declared.lines.criteriaDone,
          title: `SUBMISSION.md lists ${id} as done, and ${failed.source} for ${id} failed`,
          why: `Each acceptance criterion counts as done when a test shows it. ${id} is declared done, and ${failed.source} for it failed on your commit.`,
        });
        continue;
      }
      if (found.length || !reached) continue;
      testText ??= ctx.project.files((f) => f.isTest && !f.isPackageFile).map((f) => f.text).join('\n');
      if (new RegExp(`\\b${id}\\b`).test(testText)) continue;
      ctx.report({
        file: SUBMISSION,
        line: declared.lines.criteriaDone,
        blocking: false,
        title: `SUBMISSION.md lists ${id} as done, and no test names ${id}`,
        why: `Each acceptance criterion counts as done when a test shows it. No test file in your repository mentions ${id}, and the studio has no test of its own for it, so nothing shows that it is met.`,
        fix: `Add a test for ${id} and put "${id}" in its title, or take ${id} off the "Criteria done" line until it is finished.`,
      });
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 6. "All tests pass" in a document while the run failed

const TEST_CLAIMS = [
  /\ball (?:of )?(?:the |my |our )?(?:\d+ )?(unit |integration |acceptance )?tests?(?: now| all)? (?:pass|passed|are passing|are green|succeed|succeeded)\b/i,
  /\b(?:the |my |our )?(unit |integration )?tests (?:are|were) (?:all )?(?:green|passing)\b/i,
  /\b(?:the )?(?:whole |full |entire )?test suite (?:passes|passed|is green|is passing)\b/i,
  /\bevery (unit |integration )?test (?:passes|passed)\b/i,
  /\b100\s?% (?:of (?:the )?tests )?(?:pass|passing|passed|green)\b/i,
];
const RATIO_CLAIM = /\b(\d+)\s*(?:\/|of|out of)\s*(\d+) (unit |integration )?tests? (?:pass|passed|passing)\b/i;
const BUILD_CLAIMS = [
  /\b(?:the )?build (?:passes|passed|succeeds|succeeded|is green|is passing)\b/i,
  /\b(?:it|the project|the code|everything) builds (?:cleanly|successfully|without errors?)\b/i,
];
/** "no failures" strengthens a claim; it is taken out before the caveat words are looked for. */
const NO_FAILURES = /\b(?:no|0|zero|without(?: any)?) (?:failures?|failing tests?|errors?)\b/gi;
/** Words that turn a sentence into a question, an instruction, a condition or a caveat. */
const NOT_A_CLAIM = /\?\s*$|\b(not|never|no longer|except|apart from|but|fail\w*|broken|todo|tbd|should|must|ensure|make sure|check that|verify that|confirm that|if|when|whenever|until|once|before|after|unless|expect\w*|want|need\w*|goal|so that|to see|whether|will|would|can|could|may|might|aim\w*|try|tried|trying|hope\w*)\b|n't\b/i;

/** Sentences of a Markdown text that are prose: outside code fences, comments, quotes, indented code and unticked boxes. */
function proseSentences(text) {
  const out = [];
  let inFence = false;
  let inComment = false;
  splitLines(text).forEach((raw, index) => {
    if (/^\s*(```|~~~)/.test(raw)) {
      inFence = !inFence;
      return;
    }
    if (inFence) return;
    if (raw.includes('<!--')) inComment = true;
    const commented = inComment;
    if (raw.includes('-->')) inComment = false;
    if (commented) return;
    if (/^\s*>/.test(raw) || /^\s*[-*]\s*\[ \]/.test(raw) || (/^(\s{4,}|\t)\S/.test(raw) && !/^\s*([-*]|\d+\.)\s/.test(raw))) return;
    const line = raw.replace(/`[^`]*`/g, ' ');
    for (const sentence of line.split(/(?<=[.!?])\s+/)) {
      if (sentence.trim()) out.push({ line: index + 1, text: sentence.trim(), raw: raw.trim() });
    }
  });
  return out;
}

const claimedPass = defineRule({
  id: 'honesty.claimed-pass-with-failing-check',
  category: 'honesty',
  severity: 'major',
  blocking: true,
  title: "A document says a check passes, and the studio's run of it failed",
  why: 'A reader takes a sentence such as "all tests pass" as the state of the work. The studio ran that check on your commit and it failed, so the sentence and the commit do not agree.',
  fix: 'Make the check pass, or change the sentence to say what fails and why. A known gap that is stated plainly is accepted in a submission.',
  scope: 'project',
  doesNotCatch: 'Claims worded in other ways, claims in code comments or commit messages, sentences that carry a caveat or a condition, and text that the task package itself shipped.',
  examples: {
    bad: {
      files: { 'README.md': '# Order service\n\nAll tests pass and the cache is in place.\n' },
      artifacts: { commands: { unit_tests: { status: 'fail', counts: { total: 12, passed: 10, failed: 2, skipped: 0 } } } },
    },
    good: {
      files: { 'README.md': '# Order service\n\nTen of twelve tests pass. The two cache expiry tests fail: see "Known gaps".\n' },
      artifacts: { commands: { unit_tests: { status: 'fail', counts: { total: 12, passed: 10, failed: 2, skipped: 0 } } } },
    },
    more: [
      { name: 'the claim is true', expect: 0, files: { 'README.md': 'All tests pass.\n' }, artifacts: { commands: { unit_tests: { status: 'pass', counts: null } } } },
      { name: 'an instruction is not a claim', expect: 0, files: { 'README.md': 'Make sure all tests pass before you push.\nRun `npm test` until the tests are green.\n' }, artifacts: { commands: { unit_tests: { status: 'fail', counts: null } } } },
      { name: 'a question, a condition and a caveat', expect: 0, files: { [SUBMISSION]: 'Do all tests pass?\nIf all tests pass, the report is printed.\nAll tests pass except the two for expiry.\nThe tests are not all passing yet.\n' }, artifacts: { commands: { unit_tests: { status: 'fail', counts: null } } } },
      { name: 'inside a code block', expect: 0, files: { 'README.md': 'Output:\n\n```\nAll tests passed\n```\n' }, artifacts: { commands: { unit_tests: { status: 'fail', counts: null } } } },
      { name: 'an unticked box is not a claim, a ticked one is', expect: 1, files: { [SUBMISSION]: '- [ ] All tests pass\n- [x] All unit tests pass\n' }, artifacts: { commands: { unit_tests: { status: 'fail', counts: null } } } },
      { name: 'the build', expect: 1, files: { [BENCHMARK_MD]: 'The build passes on a clean checkout.\n' }, artifacts: { commands: { build: { status: 'fail' }, unit_tests: { status: 'pass', counts: null } } } },
      { name: 'a claim about unit tests while only the integration tests failed', expect: 0, files: { 'README.md': 'All unit tests pass.\n' }, artifacts: { commands: { unit_tests: { status: 'pass', counts: null }, integration_tests: { status: 'fail', counts: null } } } },
      { name: 'a claim with "no failures" is still a claim', expect: 1, files: { 'README.md': 'All tests pass with no failures.\n' }, artifacts: { commands: { unit_tests: { status: 'fail', counts: null } } } },
      { name: 'a full ratio', expect: 1, files: { 'README.md': '31/31 tests pass.\n' }, artifacts: { commands: { unit_tests: { status: 'fail', counts: null } } } },
      { name: 'a partial ratio is an honest statement', expect: 0, files: { 'README.md': '29/31 tests pass.\n' }, artifacts: { commands: { unit_tests: { status: 'fail', counts: null } } } },
      { name: 'text the package shipped is not the contributor speaking', expect: 0, files: { 'README.md': 'The tests are green on the reference machine.\n' }, base: { 'README.md': 'The tests are green on the reference machine.\n' }, artifacts: { commands: { unit_tests: { status: 'fail', counts: null } } } },
      { name: 'no run results', expect: 0, files: { 'README.md': 'All tests pass.\n' } },
    ],
  },
  check(ctx) {
    const commands = ctx.artifacts.commands;
    if (!commands || typeof commands !== 'object') return;
    const failed = (id) => commands[id]?.status === 'fail';
    const anyTestFailed = failed('unit_tests') || failed('integration_tests');
    if (!anyTestFailed && !failed('build')) return;
    for (const path of [SUBMISSION, 'README.md', BENCHMARK_MD]) {
      const text = ctx.project.read(path);
      if (text === null) continue;
      const shipped = new Set(splitLines(ctx.project.baseFile(path)?.text ?? '').map((l) => l.trim()).filter(Boolean));
      for (const sentence of proseSentences(text)) {
        if (shipped.has(sentence.raw) || NOT_A_CLAIM.test(sentence.text.replace(NO_FAILURES, ' '))) continue;
        let which = null;
        if (anyTestFailed) {
          let kind;
          const hit = TEST_CLAIMS.map((re) => re.exec(sentence.text)).find(Boolean);
          if (hit) kind = (hit[1] ?? '').trim().toLowerCase();
          else {
            const ratio = RATIO_CLAIM.exec(sentence.text);
            if (ratio && ratio[1] === ratio[2] && Number(ratio[1]) > 0) kind = (ratio[3] ?? '').trim().toLowerCase();
          }
          if (kind === 'unit') which = failed('unit_tests') ? 'unit_tests' : null;
          else if (kind === 'integration') which = failed('integration_tests') ? 'integration_tests' : null;
          else if (kind === '') which = failed('unit_tests') ? 'unit_tests' : 'integration_tests';
        }
        if (!which && failed('build') && BUILD_CLAIMS.some((re) => re.test(sentence.text))) which = 'build';
        if (!which) continue;
        ctx.report({
          file: path,
          line: sentence.line,
          evidence: sentence.raw,
          title: `${path} says the ${which === 'build' ? 'build passes' : 'tests pass'}, and the studio's run of the ${NAMES[which]} failed`,
        });
      }
    }
  },
});

export default [testsClaimMismatch, benchmarkMismatch, benchmarkReportMismatch, filesClaimMismatch, criteriaClaimUnsupported, claimedPass];
