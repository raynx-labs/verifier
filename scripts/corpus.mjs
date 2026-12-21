#!/usr/bin/env node
// Runs the code rules over any folder and prints what fires. Read-only. Used to review false positives.
//
//   node scripts/corpus.mjs <folder> [--rules <id prefix>] [--scope <glob,glob>] [--profile <file.json>] [--file rules/x.mjs] [--json]
//
// --file loads one category file instead of the whole rule list.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { resolveProfile, runRules } from '../lib/engine.mjs';
import { Project } from '../lib/project.mjs';

const args = process.argv.slice(2);
const flag = (name) => {
  const at = args.indexOf(name);
  return at === -1 ? null : args[at + 1];
};
const root = resolve(args[0] ?? '.');
const RULES = flag('--file') ? (await import(resolve(flag('--file')))).default : (await import('../rules/index.mjs')).RULES;
const prefix = flag('--rules');
const qcProfile = flag('--profile') ? JSON.parse(readFileSync(flag('--profile'), 'utf8')) : {};
if (flag('--scope')) qcProfile.scope = { include: flag('--scope').split(',') };

const started = Date.now();
const profile = resolveProfile(qcProfile, RULES);
const project = Project.fromDir(root, { layout: profile.layout });
const only = prefix ? RULES.filter((r) => prefix.split(',').some((p) => r.id.startsWith(p))).map((r) => r.id) : null;
const result = runRules({ project, rules: RULES, profile, task: { qcProfile }, artifacts: {}, only });

if (args.includes('--json')) {
  console.log(JSON.stringify(result, null, 2));
} else {
  const byRule = new Map();
  for (const f of result.findings) byRule.set(f.rule, (byRule.get(f.rule) ?? 0) + 1);
  for (const f of result.findings) console.log(`${f.rule}  ${f.file}:${f.line}  ${f.title}\n      ${f.evidence.slice(0, 160)}`);
  console.log('');
  for (const [rule, n] of [...byRule.entries()].sort()) console.log(`${String(n).padStart(5)}  ${rule}`);
  console.log(`${result.findings.length} finding(s), ${result.rulesRun} rule(s), ${result.filesChecked} file(s) checked of ${project.paths.length}, ${result.errors.length} rule error(s), ${Date.now() - started} ms`);
  for (const e of result.errors) console.log(`ERROR ${e.rule} ${e.file}: ${e.message}`);
}
