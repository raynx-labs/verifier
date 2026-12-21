// Tests for the whole request path without a socket: createApp with a stand-in inventory and clock.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../src/app.mjs';
import { withDefaults } from '../src/config.mjs';
import { UpstreamError } from '../src/inventory-client.mjs';

const quiet = { error() {} };

function setUp({ count = 45, config = {} } = {}) {
  let now = 1_000;
  const items = Array.from({ length: count }, (_, index) => ({ id: `item-${index + 1}`, name: `Item ${index + 1}`, createdAt: index }));
  const inventory = {
    reads: 0,
    failNext: false,
    async listPage({ offset, limit }) {
      inventory.reads += 1;
      if (inventory.failNext) {
        inventory.failNext = false;
        throw new UpstreamError('down');
      }
      return { items: items.slice(offset, offset + limit), total: items.length };
    },
    async insert({ name }) {
      const item = { id: `item-${items.length + 1}`, name, createdAt: now };
      items.push(item);
      return item;
    },
  };
  const clock = { now: () => now, advance: (ms) => (now += ms) };
  const app = createApp({ inventory, clock, config: withDefaults({ cacheTtlMs: 100, ...config }), logger: quiet });
  const call = async (method, url, body = '') => {
    const answer = await app.handle({ method, url, body });
    return { status: answer.status, headers: answer.headers, data: JSON.parse(answer.body) };
  };
  return { call, clock, inventory };
}

test('GET /healthz answers 200 without touching the inventory', async () => {
  const { call, inventory } = setUp();
  assert.equal((await call('GET', '/healthz')).status, 200);
  assert.equal(inventory.reads, 0);
});

test('a page is read once inside the cache lifetime and again after it', async () => {
  const { call, clock, inventory } = setUp();
  assert.equal((await call('GET', '/items?page=2&pageSize=10')).headers['x-cache'], 'miss');
  clock.advance(99);
  assert.equal((await call('GET', '/items?page=2&pageSize=10')).headers['x-cache'], 'hit');
  clock.advance(1);
  assert.equal((await call('GET', '/items?page=2&pageSize=10')).headers['x-cache'], 'miss');
  assert.equal(inventory.reads, 2);
});

test('wrong input is answered with 400 before the inventory is asked', async () => {
  const { call, inventory } = setUp({ config: { maxPageSize: 50 } });
  for (const url of ['/items?page=0', '/items?pageSize=51', '/items?page=1&page=2']) {
    const answer = await call('GET', url);
    assert.equal(answer.status, 400, url);
    assert.equal(typeof answer.data.error, 'string');
  }
  assert.equal(inventory.reads, 0);
});

test('a failing inventory is answered with 502, and the failure is not kept', async () => {
  const { call, inventory } = setUp();
  inventory.failNext = true;
  assert.equal((await call('GET', '/items')).status, 502);
  assert.equal((await call('GET', '/items')).status, 200);
  assert.equal(inventory.reads, 2);
});

test('adding an item answers 201 and clears the cached pages', async () => {
  const { call } = setUp({ count: 3 });
  assert.equal((await call('GET', '/items')).data.total, 3);
  const created = await call('POST', '/items', '{"name":"Lamp"}');
  assert.equal(created.status, 201);
  assert.equal(created.data.item.name, 'Lamp');
  assert.equal((await call('GET', '/items')).data.total, 4);
});

test('other paths answer 404 and other methods on /items answer 405', async () => {
  const { call } = setUp();
  assert.equal((await call('GET', '/nothing-here')).status, 404);
  assert.equal((await call('DELETE', '/items')).status, 405);
});
