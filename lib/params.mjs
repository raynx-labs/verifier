/**
 * Per-copy values (founder, 25 Dec 2026). Up to ten people take their own copy of one task, and each copy may
 * carry different numbers (a limit, a rate, a page size) in task.json `params`, so one person's hard-coded answer
 * does not pass on another's copy. The studio writes them; the verifier reads them from the studio's copy of
 * task.json, never from the contributor's checkout.
 *
 * - Black-box checks get them as `t.params`.
 * - The service gets them as JSON in RX_PARAMS, and each upper-case name also as its own variable
 *   (a starter that already reads DATASET_ROWS from its environment needs no change).
 * - In-process tests find them in params.json beside the test files.
 *
 * A task without params runs exactly as before.
 */
import { RUNNER_ENV } from './sandbox.mjs';

export const PARAMS_ENV = 'RX_PARAMS';
export const PARAMS_FILE = 'params.json';
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const UPPER = /^[A-Z][A-Z0-9_]*$/;
const MAX_ENTRIES = 40;
const MAX_BYTES = 4096;

/**
 * The task's values, frozen. Null when the task has none (or an empty object), undefined when they are not
 * valid: not a plain object, a name that is not a plain name or belongs to the runner, a value that is not
 * text, a finite number or true/false, or too many or too long.
 */
export function taskParams(task) {
  const p = task?.params;
  if (p === undefined || p === null) return null;
  if (typeof p !== 'object' || Array.isArray(p)) return undefined;
  const entries = Object.entries(p);
  if (entries.length === 0) return null;
  if (entries.length > MAX_ENTRIES || JSON.stringify(p).length > MAX_BYTES) return undefined;
  for (const [name, value] of entries) {
    if (!NAME.test(name) || name === 'PORT' || name === PARAMS_ENV || RUNNER_ENV.test(name)) return undefined;
    if (typeof value === 'number' ? !Number.isFinite(value) : typeof value === 'string' ? value.length > 500 : typeof value !== 'boolean') return undefined;
  }
  return Object.freeze({ ...p });
}

/** The service's variables for the values: all of them as JSON in RX_PARAMS, and each upper-case name on its own. */
export function paramsEnv(params) {
  if (!params) return {};
  const env = { [PARAMS_ENV]: JSON.stringify(params) };
  for (const [name, value] of Object.entries(params)) if (UPPER.test(name)) env[name] = String(value);
  return env;
}
