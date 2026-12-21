// HELD OUT. Criterion C1: pages have the right items, order and totals, also at the edges.
// Every check uses a page size of its own, so no check reads a page another one put in the cache.

import { SETTINGS, assertPage, getItems, inventoryStats, resetInventory } from './checks-lib.mjs';

export default [
  {
    name: 'the first page holds the asked number of items in the order of the inventory service',
    async run(t) {
      await resetInventory(t, { items: 45 });
      assertPage(t, await getItems(t, '?page=1&pageSize=10'), { page: 1, pageSize: 10, total: 45, totalPages: 5, first: 1, count: 10 });
    },
  },
  {
    name: 'a middle page starts where the page before it ended',
    async run(t) {
      await resetInventory(t, { items: 45 });
      assertPage(t, await getItems(t, '?page=3&pageSize=9'), { page: 3, pageSize: 9, total: 45, totalPages: 5, first: 19, count: 9 });
    },
  },
  {
    name: 'the last page holds what is left',
    async run(t) {
      await resetInventory(t, { items: 45 });
      assertPage(t, await getItems(t, '?page=4&pageSize=14'), { page: 4, pageSize: 14, total: 45, totalPages: 4, first: 43, count: 3 });
    },
  },
  {
    name: 'a page past the end holds no items and still reports the totals',
    async run(t) {
      await resetInventory(t, { items: 45 });
      assertPage(t, await getItems(t, '?page=9&pageSize=15'), { page: 9, pageSize: 15, total: 45, totalPages: 3, first: 0, count: 0 });
    },
  },
  {
    name: 'an empty inventory gives an empty first page',
    async run(t) {
      await resetInventory(t, { items: 0 });
      assertPage(t, await getItems(t, '?page=1&pageSize=11'), { page: 1, pageSize: 11, total: 0, totalPages: 0, first: 0, count: 0 });
    },
  },
  {
    name: 'items that are equally old keep the order of the inventory service',
    async run(t) {
      await resetInventory(t, { items: 12, sameAge: true });
      assertPage(t, await getItems(t, '?page=2&pageSize=5'), { page: 2, pageSize: 5, total: 12, totalPages: 3, first: 6, count: 5 });
    },
  },
  {
    name: 'without parameters the page is 1 and the page size is the configured default',
    async run(t) {
      await resetInventory(t, { items: 45 });
      const size = SETTINGS.defaultPageSize;
      assertPage(t, await getItems(t, ''), { page: 1, pageSize: size, total: 45, totalPages: Math.ceil(45 / size), first: 1, count: size });
    },
  },
  {
    name: 'the inventory service is asked for the requested page only, in one call',
    async run(t) {
      await resetInventory(t, { items: 45 });
      const answer = await getItems(t, '?page=3&pageSize=4');
      t.assert.equal(answer.status, 200);
      const stats = await inventoryStats(t);
      t.assert.deepEqual(stats.calls.map(({ offset, limit }) => ({ offset, limit })), [{ offset: 8, limit: 4 }]);
    },
  },
  {
    name: 'the answer says that it is JSON',
    async run(t) {
      await resetInventory(t, { items: 3 });
      const answer = await getItems(t, '?page=1&pageSize=3');
      t.assert.equal(answer.status, 200);
      t.assert.match(answer.headers['content-type'] ?? '', /^application\/json\b/);
    },
  },
];
