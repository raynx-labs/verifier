#!/usr/bin/env node
// Packs the held-out tests of one task into a bundle for the platform (schema rx-heldout/1).
//
//   node verifier/scripts/pack-heldout.mjs --dir <folder> --out <bundle.json> [--key <task key>] [--harness <harness.json>]
//
// <folder> holds manifest.json and the files it names, as under verifier/heldout/<key>/. Keep real
// folders in a private place, for example heldout/<key>/ in the private handbook repository, never
// in the verifier repository. --key defaults to the folder's name and must not start with "sample-".
//
// Left out of every bundle: the top-level folders _reference/ and _weak/ (the answers a suite is
// proved against, see heldout/prove.mjs) and prove.json. They are for maintainers only.
//
// The bundle is checked with the same code and the same caps the verifier uses when it fetches it,
// and the manifest is read the way the verifier reads it. The administrator uploads the file on the
// task's page in the platform. It prints counts and the SHA-256 of the file, never its content.

import { lstatSync, readFileSync, readdirSync, rmSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BUNDLE_LIMITS, BUNDLE_SCHEMA, BundleError, parseBundle, sha256Hex, unpackBundle } from '../lib/heldout-fetch.mjs';
import { HeldoutError, loadHeldout } from '../lib/heldout.mjs';

const USAGE = 'Usage: node verifier/scripts/pack-heldout.mjs --dir <folder> --out <bundle.json> [--key <task key>] [--harness <harness.json>]';
const OPTIONS = { '--dir': 'dir', '--out': 'out', '--key': 'key', '--harness': 'harness' };

/** Reads the command line. Returns `{ options }` or `{ problem }`. */
export function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split(/=(.*)/s);
    const key = OPTIONS[flag];
    if (!key) return { problem: `"${argv[i]}" is not an option of this command` };
    const value = inline ?? argv[++i];
    if (value === undefined || value === '') return { problem: `${flag} needs a value` };
    options[key] = value;
  }
  if (!options.dir) return { problem: '--dir is missing' };
  if (!options.out) return { problem: '--out is missing' };
  return { options };
}

/** Top-level names that stay with the maintainers: the answers a suite is proved against. */
export const KEPT_OUT = Object.freeze(['_reference', '_weak', 'prove.json']);

/** Every file under the folder, as sorted relative paths. Links, hidden names and anything but plain files are refused. */
function listFiles(root) {
  const files = [];
  const walk = (dir, prefix) => {
    for (const name of readdirSync(dir).sort()) {
      if (!prefix && KEPT_OUT.includes(name)) continue;
      const path = join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) throw new BundleError('LINK', `${rel} is a link. A bundle holds plain files only.`);
      if (stat.isDirectory()) walk(path, rel);
      else if (stat.isFile()) files.push({ rel, mode: (stat.mode & 0o111) !== 0 ? 0o755 : 0o644, size: stat.size });
      else throw new BundleError('NOT_FILE', `${rel} is not a plain file.`);
    }
  };
  walk(root, '');
  return files;
}

/**
 * Builds the bundle for one folder and checks it.
 * @param {{ dir: string, key?: string, harness?: object }} input
 * @returns {{ text: string, taskKey: string, files: number, fileBytes: number, bytes: number, sha256: string }}
 * @throws {BundleError|HeldoutError} with a plain message
 */
export function packHeldout({ dir, key, harness }) {
  const root = resolve(dir);
  const taskKey = key ?? basename(root);
  const files = listFiles(root);
  if (files.length > BUNDLE_LIMITS.files) throw new BundleError('TOO_LARGE', `The folder has ${files.length} files, more than ${BUNDLE_LIMITS.files}.`);
  for (const file of files) if (file.size > BUNDLE_LIMITS.fileBytes) throw new BundleError('TOO_LARGE', `${file.rel} is larger than ${BUNDLE_LIMITS.fileBytes} bytes.`);
  const bundle = {
    schema: BUNDLE_SCHEMA,
    taskKey,
    files: files.map((file) => ({ path: file.rel, mode: file.mode, base64: readFileSync(join(root, file.rel)).toString('base64') })),
    ...(harness !== undefined ? { harness } : {}),
  };
  const text = JSON.stringify(bundle);
  // The same checks as on the way in: paths, modes, sizes, the key.
  const parsed = parseBundle(Buffer.from(text, 'utf8'));
  // The manifest, read the way the verifier reads it, from an unpacked copy.
  const scratch = mkdtempSync(join(tmpdir(), 'rx-pack-'));
  try {
    unpackBundle(parsed, scratch);
    loadHeldout(scratch, taskKey);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  const bytes = Buffer.byteLength(text, 'utf8');
  return { text, taskKey, files: parsed.files.length, fileBytes: parsed.fileBytes, bytes, sha256: sha256Hex(Buffer.from(text, 'utf8')) };
}

/** Runs the command and returns the exit code. */
export function main(argv, { log = console.log } = {}) {
  if (argv.includes('--help') || argv.includes('-h')) {
    log(USAGE);
    return 0;
  }
  const { options, problem } = parseArgs(argv);
  if (problem) {
    log(`Not packed: ${problem}.`);
    log(USAGE);
    return 64;
  }
  let harness;
  if (options.harness) {
    try {
      harness = JSON.parse(readFileSync(options.harness, 'utf8'));
    } catch {
      log(`Not packed: ${options.harness} is not a readable JSON file.`);
      return 1;
    }
  }
  let packed;
  try {
    packed = packHeldout({ dir: options.dir, ...(options.key ? { key: options.key } : {}), ...(harness !== undefined ? { harness } : {}) });
  } catch (error) {
    if (error instanceof BundleError || error instanceof HeldoutError) {
      log(`Not packed: ${error.message}`);
      return 1;
    }
    throw error;
  }
  writeFileSync(options.out, packed.text);
  log(`Packed ${packed.files} files for the key ${packed.taskKey}: ${packed.fileBytes} bytes of files, a bundle of ${packed.bytes} bytes (the limit is ${BUNDLE_LIMITS.bundleBytes}).`);
  log(`SHA-256 of the bundle: ${packed.sha256}. Upload ${options.out} on the task's page in the platform, then delete the local copy.`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
