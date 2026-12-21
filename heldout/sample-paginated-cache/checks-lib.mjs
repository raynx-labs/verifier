// HELD OUT. Shared by the check files of the sample task "paginated list endpoint with a cache".
//
// The checks see the student's service only from outside: they send it HTTP requests, and they ask
// the studio's own inventory service (harness/upstream.mjs) how often it was called. Nothing here
// is ever placed where the student's code runs.

/** The settings the manifest gives the service. Keep the two in step. */
export const SETTINGS = Object.freeze({ defaultPageSize: 7, maxPageSize: 50, cacheTtlMs: 800 });
/** Names the student's own fake inventory never uses, so an answer written into the code by hand does not fit. */
export const LABEL = 'Crate';

/** Gives the inventory service a new list and sets its counters back to zero. */
export async function resetInventory(t, { items = 45, sameAge = false, delayMs = 0, failNextReads = 0 } = {}) {
  const answer = await t.harness('upstream').request({ method: 'POST', path: '/__control/reset', body: { items, label: LABEL, sameAge, delayMs, failNextReads } });
  t.assert.equal(answer.status, 200, 'the harness refused the reset');
}

/** What the inventory service has seen since the last reset: { reads, writes, calls, inFlightMax, items }. */
export async function inventoryStats(t) {
  const answer = await t.harness('upstream').request({ path: '/__control/stats' });
  t.assert.equal(answer.status, 200, 'the harness refused to give its counters');
  return answer.json();
}

function parsed(t, answer) {
  let data;
  try {
    data = answer.json();
  } catch {
    t.assert.fail('the answer body must be valid JSON');
  }
  return { status: answer.status, headers: answer.headers, data };
}

export async function getItems(t, query = '') {
  return parsed(t, await t.request({ path: `/items${query}` }));
}

export async function postItem(t, body) {
  return parsed(t, await t.request({ method: 'POST', path: '/items', body, headers: { 'content-type': 'application/json' } }));
}

export function assertPage(t, answer, { page, pageSize, total, totalPages, first, count }) {
  t.assert.equal(answer.status, 200);
  t.assert.ok(Array.isArray(answer.data.items), 'items must be a list');
  t.assert.equal(answer.data.items.length, count);
  t.assert.deepEqual([answer.data.page, answer.data.pageSize, answer.data.total, answer.data.totalPages], [page, pageSize, total, totalPages]);
  t.assert.deepEqual(answer.data.items.map((item) => item.name), Array.from({ length: count }, (_, index) => `${LABEL} ${first + index}`));
}

/** The usual 400 answer: the right status, and a message a person can read. */
export function assertRefused(t, answer) {
  t.assert.equal(answer.status, 400);
  t.assert.equal(typeof answer.data?.error, 'string');
  t.assert.ok(answer.data.error.trim().length > 0, 'the error message must not be empty');
}

/**
 * Runs `attempt(number)` up to three times. An attempt returns false when the machine was too slow
 * for its own timing to mean anything (it measures that itself), and the next attempt then starts
 * from a clean state. An attempt that throws fails the check at once: only a measured delay earns a
 * second try, never a wrong answer.
 */
export async function withRetries(t, attempt) {
  for (let number = 1; number <= 3; number++) {
    if ((await attempt(number)) !== false) return;
    t.note(`attempt ${number} was too slow to judge and was repeated`);
  }
  t.assert.fail('the machine was too slow to judge this three times in a row');
}
