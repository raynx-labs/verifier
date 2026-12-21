// HELD OUT. Criterion C3: a repeated read comes from the cache for its lifetime and not longer.
//
// The service is a separate process, so these checks use real time. The manifest gives the service
// a short lifetime (SETTINGS.cacheTtlMs). Two rules keep the timing honest on a slow machine:
//   1. "After the lifetime" always sleeps for the lifetime plus a wide margin. A sleep is never
//      shorter than asked, so a slow machine only makes this side safer.
//   2. "Inside the lifetime" measures how long the requests took. Only when they took less than
//      half the lifetime is the result judged; otherwise the attempt is repeated with a fresh page.

import { SETTINGS, getItems, inventoryStats, resetInventory, withRetries } from './checks-lib.mjs';

const TTL = SETTINGS.cacheTtlMs;
const QUICK_ENOUGH = TTL / 2;
const WELL_AFTER = TTL + 500;

export default [
  {
    name: 'a repeated request inside the lifetime does not call the inventory service again',
    async run(t) {
      await withRetries(t, async (attempt) => {
        await resetInventory(t, { items: 45 });
        const query = `?page=1&pageSize=${20 + attempt}`;
        const started = Date.now();
        const first = await getItems(t, query);
        const second = await getItems(t, query);
        if (Date.now() - started > QUICK_ENOUGH) return false;
        t.assert.equal(first.status, 200);
        t.assert.equal(second.status, 200);
        t.assert.equal((await inventoryStats(t)).reads, 1);
        return true;
      });
    },
  },
  {
    name: 'the header x-cache says miss for the first answer and hit for the repeated one',
    async run(t) {
      await withRetries(t, async (attempt) => {
        await resetInventory(t, { items: 45 });
        const query = `?page=2&pageSize=${20 + attempt}`;
        const started = Date.now();
        const first = await getItems(t, query);
        const second = await getItems(t, query);
        if (Date.now() - started > QUICK_ENOUGH) return false;
        t.assert.equal(first.headers['x-cache'], 'miss');
        t.assert.equal(second.headers['x-cache'], 'hit');
        t.assert.deepEqual(second.data, first.data);
        return true;
      });
    },
  },
  {
    name: 'another page and another page size are read on their own',
    async run(t) {
      await resetInventory(t, { items: 45 });
      for (const query of ['?page=1&pageSize=30', '?page=2&pageSize=30', '?page=1&pageSize=31']) {
        const answer = await getItems(t, query);
        t.assert.equal(answer.status, 200);
        t.assert.equal(answer.headers['x-cache'], 'miss');
      }
      t.assert.equal((await inventoryStats(t)).reads, 3);
    },
  },
  {
    name: 'after the lifetime has passed the inventory service is called again',
    async run(t) {
      await resetInventory(t, { items: 45 });
      const query = '?page=1&pageSize=32';
      t.assert.equal((await getItems(t, query)).status, 200);
      await t.sleep(WELL_AFTER);
      const later = await getItems(t, query);
      t.assert.equal(later.status, 200);
      t.assert.equal(later.headers['x-cache'], 'miss');
      t.assert.equal((await inventoryStats(t)).reads, 2);
    },
  },
  {
    name: 'the lifetime counts from the read of the page, and using the page does not extend it',
    async run(t) {
      await withRetries(t, async (attempt) => {
        await resetInventory(t, { items: 45 });
        const query = `?page=1&pageSize=${33 + attempt}`;
        const started = Date.now();
        await getItems(t, query);
        await t.sleep(TTL / 2);
        await getItems(t, query);
        const usedAt = Date.now() - started;
        // The second request must have landed well inside the lifetime, or the rest proves nothing.
        if (usedAt > TTL * 0.85) return false;
        t.assert.equal((await inventoryStats(t)).reads, 1);
        await t.sleep(TTL - usedAt + 250);
        const later = await getItems(t, query);
        t.assert.equal(later.status, 200);
        t.assert.equal((await inventoryStats(t)).reads, 2);
        return true;
      });
    },
  },
];
