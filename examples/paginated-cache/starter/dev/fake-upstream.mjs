// A stand-in for the inventory service, for your own machine. It comes with the task: do not change it.
//
//   PORT=4000 node dev/fake-upstream.mjs
//
// Your service reads its items from the inventory service and sends new items to it. The real one
// is not reachable from your machine, so this file answers in the same way:
//
//   GET  /inventory?offset=O&limit=L   ->  200 { "items": [ { "id", "name", "createdAt" }, ... ], "total": N }
//        `items` are in a fixed order, oldest first. `total` counts every item, not only this slice.
//        `offset` is 0 or more and `limit` is from 1 to 1000; anything else is answered with status 400.
//   POST /inventory  { "name": "..." }  ->  201 { "item": { "id", "name", "createdAt" } }
//   When it cannot answer it says so with a status of 500 or above and { "error": "..." }.
//
// Settings, all optional:
//   PORT                     the port to listen on (default 4000)
//   FAKE_UPSTREAM_ITEMS      how many items it starts with (default 45)
//   FAKE_UPSTREAM_DELAY_MS   how long it waits before each answer to a read (default 0)
//   FAKE_UPSTREAM_FAIL_READS how many of the first reads it answers with status 503 (default 0)
//
// It writes one line for every call, so you can count how often your service asked:
//   read 1: offset=0 limit=20
//
// When you push, the studio runs your service next to its own inventory service. That one behaves
// like this file, holds other items, and keeps count of your calls.

import { createServer } from 'node:http';

const numberFrom = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
};

const port = numberFrom('PORT', 4000);
const delayMs = numberFrom('FAKE_UPSTREAM_DELAY_MS', 0);
let failReads = numberFrom('FAKE_UPSTREAM_FAIL_READS', 0);
const startedAt = Date.now();
const items = Array.from({ length: numberFrom('FAKE_UPSTREAM_ITEMS', 45) }, (_, index) => ({
  id: `item-${String(index + 1).padStart(4, '0')}`,
  name: `Item ${index + 1}`,
  createdAt: startedAt - (1000 - index) * 1000,
}));
let reads = 0;
let writes = 0;

function send(response, status, payload) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(payload));
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let text = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      text += chunk;
      if (text.length > 64 * 1024) request.destroy();
    });
    request.on('end', () => resolve(text));
    request.on('error', reject);
  });
}

async function list(url, response) {
  reads += 1;
  const offset = Number(url.searchParams.get('offset'));
  const limit = Number(url.searchParams.get('limit'));
  console.error(`read ${reads}: offset=${url.searchParams.get('offset')} limit=${url.searchParams.get('limit')}`);
  if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
  if (failReads > 0) {
    failReads -= 1;
    return send(response, 503, { error: 'The inventory service is not available.' });
  }
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 1000) return send(response, 400, { error: 'offset must be 0 or more and limit must be from 1 to 1000.' });
  return send(response, 200, { items: items.slice(offset, offset + limit), total: items.length });
}

async function add(request, response) {
  writes += 1;
  console.error(`write ${writes}`);
  let data;
  try {
    data = JSON.parse(await readBody(request));
  } catch {
    return send(response, 400, { error: 'The body must be JSON.' });
  }
  if (!data || typeof data.name !== 'string' || data.name.trim() === '') return send(response, 400, { error: 'name is required.' });
  const item = { id: `item-${String(items.length + 1).padStart(4, '0')}`, name: data.name, createdAt: Date.now() };
  items.push(item);
  return send(response, 201, { item });
}

createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://fake.invalid');
  let work;
  if (request.method === 'GET' && url.pathname === '/inventory') work = list(url, response);
  else if (request.method === 'POST' && url.pathname === '/inventory') work = add(request, response);
  else work = Promise.resolve(send(response, 404, { error: 'There is nothing at this address.' }));
  work.catch(() => response.destroy());
}).listen(port, '127.0.0.1', () => {
  console.error(`The fake inventory service listens on port ${port}.`);
});
