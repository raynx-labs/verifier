// A weaker answer to the same task. It passes the acceptance harness in tests/ and still misses
// three criteria, which the studio's own checks find:
//   C2  page 0 and page sizes above the limit are accepted, and a repeated parameter is not noticed;
//   C4  every request calls the inventory service, even when the same call is already under way,
//       and a failing inventory service is answered with status 500 instead of 502;
//   C5  adding an item leaves the cached pages as they were.
// It is here to show what the held-out checks are for. Do not copy from it.

import { createServer } from 'node:http';

const port = Number(process.env.PORT) || 3000;
const upstream = process.env.UPSTREAM_URL || 'http://127.0.0.1:4000';
const lifetime = Number(process.env.CACHE_TTL_MS) || 30000;
const defaultPageSize = Number(process.env.PAGE_SIZE_DEFAULT) || 20;
const pages = new Map();

function send(response, status, payload, headers = {}) {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(payload));
}

async function list(searchParams, response) {
  const page = Number(searchParams.get('page') ?? 1);
  const pageSize = Number(searchParams.get('pageSize') ?? defaultPageSize);
  if (Number.isNaN(page) || Number.isNaN(pageSize) || page < 0 || pageSize < 0) return send(response, 400, { error: 'page and pageSize must be numbers.' });

  const key = `${page}:${pageSize}`;
  const cached = pages.get(key);
  if (cached && Date.now() - cached.at < lifetime) return send(response, 200, cached.data, { 'x-cache': 'hit' });

  const answer = await fetch(`${upstream}/inventory?offset=${(page - 1) * pageSize}&limit=${pageSize}`);
  if (!answer.ok) throw new Error(`inventory answered ${answer.status}`);
  const { items, total } = await answer.json();
  const data = { items, page, pageSize, total, totalPages: Math.ceil(total / pageSize) };
  pages.set(key, { at: Date.now(), data });
  return send(response, 200, data, { 'x-cache': 'miss' });
}

async function create(request, response) {
  let text = '';
  for await (const chunk of request) text += chunk;
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return send(response, 400, { error: 'The body must be JSON.' });
  }
  if (!data || typeof data.name !== 'string' || data.name.trim() === '') return send(response, 400, { error: 'name is required.' });
  const answer = await fetch(`${upstream}/inventory`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: data.name.trim() }) });
  const { item } = await answer.json();
  return send(response, 201, { item });
}

createServer((request, response) => {
  const url = new URL(request.url, 'http://app.invalid');
  let work;
  if (url.pathname === '/healthz') work = Promise.resolve(send(response, 200, { status: 'ok' }));
  else if (url.pathname !== '/items') work = Promise.resolve(send(response, 404, { error: 'Not found.' }));
  else if (request.method === 'POST') work = create(request, response);
  else work = list(url.searchParams, response);
  work.catch(() => send(response, 500, { error: 'Something went wrong.' }));
}).listen(port, () => {
  console.error(`Listening on port ${port}.`);
});
