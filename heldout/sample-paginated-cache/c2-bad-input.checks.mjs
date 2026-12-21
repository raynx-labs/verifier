// HELD OUT. Criterion C2: wrong input is refused with status 400, and the inventory service is left alone.

import { SETTINGS, assertPage, assertRefused, getItems, inventoryStats, resetInventory } from './checks-lib.mjs';

const refused = (name, query) => ({
  name,
  async run(t) {
    await resetInventory(t, { items: 45 });
    assertRefused(t, await getItems(t, query));
  },
});

export default [
  refused('page zero is refused', '?page=0'),
  refused('a negative page is refused', '?page=-1'),
  refused('a page that is not a whole number is refused', '?page=1.5'),
  refused('a page that is not a number is refused', '?page=two'),
  refused('an empty page value is refused', '?page='),
  refused('a page size of zero is refused', '?pageSize=0'),
  refused('a page size above the configured limit is refused', `?pageSize=${SETTINGS.maxPageSize + 1}`),
  refused('a parameter given more than once is refused', '?page=1&page=2'),
  {
    name: 'the largest allowed page size is accepted',
    async run(t) {
      await resetInventory(t, { items: 45 });
      const size = SETTINGS.maxPageSize;
      assertPage(t, await getItems(t, `?page=1&pageSize=${size}`), { page: 1, pageSize: size, total: 45, totalPages: 1, first: 1, count: 45 });
    },
  },
  {
    name: 'a refused request does not call the inventory service',
    async run(t) {
      await resetInventory(t, { items: 45 });
      for (const query of ['?page=0', '?page=abc', '?pageSize=0', `?pageSize=${SETTINGS.maxPageSize + 1}`, '?pageSize=2&pageSize=3']) {
        const answer = await getItems(t, query);
        t.assert.equal(answer.status, 400);
      }
      t.assert.equal((await inventoryStats(t)).reads, 0);
    },
  },
];
