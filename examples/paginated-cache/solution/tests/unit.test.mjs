// Unit tests for the parts behind the endpoint: input checks, settings and the page cache.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fromEnvironment, withDefaults } from '../src/config.mjs';
import { createPageCache } from '../src/services/page-cache.mjs';
import { createItemsService } from '../src/services/items.service.mjs';
import { InputError, parseNewItem, parsePageQuery } from '../src/validation.mjs';

const LIMITS = { defaultPageSize: 20, maxPageSize: 50 };
const query = (text) => new URLSearchParams(text);

function fakeClock() {
  let now = 5_000;
  return { now: () => now, advance: (ms) => (now += ms) };
}

test('parsePageQuery uses the defaults when nothing is given', () => {
  assert.deepEqual(parsePageQuery(query(''), LIMITS), { page: 1, pageSize: 20 });
});

test('parsePageQuery reads whole numbers from 1 upward', () => {
  assert.deepEqual(parsePageQuery(query('page=3&pageSize=50'), LIMITS), { page: 3, pageSize: 50 });
});

test('parsePageQuery refuses anything else, and says which value is wrong', () => {
  for (const text of ['page=0', 'page=-1', 'page=1.5', 'page=two', 'page=', 'pageSize=0', 'pageSize=51', 'page=1&page=2']) {
    assert.throws(() => parsePageQuery(query(text), LIMITS), (error) => error instanceof InputError && /page/.test(error.message), text);
  }
});

test('parseNewItem trims the name and refuses a body without one', () => {
  assert.deepEqual(parseNewItem('{"name":"  Lamp  "}'), { name: 'Lamp' });
  for (const body of ['', 'not json', '[]', 'null', '{}', '{"name":""}', '{"name":7}', JSON.stringify({ name: 'x'.repeat(201) })]) {
    assert.throws(() => parseNewItem(body), InputError, body);
  }
});

test('withDefaults fills in missing settings and refuses impossible ones', () => {
  assert.equal(withDefaults({}).maxPageSize, 100);
  assert.equal(withDefaults({ maxPageSize: 30, defaultPageSize: 10 }).maxPageSize, 30);
  assert.throws(() => withDefaults({ cacheTtlMs: 0 }), /cacheTtlMs/);
  assert.throws(() => withDefaults({ defaultPageSize: 40, maxPageSize: 30 }), /defaultPageSize/);
});

test('fromEnvironment reads the variables, and a missing or empty one means the default', () => {
  const settings = fromEnvironment({ PORT: '8123', PAGE_SIZE_MAX: '50', CACHE_TTL_MS: '', UPSTREAM_URL: 'http://127.0.0.1:9000' });
  assert.deepEqual([settings.port, settings.maxPageSize, settings.cacheTtlMs, settings.upstreamUrl], [8123, 50, 30_000, 'http://127.0.0.1:9000']);
  assert.throws(() => fromEnvironment({ PAGE_SIZE_MAX: 'many' }), /maxPageSize/);
  assert.throws(() => fromEnvironment({ UPSTREAM_URL: 'not an address' }), /upstreamUrl/);
});

test('the cache serves a value until its lifetime has passed', async () => {
  const clock = fakeClock();
  const cache = createPageCache({ clock, ttlMs: 100, maxEntries: 10 });
  let loads = 0;
  const load = async () => (loads += 1);
  assert.deepEqual(await cache.get('a', load), { value: 1, hit: false });
  clock.advance(99);
  assert.deepEqual(await cache.get('a', load), { value: 1, hit: true });
  clock.advance(1);
  assert.deepEqual(await cache.get('a', load), { value: 2, hit: false });
});

test('the cache runs one load for callers that arrive together', async () => {
  const cache = createPageCache({ clock: fakeClock(), ttlMs: 100, maxEntries: 10 });
  let loads = 0;
  const load = async () => (loads += 1);
  const answers = await Promise.all([cache.get('a', load), cache.get('a', load), cache.get('a', load)]);
  assert.equal(loads, 1);
  assert.deepEqual(answers.map((a) => a.value), [1, 1, 1]);
});

test('the cache does not keep a failed load', async () => {
  const cache = createPageCache({ clock: fakeClock(), ttlMs: 100, maxEntries: 10 });
  await assert.rejects(cache.get('a', async () => {
    throw new Error('inventory down');
  }), /inventory down/);
  assert.deepEqual(await cache.get('a', async () => 'ok'), { value: 'ok', hit: false });
});

test('the cache never grows past its limit, and clear() empties it', async () => {
  const cache = createPageCache({ clock: fakeClock(), ttlMs: 100, maxEntries: 2 });
  for (const key of ['a', 'b', 'c']) await cache.get(key, async () => key);
  assert.equal(cache.size, 2);
  cache.clear();
  assert.equal(cache.size, 0);
});

test('the service drops cached pages when an item is added', async () => {
  const calls = [];
  const inventory = {
    async listPage(range) {
      calls.push(range);
      return { items: [], total: calls.length };
    },
    async insert({ name }) {
      return { id: 'item-0001', name, createdAt: 0 };
    },
  };
  const service = createItemsService({ inventory, cache: createPageCache({ clock: fakeClock(), ttlMs: 100, maxEntries: 10 }) });
  assert.equal((await service.listPage({ page: 2, pageSize: 10 })).fromCache, false);
  assert.equal((await service.listPage({ page: 2, pageSize: 10 })).fromCache, true);
  await service.addItem({ name: 'Lamp' });
  assert.equal((await service.listPage({ page: 2, pageSize: 10 })).fromCache, false);
  assert.deepEqual(calls, [{ offset: 10, limit: 10 }, { offset: 10, limit: 10 }]);
});
