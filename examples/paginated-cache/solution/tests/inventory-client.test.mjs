// Tests for the inventory client with a stand-in for fetch: what it asks for, and what it makes of each kind of answer.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { UpstreamError, createInventoryClient } from '../src/inventory-client.mjs';

const BASE = 'http://inventory.invalid';

function clientWith(respond) {
  const seen = [];
  const fetchFn = async (url, init) => {
    seen.push({ url: String(url), method: init.method, body: init.body });
    return respond();
  };
  return { seen, client: createInventoryClient({ baseUrl: BASE, timeoutMs: 1000, fetchFn }) };
}

const answer = (status, payload) => ({ ok: status >= 200 && status < 300, status, json: async () => payload });

test('listPage asks for one slice by offset and limit and returns items and total', async () => {
  const { client, seen } = clientWith(() => answer(200, { items: [{ id: 'a' }], total: 9 }));
  assert.deepEqual(await client.listPage({ offset: 20, limit: 10 }), { items: [{ id: 'a' }], total: 9 });
  assert.deepEqual(seen, [{ url: `${BASE}/inventory?offset=20&limit=10`, method: 'GET', body: undefined }]);
});

test('insert sends the name as JSON and returns the new item', async () => {
  const { client, seen } = clientWith(() => answer(201, { item: { id: 'b', name: 'Lamp' } }));
  assert.deepEqual(await client.insert({ name: 'Lamp' }), { id: 'b', name: 'Lamp' });
  assert.deepEqual(seen, [{ url: `${BASE}/inventory`, method: 'POST', body: '{"name":"Lamp"}' }]);
});

test('a failing status, an unreachable service and a wrong answer all become an UpstreamError', async () => {
  await assert.rejects(clientWith(() => answer(503, {})).client.listPage({ offset: 0, limit: 1 }), UpstreamError);
  await assert.rejects(clientWith(() => {
    throw new TypeError('fetch failed');
  }).client.listPage({ offset: 0, limit: 1 }), UpstreamError);
  await assert.rejects(clientWith(() => answer(200, { items: 'none' })).client.listPage({ offset: 0, limit: 1 }), UpstreamError);
  await assert.rejects(clientWith(() => answer(201, {})).client.insert({ name: 'Lamp' }), UpstreamError);
  await assert.rejects(clientWith(() => ({ ok: true, status: 200, json: async () => JSON.parse('not json') })).client.listPage({ offset: 0, limit: 1 }), UpstreamError);
});
