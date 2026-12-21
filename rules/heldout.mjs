// The one rule behind the held-out stage. The stage itself is lib/heldout.mjs; this file gives its
// finding a place in the rule list, so that it shows in RULES.md and has examples like every other rule.
// It reads `ctx.artifacts.heldout`: the result of runHeldout, or the report's `heldout` object.

import { defineRule } from '../lib/engine.mjs';
import { HELDOUT_FIX, HELDOUT_RULE_ID, HELDOUT_TITLE, HELDOUT_WHY, heldoutFindings } from '../lib/heldout.mjs';

const PROBLEM = `# Paginated list

## Acceptance criteria

- **C1** A page holds at most the requested number of items and reports the total.
- **C2** A page number or page size that is not a whole number from 1 upward is refused with status 400.
`;

const criteria = [
  { id: 'C1', text: 'A page holds at most the requested number of items and reports the total.' },
  { id: 'C2', text: 'A page number or page size that is not a whole number from 1 upward is refused with status 400.' },
];

const heldoutCriterionFailed = defineRule({
  id: HELDOUT_RULE_ID,
  category: 'tests',
  severity: 'major',
  blocking: true,
  title: HELDOUT_TITLE,
  why: HELDOUT_WHY,
  fix: HELDOUT_FIX,
  scope: 'project',
  doesNotCatch: 'Criteria that no held-out test covers, and behaviour the task never listed as a criterion. A pass means the cases the studio wrote down passed, not that the code has no faults.',
  examples: {
    bad: {
      task: { criteria },
      files: { 'PROBLEM.md': PROBLEM },
      artifacts: {
        heldout: {
          total: 14,
          passed: 12,
          criteria: [
            { criterion: 'C1', status: 'pass', detail: '6 of 6 checks passed. Checked: Pages must have the right items, order and totals.' },
            { criterion: 'C2', status: 'fail', detail: 'Wrong page numbers and page sizes must be refused with status 400: 2 of 8 checks did not pass: page zero is refused; a page size above the limit is refused.' },
          ],
        },
      },
    },
    good: {
      task: { criteria },
      files: { 'PROBLEM.md': PROBLEM },
      artifacts: {
        heldout: {
          total: 14,
          passed: 14,
          criteria: [
            { criterion: 'C1', status: 'pass', detail: '6 of 6 checks passed. Checked: Pages must have the right items, order and totals.' },
            { criterion: 'C2', status: 'pass', detail: '8 of 8 checks passed. Checked: Wrong page numbers and page sizes must be refused with status 400.' },
          ],
        },
      },
    },
    more: [
      { name: 'no held-out result at all', expect: 0, task: { criteria }, files: { 'PROBLEM.md': PROBLEM } },
      {
        name: 'the full result of runHeldout is accepted too, and every failed criterion is reported',
        expect: 2,
        task: { criteria },
        files: { 'PROBLEM.md': PROBLEM },
        artifacts: {
          heldout: {
            heldout: {
              total: 14,
              passed: 0,
              criteria: [
                { criterion: 'C1', status: 'fail', detail: 'Pages must have the right items, order and totals: ran 0 of 6 checks: the tests stopped before reporting a result.' },
                { criterion: 'C2', status: 'fail', detail: 'Wrong page numbers and page sizes must be refused with status 400: the tests did not finish within 120 seconds.' },
              ],
            },
            check: { id: 'heldout_tests', status: 'fail', summary: '0 of 14 held-out checks passed. Not met: C1, C2.', durationMs: 0 },
            files: [],
          },
        },
      },
    ],
  },
  check(ctx) {
    const result = ctx.artifacts.heldout;
    if (!result) return;
    const problemFile = ctx.project.has('PROBLEM.md') ? 'PROBLEM.md' : ctx.project.paths.find((p) => /(^|\/)PROBLEM\.md$/.test(p)) ?? 'PROBLEM.md';
    for (const finding of heldoutFindings(result, ctx.task, { problemText: ctx.project.read(problemFile), problemFile })) {
      ctx.report({ file: finding.file, line: finding.line, endLine: finding.endLine, evidence: finding.evidence, title: finding.title, why: finding.why, fix: finding.fix });
    }
  },
});

export default [heldoutCriterionFailed];
