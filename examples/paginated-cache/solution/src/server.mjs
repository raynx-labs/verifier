// Starts the service over HTTP.
//
//   PORT=3000 UPSTREAM_URL=http://127.0.0.1:4000 node src/server.mjs
//
// All of the behaviour is in src/app.mjs. This file reads the settings, turns each HTTP request
// into a call of app.handle() and sends the answer back.

import { createServer } from 'node:http';
import { createApp } from './app.mjs';
import { fromEnvironment } from './config.mjs';
import { errorAnswer } from './http.mjs';
import { createInventoryClient } from './inventory-client.mjs';

const MAX_BODY_BYTES = 64 * 1024;

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('The request body is too large.'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

const config = fromEnvironment(process.env);
const inventory = createInventoryClient({ baseUrl: config.upstreamUrl, timeoutMs: config.upstreamTimeoutMs });
const app = createApp({ inventory, clock: { now: () => Date.now() }, config });

const server = createServer(async (request, response) => {
  let answer;
  try {
    const body = await readBody(request);
    answer = await app.handle({ method: request.method, url: request.url, body });
  } catch (error) {
    console.error('The request could not be handled:', error);
    answer = errorAnswer(500, 'The request could not be handled.');
  }
  response.writeHead(answer.status, answer.headers);
  response.end(answer.body);
});

server.listen(config.port, () => {
  console.error(`Listening on port ${config.port}.`);
});
