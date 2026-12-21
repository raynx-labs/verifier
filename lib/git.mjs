// What the verifier reads from Git: the commit being checked, the base it is compared with, the
// files at the base, the changed paths, the commits in between and the lines they added.
//
// Git is only read here, never written. Every call switches off what a repository's own settings
// could make Git run (hooks, external diff and text conversion programs, the file system monitor),
// so a checkout cannot start a program of its own through these calls.

import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { isReadablePath, MAX_FILE_BYTES } from './project.mjs';

const HEX40 = /^[0-9a-f]{40}$/;
const OUTPUT_CAP = 256 * 1024 * 1024;
/** Added lines kept for the secret scan of the history. Past this the rest is left out and said so. */
export const ADDED_LINES_CAP = 200_000;

const SAFE_CONFIG = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.untrackedCache=false',
  '-c', 'diff.external=',
  '-c', 'core.pager=cat',
  '-c', 'protocol.allow=never',
  '-c', 'safe.directory=*',
];

export class GitError extends Error {}

/**
 * Runs one read-only Git command in `repo` and returns its standard output as a Buffer.
 * @param {string} repo
 * @param {string[]} args
 * @param {{ input?: string|Buffer, allowFail?: boolean }} [options]
 */
export function git(repo, args, { input, allowFail = false } = {}) {
  const result = spawnSync('git', [...SAFE_CONFIG, ...args], {
    cwd: repo,
    input,
    maxBuffer: OUTPUT_CAP,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: process.env.HOME ?? '/tmp',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
      LANG: 'C',
    },
  });
  if (result.error) throw new GitError(`git ${args[0]} could not be started: ${result.error.message}`);
  if (result.status !== 0) {
    if (allowFail) return null;
    throw new GitError(`git ${args[0]} failed: ${String(result.stderr ?? '').trim().split('\n')[0]}`);
  }
  return result.stdout;
}

const text = (repo, args, options) => {
  const out = git(repo, args, options);
  return out === null ? null : out.toString('utf8');
};

/** The full commit id of a name (a sha, a branch, HEAD), or null when it is not a commit of this repository. */
export function commitOf(repo, name) {
  if (typeof name !== 'string' || name === '' || name.startsWith('-')) return null;
  const out = text(repo, ['rev-parse', '--verify', '--quiet', `${name}^{commit}`], { allowFail: true });
  const sha = out?.trim() ?? '';
  return HEX40.test(sha) ? sha : null;
}

export function isRepository(repo) {
  return text(repo, ['rev-parse', '--is-inside-work-tree'], { allowFail: true })?.trim() === 'true';
}

/**
 * The commit to compare with. In order: the one given on the command line, the task's `baseRef`
 * when it names a commit, the first commit of the history (the package as it was handed out).
 * @returns {{ sha: string, source: 'argument'|'task'|'root' }}
 */
export function resolveBase(repo, { given = null, task = {}, head }) {
  if (given) {
    const sha = commitOf(repo, given);
    if (!sha) throw new GitError(`The base commit ${String(given).slice(0, 60)} is not in this checkout. Fetch the whole history (fetch-depth 0).`);
    return { sha, source: 'argument' };
  }
  const fromTask = typeof task?.baseRef === 'string' && task.baseRef !== '' ? commitOf(repo, task.baseRef) : null;
  if (fromTask) return { sha: fromTask, source: 'task' };
  const roots = (text(repo, ['rev-list', '--max-parents=0', head]) ?? '').trim().split('\n').filter((l) => HEX40.test(l));
  if (roots.length === 0) throw new GitError('The history has no first commit to compare with.');
  // With several roots (an unrelated history was merged in) the oldest is the package as handed out.
  return { sha: roots[roots.length - 1], source: 'root' };
}

/** Paths that differ between two commits, with Git's status letter (A, M, D, T). Renames count as a delete and an add. */
export function changedPaths(repo, base, head) {
  const out = text(repo, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-status', '-z', base, head, '--']) ?? '';
  const parts = out.split('\0');
  const list = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (parts[i] === '') break;
    list.push({ status: parts[i][0], path: parts[i + 1] });
  }
  return list.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Lines added and removed between two commits. Binary files count zero. */
export function lineCounts(repo, base, head) {
  const out = text(repo, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--numstat', '-z', base, head, '--']) ?? '';
  let added = 0;
  let removed = 0;
  for (const record of out.split('\0')) {
    const m = /^(\d+|-)\t(\d+|-)\t/.exec(record);
    if (!m) continue;
    if (m[1] !== '-') added += Number(m[1]);
    if (m[2] !== '-') removed += Number(m[2]);
  }
  return { added, removed };
}

/**
 * The commits after the base up to the head, oldest first.
 * @returns {{ sha: string, author: string, date: string, message: string, body: string }[]}
 */
export function commitsBetween(repo, base, head) {
  const out = text(repo, ['log', '--reverse', '--no-color', '--format=%H%x00%an%x00%aI%x00%s%x00%b%x1e', `${base}..${head}`, '--']) ?? '';
  const commits = [];
  for (const record of out.split('\x1e')) {
    const fields = record.replace(/^\n/, '').split('\0');
    if (fields.length < 5 || !HEX40.test(fields[0])) continue;
    commits.push({ sha: fields[0], author: fields[1], date: isoUtc(fields[2]), message: fields[3], body: fields[4].trim() });
  }
  return commits;
}

/** The commit time of a commit, in UTC ISO form. */
export function commitDate(repo, sha) {
  return isoUtc(text(repo, ['log', '-1', '--format=%cI', sha, '--'])?.trim() ?? '');
}

function isoUtc(value) {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? value : new Date(ms).toISOString().replace(/\.000Z$/, 'Z');
}

/**
 * The text files of a commit, as the project model reads them: no dependency folders, no binaries,
 * nothing larger than the model's limit, no links.
 * @returns {Map<string, string>}
 */
export function filesAt(repo, sha) {
  const listing = text(repo, ['ls-tree', '-r', '-z', '--full-tree', '-l', sha]) ?? '';
  const wanted = [];
  for (const entry of listing.split('\0')) {
    // "<mode> <type> <object> <size>\t<path>"
    const m = /^(\d+) (\w+) ([0-9a-f]{40})\s+(\d+|-)\t(.+)$/s.exec(entry);
    if (!m || m[2] !== 'blob' || m[1] === '120000') continue;
    if (Number(m[4]) > MAX_FILE_BYTES || !isReadablePath(m[5])) continue;
    wanted.push({ path: m[5], object: m[3] });
  }
  const files = new Map();
  if (wanted.length === 0) return files;
  const out = git(repo, ['cat-file', '--batch'], { input: wanted.map((w) => w.object).join('\n') + '\n' });
  let at = 0;
  for (const { path } of wanted) {
    const end = out.indexOf(0x0a, at);
    const header = out.subarray(at, end).toString('utf8').split(' ');
    const size = Number(header[2]);
    const bytes = out.subarray(end + 1, end + 1 + size);
    at = end + 1 + size + 1;
    if (header[1] !== 'blob' || bytes.subarray(0, 8000).includes(0)) continue;
    files.set(path, bytes.toString('utf8'));
  }
  return files;
}

/**
 * Writes the files of a commit into an empty folder, for running commands on that commit (the own
 * project stage runs the tests on the first commit). Git is still only read: the files are taken with
 * `ls-tree` and `cat-file` and written here. Top-level entries named in `skipTop` are left out (the
 * same folders a scratch copy leaves out). A symbolic link is written only when it is relative and
 * stays inside the folder. Submodules are left out. Executable files keep their mode.
 * @returns {{ files: number, skippedLinks: string[] }}
 */
export function writeCommitTo(repo, sha, destDir, { skipTop = [] } = {}) {
  const dest = resolve(destDir);
  mkdirSync(dest, { recursive: true });
  if (readdirSync(dest).length > 0) throw new GitError('The folder for the commit\'s files must be empty.');
  const listing = text(repo, ['ls-tree', '-r', '-z', '--full-tree', sha]) ?? '';
  const wanted = [];
  for (const entry of listing.split('\0')) {
    // "<mode> <type> <object>\t<path>"
    const m = /^(\d+) (\w+) ([0-9a-f]{40,64})\t(.+)$/s.exec(entry);
    if (!m || m[2] !== 'blob') continue;
    const parts = m[4].split('/');
    if (skipTop.includes(parts[0]) || parts.some((p) => p === '' || p === '.' || p === '..' || p === '.git')) continue;
    const full = resolve(dest, m[4]);
    const rel = relative(dest, full);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue;
    wanted.push({ path: m[4], mode: m[1], object: m[3], full });
  }
  let files = 0;
  const skippedLinks = [];
  if (wanted.length === 0) return { files, skippedLinks };
  const out = git(repo, ['cat-file', '--batch'], { input: wanted.map((w) => w.object).join('\n') + '\n' });
  let at = 0;
  for (const item of wanted) {
    const end = out.indexOf(0x0a, at);
    if (end < 0) break;
    const header = out.subarray(at, end).toString('utf8').split(' ');
    if (header[1] !== 'blob') {
      at = end + 1;
      continue;
    }
    const size = Number(header[2]);
    const bytes = out.subarray(end + 1, end + 1 + size);
    at = end + 1 + size + 1;
    mkdirSync(dirname(item.full), { recursive: true });
    if (item.mode === '120000') {
      const target = bytes.toString('utf8');
      const pointsTo = resolve(dirname(item.full), target);
      const inside = relative(dest, pointsTo);
      if (isAbsolute(target) || inside.startsWith('..') || isAbsolute(inside)) {
        skippedLinks.push(item.path);
        continue;
      }
      symlinkSync(target, item.full);
      continue;
    }
    writeFileSync(item.full, bytes);
    chmodSync(item.full, item.mode === '100755' ? 0o755 : 0o644);
    files += 1;
  }
  return { files, skippedLinks };
}

/**
 * Every line added by the commits after the base, with its file. The secret scan reads these, so a
 * secret that was committed and removed later is still found.
 * @returns {{ lines: { file: string, text: string }[], cut: boolean }}
 */
export function addedLines(repo, base, head, cap = ADDED_LINES_CAP) {
  const out = text(repo, ['log', '-p', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--unified=0', '--format=%x00commit %H', `${base}..${head}`, '--']) ?? '';
  const lines = [];
  let file = null;
  let cut = false;
  for (const line of out.split('\n')) {
    if (line.startsWith('+++ ')) {
      const name = line.slice(4);
      file = name === '/dev/null' ? null : name.replace(/^b\//, '');
      continue;
    }
    if (line.startsWith('diff --git ')) {
      file = null;
      continue;
    }
    if (file && line.startsWith('+') && isReadablePath(file)) {
      if (lines.length >= cap) {
        cut = true;
        break;
      }
      lines.push({ file, text: line.slice(1) });
    }
  }
  return { lines, cut };
}
