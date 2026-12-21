// Sends report.json to the platform from the `post` job (contract Addendum A1 and A2).
//
// The job that runs this has `id-token: write` and nothing of the student's: no checkout, no code.
// The identity token is asked for with an audience that names the platform AND the SHA-256 of the
// exact bytes sent, so a token is good for one body only. The platform recomputes the hash of what
// it received and compares it with the token's `aud`.
//
// The token is never logged, never written to a file and never put into an error message.

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { REPORT_SCHEMA, validateReport } from '../schema.mjs';

export const REPORT_PATH = '/api/verify-report';
const TIMEOUT_MS = 30_000;
/**
 * Tries after the first, and the pause before each: about twelve minutes in all, so a platform that
 * is down for a few minutes still gets the report. The send job's timeout in verify.yml leaves room.
 */
const RETRIES = 8;
const PAUSE_MS = 2_000;
const PAUSE_STEPS = Object.freeze([1, 2.5, 7.5, 15, 30, 60, 90, 120]);
/** The pause before try `attempt` (2 and up): PAUSE_STEPS times pauseMs, the last step repeated. */
export const pauseBefore = (attempt, pauseMs = PAUSE_MS) => pauseMs * PAUSE_STEPS[Math.min(attempt - 2, PAUSE_STEPS.length - 1)];
const MESSAGE_MAX = 300;
/** Answers that say "not now". The platform refuses a second copy with 409, so trying again is safe, also after a 500. */
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const GITHUB_VARIABLES = ['GITHUB_REPOSITORY', 'GITHUB_SHA', 'GITHUB_REF', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT'];

/** The exact bytes that go on the wire: UTF-8 of JSON.stringify, no spacing, no trailing newline. */
export function serialise(report) {
  return Buffer.from(JSON.stringify(report), 'utf8');
}

/** Lower-case hex SHA-256 of the bytes. */
export function bodySha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * The platform's origin: scheme://host[:port], no path, no trailing slash.
 * Only https is taken, except http on 127.0.0.1 and localhost for tests on this machine.
 */
export function platformOrigin(url) {
  let parsed;
  try {
    parsed = new URL(String(url ?? ''));
  } catch {
    throw new Error('the platform address is not a URL');
  }
  if (parsed.username !== '' || parsed.password !== '') throw new Error('the platform address must not carry a user name or password');
  const local = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local)) throw new Error('the platform address must start with https://');
  return parsed.origin;
}

/** The audience the token is asked for: `<origin>#sha256=<hex of the bytes>`. The platform builds the same string. */
export function audienceFor(origin, bytes) {
  return `${origin}#sha256=${bodySha256(bytes)}`;
}

/**
 * The audience of the token that fetches a task's held-out tests: `<origin>#heldout=<taskId>@<sha>`.
 * It names the task and the commit, so a token for a report, for another task or for another commit
 * is refused by the platform. The platform builds the same string.
 */
export function heldoutAudienceFor(origin, taskId, sha) {
  if (typeof taskId !== 'string' || !/^RX-\d{1,7}$/.test(taskId)) throw new Error('the task id must be an id such as RX-101');
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) throw new Error('the commit must be 40 lower-case hexadecimal characters');
  return `${origin}#heldout=${taskId}@${sha}`;
}

/**
 * The audience of the token that fetches the studio's copy of a task's task.json (rx-task/1):
 * `<origin>#task=<taskId>@<sha>`. Like the held-out audience, it names the task and the commit.
 */
export function taskAudienceFor(origin, taskId, sha) {
  if (typeof taskId !== 'string' || !/^RX-\d{1,7}$/.test(taskId)) throw new Error('the task id must be an id such as RX-101');
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) throw new Error('the commit must be 40 lower-case hexadecimal characters');
  return `${origin}#task=${taskId}@${sha}`;
}

/**
 * A copy of the report that carries the run's identity as GitHub states it, not as the report
 * claims it. A report made for another repository or another commit is refused.
 */
export function stampFromGithub(report, env) {
  if (report === null || typeof report !== 'object' || Array.isArray(report)) throw new Error('the report is not a JSON object');
  for (const name of GITHUB_VARIABLES) {
    if (typeof env?.[name] !== 'string' || env[name] === '') throw new Error(`the variable ${name} is not set, so the run cannot be named`);
  }
  if (!/^[1-9]\d*$/.test(env.GITHUB_RUN_ATTEMPT)) throw new Error('the variable GITHUB_RUN_ATTEMPT is not a whole number');
  if (report.repository !== undefined && report.repository !== env.GITHUB_REPOSITORY) {
    throw new Error(`the report was made for the repository ${String(report.repository).slice(0, 200)}, and this job runs for ${env.GITHUB_REPOSITORY}`);
  }
  if (report.sha !== undefined && report.sha !== env.GITHUB_SHA) {
    throw new Error(`the report was made for the commit ${String(report.sha).slice(0, 40)}, and this job runs for ${env.GITHUB_SHA}`);
  }
  const stamp = {
    repository: env.GITHUB_REPOSITORY,
    sha: env.GITHUB_SHA,
    ref: env.GITHUB_REF,
    runId: env.GITHUB_RUN_ID,
    runAttempt: Number(env.GITHUB_RUN_ATTEMPT),
  };
  const merged = { ...report, ...stamp };
  const out = {};
  for (const key of Object.keys(REPORT_SCHEMA.keys)) if (key in merged) out[key] = merged[key];
  for (const key of Object.keys(merged)) if (!(key in out)) out[key] = merged[key];
  return out;
}

function retryable(message, cause) {
  const error = new Error(message);
  error.retryable = true;
  if (cause?.name) error.reason = cause.name;
  return error;
}

function isRedirectRefusal(error) {
  const text = `${error?.message ?? ''} ${error?.cause?.message ?? ''}`;
  return /redirect/i.test(text);
}

/**
 * Asks GitHub for an identity token with the given audience and returns it.
 * Needs `id-token: write` on the job, which is what sets the two ACTIONS_ID_TOKEN_REQUEST variables.
 */
export async function requestOidcToken({ audience, env, fetch = globalThis.fetch, timeoutMs = TIMEOUT_MS }) {
  const url = env?.ACTIONS_ID_TOKEN_REQUEST_URL;
  const bearer = env?.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !bearer) throw new Error('this job has no permission to request an identity token');
  let response;
  try {
    response = await fetch(`${url}${url.includes('?') ? '&' : '?'}audience=${encodeURIComponent(audience)}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${bearer}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw retryable('the identity token could not be requested, the token service did not answer', error);
  }
  if (!response.ok) {
    const message = `the identity token request was refused with status ${response.status}`;
    throw RETRY_STATUSES.has(response.status) || response.status >= 500 ? retryable(message) : new Error(message);
  }
  let value;
  try {
    value = (await response.json())?.value;
  } catch {
    value = undefined;
  }
  if (typeof value !== 'string' || value === '') throw new Error('the token service answered without a token');
  return value;
}

/** The claims of a JWT, read without checking the signature. The platform checks it; this side only reads. */
export function decodeClaims(jwt) {
  const parts = String(jwt ?? '').split('.');
  let claims;
  try {
    if (parts.length !== 3 || parts[1] === '') throw new Error('shape');
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    claims = null;
  }
  if (claims === null || typeof claims !== 'object' || Array.isArray(claims)) throw new Error('the identity token is not a readable JWT');
  return claims;
}

function plainMessage(text, secrets) {
  let message = '';
  try {
    const parsed = JSON.parse(text);
    const first = parsed?.error ?? parsed?.message ?? (Array.isArray(parsed?.errors) ? parsed.errors[0] : undefined) ?? parsed?.detail;
    if (typeof first === 'string') message = first;
    else if (first && typeof first.message === 'string') message = first.message;
  } catch {
    message = '';
  }
  if (message === '') message = String(text ?? '').split(/\r?\n/).find((line) => line.trim() !== '') ?? '';
  for (const secret of secrets) if (secret) message = message.split(secret).join('[token removed]');
  // eslint-disable-next-line no-control-regex
  message = message.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return message.length > MESSAGE_MAX ? `${message.slice(0, MESSAGE_MAX - 3)}...` : message;
}

/**
 * Reads the report file. With `expectSha256`, the SHA-256 of the file's exact bytes must be that
 * value, which the `check` job set as a job output when it wrote the file. Another job of the same
 * workflow run can replace an artifact, but it cannot change a job output, so a swapped file is
 * refused here before a token is asked for.
 */
async function readReport({ reportPath, report, expectSha256 }) {
  if (report !== undefined) {
    if (expectSha256) throw new Error('a report given in memory cannot be checked against the hash from the check job');
    return report;
  }
  if (!reportPath) throw new Error('no report was given');
  let bytes;
  try {
    bytes = await readFile(reportPath);
  } catch {
    throw new Error(`the report file ${reportPath} cannot be read`);
  }
  if (expectSha256 !== undefined && expectSha256 !== null) {
    const expected = String(expectSha256).trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error('the hash from the check job is not 64 hexadecimal characters, so the report was not sent');
    if (bodySha256(bytes) !== expected) throw new Error('the report file is not the one the check job wrote (its SHA-256 differs), so it was not sent');
  }
  const text = bytes.toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`the report file ${reportPath} is not valid JSON`);
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Reads, stamps, validates and sends one report. With `expectSha256` the file must hash to that
 * value first (see readReport).
 *
 * Resolves with what the platform answered: `ok` is true for 200 with `accepted: true` and for 409
 * (the platform already holds this report, which is not a failure). Any other answer resolves with
 * `ok: false` and the platform's first message. It rejects with a plain Error when the report
 * cannot be sent at all: unreadable or invalid report, no permission for a token, a token for the
 * wrong audience or workflow, a redirect, or no answer after the retries.
 *
 * @returns {Promise<{ ok: boolean, status: number, accepted: boolean, duplicate: boolean, reportId: string|null, sha256: string, message: string, attempts: number }>}
 */
export async function postReport({
  reportPath,
  report,
  platformUrl,
  env = process.env,
  fetch = globalThis.fetch,
  expectWorkflowRef,
  expectSha256,
  sleep = wait,
  log = () => {},
  retries = RETRIES,
  pauseMs = PAUSE_MS,
  timeoutMs = TIMEOUT_MS,
}) {
  const origin = platformOrigin(platformUrl);
  const stamped = stampFromGithub(await readReport({ reportPath, report, expectSha256 }), env);
  const checked = validateReport(stamped);
  if (!checked.ok) throw new Error(`the report is not valid and was not sent. ${checked.errors[0]}`);

  const bytes = serialise(stamped);
  const sha256 = bodySha256(bytes);
  const audience = audienceFor(origin, bytes);
  const target = `${origin}${REPORT_PATH}`;
  log(`Report for ${stamped.repository} at ${stamped.sha}: ${bytes.length} bytes, sha256 ${sha256}.`);

  let last = null;
  let failure = null;
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    if (attempt > 1) {
      const pause = pauseBefore(attempt, pauseMs);
      log(`Waiting ${pause} ms, then try ${attempt} of ${retries + 1} with a new identity token.`);
      await sleep(pause);
    }
    let token;
    try {
      token = await requestOidcToken({ audience, env, fetch, timeoutMs });
    } catch (error) {
      if (!error.retryable) throw error;
      failure = error;
      log(`Try ${attempt}: ${error.message}.`);
      continue;
    }
    const claims = decodeClaims(token);
    if (claims.aud !== audience) throw new Error('the identity token was issued for a different audience than this report, so it was not sent');
    if (expectWorkflowRef && !String(claims.job_workflow_ref ?? '').includes(expectWorkflowRef)) {
      throw new Error(`this job was not started by the expected workflow ${expectWorkflowRef}, so the report was not sent`);
    }

    log(`Try ${attempt}: sending to ${target}.`);
    let response;
    try {
      response = await fetch(target, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: bytes,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (isRedirectRefusal(error)) throw new Error('the platform answered with a redirect. A redirect is never followed with an identity token, so the report was not sent');
      failure = retryable(error?.name === 'TimeoutError' ? `the platform did not answer within ${timeoutMs} ms` : 'the platform could not be reached', error);
      log(`Try ${attempt}: ${failure.message}.`);
      continue;
    }
    if (response.status >= 300 && response.status < 400) {
      throw new Error(`the platform answered with a redirect (status ${response.status}). A redirect is never followed with an identity token, so the report was not sent`);
    }

    let text = '';
    try {
      text = (await response.text()).slice(0, 64 * 1024);
    } catch {
      text = '';
    }
    let answer = null;
    try {
      answer = JSON.parse(text);
    } catch {
      answer = null;
    }
    const accepted = response.status === 200 && answer?.accepted === true;
    // 409 is final: DUPLICATE (already held) or a reason the platform keeps nothing now (the task is
    // closed, or it took its most reports for 24 hours). The reason is printed, for the contributor to read.
    const code = typeof answer?.error?.code === 'string' ? answer.error.code : null;
    const duplicate = response.status === 409 && (code === null || code === 'DUPLICATE');
    const reportId = (accepted || duplicate) && (typeof answer?.reportId === 'string' || typeof answer?.reportId === 'number') ? String(answer.reportId) : null;
    let message;
    if (accepted) message = 'the platform took the report';
    else if (duplicate) message = 'the platform already holds this report';
    else if (response.status === 409) message = plainMessage(text, [token, env?.ACTIONS_ID_TOKEN_REQUEST_TOKEN]) || 'the platform keeps no report for this task now';
    else if (response.status === 200) message = 'the platform answered 200 without saying the report was taken';
    else message = plainMessage(text, [token, env?.ACTIONS_ID_TOKEN_REQUEST_TOKEN]) || `the platform answered with status ${response.status}`;
    last = { ok: accepted || response.status === 409, status: response.status, accepted, duplicate, reportId, sha256, message, attempts: attempt };
    if (!RETRY_STATUSES.has(response.status)) return last;
    failure = null;
    log(`Try ${attempt}: the platform answered with status ${response.status}.`);
  }
  if (last) return last;
  throw new Error(`${failure?.message ?? 'the platform could not be reached'} after ${retries + 1} tries, so the report was not sent`);
}
