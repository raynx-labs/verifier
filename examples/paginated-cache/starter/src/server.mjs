// Your work starts here. PROBLEM.md says what the service must do.
//
//   PORT=3000 UPSTREAM_URL=http://127.0.0.1:4000 node src/server.mjs
//
// The studio starts your service with exactly this command: node src/server.mjs
// It must listen on the port given in PORT and answer GET /healthz with status 200 once it is
// ready for requests. The address of the inventory service is in UPSTREAM_URL.
//
// This file answers /healthz and nothing else yet. You may add as many files under src/ as you
// like. Keep this file as the entry point.

import { createServer } from 'node:http';

const port = Number(process.env.PORT) || 3000;

const server = createServer((request, response) => {
  if (request.method === 'GET' && request.url === '/healthz') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ status: 'ok' }));
    return;
  }
  response.writeHead(501, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ error: 'Not built yet.' }));
});

server.listen(port, () => {
  console.error(`Listening on port ${port}.`);
});
