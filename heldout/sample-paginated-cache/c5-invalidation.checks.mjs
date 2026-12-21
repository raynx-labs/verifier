// HELD OUT. Criterion C5: a write reaches the inventory service and clears every cached page.

import { LABEL, SETTINGS, assertRefused, getItems, inventoryStats, postItem, resetInventory, withRetries } from './checks-lib.mjs';

export default [
  {
    name: 'a new item is sent to the inventory service and answered with status 201',
    async run(t) {
      await resetInventory(t, { items: 3 });
      const created = await postItem(t, { name: 'Fresh crate' });
      t.assert.equal(created.status, 201);
      t.assert.equal(created.data.item?.name, 'Fresh crate');
      t.assert.equal(typeof created.data.item?.id, 'string');
      t.assert.equal((await inventoryStats(t)).writes, 1);
    },
  },
  {
    name: 'a page that was read before the write shows the new item afterwards',
    async run(t) {
      await resetInventory(t, { items: 3 });
      const before = await getItems(t, '?page=1&pageSize=10');
      t.assert.equal(before.data.total, 3);
      t.assert.equal((await postItem(t, { name: 'Fresh crate' })).status, 201);
      const after = await getItems(t, '?page=1&pageSize=10');
      t.assert.equal(after.status, 200);
      t.assert.equal(after.data.total, 4);
      t.assert.deepEqual(after.data.items.map((item) => item.name), [`${LABEL} 1`, `${LABEL} 2`, `${LABEL} 3`, 'Fresh crate']);
    },
  },
  {
    name: 'a write clears every cached page, not only the first one',
    async run(t) {
      await resetInventory(t, { items: 4 });
      for (const query of ['?page=1&pageSize=2', '?page=2&pageSize=2', '?page=1&pageSize=4']) t.assert.equal((await getItems(t, query)).status, 200);
      t.assert.equal((await postItem(t, { name: 'Fresh crate' })).status, 201);
      for (const query of ['?page=1&pageSize=2', '?page=2&pageSize=2', '?page=1&pageSize=4']) {
        const answer = await getItems(t, query);
        t.assert.equal(answer.status, 200);
        t.assert.equal(answer.data.total, 5);
      }
      t.assert.equal((await inventoryStats(t)).reads, 6);
    },
  },
  {
    name: 'a body that is not JSON is refused with status 400 and nothing is sent on',
    async run(t) {
      await resetInventory(t, { items: 3 });
      assertRefused(t, await postItem(t, 'this is not JSON'));
      t.assert.equal((await inventoryStats(t)).writes, 0);
    },
  },
  {
    name: 'a body without a name text is refused with status 400 and nothing is sent on',
    async run(t) {
      await resetInventory(t, { items: 3 });
      for (const body of [{}, { name: '' }, { name: 7 }, [], 'null']) assertRefused(t, await postItem(t, body));
      t.assert.equal((await inventoryStats(t)).writes, 0);
    },
  },
  {
    name: 'a refused write leaves the cached pages in place',
    async run(t) {
      await withRetries(t, async (attempt) => {
        await resetInventory(t, { items: 3 });
        const query = `?page=1&pageSize=${5 + attempt}`;
        const started = Date.now();
        t.assert.equal((await getItems(t, query)).status, 200);
        assertRefused(t, await postItem(t, { name: '' }));
        const again = await getItems(t, query);
        // Slower than half the cache lifetime: the page may have expired by itself, so this proves nothing.
        if (Date.now() - started > SETTINGS.cacheTtlMs / 2) return false;
        t.assert.equal(again.headers['x-cache'], 'hit');
        t.assert.equal((await inventoryStats(t)).reads, 1);
        return true;
      });
    },
  },
];
