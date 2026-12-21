// HELD OUT. Criterion C4: identical requests that arrive together share one call to the inventory service.
//
// The inventory service is told to answer slowly, so the requests are certain to overlap. What is
// judged is a count kept by the inventory service (how many calls, how many at once), never a
// duration measured here.

import { getItems, inventoryStats, resetInventory, withRetries } from './checks-lib.mjs';

const TOGETHER = 20;
const SLOW_MS = 300;

export default [
  {
    name: '20 identical requests at the same time cause one call to the inventory service',
    async run(t) {
      await resetInventory(t, { items: 45, delayMs: SLOW_MS });
      const answers = await t.parallel(TOGETHER, () => getItems(t, '?page=1&pageSize=10'));
      for (const answer of answers) t.assert.equal(answer.status, 200);
      t.assert.equal((await inventoryStats(t)).reads, 1);
    },
  },
  {
    name: 'each of the 20 gets the full answer',
    async run(t) {
      await resetInventory(t, { items: 45, delayMs: SLOW_MS });
      const answers = await t.parallel(TOGETHER, () => getItems(t, '?page=2&pageSize=10'));
      for (const answer of answers) {
        t.assert.equal(answer.status, 200);
        t.assert.equal(answer.data.items.length, 10);
        t.assert.deepEqual(answer.data, answers[0].data);
      }
    },
  },
  {
    name: 'requests for different pages do not wait for each other',
    async run(t) {
      await withRetries(t, async (attempt) => {
        await resetInventory(t, { items: 45, delayMs: SLOW_MS + 100 });
        const size = 10 + attempt;
        const answers = await t.parallel(2, (index) => getItems(t, `?page=${index + 1}&pageSize=${size}`));
        for (const answer of answers) t.assert.equal(answer.status, 200);
        const stats = await inventoryStats(t);
        t.assert.equal(stats.reads, 2);
        // Two calls open at the inventory service at once means neither waited for the other. Fewer can
        // also mean this machine stalled between the two requests, so that is tried again.
        return stats.inFlightMax === 2;
      });
    },
  },
  {
    name: 'a failed call to the inventory service is answered with status 502 and a message',
    async run(t) {
      await resetInventory(t, { items: 45, failNextReads: 1 });
      const answer = await getItems(t, '?page=1&pageSize=16');
      t.assert.equal(answer.status, 502);
      t.assert.equal(typeof answer.data?.error, 'string');
    },
  },
  {
    name: 'a failed call is not kept: the next request calls the inventory service again',
    async run(t) {
      await resetInventory(t, { items: 45, failNextReads: 1 });
      const failed = await t.request({ path: '/items?page=1&pageSize=17' });
      t.assert.notEqual(failed.status, 200);
      const next = await getItems(t, '?page=1&pageSize=17');
      t.assert.equal(next.status, 200);
      t.assert.equal(next.data.items.length, 17);
      t.assert.equal((await inventoryStats(t)).reads, 2);
    },
  },
];
