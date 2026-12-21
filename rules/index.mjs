// The whole rule list, in the order the rules run. Each category file exports an array of rules.

import architecture from './architecture.mjs';
import tests from './tests.mjs';
import maintainability from './maintainability.mjs';
import reliability from './reliability.mjs';
import performance from './performance.mjs';
import security from './security.mjs';
import css from './css.mjs';
import infra from './infra.mjs';
import infraLive from './infra-live.mjs';
import heldout from './heldout.mjs';
import ownProject from './own-project.mjs';
import honesty from './honesty.mjs';
import integrity from './integrity.mjs';
import aiUse from './ai-use.mjs';
import evasion from './evasion.mjs';

/** Raise this when a rule is added, removed or changes what it reports. It is sent as `verifier.rules`. */
export const RULES_VERSION = '2026.12.3';

export const RULES = Object.freeze([...architecture, ...tests, ...maintainability, ...reliability, ...performance, ...security, ...css, ...infra, ...infraLive, ...heldout, ...ownProject, ...honesty, ...integrity, ...evasion, ...aiUse]);

const seen = new Set();
for (const rule of RULES) {
  if (seen.has(rule.id)) throw new Error(`Two rules share the id ${rule.id}`);
  seen.add(rule.id);
}

export function ruleById(id) {
  return RULES.find((r) => r.id === id) ?? null;
}
