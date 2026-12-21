// The rule engine: what a rule is, how a task's qcProfile changes the rules, and how they run.

import { matchesAny } from './glob.mjs';
import { DEFAULT_LAYOUT, Project } from './project.mjs';
import { endLineOf, lineOf } from './ast.mjs';
import { evidence as quote } from './text.mjs';
import { redactSecrets } from './secrets.mjs';

export const CATEGORIES = ['architecture', 'tests', 'maintainability', 'reliability', 'performance', 'security', 'style', 'css', 'infra', 'honesty', 'integrity', 'ai_use'];
export const SEVERITIES = ['major', 'minor', 'suggestion'];
export const LANGS = ['js', 'python', 'css', 'dockerfile', 'compose', 'k8s', 'workflow', 'shell', 'yaml', 'json', 'markdown', 'html', 'env', 'sql', 'other'];
/** Categories a task profile may tune but never switch off or soften: they guard the check itself. */
export const LOCKED_CATEGORIES = new Set(['integrity', 'ai_use', 'honesty']);
export const LOCKED_RULES = new Set(['security.secret-in-code']);
/** What a task may say it requires. Rules that depend on the task read these. */
export const REQUIRES_KEYS = ['themeable', 'responsive', 'preprocessor', 'pagination', 'configurable', 'zeroDowntime', 'inputValidation'];

const RULE_ID = /^([a-z_]+)\.([a-z0-9]+(?:-[a-z0-9]+)*)$/;

/**
 * Declares a rule. Throws when the declaration is incomplete, so a half-written rule cannot ship.
 *
 * @param {{
 *   id: string, category: string, severity: 'major'|'minor'|'suggestion', blocking: boolean,
 *   title: string, why: string, fix: string,
 *   scope?: 'file'|'project',            file rules run once per matching file, project rules once per run
 *   langs?: string[],                    languages a file rule applies to
 *   include?: string[],                  optional path globs a file rule is limited to
 *   tests?: 'skip'|'only'|'both',        whether a file rule looks at test files (default 'skip')
 *   changedOnly?: boolean,               file rules report only on files changed since the base commit (default true)
 *   options?: Record<string, unknown>,   thresholds with their defaults; a profile may override them
 *   doesNotCatch: string,                what the rule deliberately leaves alone
 *   examples: { bad: Example, good: Example, more?: (Example & { name: string, expect: number })[] },
 *   check: (ctx: object) => void
 * }} spec
 */
export function defineRule(spec) {
  const problems = [];
  const m = RULE_ID.exec(spec.id ?? '');
  if (!m) problems.push('id must look like category.kebab-name');
  else if (m[1] !== spec.category) problems.push(`id must start with its category "${spec.category}"`);
  if (!CATEGORIES.includes(spec.category)) problems.push(`unknown category "${spec.category}"`);
  if (!SEVERITIES.includes(spec.severity)) problems.push(`unknown severity "${spec.severity}"`);
  if (typeof spec.blocking !== 'boolean') problems.push('blocking must be true or false');
  if (spec.severity === 'suggestion' && spec.blocking) problems.push('a suggestion never blocks');
  for (const key of ['title', 'why', 'fix', 'doesNotCatch']) if (typeof spec[key] !== 'string' || spec[key].trim() === '') problems.push(`${key} is required`);
  if (typeof spec.check !== 'function') problems.push('check must be a function');
  const scope = spec.scope ?? 'file';
  if (!['file', 'project'].includes(scope)) problems.push('scope must be "file" or "project"');
  if (scope === 'file' && (!Array.isArray(spec.langs) || spec.langs.length === 0 || spec.langs.some((l) => !LANGS.includes(l)))) problems.push('a file rule needs langs from the known list');
  if (!spec.examples?.bad?.files || !spec.examples?.good?.files) problems.push('examples.bad.files and examples.good.files are required');
  if (problems.length) throw new Error(`Rule ${spec.id ?? '(no id)'}: ${problems.join('; ')}`);
  return Object.freeze({ scope, tests: 'skip', changedOnly: true, options: {}, include: null, ...spec });
}

export function isLocked(rule) {
  return LOCKED_CATEGORIES.has(rule.category) || LOCKED_RULES.has(rule.id);
}

export class ProfileError extends Error {}

/**
 * Validates a task's qcProfile against the rule list and returns the settings each rule runs with.
 * An unknown rule id, option, layer or key is an error: a typing mistake must never switch a check off silently.
 */
export function resolveProfile(qcProfile, rules) {
  const profile = qcProfile ?? {};
  if (typeof profile !== 'object' || Array.isArray(profile)) throw new ProfileError('qcProfile must be an object.');
  const byId = new Map(rules.map((r) => [r.id, r]));
  for (const key of Object.keys(profile)) {
    if (!['layout', 'rules', 'requires', 'scope'].includes(key)) throw new ProfileError(`qcProfile has an unknown key "${key}". Known keys: layout, rules, requires, scope.`);
  }

  const layout = {};
  for (const [layer, globs] of Object.entries(profile.layout ?? {})) {
    if (!(layer in DEFAULT_LAYOUT)) throw new ProfileError(`qcProfile.layout has an unknown layer "${layer}". Known layers: ${Object.keys(DEFAULT_LAYOUT).join(', ')}.`);
    if (!Array.isArray(globs) || globs.some((g) => typeof g !== 'string')) throw new ProfileError(`qcProfile.layout.${layer} must be a list of path patterns.`);
    // The package's own files are always left out, whatever a profile says.
    layout[layer] = layer === 'package' ? [...DEFAULT_LAYOUT.package, ...globs] : globs;
  }

  const requires = {};
  for (const [key, value] of Object.entries(profile.requires ?? {})) {
    if (!REQUIRES_KEYS.includes(key)) throw new ProfileError(`qcProfile.requires has an unknown key "${key}". Known keys: ${REQUIRES_KEYS.join(', ')}.`);
    requires[key] = value;
  }
  if (requires.configurable !== undefined) {
    if (!Array.isArray(requires.configurable)) throw new ProfileError('qcProfile.requires.configurable must be a list of { label, pattern }.');
    for (const item of requires.configurable) {
      if (typeof item?.label !== 'string' || typeof item?.pattern !== 'string') throw new ProfileError('Each qcProfile.requires.configurable entry needs a label and a pattern.');
      try {
        new RegExp(item.pattern);
      } catch (error) {
        throw new ProfileError(`qcProfile.requires.configurable pattern for "${item.label}" is not a valid regular expression: ${error.message}`);
      }
    }
  }

  const scope = { include: profile.scope?.include ?? null, exclude: profile.scope?.exclude ?? [] };
  for (const key of Object.keys(profile.scope ?? {})) if (!['include', 'exclude'].includes(key)) throw new ProfileError(`qcProfile.scope has an unknown key "${key}".`);

  const settings = new Map();
  for (const rule of rules) settings.set(rule.id, { enabled: true, severity: rule.severity, blocking: rule.blocking, options: { ...rule.options } });

  for (const [id, raw] of Object.entries(profile.rules ?? {})) {
    const rule = byId.get(id);
    if (!rule) throw new ProfileError(`qcProfile.rules names an unknown rule "${id}". See verifier/RULES.md for the list.`);
    const override = raw === false ? { off: true } : raw === true ? {} : raw;
    if (!override || typeof override !== 'object' || Array.isArray(override)) throw new ProfileError(`qcProfile.rules["${id}"] must be false or an object.`);
    for (const key of Object.keys(override)) {
      if (!['off', 'severity', 'blocking', 'options'].includes(key)) throw new ProfileError(`qcProfile.rules["${id}"] has an unknown key "${key}". Known keys: off, severity, blocking, options.`);
    }
    const current = settings.get(id);
    if (isLocked(rule) && (override.off || override.severity !== undefined || override.blocking !== undefined)) {
      throw new ProfileError(`Rule "${id}" guards the check itself and cannot be switched off or softened by a task profile.`);
    }
    if (override.off === true) current.enabled = false;
    if (override.severity !== undefined) {
      if (!SEVERITIES.includes(override.severity)) throw new ProfileError(`qcProfile.rules["${id}"].severity must be one of: ${SEVERITIES.join(', ')}.`);
      current.severity = override.severity;
    }
    if (override.blocking !== undefined) {
      if (typeof override.blocking !== 'boolean') throw new ProfileError(`qcProfile.rules["${id}"].blocking must be true or false.`);
      current.blocking = override.blocking;
    }
    for (const [name, value] of Object.entries(override.options ?? {})) {
      if (!(name in rule.options)) throw new ProfileError(`Rule "${id}" has no option "${name}". Its options: ${Object.keys(rule.options).join(', ') || 'none'}.`);
      if (typeof value !== typeof rule.options[name] && rule.options[name] !== null) throw new ProfileError(`Option "${name}" of rule "${id}" must be a ${typeof rule.options[name]}.`);
      current.options[name] = value;
    }
    if (current.severity === 'suggestion') {
      if (override.blocking === true) throw new ProfileError(`Rule "${id}": a suggestion never blocks.`);
      current.blocking = false;
    }
  }
  return { layout, requires, scope, settings };
}

/**
 * Runs the rules over a project.
 *
 * @param {{ project: Project, rules: object[], profile?: ReturnType<typeof resolveProfile>, task?: object, artifacts?: object, only?: string[] }} input
 * @returns {{ findings: object[], errors: { rule: string, file: string, message: string }[], rulesRun: number, filesChecked: number }}
 */
export function runRules({ project, rules, profile, task = {}, artifacts = {}, only = null }) {
  const resolved = profile ?? resolveProfile(task.qcProfile, rules);
  const findings = [];
  const errors = [];
  const memo = new Map();
  const checked = new Set();
  let rulesRun = 0;
  const inScope = (path) => (!resolved.scope.include || matchesAny(path, resolved.scope.include)) && !matchesAny(path, resolved.scope.exclude);

  for (const rule of rules) {
    if (only && !only.includes(rule.id)) continue;
    const setting = resolved.settings.get(rule.id);
    if (!setting?.enabled) continue;
    rulesRun++;

    const base = {
      project, task, artifacts, rule,
      options: setting.options,
      requires: resolved.requires,
      /** Computes a value once per run and shares it between rules. */
      memo(key, make) {
        if (!memo.has(key)) memo.set(key, make());
        return memo.get(key);
      },
    };

    const emit = (file) => (item) => {
      const path = item.file ?? file?.path ?? '';
      const sf = item.sf ?? file?.ast ?? null;
      let { line, endLine } = item;
      let text = item.evidence;
      if (item.node && sf) {
        line ??= lineOf(sf, item.node);
        endLine ??= endLineOf(sf, item.node);
        text ??= item.node.getText(sf);
      }
      line = Math.max(1, Math.trunc(line ?? 1));
      endLine = Math.max(line, Math.trunc(endLine ?? line));
      if (text === undefined || text === null) text = project.file(path)?.line(line) ?? '';
      findings.push({
        rule: rule.id,
        category: rule.category,
        severity: item.severity ?? setting.severity,
        blocking: (item.severity ?? setting.severity) === 'suggestion' ? false : item.blocking ?? setting.blocking,
        title: item.title ?? rule.title,
        file: path,
        line,
        endLine,
        // A line quoted by any rule may hold a secret (a dead export of a key, a long line with a token): never pass one on.
        evidence: quote(redactSecrets(String(text)).text),
        why: item.why ?? rule.why,
        fix: item.fix ?? rule.fix,
      });
    };

    if (rule.scope === 'project') {
      try {
        rule.check({ ...base, inScope, report: emit(null) });
      } catch (error) {
        errors.push({ rule: rule.id, file: '', message: String(error?.stack ?? error).split('\n').slice(0, 3).join(' | ') });
      }
      continue;
    }

    for (const file of project.files()) {
      if (!rule.langs.includes(file.lang)) continue;
      if (file.isPackageFile || file.isGenerated || !inScope(file.path)) continue;
      if (rule.include && !matchesAny(file.path, rule.include)) continue;
      if (rule.tests === 'skip' && file.isTest) continue;
      if (rule.tests === 'only' && !file.isTest) continue;
      if (rule.changedOnly && !project.isChanged(file.path)) continue;
      if (file.lang === 'js' && !file.ast) continue;
      checked.add(file.path);
      try {
        rule.check({ ...base, file, sf: file.ast, inScope, report: emit(file) });
      } catch (error) {
        errors.push({ rule: rule.id, file: file.path, message: String(error?.stack ?? error).split('\n').slice(0, 3).join(' | ') });
      }
    }
  }
  return { findings, errors, rulesRun, filesChecked: checked.size };
}

/** Builds a project from a rule example and runs one rule over it. Used by the tests and by RULES.md. */
export function runExample(rule, example, rules) {
  const task = { ...(example.task ?? {}) };
  if (example.profile) task.qcProfile = example.profile;
  const profile = resolveProfile(task.qcProfile, rules);
  const project = Project.fromFiles(example.files, { baseFiles: example.base ?? null, changed: example.changed ?? null, layout: profile.layout });
  return runRules({ project, rules, profile, task, artifacts: structuredClone(example.artifacts ?? {}), only: [rule.id] });
}
