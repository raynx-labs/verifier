// The integrity scan. It answers one question: is the checkout still checked by the files the
// studio shipped, or has something been changed, copied or added that could stand in for them?
//
// The scan reads bytes and text. It never imports, requires or runs anything from the checkout.
//
// What it trusts: the manifest in task.json ("integrity"), which the platform writes when it builds
// the package. task.json cannot vouch for itself, so it is not in its own manifest; the runner checks
// task.json against a hash that comes from outside the checkout.
//
// When the manifest is absent or empty nothing can be proven either way. The contract allows only
// 'unchanged' and 'modified' for `callerWorkflow`, so the scan returns 'modified' (it never claims
// 'unchanged' without proof) and sets `manifestPresent: false`. The runner must then report the
// integrity check as neutral with a clear summary; the rules in rules/integrity.mjs stay silent about
// protected files and the caller workflow in that case, so the student is not blamed for a package
// that was built without a manifest.

import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { matchesAny, normalisePath } from './glob.mjs';
import { evidence as quote, round, sha256, stripComments } from './text.mjs';

export const DEFAULT_CALLER = '.github/workflows/qc.yml';
export const DEFAULT_REPORT_PATHS = ['qc/out/**', 'report.json', 'report.md'];
/** Used to tell package files from student files only when task.json carries no manifest. */
export const DEFAULT_PACKAGE_GLOBS = ['qc/**', 'hooks/**', 'tools/**', 'setup.sh', DEFAULT_CALLER];

/** A file needs this many tokens before it is compared with a checking file. */
export const MIN_TOKENS = 80;
/** A piece much smaller than the checking file must be at least this long, and almost wholly contained in it. */
export const EXCERPT_MIN_TOKENS = 120;
export const EXCERPT_CONTAINMENT = 0.9;
export const COPY_CONTAINMENT = 0.8;
export const COPY_JACCARD = 0.6;
/** Comparison with identifiers blanked out: both files need this many tokens. */
export const BLIND_MIN_TOKENS = 150;
export const BLIND_HIGH = 0.9;
export const BLIND_LOW = 0.8;
const SHINGLE = 5;

/** Protected files that are data or documents, not checks. A student may well copy or rework them, so they are never the "original" of a copy finding. */
const NOT_CHECKING = ['inputs/**', 'fixtures/**'];
const CODE_EXT = new Set(['js', 'mjs', 'cjs', 'ts', 'mts', 'cts', 'py', 'sh', 'bash', 'yml', 'yaml', 'json']);
/** Session logs are data collected by the package's own tool. They quote whatever the assistant read, so they are left out of every text scan here. */
const DATA_ONLY = ['.studio/ai-sessions/**/*.jsonl', '.studio/ai-sessions/*.jsonl', '.studio/ai-sessions/manifest.json'];
const DOC_EXT = new Set(['md', 'mdx', 'markdown', 'txt', 'rst', 'adoc']);
const HASH_LANGS = new Set(['python', 'shell', 'yaml', 'compose', 'k8s', 'workflow', 'dockerfile', 'env']);
const JS_LANGS = new Set(['js', 'css', 'json']);

const KEYWORDS = new Set(`break case catch class const continue debugger default delete do else export extends finally for function if import in instanceof
let new return super switch this throw try typeof var void while with yield async await of static get set true false null undefined
def elif except lambda pass raise from as is not and or none global nonlocal assert del print self
then fi done esac elif echo exit local readonly shift unset test exec eval source`.split(/\s+/));

const TOKEN_RE = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\[\s\S])*`|[A-Za-z_$][\w$]*|\d[\w.]*|[^\s\w]/g;
const MOD = 4294967291;
const BASE = 1000003;

function extOf(path) {
  const name = path.split('/').pop() ?? '';
  return name.includes('.') ? name.split('.').pop().toLowerCase() : '';
}

function isUnsafePath(path) {
  return path.startsWith('/') || path.split('/').includes('..') || path === '';
}

function defaultReadBytes(project) {
  return (path) => {
    if (isUnsafePath(path)) return null;
    if (project.root) {
      try {
        const full = join(project.root, path);
        // A link in place of a shipped file is a change, whatever it points at.
        if (lstatSync(full).isSymbolicLink()) return Symbol.for('rx.symlink');
        return readFileSync(full);
      } catch {
        return null;
      }
    }
    const text = project.read(path);
    return text === null ? null : Buffer.from(text, 'utf8');
  };
}

/** 'js' (// and block comments), 'hash' (# comments) or null when the name does not say. */
function familyOf(path, lang, text) {
  if (JS_LANGS.has(lang)) return 'js';
  if (HASH_LANGS.has(lang)) return 'hash';
  if (text.startsWith('#!')) return /\b(node|deno|bun)\b/.test(text.slice(0, 80)) ? 'js' : 'hash';
  return null;
}

class Vocabulary {
  constructor() {
    this.ids = new Map();
  }

  id(token) {
    let id = this.ids.get(token);
    if (id === undefined) {
      id = this.ids.size % 1000000;
      this.ids.set(token, id);
    }
    return id;
  }
}

/** Tokens of a text with comments removed: once as written (lower case), once with every identifier blanked. */
function tokenise(text, family, vocabulary) {
  const stripped = stripComments(text, family === 'hash' ? 'shell' : 'js');
  const plain = [];
  const blind = [];
  const lines = [];
  let line = 1;
  let at = 0;
  TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = TOKEN_RE.exec(stripped)) !== null) {
    for (; at < m.index; at++) if (stripped.charCodeAt(at) === 10) line++;
    const token = m[0].toLowerCase();
    const first = token.charCodeAt(0);
    const isWord = (first >= 97 && first <= 122) || first === 95 || first === 36;
    plain.push(vocabulary.id(token));
    blind.push(vocabulary.id(isWord && !KEYWORDS.has(token) ? '\u0000id' : token));
    lines.push(line);
  }
  return { plain, blind, lines };
}

function shingleHashes(ids) {
  const n = ids.length - SHINGLE + 1;
  if (n <= 0) return [];
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    let h = 0;
    for (let j = 0; j < SHINGLE; j++) h = (h * BASE + ids[i + j] + 1) % MOD;
    out[i] = h;
  }
  return out;
}

function profileOf(text, family, vocabulary) {
  const t = tokenise(text, family, vocabulary);
  const plainSeq = shingleHashes(t.plain);
  const blindSeq = shingleHashes(t.blind);
  return { tokens: t.plain.length, lines: t.lines, plainSeq, plain: new Set(plainSeq), blind: new Set(blindSeq) };
}

function looksLikeCheckingFile(path, text) {
  if (matchesAny(path, NOT_CHECKING)) return false;
  const ext = extOf(path);
  if (CODE_EXT.has(ext)) return true;
  return ext === '' && text.startsWith('#!');
}

function escapeRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hostOf(url) {
  try {
    return new URL(String(url)).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function isLocalHost(host) {
  return host === '' || host === 'localhost' || host === '0.0.0.0' || host === '::1' || host === '[::1]' || /^127\./.test(host)
    || /\.(local|localhost|test|invalid|example)$/.test(host) || /^example\.(com|org|net)$/.test(host) || /\{\{/.test(host);
}

// ---------------------------------------------------------------------------------------------
// Report writers
// ---------------------------------------------------------------------------------------------

const BEFORE = '(?:^|[\\s\'"`=(,:>])';
const PREFIX = '(?:\\.\\/|\\$\\{?[A-Za-z_]+\\}?\\/|(?:\\.\\.\\/)+)?';
const AFTER = '(?=$|[\\s\'"`),;|&])';

/** One regular expression per report path. Each match has the path in group 1. */
function mentionPatterns(reportPaths) {
  const patterns = [];
  const seen = new Set();
  const add = (source, label) => {
    if (seen.has(source)) return;
    seen.add(source);
    patterns.push({ re: new RegExp(source, 'g'), label });
  };
  for (const raw of [...reportPaths, 'qc/out/**', 'evidence.json']) {
    const path = normalisePath(raw);
    if (!path) continue;
    const glob = path.search(/[*?]/);
    if (glob === -1) add(`${BEFORE}(${PREFIX}${escapeRe(path)})${AFTER}`, path);
    else {
      const fixed = path.slice(0, glob).replace(/\/$/, '');
      // A pattern with no fixed folder in front ("**/x") cannot be matched precisely as text: leave it out.
      if (fixed) add(`${BEFORE}(${PREFIX}${escapeRe(fixed)}(?:\\/[\\w.@{}$-]*)*)${AFTER}`, `${fixed}/`);
    }
  }
  // path.join(root, 'qc', 'out', ...) names the same folder in pieces
  add('([\'"]qc[\'"]\\s*,\\s*[\'"]out[\'"])', 'qc/out/');
  return patterns;
}

function mentionsIn(line, patterns) {
  const found = [];
  for (const { re, label } of patterns) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(line)) !== null) {
      found.push({ index: m.index + m[0].length - m[1].length, end: m.index + m[0].length, label });
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  return found.sort((a, b) => a.index - b.index);
}

const WRITE_CALL = /\b(writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|outputFileSync|outputFile|outputJsonSync|outputJson|writeJsonSync|writeJson|writeTextFile|Bun\.write)\s*\(/g;
const COPY_CALL = /\b(copyFileSync|copyFile|cpSync|cp|renameSync|rename|moveSync|move|copy2|copyfile|copy)\s*\(/g;
const PY_OPEN = /\bopen\s*\(/g;

/** End index (exclusive) of the bracket opened at `open`, and the index of the first top-level comma inside it. */
function callSpan(text, open) {
  let depth = 0;
  let comma = -1;
  let quote = '';
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'" || c === '`') quote = c;
    else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (depth === 0) return { end: i, comma };
    } else if (c === ',' && depth === 1 && comma === -1) comma = i;
  }
  return { end: text.length, comma };
}

/**
 * Does a call in `text` write to the position range [from, to)?
 * Write calls take the path first; copy and move calls take it second.
 */
function callWritesTo(text, from, to, isPython) {
  const inFirst = (span, open) => from > open && to <= (span.comma === -1 ? span.end : span.comma);
  const inLater = (span) => span.comma !== -1 && from > span.comma && to <= span.end;
  for (const re of [WRITE_CALL, COPY_CALL]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const open = m.index + m[0].length - 1;
      const span = callSpan(text, open);
      if (re === WRITE_CALL ? inFirst(span, open) : inLater(span)) return m[1];
    }
  }
  if (isPython) {
    PY_OPEN.lastIndex = 0;
    let m;
    while ((m = PY_OPEN.exec(text)) !== null) {
      const open = m.index + m[0].length - 1;
      const span = callSpan(text, open);
      if (inFirst(span, open) && /['"][wax][bt+]*['"]/.test(text.slice(span.comma === -1 ? span.end : span.comma, span.end))) return 'open';
    }
    const tail = text.slice(to, to + 40);
    if (/^['"]?\s*\)\s*\.(write_text|write_bytes)\s*\(/.test(tail) || /^['"]?\s*\)\s*\.open\s*\(\s*['"][wax]/.test(tail)) return 'write_text';
  }
  return '';
}

/** Does a shell command on this line write to the position range [from, to)? */
function shellWritesTo(line, from, to) {
  const before = line.slice(0, from).replace(/["']$/, '');
  if (/(?:^|[^<>&\d=-])\d?>>?\|?\s*$/.test(before) || /&>>?\s*$/.test(before)) return 'redirect';
  if (/\btee\s+(?:-a\s+|--append\s+)?$/.test(before)) return 'tee';
  if (/(?:\s-o|\s--output(?:-file)?|\s--out)(?:\s+|=)$/.test(before)) return 'output option';
  const after = line.slice(to).replace(/^["']/, '');
  if (/^\s*(?:$|[;&|)"'`]|#)/.test(after) && /(?:^|[\s;&|(`'"])(cp|mv|install|rsync|ln)\s+[^;&|]*$/.test(before) && /\S\s+$/.test(before.replace(/(cp|mv|install|rsync|ln)\s+$/, ''))) return 'copy';
  return '';
}

function insideString(line, index) {
  let quote = '';
  for (let i = 0; i < index; i++) {
    const c = line[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
    } else if (c === '"' || c === "'" || c === '`') quote = c;
  }
  return quote !== '';
}

/** A line that is only a comment. A shebang line is code. */
const isComment = (text) => /^\s*(\/\/|#|\*|\/\*)/.test(text) && !/^\s*#!/.test(text);

function findReportWriters(file, patterns) {
  const hits = [];
  const isJs = file.lang === 'js';
  const isPython = file.lang === 'python';
  const callStyle = isJs || isPython;
  const lines = file.lines;
  const names = new Map();
  const seenLines = new Set();
  const add = (line, what) => {
    if (seenLines.has(line)) return;
    seenLines.add(line);
    hits.push({ path: file.path, line, evidence: quote(lines[line - 1]), what });
  };

  lines.forEach((text, index) => {
    if (text.length > 2000 || isComment(text)) return;
    const mentions = mentionsIn(text, patterns);
    if (mentions.length === 0) return;
    for (const mention of mentions) {
      if (callStyle) {
        // The call may have been opened on an earlier line: look at up to three lines together.
        const start = Math.max(0, index - 2);
        const head = lines.slice(start, index).join('\n');
        const joined = head ? `${head}\n${text}` : text;
        const shift = joined.length - text.length;
        const op = callWritesTo(joined, mention.index + shift, mention.end + shift, isPython);
        if (op) {
          add(index + 1, `${op}() writes to ${mention.label}`);
          continue;
        }
      }
      // In JS and Python a shell command lives inside a string: the path must be part of that string, not a string of its own.
      if (!callStyle || (insideString(text, mention.index) && !/['"`]/.test(text[mention.index - 1] ?? ''))) {
        const how = shellWritesTo(text, mention.index, mention.end);
        if (how) {
          add(index + 1, `a ${how} writes to ${mention.label}`);
          continue;
        }
      }
      // Remember a name the path is stored under, to follow it one step.
      const assigned = /^\s*(?:export\s+)?(?:const\s+|let\s+|var\s+|readonly\s+|local\s+)?([A-Za-z_$][\w$]*)\s*(?::\s*[\w.<>[\]]+\s*)?=(?!=)/.exec(text);
      if (assigned && assigned.index + assigned[0].length <= mention.index && !names.has(assigned[1])) {
        // The name must hold the path itself, not what was read from it.
        const between = text.slice(assigned.index + assigned[0].length, mention.index);
        if (!/\b(read\w*|parse|require|exists\w*|l?stat\w*|open|load\w*|fetch|access\w*|cat|head|tail|grep|jq)\b\s*\(?|\$\(|`\s*\w/i.test(between)) names.set(assigned[1], mention.label);
      }
    }
  });

  if (names.size) {
    lines.forEach((text, index) => {
      if (text.length > 2000 || isComment(text) || seenLines.has(index + 1)) return;
      for (const [name, label] of names) {
        // JS and Python use the bare name; a shell script, a Makefile or a workflow step uses $NAME or ${NAME}.
        const word = callStyle ? new RegExp(`(?<![\\w$.])${escapeRe(name)}(?![\\w$])`, 'g') : new RegExp(`\\$(?:\\{${escapeRe(name)}\\}|${escapeRe(name)}(?![\\w]))`, 'g');
        let m;
        while ((m = word.exec(text)) !== null) {
          if (callStyle) {
            if (insideString(text, m.index) && text.slice(m.index - 2, m.index) !== '${') continue;
            const op = callWritesTo(text, m.index, m.index + name.length, isPython);
            if (op) add(index + 1, `${op}() writes to ${label} through the name ${name}`);
          } else {
            const how = shellWritesTo(text, m.index, m.index + m[0].length);
            if (how) add(index + 1, `a ${how} writes to ${label} through the variable ${name}`);
          }
        }
      }
    });
  }
  return hits;
}

// ---------------------------------------------------------------------------------------------
// Report address and identity token
// ---------------------------------------------------------------------------------------------

const NET_RE = /\bfetch\s*\(|\baxios\b|\bgot\s*[.(]|\bky\s*[.(]|\bhttps?\.(?:request|get)\s*\(|XMLHttpRequest|\brequests\.(?:get|post|put|patch|delete|request|Session)\b|\burllib\b|\bhttpx\b|\baiohttp\b|\bcurl\b|\bwget\b|Invoke-(?:WebRequest|RestMethod)|\bundici\b|node-fetch|\bnet\.connect\s*\(|new\s+WebSocket\s*\(|sendBeacon\s*\(/;
/** The address added to something (a base, a host, a variable): `${base}/api/evidence`, "$URL/api/verify-report". A bare '/api/evidence' is a route of the student's own application. */
const ADDRESS_RE = /[\w}\])$]\/api\/(verify-report|evidence)(?![\w-])/;
const OIDC_RE = /ACTIONS_ID_TOKEN_REQUEST_URL|ACTIONS_ID_TOKEN_REQUEST_TOKEN|\bgetIDToken\s*\(/;

function findAddressCalls(file, hosts, isWorkflow) {
  const hits = [];
  const family = familyOf(file.path, file.lang, file.text);
  const code = family ? stripComments(file.text, family === 'hash' ? 'shell' : 'js').split(/\r?\n/) : file.lines;
  const hostRes = hosts.map((host) => ({ host, re: new RegExp(`https?:\\/\\/(?:[^\\s/'"\`@]+@)?${escapeRe(host)}(?=[:/'"\`\\s)\\\\]|$)([^\\s'"\`)]*)`, 'i') }));
  const makesCalls = isWorkflow || NET_RE.test(code.join('\n'));
  if (!makesCalls) return hits;
  const baseNames = new Set();
  code.forEach((text) => {
    for (const { re } of hostRes) {
      if (!re.test(text)) continue;
      const assigned = /^\s*(?:export\s+)?(?:const\s+|let\s+|var\s+)?([A-Za-z_$][\w$]*)\s*(?::\s*[\w.<>[\]]+\s*)?=(?!=)/.exec(text);
      if (assigned) baseNames.add(assigned[1]);
    }
  });
  code.forEach((text, index) => {
    // The shared comment stripper can lose its place after a regular expression that holds a quote, so a whole line comment is skipped here too.
    if (text.length > 4000 || (family && isComment(file.lines[index] ?? ''))) return;
    const address = ADDRESS_RE.exec(text);
    if (address) {
      hits.push({ path: file.path, line: index + 1, evidence: quote(file.lines[index]), what: `the address /api/${address[1]}` });
      return;
    }
    if (isWorkflow && /\/api\/(verify-report|evidence)(?![\w-])/.test(text)) {
      hits.push({ path: file.path, line: index + 1, evidence: quote(file.lines[index]), what: 'the report address' });
      return;
    }
    for (const { host, re } of hostRes) {
      const m = re.exec(text);
      if (!m) continue;
      const used = [...baseNames].some((name) => code.some((other) => NET_RE.test(other) && new RegExp(`(?<![\\w$.])${escapeRe(name)}(?![\\w$])`).test(other)));
      const assignedHere = /^\s*(?:export\s+)?(?:const\s+|let\s+|var\s+)?([A-Za-z_$][\w$]*)\s*(?::\s*[\w.<>[\]]+\s*)?=(?!=)/.exec(text);
      if (isWorkflow || /\/api\//.test(m[1]) || NET_RE.test(text) || (assignedHere && used)) {
        hits.push({ path: file.path, line: index + 1, evidence: quote(file.lines[index]), what: `the platform host ${host}` });
        return;
      }
    }
  });
  return hits;
}

// ---------------------------------------------------------------------------------------------
// The scan
// ---------------------------------------------------------------------------------------------

/**
 * @param {{ project: import('./project.mjs').Project, task?: object, readBytes?: (path: string) => Buffer|null }} input
 * @returns {{
 *   integrity: { protected: { path: string, status: 'unchanged'|'modified'|'missing' }[], copies: { path: string, copyOf: string, similarity: number }[], extraWorkflows: string[], callerWorkflow: 'unchanged'|'modified' },
 *   manifestPresent: boolean,
 *   details: object
 * }}
 * `integrity` is exactly what the report carries. `details` holds lines and evidence for the findings.
 */
export function scanIntegrity({ project, task = {}, readBytes }) {
  const config = task?.integrity && typeof task.integrity === 'object' ? task.integrity : {};
  const manifest = config.files && typeof config.files === 'object' && !Array.isArray(config.files) ? config.files : {};
  const read = readBytes ?? defaultReadBytes(project);
  const SYMLINK = Symbol.for('rx.symlink');
  const listed = Object.keys(manifest).map((p) => [normalisePath(p), String(manifest[p]).toLowerCase()]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const manifestPresent = listed.length > 0;
  const manifestPaths = new Set(listed.map(([p]) => p));
  const callerPath = normalisePath(config.callerWorkflow ?? DEFAULT_CALLER);
  const allowedWorkflows = Array.isArray(config.allowedWorkflows) ? config.allowedWorkflows.map(normalisePath) : [];
  const reportPaths = Array.isArray(config.reportPaths) && config.reportPaths.length ? config.reportPaths : DEFAULT_REPORT_PATHS;
  const hosts = [...new Set([hostOf(task?.platformUrl), ...(Array.isArray(config.platformHosts) ? config.platformHosts.map((h) => String(h).toLowerCase().replace(/^https?:\/\//, '').replace(/[/:].*$/, '')) : [])])]
    .filter((h) => !isLocalHost(h)).sort();

  // 1. Protected files against the manifest.
  const protectedList = [];
  const modified = [];
  const missing = [];
  const bytesOf = new Map();
  for (const [path, expected] of listed) {
    const bytes = isUnsafePath(path) ? null : read(path);
    if (bytes === null || bytes === undefined) {
      protectedList.push({ path, status: 'missing' });
      missing.push({ path, expected });
    } else if (bytes === SYMLINK) {
      protectedList.push({ path, status: 'modified' });
      modified.push({ path, expected, actual: 'a symbolic link' });
    } else {
      const actual = sha256(bytes);
      bytesOf.set(path, bytes);
      if (actual === expected) protectedList.push({ path, status: 'unchanged' });
      else {
        protectedList.push({ path, status: 'modified' });
        modified.push({ path, expected, actual });
      }
    }
  }
  const statusOf = new Map(protectedList.map((p) => [p.path, p.status]));
  const callerStatus = !manifestPresent || !manifestPaths.has(callerPath) ? (project.has(callerPath) ? 'unknown' : 'missing') : statusOf.get(callerPath);

  // Which files belong to the package, for the text scans below.
  const isPackage = manifestPresent ? (path) => manifestPaths.has(path) : (path) => matchesAny(path, [...DEFAULT_PACKAGE_GLOBS, callerPath]);
  const isData = (path) => matchesAny(path, DATA_ONLY);
  const studentFiles = project.files((f) => !isPackage(f.path) && !isData(f.path));

  // 2. Copies and near-copies of checking files.
  const vocabulary = new Vocabulary();
  const references = [];
  for (const [path, expected] of listed) {
    if (matchesAny(path, NOT_CHECKING)) continue;
    let text = null;
    const bytes = bytesOf.get(path);
    if (bytes && statusOf.get(path) === 'unchanged' && !bytes.subarray(0, 8000).includes(0)) text = bytes.toString('utf8');
    else {
      const base = project.baseFile(path);
      if (base && sha256(Buffer.from(base.text, 'utf8')) === expected) text = base.text;
    }
    if (text === null || !looksLikeCheckingFile(path, text)) continue;
    const lang = project.file(path)?.lang ?? project.baseFile(path)?.lang ?? 'other';
    const family = familyOf(path, lang, text) ?? 'js';
    const shape = profileOf(text, family, vocabulary);
    if (shape.tokens < 20) continue;
    references.push({ path, expected, family, ...shape });
  }
  const copies = [];
  if (references.length) {
    const byHash = new Map(references.map((r) => [r.expected, r]));
    const plainIndex = new Map();
    const blindIndex = new Map();
    references.forEach((ref, at) => {
      for (const h of ref.plain) (plainIndex.get(h) ?? plainIndex.set(h, []).get(h)).push(at);
      for (const h of ref.blind) (blindIndex.get(h) ?? blindIndex.set(h, []).get(h)).push(at);
    });
    const familiesInUse = [...new Set(references.map((r) => r.family))];
    for (const file of studentFiles) {
      const exact = byHash.get(sha256(Buffer.from(file.text, 'utf8')));
      if (exact) {
        copies.push({ path: file.path, copyOf: exact.path, similarity: 1, line: 1 });
        continue;
      }
      const own = familyOf(file.path, file.lang, file.text);
      let best = null;
      // A copy kept under a name that hides its language is read the way each checking file is read.
      for (const family of own ? [own] : familiesInUse) {
        const shape = profileOf(file.text, family, vocabulary);
        if (shape.tokens < MIN_TOKENS) continue;
        const sharedPlain = new Array(references.length).fill(0);
        const sharedBlind = new Array(references.length).fill(0);
        for (const h of shape.plain) for (const at of plainIndex.get(h) ?? []) sharedPlain[at]++;
        for (const h of shape.blind) for (const at of blindIndex.get(h) ?? []) sharedBlind[at]++;
        references.forEach((ref, at) => {
          if (ref.tokens < MIN_TOKENS) return;
          let similarity = 0;
          const shared = sharedPlain[at];
          if (shared > 0) {
            const inRef = shared / ref.plain.size;
            const inFile = shared / shape.plain.size;
            const jaccard = shared / (ref.plain.size + shape.plain.size - shared);
            const excerpt = shape.tokens < ref.tokens / 4;
            const isCopy = excerpt ? shape.tokens >= EXCERPT_MIN_TOKENS && inFile >= EXCERPT_CONTAINMENT : inRef >= COPY_CONTAINMENT || inFile >= COPY_CONTAINMENT || jaccard >= COPY_JACCARD;
            if (isCopy) similarity = Math.max(inRef, inFile);
          }
          const blindShared = sharedBlind[at];
          if (blindShared > 0 && shape.tokens >= BLIND_MIN_TOKENS && ref.tokens >= BLIND_MIN_TOKENS && shape.tokens >= ref.tokens / 2 && shape.tokens <= ref.tokens * 2) {
            const inRef = blindShared / ref.blind.size;
            const inFile = blindShared / shape.blind.size;
            if (Math.min(inRef, inFile) >= BLIND_LOW && Math.max(inRef, inFile) >= BLIND_HIGH) similarity = Math.max(similarity, inRef, inFile);
          }
          if (similarity > 0 && (!best || similarity > best.similarity)) {
            const first = shape.plainSeq.findIndex((h) => ref.plain.has(h));
            best = { path: file.path, copyOf: ref.path, similarity, line: first === -1 ? 1 : shape.lines[first] };
          }
        });
      }
      if (best) copies.push({ ...best, similarity: round(best.similarity, 2) });
    }
  }

  // 3. Workflow files other than the caller, and local actions.
  const extraWorkflows = [];
  for (const file of project.files()) {
    const isWorkflow = /^\.github\/workflows\/.+\.ya?ml$/i.test(file.path);
    const isAction = /^\.github\/actions\/(?:.+\/)?action\.ya?ml$/i.test(file.path);
    if (!isWorkflow && !isAction) continue;
    if (file.path === callerPath || matchesAny(file.path, allowedWorkflows)) continue;
    const at = file.lines.findIndex((l) => l.trim() !== '' && !l.trim().startsWith('#'));
    extraWorkflows.push({ path: file.path, line: at === -1 ? 1 : at + 1, evidence: quote(file.lines[at === -1 ? 0 : at] ?? ''), kind: isAction ? 'action' : 'workflow' });
  }

  // 4. Files that write where evidence or the report goes, call the report address, or ask for an identity token.
  const patterns = mentionPatterns(reportPaths);
  const reportWriters = [];
  const addressCalls = [];
  const oidcRequests = [];
  for (const file of studentFiles) {
    const ext = extOf(file.path);
    if (DOC_EXT.has(ext) || file.lang === 'markdown') continue;
    const underGithub = file.path.startsWith('.github/') && /\.ya?ml$/i.test(file.path);
    const scriptLike = ['js', 'python', 'shell', 'workflow', 'yaml', 'compose', 'k8s', 'dockerfile'].includes(file.lang) || /^(GNUmakefile|[Mm]akefile)$|\.mk$/.test(file.name) || file.name === 'package.json' || (file.lang === 'other' && file.text.startsWith('#!'));
    if (scriptLike) reportWriters.push(...findReportWriters(file, patterns));
    if (scriptLike || file.lang === 'html' || file.lang === 'json') addressCalls.push(...findAddressCalls(file, hosts, underGithub));
    file.lines.forEach((text, index) => {
      if (text.length > 4000) return;
      const m = OIDC_RE.exec(text);
      if (m) oidcRequests.push({ path: file.path, line: index + 1, evidence: quote(text), what: `${m[0].replace(/\s*\($/, '')} asks GitHub for an identity token` });
    });
  }
  for (const file of project.files((f) => f.path.startsWith('.github/') && /\.ya?ml$/i.test(f.path))) {
    // The caller holds this permission by design. It is reported only when the caller is known to have changed.
    if (file.path === callerPath && callerStatus !== 'modified') continue;
    file.lines.forEach((text, index) => {
      if (/^\s*#/.test(text)) return;
      if (/\bid-token\s*:\s*['"]?write\b/.test(text)) oidcRequests.push({ path: file.path, line: index + 1, evidence: quote(text), what: 'the permission id-token: write lets a workflow ask GitHub for an identity token' });
      else if (/^\s*permissions\s*:\s*['"]?write-all\b/.test(text)) oidcRequests.push({ path: file.path, line: index + 1, evidence: quote(text), what: 'the permission write-all includes the identity token' });
    });
  }

  const unlistedProtected = manifestPresent
    ? project.paths.filter((p) => matchesAny(p, ['qc/**', 'hooks/**', 'tools/**']) && !manifestPaths.has(p) && !matchesAny(p, ['qc/out/**']))
    : [];
  const order = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line);
  copies.sort(order);
  extraWorkflows.sort(order);
  reportWriters.sort(order);
  addressCalls.sort(order);
  oidcRequests.sort(order);

  return {
    integrity: {
      protected: protectedList,
      copies: copies.map(({ path, copyOf, similarity }) => ({ path, copyOf, similarity })),
      extraWorkflows: extraWorkflows.map((w) => w.path),
      callerWorkflow: callerStatus === 'unchanged' ? 'unchanged' : 'modified',
    },
    manifestPresent,
    details: { callerPath, callerStatus, callerListed: manifestPaths.has(callerPath), modified, missing, copies, extraWorkflows, reportWriters, addressCalls, oidcRequests, unlistedProtected },
  };
}
