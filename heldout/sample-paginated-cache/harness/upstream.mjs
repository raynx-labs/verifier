// HELD OUT. The inventory service the studio runs next to a submission of the sample task
// "paginated list endpoint with a cache". The student's service is given its address as UPSTREAM_URL.
//
// It is the same service the student knows from dev/fake-upstream.mjs, with three additions the
// checks need: it counts every call, it can be told to answer slowly or to fail, and it can be
// given a new list of items. Those additions are reachable only on the control paths below, and
// only with the token the verifier gave this process. The student's service shares a network with
// this one and can call it, so every control path asks for the token and answers 404 without it.
//
// This file must stay free of dependencies and of imports from outside its folder: only this
// folder is visible where it runs.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const PORT = Number(process.env.PORT);
const TOKEN = process.env.RX_HARNESS_TOKEN ?? '';
const HOST = '127.0.0.1';
const BASE_TIME = 1_700_000_000_000;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_LIMIT = 1000;

const state = { items: [], nextNumber: 1, label: 'Item', reads: 0, writes: 0, calls: [], inFlight: 0, inFlightMax: 0, delayMs: 0, failNextReads: 0 };

function reset({ items = 0, label = 'Item', sameAge = false, delayMs = 0, failNextReads = 0 } = {}) {
  state.label = label;
  state.items = Array.from({ length: items }, (_, index) => ({
    id: `item-${String(index + 1).padStart(4, '0')}`,
    name: `${label} ${index + 1}`,
    createdAt: sameAge ? BASE_TIME : BASE_TIME + index * 1000,
  }));
  state.nextNumber = items + 1;
  Object.assign(state, { reads: 0, writes: 0, calls: [], inFlight: 0, inFlightMax: 0, delayMs, failNextReads });
}

function send(response, status, payload) {
  const text = JSON.stringify(payload);
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
  response.end(text);
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('too large'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function holdsToken(request) {
  const given = Buffer.from(String(request.headers['x-rx-harness-token'] ?? ''));
  const wanted = Buffer.from(TOKEN);
  return TOKEN !== '' && given.length === wanted.length && timingSafeEqual(given, wanted);
}

const wholeNumber = (text) => (/^\d{1,9}$/.test(text ?? '') ? Number(text) : null);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function listInventory(url, response) {
  state.reads += 1;
  const offset = wholeNumber(url.searchParams.get('offset'));
  const limit = wholeNumber(url.searchParams.get('limit'));
  state.calls.push({ offset, limit, query: url.search.slice(0, 200) });
  state.inFlight += 1;
  state.inFlightMax = Math.max(state.inFlightMax, state.inFlight);
  try {
    if (state.delayMs > 0) await wait(state.delayMs);
    if (state.failNextReads > 0) {
      state.failNextReads -= 1;
      return send(response, 503, { error: 'The inventory service is not available.' });
    }
    if (offset === null || limit === null || limit < 1 || limit > MAX_LIMIT) return send(response, 400, { error: 'offset must be 0 or more and limit must be from 1 to 1000.' });
    return send(response, 200, { items: state.items.slice(offset, offset + limit), total: state.items.length });
  } finally {
    state.inFlight -= 1;
  }
}

async function addToInventory(request, response) {
  state.writes += 1;
  let data;
  try {
    data = JSON.parse(await readBody(request));
  } catch {
    return send(response, 400, { error: 'The body must be JSON.' });
  }
  if (!data || typeof data.name !== 'string' || data.name.trim() === '') return send(response, 400, { error: 'name is required.' });
  const item = { id: `item-${String(state.nextNumber).padStart(4, '0')}`, name: data.name, createdAt: BASE_TIME + state.nextNumber * 1000 };
  state.nextNumber += 1;
  state.items.push(item);
  return send(response, 201, { item });
}

async function control(request, url, response) {
  if (request.method === 'GET' && url.pathname === '/__control/stats') {
    return send(response, 200, { reads: state.reads, writes: state.writes, calls: state.calls, inFlightMax: state.inFlightMax, items: state.items.length });
  }
  if (request.method === 'POST' && (url.pathname === '/__control/reset' || url.pathname === '/__control/set')) {
    let data;
    try {
      data = JSON.parse((await readBody(request)) || '{}');
    } catch {
      return send(response, 400, { error: 'The body must be JSON.' });
    }
    if (url.pathname === '/__control/reset') reset(data);
    else {
      if (Number.isFinite(data.delayMs)) state.delayMs = data.delayMs;
      if (Number.isInteger(data.failNextReads)) state.failNextReads = data.failNextReads;
    }
    return send(response, 200, { ok: true });
  }
  return send(response, 404, { error: 'There is nothing at this address.' });
}

const server = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://harness.invalid');
  let work;
  if (request.method === 'GET' && url.pathname === '/__ready') {
    // Proof that this is the studio's service and not something else on its port: the token signs
    // the caller's nonce, and the token itself is never sent.
    const nonce = String(request.headers['x-rx-nonce'] ?? '');
    work = Promise.resolve(nonce && TOKEN ? send(response, 200, { ready: true, proof: createHmac('sha256', TOKEN).update(nonce).digest('hex') }) : send(response, 404, { error: 'There is nothing at this address.' }));
  } else if (url.pathname.startsWith('/__control/')) {
    work = holdsToken(request) ? control(request, url, response) : Promise.resolve(send(response, 404, { error: 'There is nothing at this address.' }));
  } else if (request.method === 'GET' && url.pathname === '/inventory') work = listInventory(url, response);
  else if (request.method === 'POST' && url.pathname === '/inventory') work = addToInventory(request, response);
  else work = Promise.resolve(send(response, 404, { error: 'There is nothing at this address.' }));
  work.catch(() => {
    if (!response.headersSent) send(response, 500, { error: 'The harness failed.' });
    else response.destroy();
  });
});

if (!Number.isInteger(PORT) || PORT < 1 || TOKEN === '') {
  process.stderr.write('upstream harness: PORT and RX_HARNESS_TOKEN are required.\n');
  process.exit(2);
}
reset({ items: 45 });
server.listen(PORT, HOST);
process.on('SIGTERM', () => server.close(() => process.exit(0)));
