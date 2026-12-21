// Tests for the controller alone, with a stand-in service: what it reads from the request and how it shapes the answer.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createItemsController } from '../src/controllers/items.controller.mjs';
import { InputError } from '../src/validation.mjs';

const LIMITS = { defaultPageSize: 20, maxPageSize: 50 };

function setUp({ fromCache = false } = {}) {
  const seen = [];
  const service = {
    async listPage(query) {
      seen.push(query);
      return { page: { items: [], page: query.page, pageSize: query.pageSize, total: 0, totalPages: 0 }, fromCache };
    },
    async addItem({ name }) {
      seen.push({ name });
      return { id: 'item-0001', name, createdAt: 0 };
    },
  };
  return { seen, controller: createItemsController({ service, config: LIMITS }) };
}

test('list passes the parsed page to the service and marks a fresh answer as a miss', async () => {
  const { controller, seen } = setUp();
  const answer = await controller.list(new URLSearchParams('page=2&pageSize=5'));
  assert.deepEqual(seen, [{ page: 2, pageSize: 5 }]);
  assert.equal(answer.status, 200);
  assert.equal(answer.headers['x-cache'], 'miss');
  assert.deepEqual(JSON.parse(answer.body), { items: [], page: 2, pageSize: 5, total: 0, totalPages: 0 });
});

test('list marks an answer from the cache as a hit', async () => {
  const { controller } = setUp({ fromCache: true });
  assert.equal((await controller.list(new URLSearchParams(''))).headers['x-cache'], 'hit');
});

test('list refuses a wrong page before the service is called', async () => {
  const { controller, seen } = setUp();
  await assert.rejects(controller.list(new URLSearchParams('page=0')), InputError);
  assert.deepEqual(seen, []);
});

test('create answers 201 with the stored item, and refuses a body without a name', async () => {
  const { controller, seen } = setUp();
  const answer = await controller.create('{"name":"Lamp"}');
  assert.equal(answer.status, 201);
  assert.equal(JSON.parse(answer.body).item.name, 'Lamp');
  await assert.rejects(controller.create('{}'), InputError);
  assert.deepEqual(seen, [{ name: 'Lamp' }]);
});
