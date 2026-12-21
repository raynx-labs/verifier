// Text helpers shared by the rules, the integrity scan and the report.

import { createHash } from 'node:crypto';

export const EVIDENCE_MAX = 240;

/** One-line quote of at most 240 characters, as the contract requires. */
export function evidence(text, max = EVIDENCE_MAX) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 3).trimEnd()}...`;
}

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function splitLines(text) {
  return String(text).split(/\r?\n/);
}

/** Line number (1-based) of a character offset. */
export function lineAt(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

const HASH_COMMENT = new Set(['python', 'shell', 'yaml', 'dockerfile', 'compose', 'k8s', 'workflow', 'env']);

/**
 * Removes comments and keeps line structure, so line numbers still match.
 * `family` is 'c' (// and block comments, used for JS, TS, CSS, SCSS) or 'hash' (# to end of line).
 * String contents are kept. It is a scanner, not a parser: good enough for comparing and counting.
 */
export function stripComments(text, lang = 'js') {
  const hash = HASH_COMMENT.has(lang);
  const lineSlash = !hash && lang !== 'css';
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    const d = text[i + 1];
    if (c === '"' || c === "'" || (c === '`' && !hash)) {
      const quote = c;
      let j = i + 1;
      while (j < n && text[j] !== quote) {
        if (text[j] === '\\') j++;
        if (text[j] === '\n' && quote !== '`') break;
        j++;
      }
      out += text.slice(i, Math.min(j + 1, n));
      i = j + 1;
    } else if (hash && c === '#') {
      while (i < n && text[i] !== '\n') i++;
    } else if (lineSlash && c === '/' && d === '/') {
      while (i < n && text[i] !== '\n') i++;
    } else if (!hash && c === '/' && d === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      out += text.slice(i, stop).replace(/[^\n]/g, '');
      i = stop;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Lower-cased code with comments, whitespace and blank lines removed. Used to compare files. */
export function normaliseCode(text, lang = 'js') {
  return stripComments(text, lang).toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Word-level shingles (runs of `size` tokens), hashed. */
export function shingles(normalised, size = 5) {
  const tokens = normalised.match(/[a-z0-9_$]+|[^\sa-z0-9_$]/g) ?? [];
  const set = new Set();
  if (tokens.length < size) {
    if (tokens.length) set.add(tokens.join(' '));
    return set;
  }
  for (let i = 0; i + size <= tokens.length; i++) set.add(tokens.slice(i, i + size).join(' '));
  return set;
}

/** Share of the smaller set that also appears in the other one (containment), and the Jaccard index. */
export function similarity(a, b) {
  if (a.size === 0 || b.size === 0) return { jaccard: 0, containment: 0 };
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let both = 0;
  for (const s of small) if (large.has(s)) both++;
  return { jaccard: both / (a.size + b.size - both), containment: both / small.size };
}

export function round(value, places = 2) {
  const f = 10 ** places;
  return Math.round(value * f) / f;
}

export function plural(n, one, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}
