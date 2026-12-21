/**
 * A sketch of the code a submission adds, so the platform can see when two contributors hand in much
 * the same work (it never blocks; it is recorded). MinHash over the added lines of changed files that
 * are not tests: each line is trimmed, its whitespace collapsed, and short lines (braces, `return;`)
 * are left out. 64 values; the share of equal values between two sketches estimates how much of the
 * added code they share. Nothing of the code itself leaves the run.
 */

export const SKETCH_SCHEME = 'minhash/1';
export const SKETCH_SIZE = 64;
const MIN_LINE = 12;
const MIN_SHINGLES = 10;

/** FNV-1a, 32 bits, with a seed mixed in first. */
function fnv(seed, s) {
  let h = (0x811c9dc5 ^ seed) >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export const normalizeLine = (line) => line.trim().replace(/\s+/g, ' ');

/**
 * `lines`: `{ file, text }` as git's added lines come. `isTest(path)`: whether a file is a test.
 * Null when too little was added to say anything.
 */
export function sketchOf(lines, isTest = () => false) {
  const shingles = new Set();
  for (const { file, text } of lines) {
    if (!file || isTest(file)) continue;
    const n = normalizeLine(text ?? '');
    if (n.length >= MIN_LINE) shingles.add(n);
  }
  if (shingles.size < MIN_SHINGLES) return null;
  const hashes = new Array(SKETCH_SIZE).fill(0xffffffff);
  for (const s of shingles) {
    for (let k = 0; k < SKETCH_SIZE; k++) {
      const h = fnv(k * 0x9e3779b1, s);
      if (h < hashes[k]) hashes[k] = h;
    }
  }
  return { scheme: SKETCH_SCHEME, shingles: shingles.size, hashes };
}

/** The estimated share of added code two sketches have in common, 0 to 1. */
export function sketchSimilarity(a, b) {
  if (!a || !b || a.scheme !== b.scheme || a.hashes.length !== b.hashes.length) return 0;
  let same = 0;
  for (let i = 0; i < a.hashes.length; i++) if (a.hashes[i] === b.hashes[i]) same++;
  return same / a.hashes.length;
}
