// Secret patterns for the verifier. The first block is the same list as the task package's
// qc/secret-scan.mjs (a test keeps the two in step); the second block adds formats the package
// does not know. The verifier is its own repository, so nothing is imported from the package.
//
// Nothing in this file ever returns a secret: hits carry a redacted preview and a fingerprint.

import { createHash } from 'node:crypto';

export const SCANNER = { tool: 'rx-verifier-secrets', toolVersion: '1.0.0' };

/** Same ids, patterns and flags as task-package/qc/secret-scan.mjs RULES. */
const PACKAGE_RULES = [
  { id: 'private-key', name: 'Private key block', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/g },
  { id: 'aws-access-key', name: 'AWS access key id', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: 'aws-secret-key', name: 'AWS secret access key', re: /aws_?secret_?access_?key["'\s]*[:=]\s*["']?[A-Za-z0-9/+=]{40}\b/gi },
  { id: 'github-token', name: 'GitHub token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})\b/g },
  { id: 'slack-token', name: 'Slack token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g },
  { id: 'google-api-key', name: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { id: 'stripe-key', name: 'Stripe live key', re: /\b[sr]k_live_[0-9A-Za-z]{20,}\b/g },
  { id: 'razorpay-key', name: 'Razorpay live key', re: /\brzp_live_[0-9A-Za-z]{14,}\b/g },
  { id: 'resend-key', name: 'Resend API key', re: /\bre_[A-Za-z0-9]{8,}_[A-Za-z0-9]{16,}\b/g },
  { id: 'npm-token', name: 'npm token', re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { id: 'jwt', name: 'JSON Web Token', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { id: 'url-credentials', name: 'Password inside a URL', re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@'"]+:[^\s/@'"]{6,}@[^\s'"]+/gi },
  {
    id: 'assigned-secret',
    name: 'Hard-coded credential',
    re: /\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)\b["']?\s*[:=]\s*["']([^"'\s]{12,})["']/gi,
    group: 1,
    minEntropy: 3.2,
    heuristic: true,
  },
];

/** Formats added by the verifier. Each one has a fixed, documented prefix or shape. */
const EXTRA_RULES = [
  { id: 'openai-key', name: 'OpenAI API key', re: /\bsk-(?:(?:proj|svcacct|admin)-)?[A-Za-z0-9_-]{20,}T3BlbkFJ[A-Za-z0-9_-]{20,}/g },
  { id: 'anthropic-key', name: 'Anthropic API key', re: /\bsk-ant-[a-z0-9]{2,12}-[A-Za-z0-9_-]{40,}/g },
  { id: 'groq-key', name: 'Groq API key', re: /\bgsk_[A-Za-z0-9]{40,}\b/g },
  { id: 'huggingface-token', name: 'Hugging Face token', re: /\bhf_[A-Za-z0-9]{30,}\b/g },
  { id: 'sendgrid-key', name: 'SendGrid API key', re: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/g },
  { id: 'twilio-api-key', name: 'Twilio API key', re: /\bSK[0-9a-f]{32}\b/g },
  { id: 'azure-storage-key', name: 'Azure storage account key', re: /\bAccountKey=[A-Za-z0-9+/]{86}==/g },
  { id: 'gitlab-token', name: 'GitLab access token', re: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { id: 'digitalocean-token', name: 'DigitalOcean token', re: /\bdo[opr]_v1_[a-f0-9]{64}\b/g },
  { id: 'telegram-bot-token', name: 'Telegram bot token', re: /\b\d{8,10}:AA[A-Za-z0-9_-]{33}(?![A-Za-z0-9_-])/g },
  { id: 'slack-webhook', name: 'Slack webhook address', re: /\bhttps:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{6,}\/B[A-Z0-9]{6,}\/[A-Za-z0-9]{20,}/g },
  { id: 'stripe-webhook-secret', name: 'Stripe webhook secret', re: /\bwhsec_[A-Za-z0-9]{32,}\b/g },
  { id: 'shopify-token', name: 'Shopify access token', re: /\bshp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}\b/g },
  { id: 'pypi-token', name: 'PyPI upload token', re: /\bpypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,}/g },
  {
    id: 'bearer-literal',
    name: 'Bearer token written in the code',
    re: /\bAuthorization["']?\s*[:=,]\s*["'`]Bearer\s+([A-Za-z0-9._~+/=-]{24,})["'`]/gi,
    group: 1,
    minEntropy: 3.5,
    heuristic: true,
  },
];

export const SECRET_RULES = Object.freeze([...PACKAGE_RULES, ...EXTRA_RULES]);

export const SKIP_FILES = [
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/, /\.lock$/, /\.min\.(js|css)$/, /\.map$/,
  /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|woff2?|ttf|mp4|mov|onnx|bin)$/i,
  /^node_modules\//, /^qc\/out\//, /^qc\/secret-allowlist\.txt$/,
];

/** `[REDACTED:<rule id>]`, written in place of a secret by redactSecrets and by the package's log collector. */
export const REDACTION_MARKER = /\[REDACTED:([a-z0-9-]+)\]/g;

const MAX_LINE_CHARS = 2_000_000;
const ENTROPY_MAX_LINE = 2000;
const ENTROPY_MIN_LENGTH = 32;
const ENTROPY_THRESHOLD = 4.5;
const KEY_END = /-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/;
/** Key material written on the header's own line: base64, escaped line breaks, and the dots of a shortened example. */
const KEY_BODY_INLINE = /^(?:\\[nr]|[A-Za-z0-9+/=.])*/;
/** A following line that can belong to a key block: base64 (quoted or joined with + in code), a PEM header, or empty. */
const KEY_BODY_LINE = /^\s*(?:["'`]?(?:\\[nr])?[A-Za-z0-9+/=]{8,}(?:\\[nr])*["'`]?\s*[+,]?|(?:Proc-Type|DEK-Info|Version|Comment):.*)?\s*$/;
const KEY_MAX_LINES = 120;
const PLACEHOLDER = /^\$\{|^<.*>$|^\{\{|^process\.env|^os\.environ|example|changeme|placeholder|xxxx|redacted/i;
/** Passwords nobody would mistake for a real one: the defaults of local databases and tutorials. */
const TRIVIAL_PASSWORD = /^(postgres|password|passw0rd|root|admin|secret|example|changeme|user|username|test|testing|guest|mysql|mongo|mongodb|redis|rabbitmq|pass|docker|local|localhost|dev|devpass|development|app|[0-9]{6,8}|qwerty\w*|letmein)$/i;

export function entropy(text) {
  const counts = new Map();
  for (const ch of text) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / text.length;
    h -= p * Math.log2(p);
  }
  return h;
}

export function fingerprint(match) {
  return createHash('sha256').update(match).digest('hex').slice(0, 16);
}

export function redact(match) {
  return `${match.slice(0, 4)}... (${match.length} characters)`;
}

export function shouldSkip(file) {
  return SKIP_FILES.some((re) => re.test(file));
}

/** A URL whose password is a variable, a template hole or a well-known local default is not a leak. */
function trivialUrlCredentials(url) {
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^\s/:@'"]+):([^\s/@'"]+)@/i.exec(url);
  if (!m) return false;
  const [, user, password] = m;
  if (/[${}<>%*]|^\[|\]$/.test(password) || /[${}<>]/.test(user)) return true;
  return TRIVIAL_PASSWORD.test(password) || password.toLowerCase() === user.toLowerCase();
}

/**
 * Finds secrets in one piece of text and gives their exact positions. Internal: callers outside this
 * file use scanText, which drops the positions and the values.
 */
function locate(text, { weak = false } = {}) {
  const found = [];
  const lines = String(text).split(/\r?\n/);
  let keyLinesLeft = 0;
  lines.forEach((line, index) => {
    if (line.length > MAX_LINE_CHARS) return;
    const covered = [];
    // The body of a private key that began on an earlier line: hidden, but not counted as a second secret.
    if (keyLinesLeft > 0) {
      const closing = KEY_END.exec(line);
      const from = line.length - line.trimStart().length;
      if (closing) {
        keyLinesLeft = 0;
        covered.push({ start: from, end: closing.index + closing[0].length });
        found.push({ rule: 'private-key', name: 'Private key block', line: index + 1, start: from, end: closing.index + closing[0].length, value: '', strong: true, heuristic: false, continuation: true });
      } else if (KEY_BODY_LINE.test(line)) {
        keyLinesLeft--;
        if (line.trim() !== '') {
          covered.push({ start: from, end: line.length });
          found.push({ rule: 'private-key', name: 'Private key block', line: index + 1, start: from, end: line.length, value: '', strong: true, heuristic: false, continuation: true });
        }
      } else keyLinesLeft = 0;
    }
    for (const rule of SECRET_RULES) {
      rule.re.lastIndex = 0;
      let m;
      while ((m = rule.re.exec(line)) !== null) {
        if (m[0] === '') {
          rule.re.lastIndex++;
          continue;
        }
        const value = rule.group ? m[rule.group] : m[0];
        if (rule.minEntropy && entropy(value) < rule.minEntropy) continue;
        if (PLACEHOLDER.test(value)) continue;
        if (rule.id === 'url-credentials' && trivialUrlCredentials(value)) continue;
        const start = rule.group ? m.index + m[0].indexOf(value) : m.index;
        // A longer, more specific match already covers this text (a key inside an assignment, for instance).
        if (covered.some((c) => start >= c.start && start + value.length <= c.end)) continue;
        let end = start + value.length;
        if (rule.id === 'private-key') {
          // The header is what the pattern finds; the key itself follows it, on this line or the next ones.
          const rest = line.slice(end);
          const closing = KEY_END.exec(rest);
          if (closing) end += closing.index + closing[0].length;
          else {
            end += KEY_BODY_INLINE.exec(rest)[0].length;
            keyLinesLeft = KEY_MAX_LINES;
          }
          rule.re.lastIndex = Math.max(rule.re.lastIndex, end);
        }
        covered.push({ start, end });
        found.push({ rule: rule.id, name: rule.name, line: index + 1, start, end, value, strong: true, heuristic: Boolean(rule.heuristic) });
      }
    }
    if (!weak || line.length > ENTROPY_MAX_LINE) return;
    for (const m of line.matchAll(/[A-Za-z0-9+/=_-]{32,}/g)) {
      const value = m[0];
      if (value.length < ENTROPY_MIN_LENGTH) continue;
      if (covered.some((c) => m.index < c.end && m.index + value.length > c.start)) continue;
      if (!/[a-z]/.test(value) || !/[A-Z]/.test(value) || !/[0-9]/.test(value)) continue;
      if (entropy(value) < ENTROPY_THRESHOLD) continue;
      found.push({ rule: 'high-entropy', name: 'Long random-looking string', line: index + 1, start: m.index, end: m.index + value.length, value, strong: false, heuristic: true });
    }
  });
  return found;
}

/**
 * Scans one piece of text.
 * `strong` hits match a known key format or a credential assignment. With `weak: true` the long
 * random-looking strings are returned too, marked `strong: false`.
 * `context` is the line around the hit with every secret on it replaced by the redaction marker.
 *
 * @returns {{ rule: string, name: string, line: number, preview: string, fingerprint: string, strong: boolean, heuristic: boolean, context: string }[]}
 */
export function scanText(text, { file = '', firstLine = 1, weak = false } = {}) {
  const lines = String(text).split(/\r?\n/);
  const all = locate(text, { weak });
  return all.filter((hit) => !hit.continuation).map((hit) => {
    const { line, starts } = maskLine(lines[hit.line - 1], all.filter((h) => h.line === hit.line && h.strong));
    const start = starts.get(hit) ?? 0;
    const from = Math.max(0, start - 60);
    const context = `${from > 0 ? '...' : ''}${line.slice(from, start + 110)}`.trim();
    return { rule: hit.rule, name: hit.name, file, line: firstLine + hit.line - 1, preview: redact(hit.value), fingerprint: fingerprint(hit.value), strong: hit.strong, heuristic: hit.heuristic, context: hit.strong ? context : redact(hit.value) };
  });
}

/**
 * Replaces the given hits on one line with redaction markers. Overlapping hits become one marker,
 * so no part of a secret can survive between two replacements.
 * @returns {{ line: string, starts: Map<object, number> }} the masked line and where each hit's marker begins in it
 */
function maskLine(line, hits) {
  const sorted = [...hits].sort((a, b) => a.start - b.start || b.end - a.end);
  const groups = [];
  for (const hit of sorted) {
    const last = groups[groups.length - 1];
    if (last && hit.start < last.end) {
      last.end = Math.max(last.end, hit.end);
      last.hits.push(hit);
    } else groups.push({ start: hit.start, end: hit.end, rule: hit.rule, hits: [hit] });
  }
  let out = '';
  let at = 0;
  const starts = new Map();
  for (const group of groups) {
    out += line.slice(at, group.start);
    for (const hit of group.hits) starts.set(hit, out.length);
    out += `[REDACTED:${group.rule}]`;
    at = group.end;
  }
  return { line: out + line.slice(at), starts };
}

/**
 * Replaces every strong hit with `[REDACTED:<rule id>]`.
 * @returns {{ text: string, count: number, rules: string[] }}
 */
export function redactSecrets(text) {
  const source = String(text);
  const hits = locate(source);
  if (hits.length === 0) return { text: source, count: 0, rules: [] };
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const lines = source.split(/\r?\n/);
  for (const n of new Set(hits.map((h) => h.line))) lines[n - 1] = maskLine(lines[n - 1], hits.filter((h) => h.line === n)).line;
  return { text: lines.join(eol), count: hits.filter((h) => !h.continuation).length, rules: [...new Set(hits.map((h) => h.rule))].sort() };
}

/** Rule ids named by redaction markers already present in a text. */
export function redactionMarkers(text) {
  const ids = [];
  for (const m of String(text).matchAll(REDACTION_MARKER)) ids.push(m[1]);
  return ids;
}
