// Readers for Kubernetes manifests, built on the small YAML reader. A file that the YAML reader
// cannot parse (a Helm template, for instance) gives an empty list: the rules then say nothing.

import { posix } from 'node:path';
import { tryParseYaml, yentries, yentry, yget, yitems, yvalue } from './yaml.mjs';

/** Kinds that hold a pod template, and where it sits. */
const POD_SPEC_PATH = {
  Deployment: 'spec.template',
  StatefulSet: 'spec.template',
  DaemonSet: 'spec.template',
  ReplicaSet: 'spec.template',
  ReplicationController: 'spec.template',
  Job: 'spec.template',
  CronJob: 'spec.jobTemplate.spec.template',
};

/** Kinds that keep serving while they run, so probes and rollouts apply to them. */
export const LONG_RUNNING_KINDS = new Set(['Deployment', 'StatefulSet', 'DaemonSet']);

/** Kinds that live inside a namespace. Kinds not listed here (custom resources included) are left alone. */
export const NAMESPACED_KINDS = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet', 'ReplicationController', 'Job', 'CronJob', 'Pod', 'Service', 'ConfigMap', 'Secret', 'Ingress',
  'PersistentVolumeClaim', 'ServiceAccount', 'Role', 'RoleBinding', 'HorizontalPodAutoscaler', 'NetworkPolicy', 'PodDisruptionBudget', 'LimitRange', 'ResourceQuota', 'Endpoints']);

const parsed = new WeakMap();

const indentOf = (line) => line.length - line.trimStart().length;

/** True when a quoted scalar that opens at `from` is closed before the end of `text`. */
function quoteCloses(text, from) {
  const quote = text[from];
  for (let i = from + 1; i < text.length; i++) {
    if (quote === '"' && text[i] === '\\') i++;
    else if (text[i] === quote) {
      if (quote === "'" && text[i + 1] === "'") i++;
      else return true;
    }
  }
  return false;
}

/**
 * Three shapes of valid YAML that the small reader cuts short, after which it reads the rest of the file
 * as extra documents: a quoted scalar that continues on the next line, a plain scalar that starts on the
 * line after its key and runs over several lines, and a tag in front of a nested list or map. The first
 * two are folded onto one line here and the tag is dropped. The lines that are folded away become empty,
 * so every line number stays what it is in the file.
 */
export function foldMultilineScalars(text) {
  const lines = text.split('\n');
  let blockParent = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') continue;
    if (blockParent >= 0) {
      if (indentOf(line) > blockParent) continue;
      blockParent = -1;
    }
    if (/^\s*#/.test(line)) continue;
    const column = /^\s*(?:-\s+)*/.exec(line)[0].length;
    let rest = line.slice(column);
    // `key: !tag` in front of a nested list or map (Compose writes `ports: !override`): the tag is dropped.
    const tagged = /^([^'"#\s][^#'"]*:)\s+![\w!<>:/.-]*\s*(#.*)?$/.exec(rest);
    if (tagged) {
      rest = tagged[1];
      lines[i] = line.slice(0, column) + rest;
    }
    if (/^[|>][+-]?\d?[+-]?\s*(#.*)?$/.test(rest)) {
      blockParent = indentOf(line);
      continue;
    }
    if (/:\s+[|>][+-]?\d?[+-]?\s*(#.*)?$/.test(rest)) {
      blockParent = column;
      continue;
    }
    const opened = /^(?:[^'"#]*?:\s+)?(['"])/.exec(rest);
    if (opened) {
      const from = column + opened[0].length - 1;
      if (quoteCloses(line, from)) continue;
      let joined = line.trimEnd();
      let end = -1;
      for (let j = i + 1; j < lines.length && j <= i + 200; j++) {
        if (lines[j].trim() !== '') joined += ` ${lines[j].trim()}`;
        if (quoteCloses(joined, from)) {
          end = j;
          break;
        }
      }
      if (end === -1) continue;
      lines[i] = joined;
      for (let j = i + 1; j <= end; j++) lines[j] = '';
      continue;
    }
    if (!/^[^'"#\s][^#]*:\s*(#.*)?$/.test(rest) || /:\s+\S/.test(rest.replace(/\s+#.*$/, ''))) continue;
    // `key:` with nothing after it. A plain scalar on the next line runs on while the lines stay indented deeper than the key.
    let first = i + 1;
    while (first < lines.length && lines[first].trim() === '') first++;
    if (first >= lines.length || indentOf(lines[first]) <= column) continue;
    const start = lines[first].trim();
    if (/^(-(\s|$)|[[\]{}'"|>&*!%@`?#,])/.test(start) || /^[^\s#'"][^#'"]*?:(\s|$)/.test(start)) continue;
    let joined = lines[first].trimEnd();
    let last = first;
    for (let j = first + 1; j < lines.length; j++) {
      if (lines[j].trim() === '') continue;
      if (indentOf(lines[j]) <= column || /^\s*#/.test(lines[j])) break;
      joined += ` ${lines[j].trim()}`;
      last = j;
    }
    if (last === first) continue;
    lines[first] = joined;
    for (let j = first + 1; j <= last; j++) lines[j] = '';
    i = last;
  }
  return lines.join('\n');
}

/**
 * The parsed documents of a file, or null when it is not plain YAML. Parsed once per file.
 * When the reader returns more documents than the file has separators, it lost its place: the file
 * then counts as unreadable, so that no rule speaks about a tree that is not the file.
 */
export function yamlDocuments(file) {
  if (!parsed.has(file)) {
    let docs = tryParseYaml(foldMultilineScalars(file.text));
    if (docs && docs.length > file.text.split('\n').filter((line) => /^---(\s|$)/.test(line)).length + 1) docs = null;
    parsed.set(file, docs);
  }
  return parsed.get(file);
}

/**
 * Every Kubernetes resource in a file: one per document, with `kind: List` opened up.
 * @returns {{ node: object, kind: string, name: string, namespace: string|null, line: number }[]}
 */
export function k8sResources(file) {
  const docs = yamlDocuments(file);
  if (!docs) return [];
  const out = [];
  const add = (node) => {
    if (!node || node.kind !== 'map') return;
    const kind = yvalue(node, 'kind');
    if (typeof kind !== 'string' || yget(node, 'apiVersion') === null) return;
    if (kind === 'List' || (/List$/.test(kind) && yget(node, 'items')?.kind === 'seq')) {
      for (const item of yitems(yget(node, 'items'))) add(item);
      return;
    }
    const name = yvalue(node, 'metadata.name');
    const namespace = yvalue(node, 'metadata.namespace');
    out.push({ node, kind, name: name === undefined || name === null ? '' : String(name), namespace: namespace === undefined || namespace === null ? null : String(namespace), line: yentry(node, 'kind')?.line ?? node.line });
  };
  for (const doc of docs) add(doc);
  return out;
}

/**
 * The pod template of a resource, or null when the kind has none.
 * @returns {{ spec: object, labels: Record<string,string> } | null}
 */
export function podTemplate(resource) {
  let holder = null;
  if (resource.kind === 'Pod') holder = resource.node;
  else if (POD_SPEC_PATH[resource.kind]) holder = yget(resource.node, POD_SPEC_PATH[resource.kind]);
  const spec = yget(holder, 'spec');
  if (!spec || spec.kind !== 'map') return null;
  const labels = {};
  for (const entry of yentries(yget(holder, 'metadata.labels'))) if (entry.value.kind === 'scalar') labels[entry.key] = String(entry.value.value);
  return { spec, labels };
}

/**
 * Containers of a pod spec.
 * @returns {{ node: object, name: string, init: boolean, line: number }[]}
 */
export function containersOf(podSpec, { init = false } = {}) {
  const out = [];
  const read = (key, isInit) => {
    for (const node of yitems(yget(podSpec, key))) {
      if (node.kind !== 'map') continue;
      const name = yvalue(node, 'name');
      out.push({ node, name: name === undefined || name === null ? '' : String(name), init: isInit, line: yentry(node, 'name')?.line ?? node.line });
    }
  };
  read('containers', false);
  if (init) read('initContainers', true);
  return out;
}

export function isTrue(node) {
  const value = yvalue(node);
  return value === true || value === 'true';
}

/** Splits an image reference into name, tag and digest. `templated` is set when a variable stands in it. */
export function parseImage(image) {
  if (typeof image !== 'string' || image.trim() === '') return null;
  const text = image.trim();
  if (/\$\{|\$\(|\{\{|<[^>]+>/.test(text)) return { templated: true, name: text, tag: '', digest: '' };
  const at = text.indexOf('@');
  const rest = at === -1 ? text : text.slice(0, at);
  const digest = at === -1 ? '' : text.slice(at + 1);
  const lastSlash = rest.lastIndexOf('/');
  const lastColon = rest.lastIndexOf(':');
  const hasTag = lastColon > lastSlash;
  return { templated: false, name: hasTag ? rest.slice(0, lastColon) : rest, tag: hasTag ? rest.slice(lastColon + 1) : '', digest };
}

/**
 * Kustomize files of a project, with the folder and files each one covers.
 * @returns {{ path: string, dir: string, namespace: string|null, covers: (path: string) => boolean, images: { name: string, pinned: boolean }[] }[]}
 */
export function kustomizations(project) {
  const out = [];
  for (const file of project.files((f) => /(^|\/)(kustomization\.ya?ml|Kustomization)$/.test(f.path))) {
    const doc = (yamlDocuments(file) ?? [])[0];
    if (!doc || doc.kind !== 'map') continue;
    const dir = posix.dirname(file.path) === '.' ? '' : posix.dirname(file.path);
    const targets = [];
    for (const key of ['resources', 'bases', 'patches', 'patchesStrategicMerge', 'components']) {
      for (const item of yitems(yget(doc, key))) {
        const value = item.kind === 'scalar' ? item.value : yvalue(item, 'path');
        if (typeof value !== 'string' || /^[a-z]+:\/\//.test(value)) continue;
        targets.push(posix.normalize(posix.join(dir, value)).replace(/\/$/, ''));
      }
    }
    const namespace = yvalue(doc, 'namespace');
    const images = yitems(yget(doc, 'images')).map((item) => {
      const tag = yvalue(item, 'newTag');
      return { name: String(yvalue(item, 'name') ?? ''), pinned: (tag !== undefined && tag !== null && String(tag) !== 'latest' && String(tag) !== '') || Boolean(yvalue(item, 'digest')) };
    });
    out.push({
      path: file.path, dir,
      namespace: typeof namespace === 'string' && namespace !== '' ? namespace : null,
      images,
      covers: (path) => (posix.dirname(path) === '.' ? '' : posix.dirname(path)) === dir || targets.some((t) => path === t || path.startsWith(`${t}/`) || t === '.' || t === ''),
    });
  }
  return out;
}

/** True when the file sits inside a Helm chart: a namespace and image tags come from the install command there. */
export function insideHelmChart(project, path) {
  const parts = path.split('/');
  for (let i = parts.length - 1; i >= 0; i--) {
    const dir = parts.slice(0, i).join('/');
    if (project.has(dir ? `${dir}/Chart.yaml` : 'Chart.yaml')) return true;
  }
  return false;
}
