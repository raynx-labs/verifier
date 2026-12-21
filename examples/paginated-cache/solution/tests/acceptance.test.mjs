// The acceptance harness for this task. Run it with:  npm test
//
// It starts the fake inventory service from dev/fake-upstream.mjs and your service from
// src/server.mjs, each as its own process, and talks to your service over HTTP. That is also how
// the studio checks your work, so nothing here reaches into your code.
//
// It checks the plain case of every acceptance criterion in PROBLEM.md, so you can see where you
// stand while you work. It comes with the task: do not change it. Add your own tests in other
// files next to it.
//
// Passing this file is not the whole check. When you push, the studio runs its own checks for the
// same criteria on your commit. They try more cases than these: the edges, wrong input, expiry,
// several requests at the same time, and they count your calls to the inventory service. Read each
// criterion as a rule to meet in full.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const READY_WITHIN_MS = 10_000;

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function answers(url) {
  try {
    return (await fetch(url)).status;
  } catch {
    return 0;
  }
}

async function waitFor(url, what) {
  const deadline = Date.now() + READY_WITHIN_MS;
  while (Date.now() < deadline) {
    if ((await answers(url)) === 200) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`${what} did not answer ${url} with status 200 within ${READY_WITHIN_MS / 1000} seconds`);
}

/** Starts both processes for one test and stops them when the test ends. */
async function setUp(t, { items = 45 } = {}) {
  const upstreamPort = await freePort();
  const servicePort = await freePort();
  const upstreamUrl = `http://127.0.0.1:${upstreamPort}`;
  const base = `http://127.0.0.1:${servicePort}`;
  const env = { PATH: process.env.PATH, FAKE_UPSTREAM_ITEMS: String(items) };
  const upstream = spawn(process.execPath, ['dev/fake-upstream.mjs'], { cwd: ROOT, env: { ...env, PORT: String(upstreamPort) }, stdio: 'ignore' });
  const service = spawn(process.execPath, ['src/server.mjs'], { cwd: ROOT, env: { ...env, PORT: String(servicePort), UPSTREAM_URL: upstreamUrl }, stdio: 'ignore' });
  t.after(() => {
    upstream.kill();
    service.kill();
  });
  await waitFor(`${upstreamUrl}/inventory?offset=0&limit=1`, 'The fake inventory service');
  await waitFor(`${base}/healthz`, 'Your service');
  return base;
}

async function call(base, method, path, payload) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: payload === undefined ? {} : { 'content-type': 'application/json' },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    assert.fail(`${method} ${path} must answer JSON`);
  }
  return { status: response.status, headers: Object.fromEntries(response.headers), data };
}

test('C1: the first page holds the default number of items and reports the totals', async (t) => {
  const base = await setUp(t);
  const { status, data } = await call(base, 'GET', '/items');
  assert.equal(status, 200);
  assert.equal(data.items.length, 20);
  assert.deepEqual([data.page, data.pageSize, data.total, data.totalPages], [1, 20, 45, 3]);
  assert.equal(data.items[0].name, 'Item 1');
});

test('C1: page and pageSize choose the slice', async (t) => {
  const base = await setUp(t);
  const { status, data } = await call(base, 'GET', '/items?page=2&pageSize=10');
  assert.equal(status, 200);
  assert.deepEqual(data.items.map((item) => item.name), ['Item 11', 'Item 12', 'Item 13', 'Item 14', 'Item 15', 'Item 16', 'Item 17', 'Item 18', 'Item 19', 'Item 20']);
  assert.deepEqual([data.page, data.pageSize, data.total, data.totalPages], [2, 10, 45, 5]);
});

test('C2: a page that is not a number is refused with 400 and a message', async (t) => {
  const base = await setUp(t);
  const { status, data } = await call(base, 'GET', '/items?page=abc');
  assert.equal(status, 400);
  assert.equal(typeof data.error, 'string');
  assert.ok(data.error.length > 0);
});

test('C3: the same page asked twice is answered from the cache the second time', async (t) => {
  const base = await setUp(t);
  const first = await call(base, 'GET', '/items?page=1&pageSize=10');
  const second = await call(base, 'GET', '/items?page=1&pageSize=10');
  assert.equal(first.headers['x-cache'], 'miss');
  assert.equal(second.headers['x-cache'], 'hit');
  assert.deepEqual(second.data, first.data);
});

test('C4: two identical requests at the same time both get the full answer', async (t) => {
  const base = await setUp(t);
  const [first, second] = await Promise.all([call(base, 'GET', '/items?page=1&pageSize=5'), call(base, 'GET', '/items?page=1&pageSize=5')]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(second.data, first.data);
});

test('C5: a new item is stored and shows in the list', async (t) => {
  const base = await setUp(t, { items: 3 });
  const created = await call(base, 'POST', '/items', { name: 'Fresh item' });
  assert.equal(created.status, 201);
  assert.equal(created.data.item.name, 'Fresh item');
  const { data } = await call(base, 'GET', '/items');
  assert.equal(data.total, 4);
  assert.equal(data.items.at(-1).name, 'Fresh item');
});

test('an unknown path answers 404', async (t) => {
  const base = await setUp(t, { items: 1 });
  const { status } = await call(base, 'GET', '/nothing-here');
  assert.equal(status, 404);
});
