// Infrastructure rules for Kubernetes manifests and GitHub Actions workflows.
// Everything here reads YAML text. Nothing is applied to a cluster and no workflow is run.

import { defineRule } from '../lib/engine.mjs';
import { LONG_RUNNING_KINDS, NAMESPACED_KINDS, containersOf, insideHelmChart, isTrue, k8sResources, kustomizations, parseImage, podTemplate, yamlDocuments } from '../lib/k8s.mjs';
import { yentries, yentry, yget, yitems, yvalue } from '../lib/yaml.mjs';

// ---------------------------------------------------------------------------------------------
// Kubernetes
// ---------------------------------------------------------------------------------------------

/** A name as it is shown in a title: long ones are cut so that the title stays one line. */
const clip = (text, max = 40) => (text.length <= max ? text : `${text.slice(0, max - 1)}\u2026`);

/** A title of at most 110 characters. */
export const fitTitle = (title) => (title.length <= 110 ? title : `${title.slice(0, 109).trimEnd()}\u2026`);

/** defineRule, with every per-finding title kept to one line. */
function infraRule(spec) {
  return defineRule({
    ...spec,
    check(ctx) {
      return spec.check({ ...ctx, report: (finding) => ctx.report(typeof finding.title === 'string' ? { ...finding, title: fitTitle(finding.title) } : finding) });
    },
  });
}

/** Every pod template in a file with its owner and labels. */
function workloads(file) {
  const out = [];
  for (const resource of k8sResources(file)) {
    const template = podTemplate(resource);
    if (template) out.push({ resource, spec: template.spec, labels: template.labels });
  }
  return out;
}

/** "Deployment web", or "unnamed Deployment" when the manifest gives no name. Always used after "the". */
function owner(resource) {
  return resource.name ? `${resource.kind} ${clip(resource.name)}` : `unnamed ${resource.kind}`;
}

function containerLabel(container) {
  return container.name ? `The container ${clip(container.name)}` : 'A container';
}

const present = (node) => Boolean(node) && !(node.kind === 'scalar' && (node.value === null || node.value === ''));

/** Services of the project with their selectors, read once per run. */
function serviceSelectors(ctx) {
  return ctx.memo('k8s:service-selectors', () => {
    const selectors = [];
    for (const file of ctx.project.files((f) => f.lang === 'k8s')) {
      for (const resource of k8sResources(file)) {
        if (resource.kind !== 'Service') continue;
        const pairs = yentries(yget(resource.node, 'spec.selector')).filter((e) => e.value.kind === 'scalar').map((e) => [e.key, String(e.value.value)]);
        if (pairs.length) selectors.push(pairs);
      }
    }
    return selectors;
  });
}

/** A container takes traffic when it declares a port or a Service in the project selects its pod. */
function takesTraffic(ctx, workload, container) {
  if (yitems(yget(container.node, 'ports')).length > 0) return true;
  return serviceSelectors(ctx).some((pairs) => pairs.every(([key, value]) => workload.labels[key] === value));
}

/** A Deployment used by the examples. `containerLines` continue the first container; `extra` goes under spec. */
const WORKLOAD_YAML = (name, containerLines, extra = '') => `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
  namespace: shop
spec:
  replicas: 2
${extra}  selector:
    matchLabels:
      app: ${name}
  template:
    metadata:
      labels:
        app: ${name}
    spec:
      containers:
        - name: ${name}
${containerLines}`;

const FULL_CONTAINER = `          image: ghcr.io/acme/web:1.4.2
          ports:
            - containerPort: 8080
          readinessProbe:
            httpGet:
              path: /healthz
              port: 8080
          livenessProbe:
            httpGet:
              path: /healthz
              port: 8080
          resources:
            requests:
              cpu: 100m
              memory: 128Mi
            limits:
              memory: 256Mi
`;

const k8sNoResources = infraRule({
  id: 'infra.k8s-no-resources',
  category: 'infra',
  severity: 'major',
  blocking: false,
  title: 'A container sets no resource requests or limits',
  why: 'Without requests the cluster cannot tell where the pod fits, and without a memory limit one leaking container can take the memory of every pod on its machine.',
  fix: 'Add a resources block to the container with requests for cpu and memory and a limit for memory.',
  langs: ['k8s'],
  doesNotCatch: 'Values that are set but far too high or too low, init containers, and projects where a LimitRange object fills in defaults.',
  examples: {
    bad: {
      files: {
        'k8s/web.yaml': WORKLOAD_YAML('web', `          image: ghcr.io/acme/web:1.4.2
          ports:
            - containerPort: 8080
`),
      },
    },
    good: { files: { 'k8s/web.yaml': WORKLOAD_YAML('web', FULL_CONTAINER) } },
    more: [
      {
        name: 'limits for cpu and memory stand in for the requests',
        expect: 0,
        files: {
          'k8s/web.yaml': WORKLOAD_YAML('web', `          image: ghcr.io/acme/web:1.4.2
          resources:
            limits:
              cpu: 500m
              memory: 256Mi
`),
        },
      },
      {
        name: 'requests without a memory limit',
        expect: 1,
        files: {
          'k8s/web.yaml': WORKLOAD_YAML('web', `          image: ghcr.io/acme/web:1.4.2
          resources:
            requests:
              cpu: 100m
              memory: 128Mi
`),
        },
      },
      {
        name: 'a LimitRange in the project supplies the defaults',
        expect: 0,
        files: {
          'k8s/web.yaml': WORKLOAD_YAML('web', '          image: ghcr.io/acme/web:1.4.2\n'),
          'k8s/limits.yaml': `apiVersion: v1
kind: LimitRange
metadata:
  name: defaults
  namespace: shop
spec:
  limits:
    - type: Container
      default:
        memory: 256Mi
      defaultRequest:
        cpu: 100m
        memory: 128Mi
`,
        },
      },
      {
        name: 'a Helm template is not plain YAML and is left alone',
        expect: 0,
        files: {
          'chart/templates/deployment.yaml': `apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ include "web.fullname" . }}
spec:
  template:
    spec:
      containers:
        - name: web
          image: "{{ .Values.image.repository }}:{{ .Values.image.tag }}"
`,
        },
      },
    ],
  },
  check(ctx) {
    const hasLimitRange = ctx.memo('k8s:limit-range', () => ctx.project.files((f) => f.lang === 'k8s').some((f) => k8sResources(f).some((r) => r.kind === 'LimitRange')));
    if (hasLimitRange) return;
    for (const workload of workloads(ctx.file)) {
      for (const container of containersOf(workload.spec)) {
        const resources = yget(container.node, 'resources');
        const has = (path) => present(yget(resources, path));
        const missing = [];
        if (!has('limits.memory')) missing.push('a memory limit');
        if (!has('requests.cpu') && !has('limits.cpu')) missing.push('a CPU request');
        if (!has('requests.memory') && !has('limits.memory')) missing.push('a memory request');
        if (missing.length === 0) continue;
        ctx.report({
          line: container.line,
          title: missing.length === 3
            ? `${containerLabel(container)} in the ${owner(workload.resource)} sets no resource requests or limits`
            : `${containerLabel(container)} in the ${owner(workload.resource)} is missing ${missing.join(' and ')}`,
        });
      }
    }
  },
});

const k8sNoReadinessProbe = infraRule({
  id: 'infra.k8s-no-readiness-probe',
  category: 'infra',
  severity: 'major',
  blocking: false,
  title: 'A container that takes traffic has no readiness probe',
  why: 'A readiness probe is the check that tells the cluster a pod can take traffic. Without it, requests reach a pod that is still starting, and users see errors during every rollout.',
  fix: 'Add a readinessProbe to the container that calls a cheap health address or opens its port.',
  langs: ['k8s'],
  doesNotCatch: 'Probes that point at the wrong port or path, Jobs and CronJobs, init containers, and workers that open no port and sit behind no Service.',
  examples: {
    bad: {
      files: {
        'k8s/web.yaml': WORKLOAD_YAML('web', `          image: ghcr.io/acme/web:1.4.2
          ports:
            - containerPort: 8080
`),
      },
    },
    good: { files: { 'k8s/web.yaml': WORKLOAD_YAML('web', FULL_CONTAINER) } },
    more: [
      {
        name: 'a queue worker with no port and no Service',
        expect: 0,
        files: { 'k8s/worker.yaml': WORKLOAD_YAML('worker', '          image: ghcr.io/acme/worker:1.4.2\n') },
      },
      {
        name: 'no port declared, but a Service selects the pod',
        expect: 1,
        files: {
          'k8s/api.yaml': WORKLOAD_YAML('api', '          image: ghcr.io/acme/api:1.4.2\n'),
          'k8s/api-service.yaml': `apiVersion: v1
kind: Service
metadata:
  name: api
  namespace: shop
spec:
  selector:
    app: api
  ports:
    - port: 80
      targetPort: 8080
`,
        },
      },
      {
        name: 'a Job runs to completion and needs no readiness probe',
        expect: 0,
        files: {
          'k8s/migrate.yaml': `apiVersion: batch/v1
kind: Job
metadata:
  name: migrate
  namespace: shop
spec:
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: migrate
          image: ghcr.io/acme/migrate:1.4.2
          ports:
            - containerPort: 9000
`,
        },
      },
    ],
  },
  check(ctx) {
    for (const workload of workloads(ctx.file)) {
      if (!LONG_RUNNING_KINDS.has(workload.resource.kind)) continue;
      for (const container of containersOf(workload.spec)) {
        if (present(yget(container.node, 'readinessProbe')) || !takesTraffic(ctx, workload, container)) continue;
        ctx.report({ line: container.line, title: `${containerLabel(container)} in the ${owner(workload.resource)} has no readiness probe` });
      }
    }
  },
});

const k8sNoLivenessProbe = infraRule({
  id: 'infra.k8s-no-liveness-probe',
  category: 'infra',
  severity: 'minor',
  blocking: false,
  title: 'A container that takes traffic has no liveness probe',
  why: 'A liveness probe is the check that tells the cluster a container is stuck. Without it, a process that hangs but does not exit stays in service until someone restarts it by hand.',
  fix: 'Add a livenessProbe that fails only when the process cannot recover, with a longer delay than the readiness probe.',
  langs: ['k8s'],
  doesNotCatch: 'Probes that are too eager and restart a healthy container, Jobs and CronJobs, init containers, and workers that open no port and sit behind no Service.',
  examples: {
    bad: {
      files: {
        'k8s/web.yaml': WORKLOAD_YAML('web', `          image: ghcr.io/acme/web:1.4.2
          ports:
            - containerPort: 8080
          readinessProbe:
            httpGet:
              path: /healthz
              port: 8080
          startupProbe:
            httpGet:
              path: /healthz
              port: 8080
`),
      },
    },
    good: { files: { 'k8s/web.yaml': WORKLOAD_YAML('web', FULL_CONTAINER) } },
    more: [
      { name: 'a worker with no port and no Service', expect: 0, files: { 'k8s/worker.yaml': WORKLOAD_YAML('worker', '          image: ghcr.io/acme/worker:1.4.2\n') } },
    ],
  },
  check(ctx) {
    for (const workload of workloads(ctx.file)) {
      if (!LONG_RUNNING_KINDS.has(workload.resource.kind)) continue;
      for (const container of containersOf(workload.spec)) {
        if (present(yget(container.node, 'livenessProbe')) || !takesTraffic(ctx, workload, container)) continue;
        ctx.report({ line: container.line, title: `${containerLabel(container)} in the ${owner(workload.resource)} has no liveness probe` });
      }
    }
  },
});

const k8sLatestTag = infraRule({
  id: 'infra.k8s-latest-tag',
  category: 'infra',
  severity: 'major',
  blocking: false,
  title: 'A container image has no fixed version',
  why: 'The tag latest, or no tag at all, means each machine pulls whatever was pushed last. Two pods of the same Deployment can run different code, and a rollback has nothing to go back to.',
  fix: 'Write the exact version after the image name, for example web:1.4.2, or pin the image by its digest.',
  langs: ['k8s'],
  doesNotCatch: 'Tags that move, such as stable or a bare major version, and images whose tag is filled in by a variable or by a kustomize images entry.',
  examples: {
    bad: { files: { 'k8s/web.yaml': WORKLOAD_YAML('web', FULL_CONTAINER.replace('web:1.4.2', 'web:latest')) } },
    good: { files: { 'k8s/web.yaml': WORKLOAD_YAML('web', FULL_CONTAINER) } },
    more: [
      { name: 'no tag at all', expect: 1, files: { 'k8s/web.yaml': WORKLOAD_YAML('web', FULL_CONTAINER.replace('ghcr.io/acme/web:1.4.2', 'nginx')) } },
      { name: 'a registry with a port and no tag', expect: 1, files: { 'k8s/web.yaml': WORKLOAD_YAML('web', FULL_CONTAINER.replace('ghcr.io/acme/web:1.4.2', 'registry.local:5000/acme/web')) } },
      { name: 'pinned by digest', expect: 0, files: { 'k8s/web.yaml': WORKLOAD_YAML('web', FULL_CONTAINER.replace('web:1.4.2', `web@sha256:${'ab12'.repeat(16)}`)) } },
      { name: 'the tag comes from a variable', expect: 0, files: { 'k8s/web.yaml': WORKLOAD_YAML('web', FULL_CONTAINER.replace('web:1.4.2', 'web:${IMAGE_TAG}')) } },
      {
        name: 'kustomize sets the tag',
        expect: 0,
        files: {
          'k8s/web.yaml': WORKLOAD_YAML('web', FULL_CONTAINER.replace('ghcr.io/acme/web:1.4.2', 'ghcr.io/acme/web')),
          'k8s/kustomization.yaml': `resources:
  - web.yaml
images:
  - name: ghcr.io/acme/web
    newTag: 1.4.2
`,
        },
      },
      {
        name: 'an init container on latest',
        expect: 1,
        files: {
          'k8s/web.yaml': `${WORKLOAD_YAML('web', FULL_CONTAINER)}      initContainers:
        - name: wait
          image: busybox:latest
`,
        },
      },
    ],
  },
  check(ctx) {
    const kustomize = ctx.memo('k8s:kustomizations', () => kustomizations(ctx.project));
    for (const workload of workloads(ctx.file)) {
      for (const container of containersOf(workload.spec, { init: true })) {
        const entry = yentry(container.node, 'image');
        const image = parseImage(entry?.value.kind === 'scalar' ? String(entry.value.value ?? '') : '');
        if (!image || image.templated || image.digest) continue;
        if (image.tag !== '' && image.tag !== 'latest') continue;
        if (kustomize.some((k) => k.covers(ctx.file.path) && k.images.some((i) => i.name === image.name && i.pinned))) continue;
        ctx.report({
          line: entry.line,
          title: image.tag === 'latest'
            ? `${containerLabel(container)} in the ${owner(workload.resource)} uses the image tag latest`
            : `${containerLabel(container)} in the ${owner(workload.resource)} uses an image with no tag`,
        });
      }
    }
  },
});

/** hostPath volumes in one file: used by the rule and by the gate in front of the live stage. */
function hostPaths(file) {
  const out = [];
  for (const resource of k8sResources(file)) {
    if (resource.kind === 'PersistentVolume') {
      const entry = yentry(yget(resource.node, 'spec'), 'hostPath');
      if (entry && present(entry.value)) out.push({ line: entry.line, what: 'hostPath volume', title: `The ${owner(resource)} stores its data in a folder of the cluster machine` });
      continue;
    }
    const template = podTemplate(resource);
    if (!template) continue;
    for (const volume of yitems(yget(template.spec, 'volumes'))) {
      const entry = yentry(volume, 'hostPath');
      if (!entry || !present(entry.value)) continue;
      const path = String(yvalue(entry.value, 'path') ?? '');
      out.push({ line: entry.line, what: /docker\.sock/.test(path) ? 'docker.sock mount' : 'hostPath volume', title: `The ${owner(resource)} mounts the host folder ${clip(path, 44)}`.trim() });
    }
  }
  return out;
}

const k8sHostPath = infraRule({
  id: 'infra.k8s-host-path',
  category: 'infra',
  severity: 'major',
  blocking: false,
  title: 'A pod mounts a folder of the machine it runs on',
  why: 'A hostPath volume is a folder of the cluster machine shown inside the pod. The data stays on that one machine, so the pod breaks when it moves, and the pod can read or change files of the machine itself.',
  fix: 'Use a PersistentVolumeClaim for data that must survive, an emptyDir for scratch space, or a ConfigMap or Secret for settings.',
  langs: ['k8s'],
  doesNotCatch: 'Host folders reached through a storage class that maps to local disks.',
  examples: {
    bad: {
      files: {
        'k8s/web.yaml': `${WORKLOAD_YAML('web', FULL_CONTAINER)}      volumes:
        - name: data
          hostPath:
            path: /var/lib/web
`,
      },
    },
    good: {
      files: {
        'k8s/web.yaml': `${WORKLOAD_YAML('web', FULL_CONTAINER)}      volumes:
        - name: data
          persistentVolumeClaim:
            claimName: web-data
        - name: scratch
          emptyDir: {}
`,
      },
    },
    more: [
      {
        name: 'the word hostPath inside a ConfigMap text is not a volume',
        expect: 0,
        files: {
          'k8s/notes.yaml': `apiVersion: v1
kind: ConfigMap
metadata:
  name: notes
  namespace: shop
data:
  readme: |
    volumes:
      - name: data
        hostPath:
          path: /var/lib/web
`,
        },
      },
      {
        name: 'a PersistentVolume backed by a host folder',
        expect: 1,
        files: {
          'k8s/pv.yaml': `apiVersion: v1
kind: PersistentVolume
metadata:
  name: local-data
spec:
  capacity:
    storage: 1Gi
  accessModes: [ReadWriteOnce]
  hostPath:
    path: /mnt/data
`,
        },
      },
    ],
  },
  check(ctx) {
    for (const item of hostPaths(ctx.file)) ctx.report({ line: item.line, title: item.title });
  },
});

const DANGEROUS_CAPABILITIES = new Set(['SYS_ADMIN', 'NET_ADMIN', 'ALL']);

/** Privileged settings in one file: used by the rule and by the gate in front of the live stage. */
function privilegedSettings(file) {
  const out = [];
  for (const resource of k8sResources(file)) {
    const template = podTemplate(resource);
    if (!template) continue;
    for (const [key, what] of [['hostNetwork', 'the network of its machine'], ['hostPID', 'the process list of its machine'], ['hostIPC', 'the shared memory of its machine']]) {
      const entry = yentry(template.spec, key);
      if (entry && isTrue(entry.value)) out.push({ line: entry.line, what: `${key}: true`, title: `The ${owner(resource)} shares ${what} (${key})` });
    }
    for (const container of containersOf(template.spec, { init: true })) {
      const context = yget(container.node, 'securityContext');
      const privileged = yentry(context, 'privileged');
      if (privileged && isTrue(privileged.value)) out.push({ line: privileged.line, what: 'privileged: true', title: `${containerLabel(container)} in the ${owner(resource)} runs privileged` });
      const escalation = yentry(context, 'allowPrivilegeEscalation');
      if (escalation && isTrue(escalation.value)) out.push({ line: escalation.line, what: 'allowPrivilegeEscalation: true', title: `${containerLabel(container)} in the ${owner(resource)} lets its processes gain more rights` });
      for (const item of yitems(yget(context, 'capabilities.add'))) {
        const name = String(yvalue(item) ?? '').replace(/^CAP_/i, '').toUpperCase();
        if (DANGEROUS_CAPABILITIES.has(name)) out.push({ line: item.line, what: `capability ${name}`, title: `${containerLabel(container)} in the ${owner(resource)} adds the capability ${name}` });
      }
    }
  }
  return out;
}

const k8sPrivileged = infraRule({
  id: 'infra.k8s-privileged',
  category: 'infra',
  severity: 'major',
  blocking: true,
  title: 'A pod asks for the rights of the machine it runs on',
  why: 'A privileged container, or one that shares the network or process list of its machine, is no longer boxed in. Anyone who breaks into that container controls the machine and every other pod on it.',
  fix: 'Remove the setting. If the program needs one specific right, add that single capability and say why in a comment.',
  langs: ['k8s'],
  doesNotCatch: 'Rights granted through a service account and its roles, and capabilities other than SYS_ADMIN, NET_ADMIN and ALL.',
  examples: {
    bad: {
      files: {
        'k8s/agent.yaml': WORKLOAD_YAML('agent', `${FULL_CONTAINER}          securityContext:
            privileged: true
`),
      },
    },
    good: {
      files: {
        'k8s/agent.yaml': WORKLOAD_YAML('agent', `${FULL_CONTAINER}          securityContext:
            privileged: false
            allowPrivilegeEscalation: false
            capabilities:
              drop: [ALL]
              add: [NET_BIND_SERVICE]
`),
      },
    },
    more: [
      {
        name: 'host network, host process list and a broad capability',
        expect: 3,
        files: {
          'k8s/agent.yaml': `${WORKLOAD_YAML('agent', `${FULL_CONTAINER}          securityContext:
            capabilities:
              add: ["SYS_ADMIN"]
`)}      hostNetwork: true
      hostPID: true
`,
        },
      },
      {
        name: 'the same settings written as false, and ALL only in the drop list',
        expect: 0,
        files: {
          'k8s/agent.yaml': `${WORKLOAD_YAML('agent', `${FULL_CONTAINER}          securityContext:
            privileged: false
            capabilities:
              drop: ["ALL"]
`)}      hostNetwork: false
      hostPID: false
`,
        },
      },
      {
        name: 'allowPrivilegeEscalation set to true on an init container',
        expect: 1,
        files: {
          'k8s/agent.yaml': `${WORKLOAD_YAML('agent', FULL_CONTAINER)}      initContainers:
        - name: setup
          image: busybox:1.36
          securityContext:
            allowPrivilegeEscalation: true
`,
        },
      },
    ],
  },
  check(ctx) {
    for (const item of privilegedSettings(ctx.file)) ctx.report({ line: item.line, title: item.title });
  },
});

const SENSITIVE_HOST_PATH = /^(\/|\/etc|\/proc|\/sys|\/dev|\/root|\/home|\/var\/run|\/run|\/var\/lib\/docker|\/var\/lib\/kubelet|~|\$\{?HOME\}?)(\/.*)?$/;

/**
 * Settings that would let a student's manifests reach the machine that runs the live stage.
 * The live stage refuses to start a cluster or a Compose stack when this list is not empty.
 * Reads every Kubernetes and Compose file of the project, changed or not. A file that cannot be
 * parsed is searched as text, so a template cannot hide such a setting.
 * @returns {{ file: string, line: number, what: string }[]}
 */
export function dangerousForLiveRun(project) {
  const out = [];
  for (const file of project.files((f) => f.lang === 'k8s' || f.lang === 'compose')) {
    const docs = yamlDocuments(file);
    if (!docs) {
      file.lines.forEach((text, index) => {
        const m = /^\s*(?:-\s*)?(privileged\s*:\s*true|hostPath\s*:|hostNetwork\s*:\s*true|hostPID\s*:\s*true|hostIPC\s*:\s*true|network_mode\s*:\s*["']?host|pid\s*:\s*["']?host)|docker\.sock/.exec(text);
        if (m) out.push({ file: file.path, line: index + 1, what: `${(m[1] ?? 'docker.sock mount').replace(/\s+/g, ' ')} (the file could not be read as YAML)` });
      });
      continue;
    }
    if (file.lang === 'k8s') {
      // allowPrivilegeEscalation and NET_ADMIN stay inside the container's own box, so they do not stop a live run.
      for (const item of privilegedSettings(file)) if (!/^allowPrivilegeEscalation/.test(item.what) && item.what !== 'capability NET_ADMIN') out.push({ file: file.path, line: item.line, what: item.what });
      for (const item of hostPaths(file)) out.push({ file: file.path, line: item.line, what: item.what });
      continue;
    }
    for (const doc of docs) {
      for (const service of yentries(yget(doc, 'services'))) {
        const node = service.value;
        const flag = (key, test, what) => {
          const entry = yentry(node, key);
          if (entry && test(entry.value)) out.push({ file: file.path, line: entry.line, what });
        };
        flag('privileged', isTrue, 'privileged: true');
        flag('network_mode', (v) => yvalue(v) === 'host', 'network_mode: host');
        flag('pid', (v) => yvalue(v) === 'host', 'pid: host');
        flag('ipc', (v) => yvalue(v) === 'host', 'ipc: host');
        for (const item of yitems(yget(node, 'cap_add'))) {
          const name = String(yvalue(item) ?? '').replace(/^CAP_/i, '').toUpperCase();
          if (name === 'SYS_ADMIN' || name === 'ALL') out.push({ file: file.path, line: item.line, what: `capability ${name}` });
        }
        for (const volume of yitems(yget(node, 'volumes'))) {
          const source = volume.kind === 'scalar' ? String(volume.value ?? '').split(':')[0] : String(yvalue(volume, 'source') ?? '');
          if (source === '') continue;
          if (/docker\.sock/.test(source)) out.push({ file: file.path, line: volume.line, what: 'docker.sock mount' });
          else if (SENSITIVE_HOST_PATH.test(source.replace(/\/+$/, '') || '/')) out.push({ file: file.path, line: volume.line, what: `host folder mount ${source}` });
        }
      }
    }
  }
  // A setting written once under a YAML anchor is read once for every service that reuses it: keep one entry per place.
  const seen = new Set();
  return out
    .filter((item) => {
      const key = `${item.file}\n${item.line}\n${item.what}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
}

const k8sDefaultNamespace = infraRule({
  id: 'infra.k8s-default-namespace',
  category: 'infra',
  severity: 'minor',
  blocking: false,
  title: 'A resource lands in the default namespace',
  why: 'A namespace is a named area of the cluster that keeps one application apart from the others. Everything without one lands in default, where names clash and one delete command can remove the work of another team.',
  fix: 'Create a namespace for the application and set metadata.namespace on each resource, or set namespace once in a kustomization.yaml.',
  langs: ['k8s'],
  doesNotCatch: 'Custom resource kinds, Helm charts, and resources whose namespace is given on the command line when the task does not record that command.',
  examples: {
    bad: { files: { 'k8s/web.yaml': WORKLOAD_YAML('web', FULL_CONTAINER).replace('  namespace: shop\n', '') } },
    good: { files: { 'k8s/web.yaml': WORKLOAD_YAML('web', FULL_CONTAINER) } },
    more: [
      { name: 'namespace written as default', expect: 1, files: { 'k8s/web.yaml': WORKLOAD_YAML('web', FULL_CONTAINER).replace('namespace: shop', 'namespace: default') } },
      {
        name: 'a kustomization in the same folder sets the namespace',
        expect: 0,
        files: {
          'k8s/web.yaml': WORKLOAD_YAML('web', FULL_CONTAINER).replace('  namespace: shop\n', ''),
          'k8s/kustomization.yaml': 'namespace: shop\nresources:\n  - web.yaml\n',
        },
      },
      {
        name: 'a parent kustomization lists the folder',
        expect: 0,
        files: {
          'deploy/base/web.yaml': WORKLOAD_YAML('web', FULL_CONTAINER).replace('  namespace: shop\n', ''),
          'deploy/overlays/prod/kustomization.yaml': 'namespace: shop\nresources:\n  - ../../base\n',
        },
      },
      {
        name: 'the task applies the manifests with a namespace flag',
        expect: 0,
        task: { infra: { namespace: 'rx-task' } },
        files: { 'k8s/web.yaml': WORKLOAD_YAML('web', FULL_CONTAINER).replace('  namespace: shop\n', '') },
      },
      {
        name: 'cluster-wide kinds and custom kinds have no namespace to set',
        expect: 0,
        files: {
          'k8s/cluster.yaml': `apiVersion: v1
kind: Namespace
metadata:
  name: shop
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: reader
rules: []
---
apiVersion: example.org/v1
kind: Widget
metadata:
  name: one
`,
        },
      },
    ],
  },
  check(ctx) {
    const infra = ctx.task?.infra;
    if (infra && ((typeof infra.namespace === 'string' && infra.namespace !== '' && infra.namespace !== 'default') || /kubectl[^"]*\s(-n|--namespace)[\s=]/.test(JSON.stringify(infra)))) return;
    if (insideHelmChart(ctx.project, ctx.file.path)) return;
    const kustomize = ctx.memo('k8s:kustomizations', () => kustomizations(ctx.project));
    if (kustomize.some((k) => k.namespace && k.namespace !== 'default' && k.covers(ctx.file.path))) return;
    for (const resource of k8sResources(ctx.file)) {
      if (!NAMESPACED_KINDS.has(resource.kind)) continue;
      if (resource.namespace !== null && resource.namespace !== 'default' && resource.namespace !== '') continue;
      ctx.report({
        line: resource.line,
        title: resource.namespace === 'default' ? `The ${owner(resource)} is placed in the default namespace` : `The ${owner(resource)} names no namespace, so it lands in default`,
      });
    }
  },
});

/** Replica count a Deployment starts with: its own number, or the floor of an autoscaler in the same file that targets it. */
function replicaCount(ctx, resource) {
  const own = yvalue(resource.node, 'spec.replicas');
  if (typeof own === 'number') return own;
  if (own !== undefined && own !== null) return null;
  for (const other of k8sResources(ctx.file)) {
    if (other.kind === 'HorizontalPodAutoscaler' && yvalue(other.node, 'spec.scaleTargetRef.name') === resource.name) {
      const min = yvalue(other.node, 'spec.minReplicas');
      if (typeof min === 'number') return min;
    }
  }
  return 1;
}

const k8sNoRolloutStrategy = infraRule({
  id: 'infra.k8s-no-rollout-strategy',
  category: 'infra',
  severity: 'minor',
  blocking: false,
  title: 'A Deployment can take every pod down during an update',
  why: 'The rollout strategy says how many pods may be down while a new version replaces the old one. When that number can reach every pod, each release is a short outage.',
  fix: 'Set strategy.type to RollingUpdate with maxUnavailable 0 and maxSurge 1, so a new pod is ready before an old one stops.',
  langs: ['k8s'],
  doesNotCatch: 'Rollouts that are slow or stuck because of the probe settings, Recreate on a pod that mounts a claimed volume, and StatefulSets and DaemonSets, which use other update settings.',
  examples: {
    bad: { files: { 'k8s/web.yaml': WORKLOAD_YAML('web', FULL_CONTAINER, '  strategy:\n    type: Recreate\n') } },
    good: { files: { 'k8s/web.yaml': WORKLOAD_YAML('web', FULL_CONTAINER, '  strategy:\n    type: RollingUpdate\n    rollingUpdate:\n      maxUnavailable: 0\n      maxSurge: 1\n') } },
    more: [
      {
        name: 'Recreate for a pod that mounts a claimed volume, which two pods cannot share',
        expect: 0,
        files: { 'k8s/web.yaml': `${WORKLOAD_YAML('web', FULL_CONTAINER, '  strategy:\n    type: Recreate\n')}      volumes:\n        - name: data\n          persistentVolumeClaim:\n            claimName: web-data\n` },
      },
      {
        name: 'the same Recreate when the task asks for zero downtime',
        expect: 1,
        profile: { requires: { zeroDowntime: true } },
        files: { 'k8s/web.yaml': `${WORKLOAD_YAML('web', FULL_CONTAINER, '  strategy:\n    type: Recreate\n')}      volumes:\n        - name: data\n          persistentVolumeClaim:\n            claimName: web-data\n` },
      },
      { name: 'no strategy block at all', expect: 1, files: { 'k8s/web.yaml': WORKLOAD_YAML('web', FULL_CONTAINER) } },
      { name: 'maxUnavailable equal to the replica count', expect: 1, files: { 'k8s/web.yaml': WORKLOAD_YAML('web', FULL_CONTAINER, '  strategy:\n    rollingUpdate:\n      maxUnavailable: 2\n') } },
      { name: 'maxUnavailable of 100 percent', expect: 1, files: { 'k8s/web.yaml': WORKLOAD_YAML('web', FULL_CONTAINER, '  strategy:\n    type: RollingUpdate\n    rollingUpdate:\n      maxUnavailable: 100%\n') } },
      { name: 'one of two pods may be down', expect: 0, files: { 'k8s/web.yaml': WORKLOAD_YAML('web', FULL_CONTAINER, '  strategy:\n    type: RollingUpdate\n    rollingUpdate:\n      maxUnavailable: 1\n      maxSurge: 1\n') } },
      { name: 'a quarter of two pods rounds down to none', expect: 0, files: { 'k8s/web.yaml': WORKLOAD_YAML('web', FULL_CONTAINER, '  strategy:\n    type: RollingUpdate\n    rollingUpdate:\n      maxUnavailable: 25%\n') } },
      {
        name: 'one replica with maxUnavailable 1 when the task asks for zero downtime',
        expect: 1,
        profile: { requires: { zeroDowntime: true } },
        files: { 'k8s/web.yaml': WORKLOAD_YAML('web', FULL_CONTAINER, '  strategy:\n    type: RollingUpdate\n    rollingUpdate:\n      maxUnavailable: 1\n').replace('replicas: 2', 'replicas: 1') },
      },
      { name: 'a StatefulSet is not a Deployment', expect: 0, files: { 'k8s/db.yaml': WORKLOAD_YAML('db', FULL_CONTAINER).replace('kind: Deployment', 'kind: StatefulSet') } },
    ],
  },
  check(ctx) {
    const severity = ctx.requires.zeroDowntime === true ? 'major' : undefined;
    for (const resource of k8sResources(ctx.file)) {
      if (resource.kind !== 'Deployment') continue;
      const strategyEntry = yentry(yget(resource.node, 'spec'), 'strategy');
      if (!strategyEntry || !present(strategyEntry.value) || strategyEntry.value.kind !== 'map') {
        ctx.report({
          line: resource.line, severity,
          title: `The ${owner(resource)} does not say how a new version replaces the old one`,
          why: 'With no strategy block the cluster uses its own defaults, which allow a quarter of the pods to be down during an update. Writing the strategy makes that choice visible and lets you say that none may be down.',
        });
        continue;
      }
      const strategy = strategyEntry.value;
      if (yvalue(strategy, 'type') === 'Recreate') {
        // A volume that only one pod may mount cannot be shared by the old and the new pod, so Recreate is the usual choice there.
        const claims = yitems(yget(resource.node, 'spec.template.spec.volumes')).some((volume) => present(yget(volume, 'persistentVolumeClaim')));
        if (claims && ctx.requires.zeroDowntime !== true) continue;
        ctx.report({ line: yentry(strategy, 'type').line, severity, title: `The ${owner(resource)} stops every pod before it starts the new version (Recreate)` });
        continue;
      }
      const replicas = replicaCount(ctx, resource);
      if (replicas === null || replicas < 1) continue;
      const entry = yentry(yget(strategy, 'rollingUpdate'), 'maxUnavailable');
      const raw = entry ? yvalue(entry.value) : '25%';
      let down = null;
      if (typeof raw === 'number') down = raw;
      else if (typeof raw === 'string' && /^\d+%$/.test(raw.trim())) down = Math.floor((replicas * Number(raw.trim().slice(0, -1))) / 100);
      if (down === null || down < replicas) continue;
      ctx.report({
        line: entry?.line ?? strategyEntry.line, severity,
        title: `The ${owner(resource)} allows ${raw} of its ${replicas} ${replicas === 1 ? 'pod' : 'pods'} to be down at once during an update`,
      });
    }
  },
});

function runsAsNonRoot(context) {
  if (isTrue(yget(context, 'runAsNonRoot'))) return true;
  const user = yvalue(context, 'runAsUser');
  return typeof user === 'number' && user > 0;
}

const k8sRunAsRoot = infraRule({
  id: 'infra.k8s-run-as-root',
  category: 'infra',
  severity: 'suggestion',
  blocking: false,
  title: 'A pod does not say that it runs as a normal user',
  why: 'Unless told otherwise, a container runs as root, the user that may do anything. A bug in the program then gives an attacker far more to work with.',
  fix: 'Set securityContext.runAsNonRoot to true on the pod, and make sure the image has a normal user to run as.',
  langs: ['k8s'],
  doesNotCatch: 'Images that switch to a normal user by themselves, which this rule cannot see, and settings forced by a cluster policy.',
  examples: {
    bad: { files: { 'k8s/web.yaml': WORKLOAD_YAML('web', FULL_CONTAINER) } },
    good: { files: { 'k8s/web.yaml': `${WORKLOAD_YAML('web', FULL_CONTAINER)}      securityContext:\n        runAsNonRoot: true\n` } },
    more: [
      { name: 'each container sets a numbered user', expect: 0, files: { 'k8s/web.yaml': WORKLOAD_YAML('web', `${FULL_CONTAINER}          securityContext:\n            runAsUser: 10001\n`) } },
      { name: 'runAsUser 0 is root', expect: 1, files: { 'k8s/web.yaml': `${WORKLOAD_YAML('web', FULL_CONTAINER)}      securityContext:\n        runAsUser: 0\n` } },
    ],
  },
  check(ctx) {
    for (const workload of workloads(ctx.file)) {
      if (runsAsNonRoot(yget(workload.spec, 'securityContext'))) continue;
      const open = containersOf(workload.spec).filter((c) => !runsAsNonRoot(yget(c.node, 'securityContext')));
      if (open.length === 0) continue;
      ctx.report({ line: workload.resource.line, title: `The ${owner(workload.resource)} does not set runAsNonRoot for ${open.map((c) => clip(c.name || 'a container', 24)).slice(0, 2).join(', ')}` });
    }
  },
});

// ---------------------------------------------------------------------------------------------
// GitHub Actions
// ---------------------------------------------------------------------------------------------

const workflowCache = new WeakMap();

/** Names of the variables an `env:` block fills from secrets. */
function secretEnv(node) {
  const names = [];
  for (const entry of yentries(node)) {
    if (entry.value.kind === 'scalar' && typeof entry.value.value === 'string' && /\$\{\{[^}]*\bsecrets\s*[.[]/.test(entry.value.value)) names.push(entry.key);
  }
  return names;
}

/**
 * The lines of a `run:` or `script:` value with their line numbers in the file.
 * @returns {{ n: number, text: string }[]}
 */
export function scriptLines(file, entry) {
  const value = entry.value;
  if (value.kind !== 'scalar' || value.value === null) return [];
  if (!value.block) return [{ n: value.line, text: String(value.value) }];
  const keyLine = file.line(entry.line);
  const at = keyLine.indexOf(`${entry.key}:`);
  const keyIndent = at === -1 ? keyLine.length - keyLine.trimStart().length : at;
  const out = [];
  for (let n = entry.line + 1; n <= file.lines.length; n++) {
    const text = file.line(n);
    if (text.trim() !== '' && text.length - text.trimStart().length <= keyIndent) break;
    out.push({ n, text });
  }
  return out;
}

/**
 * A workflow as the rules need it, or null when the file is not a readable workflow.
 * @returns {null | { doc: object, triggers: Set<string>, permissions: object|null, env: string[],
 *   jobs: { id: string, line: number, node: object, permissions: object|null, uses: object|null, env: string[],
 *           steps: { node: object, line: number, index: number, uses: object|null, usesText: string, run: object|null, with: object|null, env: string[] }[] }[] }}
 */
export function readWorkflow(file) {
  if (workflowCache.has(file)) return workflowCache.get(file);
  let result = null;
  const doc = (yamlDocuments(file) ?? [])[0];
  if (doc && doc.kind === 'map' && yget(doc, 'jobs')?.kind === 'map') {
    const triggers = new Set();
    const on = yget(doc, 'on');
    if (on?.kind === 'scalar' && on.value !== null) triggers.add(String(on.value));
    for (const item of yitems(on)) if (item.kind === 'scalar') triggers.add(String(item.value));
    for (const entry of yentries(on)) triggers.add(entry.key);
    const jobs = yentries(yget(doc, 'jobs')).filter((e) => e.value.kind === 'map').map((job) => ({
      id: job.key,
      line: job.line,
      node: job.value,
      permissions: yentry(job.value, 'permissions'),
      uses: yentry(job.value, 'uses'),
      env: secretEnv(yget(job.value, 'env')),
      steps: yitems(yget(job.value, 'steps')).filter((s) => s.kind === 'map').map((step, index) => {
        const uses = yentry(step, 'uses');
        return {
          node: step, line: step.line, index: index + 1, uses,
          usesText: uses?.value.kind === 'scalar' ? String(uses.value.value ?? '') : '',
          run: yentry(step, 'run'),
          with: yget(step, 'with'),
          env: secretEnv(yget(step, 'env')),
        };
      }),
    }));
    result = { doc, triggers, permissions: yentry(doc, 'permissions'), env: secretEnv(yget(doc, 'env')), jobs };
  }
  workflowCache.set(file, result);
  return result;
}

/** A workflow used by the examples. */
const WORKFLOW = (steps, { on = 'on:\n  push:\n    branches: [main]\n', top = 'permissions:\n  contents: read\n', job = '' } = {}) => `name: CI
${on}${top}jobs:
  build:
    runs-on: ubuntu-latest
${job}    steps:
${steps}`;

const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

const actionsUnpinnedAction = infraRule({
  id: 'infra.actions-unpinned-action',
  category: 'infra',
  severity: 'major',
  blocking: false,
  title: 'A third-party action is not pinned to a commit',
  why: 'A tag such as v3 can be moved by the author of the action, or by someone who takes over their account, and the new code then runs with the secrets of your repository. A commit SHA is the fingerprint of one exact version and cannot be moved.',
  fix: 'Replace the tag with the full 40-character commit SHA of the release, and keep the version as a comment after it.',
  langs: ['workflow'],
  doesNotCatch: 'Actions published by GitHub itself under the owners actions and github, local actions, and whether the pinned commit is a good one.',
  examples: {
    bad: { files: { '.github/workflows/ci.yml': WORKFLOW('      - uses: actions/checkout@v4\n      - uses: some-vendor/deploy-action@v2\n') } },
    good: { files: { '.github/workflows/ci.yml': WORKFLOW(`      - uses: actions/checkout@v4\n      - uses: some-vendor/deploy-action@${SHA} # v2.1.0\n      - uses: ./.github/actions/setup\n`) } },
    more: [
      { name: 'a branch name is not a pin', expect: 1, files: { '.github/workflows/ci.yml': WORKFLOW('      - uses: some-vendor/deploy-action/sub/path@main\n') } },
      { name: 'a short SHA is not a pin', expect: 1, files: { '.github/workflows/ci.yml': WORKFLOW('      - uses: some-vendor/deploy-action@a1b2c3d\n') } },
      { name: 'a container image by tag', expect: 1, files: { '.github/workflows/ci.yml': WORKFLOW('      - uses: docker://alpine:3.19\n') } },
      { name: 'a container image by digest', expect: 0, files: { '.github/workflows/ci.yml': WORKFLOW(`      - uses: docker://alpine@sha256:${'cd34'.repeat(16)}\n`) } },
      {
        name: 'the studio verifier called from a workflow of the same organisation',
        expect: 0,
        task: { verifier: { org: 'raynxai-interns' } },
        files: { '.github/workflows/verify.yml': 'name: Verify\non: [push]\npermissions:\n  contents: read\njobs:\n  verify:\n    uses: raynxai-interns/verifier/.github/workflows/verify.yml@v1\n' },
      },
      {
        name: 'a reusable workflow from another organisation by tag',
        expect: 1,
        task: { verifier: { org: 'raynxai-interns' } },
        files: { '.github/workflows/verify.yml': 'name: Verify\non: [push]\npermissions:\n  contents: read\njobs:\n  verify:\n    uses: someone-else/verifier/.github/workflows/verify.yml@v1\n' },
      },
    ],
  },
  check(ctx) {
    const workflow = readWorkflow(ctx.file);
    if (!workflow) return;
    const org = typeof ctx.task?.verifier?.org === 'string' ? ctx.task.verifier.org.toLowerCase() : '';
    const consider = (entry) => {
      if (!entry || entry.value.kind !== 'scalar') return;
      const text = String(entry.value.value ?? '').trim();
      if (text === '' || text.startsWith('./') || text.startsWith('../') || /\$\{\{/.test(text)) return;
      if (text.startsWith('docker://')) {
        if (!/@sha256:[0-9a-f]{64}$/.test(text)) {
          ctx.report({
            line: entry.line,
            title: `The container image ${clip(text.slice(9), 60)} is used as an action without a digest`,
            fix: 'Add the digest of the image after its name, in the form name@sha256 and the 64 characters, so the same image runs every time.',
          });
        }
        return;
      }
      const at = text.lastIndexOf('@');
      const name = at === -1 ? text : text.slice(0, at);
      const ref = at === -1 ? '' : text.slice(at + 1);
      const actionOwner = name.split('/')[0].toLowerCase();
      if (actionOwner === 'actions' || actionOwner === 'github') return;
      if (/^[0-9a-f]{40}$/.test(ref)) return;
      if (org && actionOwner === org && /\/\.github\/workflows\/[^/]+\.ya?ml$/.test(name)) return;
      ctx.report({ line: entry.line, title: ref ? `The action ${clip(name, 60)} is used at ${clip(ref, 24)}, which can be moved` : `The action ${clip(name, 60)} names no version` });
    };
    for (const job of workflow.jobs) {
      consider(job.uses);
      for (const step of job.steps) consider(step.uses);
    }
  },
});

const HEAD_REF = /github\.event\.pull_request\.head\b|github\.head_ref\b|refs\/pull\/|github\.event\.workflow_run\.head_(sha|branch|commit)\b|github\.event\.workflow_run\.pull_requests/;

const actionsPullRequestTargetCheckout = infraRule({
  id: 'infra.actions-pull-request-target-checkout',
  category: 'infra',
  severity: 'major',
  blocking: true,
  title: 'A privileged workflow checks out code from a pull request',
  why: 'The trigger pull_request_target runs with the secrets and write access of your repository, even for a pull request from a stranger. Checking out their code in that run lets it read those secrets.',
  fix: 'Use the pull_request trigger for anything that builds or tests the proposed code. Keep pull_request_target for steps that never check out or run it.',
  langs: ['workflow'],
  doesNotCatch: 'Pull request code fetched by a script in another file, and files from an untrusted run that a later privileged workflow downloads and executes.',
  examples: {
    bad: {
      files: {
        '.github/workflows/pr.yml': WORKFLOW('      - uses: actions/checkout@v4\n        with:\n          ref: ${{ github.event.pull_request.head.sha }}\n      - run: npm ci && npm test\n', { on: 'on:\n  pull_request_target:\n' }),
      },
    },
    good: {
      files: {
        '.github/workflows/pr.yml': WORKFLOW('      - uses: actions/checkout@v4\n      - run: gh pr comment "$PR" --body "Thanks"\n        env:\n          PR: ${{ github.event.number }}\n', { on: 'on:\n  pull_request_target:\n' }),
      },
    },
    more: [
      {
        name: 'the same checkout under the plain pull_request trigger',
        expect: 0,
        files: { '.github/workflows/pr.yml': WORKFLOW('      - uses: actions/checkout@v4\n        with:\n          ref: ${{ github.event.pull_request.head.sha }}\n', { on: 'on: [pull_request]\n' }) },
      },
      {
        name: 'a workflow_run that checks out the commit of the run that triggered it',
        expect: 1,
        files: { '.github/workflows/after.yml': WORKFLOW('      - uses: actions/checkout@v4\n        with:\n          ref: ${{ github.event.workflow_run.head_sha }}\n', { on: 'on:\n  workflow_run:\n    workflows: [CI]\n    types: [completed]\n' }) },
      },
      {
        name: 'gh pr checkout in a script',
        expect: 1,
        files: { '.github/workflows/pr.yml': WORKFLOW('      - uses: actions/checkout@v4\n      - run: |\n          gh pr checkout ${{ github.event.number }}\n          make test\n', { on: 'on: pull_request_target\n' }) },
      },
    ],
  },
  check(ctx) {
    const workflow = readWorkflow(ctx.file);
    if (!workflow || !(workflow.triggers.has('pull_request_target') || workflow.triggers.has('workflow_run'))) return;
    const trigger = workflow.triggers.has('pull_request_target') ? 'pull_request_target' : 'workflow_run';
    for (const job of workflow.jobs) {
      for (const step of job.steps) {
        if (/^actions\/checkout@/i.test(step.usesText)) {
          for (const key of ['ref', 'repository']) {
            const entry = yentry(step.with, key);
            const value = entry?.value.kind === 'scalar' ? String(entry.value.value ?? '') : '';
            if (HEAD_REF.test(value)) {
              ctx.report({ line: entry.line, title: `The job ${clip(job.id)} runs on ${trigger} and checks out the code of the pull request` });
              break;
            }
          }
        }
        if (step.run) {
          for (const row of scriptLines(ctx.file, step.run)) {
            if (/\bgh\s+pr\s+checkout\b/.test(row.text) || (/\bgit\s+(fetch|checkout|pull|switch)\b/.test(row.text) && HEAD_REF.test(row.text))) {
              ctx.report({ line: row.n, evidence: row.text, title: `The job ${clip(job.id)} runs on ${trigger} and fetches the code of the pull request` });
            }
          }
        }
      }
    }
  },
});

const EXPOSING_TARGET = /GITHUB_(ENV|OUTPUT|STEP_SUMMARY|STATE)\b/;
const LOG_TARGET = /^(&2|&1|\/dev\/(stderr|stdout|tty))$/;
/** Commands that pass their input through to the log in another shape. */
const PASS_THROUGH = /^(base64|xxd|od|hexdump|rev|cut|sed|tr|cat|head|tail|fold|awk|grep|sort|tee|jq|openssl\s+(base64|enc))\b/;
const PRINTS = 'prints a secret to the log';
const EXPOSES = 'writes a secret where later steps can read it';

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Replaces GitHub expressions with single tokens so that shell splitting cannot cut through them. */
function maskExpressions(text, secretNames) {
  return text.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, inner) => {
    if (/\bsecrets\s*[.[]/.test(inner) || /toJSON\(\s*secrets\s*\)/i.test(inner)) return '__RX_SECRET__';
    const env = /^\s*env\.([A-Za-z_]\w*)\s*$/.exec(inner);
    if (env && secretNames.includes(env[1])) return '__RX_SECRET__';
    return '__RX_EXPR__';
  });
}

/** Splits a shell line at ;, && and || outside quotes, and drops a trailing comment. */
function shellSegments(line) {
  const out = [];
  let quote = '';
  let current = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === '\\' && quote === '"') {
        current += c + (line[i + 1] ?? '');
        i++;
        continue;
      }
      if (c === quote) quote = '';
      current += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      current += c;
    } else if (c === ';' || (c === '&' && line[i + 1] === '&') || (c === '|' && line[i + 1] === '|')) {
      out.push(current);
      current = '';
      if (c !== ';') i++;
    } else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      break;
    } else current += c;
  }
  out.push(current);
  return out.map((s) => s.trim()).filter(Boolean);
}

/** Where the output of a command goes, read outside quotes: a pipe, a redirect target, or null for the log. */
function destination(segment) {
  let quote = '';
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i];
    if (quote) {
      if (c === '\\' && quote === '"') i++;
      else if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '|') return { piped: true, rest: segment.slice(i + 1).trim(), target: '' };
    else if (c === '>') {
      const m = /^>?\s*("?)([^\s"]+)\1/.exec(segment.slice(i + 1));
      return { piped: false, rest: '', target: m ? m[2].replace(/^\$\{?|\}$/g, '') : '' };
    }
  }
  return null;
}

/** What happens to text sent down a pipe: '' when a command consumes it, otherwise how it leaks. */
function pipeOutcome(rest) {
  const stages = rest.split('|').map((s) => s.trim());
  for (const stage of stages) {
    if (/\s(-o|--output|-out|--out)[\s=]+\S/.test(stage)) return '';
    const where = destination(stage);
    if (where && !where.piped) return EXPOSING_TARGET.test(where.target) ? EXPOSES : LOG_TARGET.test(where.target) ? 'prints a secret to the log in another form' : '';
    if (/^tee\b/.test(stage) && EXPOSING_TARGET.test(stage)) return EXPOSES;
    if (!PASS_THROUGH.test(stage)) return '';
    if (/^tee\s+[^-\s]/.test(stage) && !/\/dev\/(stderr|stdout|tty)/.test(stage) && stage === stages[stages.length - 1]) return '';
  }
  return 'prints a secret to the log in another form';
}

function refersToSecret(text, secretNames) {
  if (text.includes('__RX_SECRET__')) return true;
  return secretNames.some((name) => new RegExp(`\\$(?:${escapeRegExp(name)}\\b|\\{${escapeRegExp(name)}\\}|env:${escapeRegExp(name)}\\b)`).test(text));
}

/**
 * Lines of a step's script that print a secret.
 * @returns {{ n: number, text: string, how: string }[]}
 */
export function secretPrints(rows, secretNames) {
  const out = [];
  const masked = rows.map((row) => maskExpressions(row.text, secretNames));
  // `{ echo a; echo b; } >> file` sends every line of the group to the file: each line inside takes the group's destination.
  const groupHow = new Map();
  const openGroups = [];
  masked.forEach((text, index) => {
    const line = text.trim();
    if (line === '{' || line === '(') openGroups.push(index);
    else if (/^[})]/.test(line) && openGroups.length > 0) {
      const start = openGroups.pop();
      const where = destination(line.slice(1));
      if (!where) return;
      const how = where.piped ? pipeOutcome(where.rest) : EXPOSING_TARGET.test(where.target) ? EXPOSES : LOG_TARGET.test(where.target) ? PRINTS : '';
      for (let k = start + 1; k < index; k++) if (!groupHow.has(k)) groupHow.set(k, how);
    }
  });
  let heredoc = null;
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    const text = masked[index];
    if (heredoc) {
      if (text.trim() === heredoc.end) heredoc = null;
      else if (heredoc.how && refersToSecret(text, secretNames)) out.push({ n: row.n, text: row.text, how: heredoc.how });
      continue;
    }
    if (/^\s*#/.test(text)) continue;
    if (/toJSON\(\s*secrets\s*\)/i.test(row.text)) {
      out.push({ n: row.n, text: row.text, how: 'writes every secret of the repository into its script' });
      continue;
    }
    for (const segment of shellSegments(text)) {
      const command = segment.replace(/^(?:(?:then|do|else|sudo|time)\s+|[{(]\s*)+/, '');
      if (/^set\s+(-[a-wyzA-Z]*x[a-zA-Z]*\b|-o\s+xtrace\b)/.test(command)) {
        // The trace prints each command with its values filled in, so it matters only when a later command uses a secret.
        if (masked.slice(index).some((later) => !/^\s*#/.test(later) && refersToSecret(later, secretNames))) out.push({ n: row.n, text: row.text, how: 'turns on command tracing with set -x before commands that use a secret' });
        continue;
      }
      const here = /\bcat\s*([^<|]*)<<-?\s*(['"]?)(\w+)\2/.exec(command);
      if (here) {
        const where = destination(command.replace(/<<-?\s*(['"]?)\w+\1/, ' '));
        const how = !where ? PRINTS : where.piped ? pipeOutcome(where.rest) : EXPOSING_TARGET.test(where.target) ? EXPOSES : LOG_TARGET.test(where.target) ? PRINTS : '';
        heredoc = { end: here[3], how };
        continue;
      }
      const print = /^(echo|printf|Write-Host|Write-Output)\b(.*)$/.exec(command);
      if (print && refersToSecret(print[2], secretNames)) {
        if (/::add-mask::/.test(print[2])) continue;
        const where = destination(print[2]);
        let how = '';
        if (!where) how = groupHow.has(index) ? groupHow.get(index) : PRINTS;
        else if (where.piped) how = pipeOutcome(where.rest);
        else if (EXPOSING_TARGET.test(where.target)) how = EXPOSES;
        else if (LOG_TARGET.test(where.target)) how = PRINTS;
        if (how) out.push({ n: row.n, text: row.text, how });
        continue;
      }
      if (secretNames.length === 0) continue;
      const dump = /^(env|printenv|set|export\s+-p)(?=\s|$|\|)\s*(.*)$/.exec(command);
      if (!dump) continue;
      const rest = dump[2].trim();
      const where = destination(rest);
      if (where && !where.piped && !LOG_TARGET.test(where.target) && !EXPOSING_TARGET.test(where.target)) continue;
      const args = (where ? rest.slice(0, rest.search(/[|>]/)) : rest).trim();
      if (args === '') out.push({ n: row.n, text: row.text, how: `prints every environment variable with ${dump[1].replace(/\s+/g, ' ')} while it holds secrets` });
      else if (dump[1] === 'printenv' && secretNames.includes(args.replace(/["']/g, ''))) out.push({ n: row.n, text: row.text, how: PRINTS });
    }
  }
  return out;
}

const actionsSecretEchoed = infraRule({
  id: 'infra.actions-secret-echoed',
  category: 'infra',
  severity: 'major',
  blocking: true,
  title: 'A workflow step prints a secret',
  why: 'Everyone who can open the run can read its log, and logs are kept for months. GitHub hides exact matches of a secret, but any change to the text, such as encoding or cutting it, shows it in full.',
  fix: 'Remove the line that prints the value. Pass the secret to the one command that needs it through its environment or its standard input.',
  langs: ['workflow'],
  doesNotCatch: 'Secrets printed by a program or script that the step calls, values copied from a secret into another variable, and output redirected at the end of a loop.',
  examples: {
    bad: {
      files: {
        '.github/workflows/deploy.yml': WORKFLOW('      - name: Deploy\n        env:\n          API_TOKEN: ${{ secrets.API_TOKEN }}\n        run: |\n          echo "token is $API_TOKEN"\n          ./deploy.sh\n'),
      },
    },
    good: {
      files: {
        '.github/workflows/deploy.yml': WORKFLOW('      - name: Deploy\n        env:\n          API_TOKEN: ${{ secrets.API_TOKEN }}\n          REGISTRY_PASSWORD: ${{ secrets.REGISTRY_PASSWORD }}\n        run: |\n          echo "Deploying"\n          echo "$REGISTRY_PASSWORD" | docker login ghcr.io --username bot --password-stdin\n          [ -n "$API_TOKEN" ] || echo "API_TOKEN is not set"\n          ./deploy.sh\n'),
      },
    },
    more: [
      { name: 'a secret written straight into echo', expect: 1, files: { '.github/workflows/x.yml': WORKFLOW('      - run: echo ${{ secrets.DEPLOY_KEY }}\n') } },
      { name: 'a secret written to GITHUB_ENV', expect: 1, files: { '.github/workflows/x.yml': WORKFLOW('      - run: echo "KEY=${{ secrets.DEPLOY_KEY }}" >> $GITHUB_ENV\n') } },
      { name: 'a secret written to a key file is not printed', expect: 0, files: { '.github/workflows/x.yml': WORKFLOW('      - run: echo "${{ secrets.DEPLOY_KEY }}" > ~/.ssh/id_ed25519\n') } },
      { name: 'a secret printed in another form through base64', expect: 1, files: { '.github/workflows/x.yml': WORKFLOW('      - run: echo "$TOKEN" | base64\n        env:\n          TOKEN: ${{ secrets.TOKEN }}\n') } },
      { name: 'a secret decoded into a file', expect: 0, files: { '.github/workflows/x.yml': WORKFLOW('      - run: echo "$KEYSTORE" | base64 -d > release.keystore\n        env:\n          KEYSTORE: ${{ secrets.KEYSTORE }}\n') } },
      { name: 'the mask command hides a value, it does not print it', expect: 0, files: { '.github/workflows/x.yml': WORKFLOW('      - run: echo "::add-mask::$TOKEN"\n        env:\n          TOKEN: ${{ secrets.TOKEN }}\n') } },
      { name: 'env dumped while the job holds secrets', expect: 1, files: { '.github/workflows/x.yml': WORKFLOW('      - run: env | sort\n', { job: '    env:\n      NPM_TOKEN: ${{ secrets.NPM_TOKEN }}\n' }) } },
      { name: 'env dumped with no secrets in scope', expect: 0, files: { '.github/workflows/x.yml': WORKFLOW('      - run: env | sort\n') } },
      { name: 'env used to set a variable for one command', expect: 0, files: { '.github/workflows/x.yml': WORKFLOW('      - run: env NODE_ENV=test npm test\n        env:\n          TOKEN: ${{ secrets.TOKEN }}\n') } },
      { name: 'a variable whose name starts with env', expect: 0, files: { '.github/workflows/x.yml': WORKFLOW('      - run: environment=prod ./deploy.sh\n        env:\n          TOKEN: ${{ secrets.TOKEN }}\n') } },
      { name: 'set -x in a step that holds a secret', expect: 1, files: { '.github/workflows/x.yml': WORKFLOW('      - run: |\n          set -euxo pipefail\n          curl -H "Authorization: Bearer $TOKEN" https://api.example.org/deploy\n        env:\n          TOKEN: ${{ secrets.TOKEN }}\n') } },
      { name: 'set -x while a secret sits in the environment but no command uses it', expect: 0, files: { '.github/workflows/x.yml': WORKFLOW('      - run: |\n          set -ex\n          npm ci\n          npm test\n', { job: '    env:\n      GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}\n' }) } },
      { name: 'a group of echo lines sent to a settings file', expect: 0, files: { '.github/workflows/x.yml': WORKFLOW('      - run: |\n          {\n            echo "user=$NEXUS_USER"\n            echo "password=$NEXUS_PASSWORD"\n          } >> ~/.gradle/gradle.properties\n        env:\n          NEXUS_USER: ${{ secrets.NEXUS_USER }}\n          NEXUS_PASSWORD: ${{ secrets.NEXUS_PASSWORD }}\n') } },
      { name: 'a group of echo lines sent to GITHUB_ENV', expect: 1, files: { '.github/workflows/x.yml': WORKFLOW('      - run: |\n          {\n            echo "MODE=fast"\n            echo "PASSWORD=$NEXUS_PASSWORD"\n          } >> "$GITHUB_ENV"\n        env:\n          NEXUS_PASSWORD: ${{ secrets.NEXUS_PASSWORD }}\n') } },
      { name: 'a certificate decoded into a file named by a flag', expect: 0, files: { '.github/workflows/x.yml': WORKFLOW('      - run: echo -n "$P12_BASE64" | base64 --decode -o "$CERTIFICATE_PATH"\n        env:\n          P12_BASE64: ${{ secrets.P12_BASE64 }}\n') } },
      { name: 'set -x with no secret in the step', expect: 0, files: { '.github/workflows/x.yml': WORKFLOW('      - run: |\n          set -x\n          npm test\n') } },
      { name: 'set -e is not tracing', expect: 0, files: { '.github/workflows/x.yml': WORKFLOW('      - run: |\n          set -euo pipefail\n          ./deploy.sh\n        env:\n          TOKEN: ${{ secrets.TOKEN }}\n') } },
      { name: 'a here-document with a secret printed to the log', expect: 1, files: { '.github/workflows/x.yml': WORKFLOW('      - run: |\n          cat <<EOF\n          user=bot\n          password=${{ secrets.DB_PASSWORD }}\n          EOF\n') } },
      { name: 'a here-document with a secret written to a config file', expect: 0, files: { '.github/workflows/x.yml': WORKFLOW('      - run: |\n          cat > .npmrc <<EOF\n          //registry.npmjs.org/:_authToken=${{ secrets.NPM_TOKEN }}\n          EOF\n') } },
      { name: 'the length of a secret, not its value', expect: 0, files: { '.github/workflows/x.yml': WORKFLOW('      - run: echo "length ${#TOKEN}, set ${TOKEN:+yes}"\n        env:\n          TOKEN: ${{ secrets.TOKEN }}\n') } },
      { name: 'every secret dumped with toJSON', expect: 1, files: { '.github/workflows/x.yml': WORKFLOW("      - run: echo '${{ toJSON(secrets) }}' | jq .\n") } },
      { name: 'a secret named in a message without its value', expect: 0, files: { '.github/workflows/x.yml': WORKFLOW('      - run: echo "Set the secret API_TOKEN in the repository settings"\n        env:\n          API_TOKEN: ${{ secrets.API_TOKEN }}\n') } },
    ],
  },
  check(ctx) {
    const workflow = readWorkflow(ctx.file);
    if (!workflow) return;
    for (const job of workflow.jobs) {
      for (const step of job.steps) {
        if (!step.run) continue;
        const names = [...new Set([...workflow.env, ...job.env, ...step.env])];
        for (const hit of secretPrints(scriptLines(ctx.file, step.run), names)) {
          const long = `Step ${step.index} of the job ${clip(job.id)} ${hit.how}`;
          ctx.report({ line: hit.n, evidence: hit.text, title: long.length <= 110 ? long : `Step ${step.index} ${hit.how}` });
        }
      }
    }
  },
});

const actionsWriteAllPermissions = infraRule({
  id: 'infra.actions-write-all-permissions',
  category: 'infra',
  severity: 'major',
  blocking: false,
  title: 'A workflow gives its token every write permission',
  why: 'The permissions block decides what the access token of the run may change. With write-all, one compromised step can push code, publish packages and change releases.',
  fix: 'Start from contents: read, and add only the single permissions each job needs.',
  langs: ['workflow'],
  doesNotCatch: 'Long lists of single write permissions that add up to the same thing, and rights held by personal tokens stored as secrets.',
  examples: {
    bad: { files: { '.github/workflows/ci.yml': WORKFLOW('      - uses: actions/checkout@v4\n', { top: 'permissions: write-all\n' }) } },
    good: { files: { '.github/workflows/ci.yml': WORKFLOW('      - uses: actions/checkout@v4\n') } },
    more: [
      { name: 'write-all on one job', expect: 1, files: { '.github/workflows/ci.yml': WORKFLOW('      - uses: actions/checkout@v4\n', { job: '    permissions: write-all\n' }) } },
      { name: 'read-all is not write-all', expect: 0, files: { '.github/workflows/ci.yml': WORKFLOW('      - uses: actions/checkout@v4\n', { top: 'permissions: read-all\n' }) } },
    ],
  },
  check(ctx) {
    const workflow = readWorkflow(ctx.file);
    if (!workflow) return;
    const isWriteAll = (entry) => entry?.value.kind === 'scalar' && entry.value.value === 'write-all';
    if (isWriteAll(workflow.permissions)) ctx.report({ line: workflow.permissions.line, title: 'The whole workflow runs with permissions: write-all' });
    for (const job of workflow.jobs) if (isWriteAll(job.permissions)) ctx.report({ line: job.permissions.line, title: `The job ${clip(job.id)} runs with permissions: write-all` });
  },
});

const actionsNoPermissions = infraRule({
  id: 'infra.actions-no-permissions',
  category: 'infra',
  severity: 'suggestion',
  blocking: false,
  title: 'A workflow does not say what its token may do',
  why: 'With no permissions block the access token of the run gets the default rights of the repository, which may include writing code. Stating the rights makes the workflow safe whatever the repository setting is.',
  fix: 'Add a permissions block at the top of the workflow, starting from contents: read.',
  langs: ['workflow'],
  doesNotCatch: 'Blocks that are present but wider than the jobs need.',
  examples: {
    bad: { files: { '.github/workflows/ci.yml': WORKFLOW('      - uses: actions/checkout@v4\n', { top: '' }) } },
    good: { files: { '.github/workflows/ci.yml': WORKFLOW('      - uses: actions/checkout@v4\n') } },
    more: [
      { name: 'every job states its own permissions', expect: 0, files: { '.github/workflows/ci.yml': WORKFLOW('      - uses: actions/checkout@v4\n', { top: '', job: '    permissions:\n      contents: read\n' }) } },
      { name: 'an empty permissions block removes every right', expect: 0, files: { '.github/workflows/ci.yml': WORKFLOW('      - uses: actions/checkout@v4\n', { top: 'permissions: {}\n' }) } },
    ],
  },
  check(ctx) {
    const workflow = readWorkflow(ctx.file);
    if (!workflow || workflow.permissions) return;
    const open = workflow.jobs.filter((job) => !job.permissions);
    if (open.length === 0) return;
    ctx.report({ line: open[0].line, title: `The workflow sets no permissions, and neither does the job ${clip(open[0].id)}${open.length > 1 ? ` (${open.length} jobs in all)` : ''}` });
  },
});

const UNTRUSTED = /github\.(?:head_ref\b|event\.(?:(?:issue|pull_request|discussion)\.(?:title|body)\b|pull_request\.head\.(?:ref|label)\b|pull_request\.head\.repo\.default_branch\b|(?:comment|review|review_comment)\.body\b|head_commit\.(?:message|(?:author|committer)\.(?:name|email))\b|commits(?:\[[^\]]*\]|\.\*)\.(?:message|(?:author|committer)\.(?:name|email))\b|pages(?:\[[^\]]*\]|\.\*)\.page_name\b|workflow_run\.(?:head_branch|display_title|head_commit\.message)\b))/;

/** The untrusted value an expression would paste into a script, or '' when it only tests it. */
export function pastedUntrusted(expression) {
  let text = expression;
  // contains(x, 'a'), startsWith(x, 'a') and comparisons give true or false, never the text itself.
  for (let i = 0; i < 4; i++) text = text.replace(/\b(contains|startsWith|endsWith)\(\s*[^()]*\)/gi, ' true ');
  text = text.replace(/[\w.[\]*-]+\s*(==|!=)\s*'[^']*'/g, ' true ').replace(/'[^']*'\s*(==|!=)\s*[\w.[\]*-]+/g, ' true ');
  const m = UNTRUSTED.exec(text);
  return m ? m[0] : '';
}

const actionsScriptInjection = infraRule({
  id: 'infra.actions-script-injection',
  category: 'infra',
  severity: 'major',
  blocking: true,
  title: 'Text written by an outsider is pasted into a script',
  why: 'GitHub pastes the value into the script before the shell reads it. A pull request title or branch name that holds shell commands then runs those commands with the secrets of the workflow.',
  fix: 'Put the value in an env entry of the step and read that variable inside the script, in double quotes.',
  langs: ['workflow'],
  doesNotCatch: 'Values that reach the script through a step output or an input of a reusable workflow, and inputs typed by people who can already start the workflow.',
  examples: {
    bad: {
      files: {
        '.github/workflows/triage.yml': WORKFLOW('      - name: Greet\n        run: |\n          echo "New issue: ${{ github.event.issue.title }}"\n', { on: 'on:\n  issues:\n    types: [opened]\n' }),
      },
    },
    good: {
      files: {
        '.github/workflows/triage.yml': WORKFLOW('      - name: Greet\n        env:\n          TITLE: ${{ github.event.issue.title }}\n        run: |\n          echo "New issue: $TITLE"\n', { on: 'on:\n  issues:\n    types: [opened]\n' }),
      },
    },
    more: [
      { name: 'a branch name in a one-line run', expect: 1, files: { '.github/workflows/x.yml': WORKFLOW('      - run: git checkout ${{ github.head_ref }}\n', { on: 'on: [pull_request]\n' }) } },
      { name: 'a true or false test of the title', expect: 0, files: { '.github/workflows/x.yml': WORKFLOW("      - run: echo \"skip=${{ contains(github.event.pull_request.title, '[skip]') }}\" >> \"$GITHUB_OUTPUT\"\n", { on: 'on: [pull_request]\n' }) } },
      { name: 'numbers and SHAs are safe to paste', expect: 0, files: { '.github/workflows/x.yml': WORKFLOW('      - run: echo "${{ github.event.pull_request.number }} ${{ github.sha }} ${{ github.event.pull_request.head.sha }}"\n', { on: 'on: [pull_request]\n' }) } },
      { name: 'the same value in an if condition is not a script', expect: 0, files: { '.github/workflows/x.yml': WORKFLOW("      - if: github.head_ref == 'release'\n        run: make release\n", { on: 'on: [pull_request]\n' }) } },
      { name: 'a comment body inside github-script', expect: 1, files: { '.github/workflows/x.yml': WORKFLOW('      - uses: actions/github-script@v7\n        with:\n          script: |\n            const body = "${{ github.event.comment.body }}";\n            console.log(body);\n', { on: 'on: [issue_comment]\n' }) } },
      { name: 'a commit message with a fallback', expect: 1, files: { '.github/workflows/x.yml': WORKFLOW("      - run: |\n          MSG='${{ github.event.head_commit.message || github.sha }}'\n          echo \"$MSG\"\n") } },
    ],
  },
  check(ctx) {
    const workflow = readWorkflow(ctx.file);
    if (!workflow) return;
    for (const job of workflow.jobs) {
      for (const step of job.steps) {
        const scripts = [];
        if (step.run) scripts.push(step.run);
        if (/^actions\/github-script@/i.test(step.usesText)) {
          const script = yentry(step.with, 'script');
          if (script) scripts.push(script);
        }
        for (const entry of scripts) {
          for (const row of scriptLines(ctx.file, entry)) {
            const seen = new Set();
            for (const m of row.text.matchAll(/\$\{\{([\s\S]*?)\}\}/g)) {
              const value = pastedUntrusted(m[1]);
              if (!value || seen.has(value)) continue;
              seen.add(value);
              ctx.report({ line: row.n, evidence: row.text, title: `Step ${step.index} of the job ${clip(job.id, 30)} pastes ${value} into its script` });
            }
          }
        }
      }
    }
  },
});

export default [
  k8sNoResources, k8sNoReadinessProbe, k8sNoLivenessProbe, k8sLatestTag, k8sHostPath, k8sPrivileged, k8sDefaultNamespace, k8sNoRolloutStrategy, k8sRunAsRoot,
  actionsUnpinnedAction, actionsPullRequestTargetCheckout, actionsSecretEchoed, actionsWriteAllPermissions, actionsNoPermissions, actionsScriptInjection,
];
