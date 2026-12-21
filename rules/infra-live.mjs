// The two findings of the live infrastructure stage, as rules. They do not start anything themselves:
// the driver in lib/infra-live.mjs runs first, and its result arrives here as ctx.artifacts.infraLive.

import { defineRule } from '../lib/engine.mjs';
import { LIVE_RULES, liveFindingItems } from '../lib/infra-live.mjs';

const DEPLOYMENT = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: shop
spec:
  replicas: 3
  strategy:
    type: Recreate
  selector:
    matchLabels: { app: web }
  template:
    metadata:
      labels: { app: web }
    spec:
      containers:
        - name: web
          image: shop-web:1.0.0
`;

const GOOD_DEPLOYMENT = DEPLOYMENT.replace('    type: Recreate', '    type: RollingUpdate\n    rollingUpdate: { maxUnavailable: 0, maxSurge: 1 }');

const PLAN = { mode: 'kind', kind: { clusterName: 'rx-verify', manifests: ['k8s/'], namespace: 'shop' } };

const passed = {
  status: 'pass',
  summary: 'The live check passed: all 2 assertions held after a clean control run.',
  mainFile: 'k8s/deployment.yaml',
  refused: [],
  control: { status: 'pass', detail: 'No probe fails while nothing changes: As expected: 0' },
  assertions: [
    { id: 'A1', criterion: 'C1', title: 'The Deployment replaces pods a few at a time', status: 'pass', detail: 'As expected: RollingUpdate' },
    { id: 'A2', criterion: 'C2', title: 'No request fails while the new version rolls out', status: 'pass', detail: 'As expected: 0' },
  ],
};

const failed = {
  ...passed,
  status: 'fail',
  summary: 'The live check failed: 2 of 2 assertions did not hold (A1, A2).',
  assertions: [
    { id: 'A1', criterion: 'C1', title: 'The Deployment replaces pods a few at a time', status: 'fail', detail: 'Expected "RollingUpdate", got "Recreate".' },
    { id: 'A2', criterion: 'C2', title: 'No request fails while the new version rolls out', status: 'fail', detail: 'Expected "0", got "37".' },
  ],
};

const liveAssertionFailed = defineRule({
  ...LIVE_RULES.assertionFailed,
  scope: 'project',
  doesNotCatch: 'Anything the task plan does not read. A run that could not be judged (a broken runner, a control that did not hold) gives no finding at all.',
  examples: {
    bad: { files: { 'k8s/deployment.yaml': DEPLOYMENT }, task: { infra: PLAN }, artifacts: { infraLive: failed } },
    good: { files: { 'k8s/deployment.yaml': GOOD_DEPLOYMENT }, task: { infra: PLAN }, artifacts: { infraLive: passed } },
    more: [
      { name: 'one finding per failed assertion', expect: 2, files: { 'k8s/deployment.yaml': DEPLOYMENT }, task: { infra: PLAN }, artifacts: { infraLive: failed } },
      {
        name: 'a run that could not be judged blames nobody',
        expect: 0,
        files: { 'k8s/deployment.yaml': DEPLOYMENT },
        task: { infra: PLAN },
        artifacts: { infraLive: { ...passed, status: 'neutral', summary: 'The live check could not judge the work.', control: { status: 'fail', detail: 'Expected "0", got "3".' }, assertions: [] } },
      },
      { name: 'no live stage ran', expect: 0, files: { 'k8s/deployment.yaml': DEPLOYMENT } },
    ],
  },
  check(ctx) {
    for (const item of liveFindingItems(ctx.artifacts.infraLive, ctx.task?.infra)) {
      if (item.rule === 'assertionFailed') ctx.report({ file: item.file, line: item.line, evidence: item.evidence, title: item.title });
    }
  },
});

const PRIVILEGED = DEPLOYMENT.replace('          image: shop-web:1.0.0\n', '          image: shop-web:1.0.0\n          securityContext:\n            privileged: true\n');

const refused = {
  status: 'fail',
  summary: 'The live check was not run: a file asks for access to the host machine (k8s/deployment.yaml line 20 (a privileged container)).',
  mainFile: 'k8s/deployment.yaml',
  refused: [{ file: 'k8s/deployment.yaml', line: 20, what: 'a privileged container' }],
  control: { status: 'skipped', detail: '' },
  assertions: [],
};

const liveRunRefused = defineRule({
  ...LIVE_RULES.runRefused,
  scope: 'project',
  doesNotCatch: 'Host access hidden in an image the files pull from a registry. The check reads the files of the checkout, not what an image does once it runs.',
  examples: {
    bad: { files: { 'k8s/deployment.yaml': PRIVILEGED }, task: { infra: PLAN }, artifacts: { infraLive: refused } },
    good: { files: { 'k8s/deployment.yaml': GOOD_DEPLOYMENT }, task: { infra: PLAN }, artifacts: { infraLive: passed } },
    more: [
      { name: 'failed assertions are the other rule', expect: 0, files: { 'k8s/deployment.yaml': DEPLOYMENT }, task: { infra: PLAN }, artifacts: { infraLive: failed } },
    ],
  },
  check(ctx) {
    for (const item of liveFindingItems(ctx.artifacts.infraLive, ctx.task?.infra)) {
      if (item.rule === 'runRefused') ctx.report({ file: item.file, line: item.line, evidence: item.evidence, title: item.title });
    }
  },
});

export default [liveAssertionFailed, liveRunRefused];
