// A very small web service for the rolling update task. No dependencies.
//
//   GET /healthz   200 as long as the process runs (liveness)
//   GET /readyz    200 once warm-up is over, 503 while starting or stopping (readiness)
//   GET /          the answer the prober asks for; 503 until the service is ready
//
// On SIGTERM the service keeps answering for a short drain window, so requests that were
// already on their way to this pod still get an answer, and then it closes.

import http from 'node:http';

const PORT = Number(process.env.PORT ?? 8080);
// Inside a container the service must listen on every interface, or the Service cannot reach it.
const HOST = process.env.HOST ?? '0.0.0.0';
const WARMUP_MS = Number(process.env.WARMUP_MS ?? 1500);
const DRAIN_MS = Number(process.env.DRAIN_MS ?? 5000);
const FORCE_EXIT_MS = Number(process.env.FORCE_EXIT_MS ?? 10000);
const VERSION = process.env.APP_VERSION ?? 'dev';

const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const HTTP_UNAVAILABLE = 503;

let ready = false;
let stopping = false;

function log(event, extra = {}) {
  process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), event, version: VERSION, ...extra })}\n`);
}

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

const routes = {
  '/healthz': () => [HTTP_OK, { status: 'alive' }],
  '/readyz': () => (ready && !stopping ? [HTTP_OK, { status: 'ready' }] : [HTTP_UNAVAILABLE, { status: stopping ? 'stopping' : 'starting' }]),
  '/': () => (ready ? [HTTP_OK, { message: 'hello', version: VERSION }] : [HTTP_UNAVAILABLE, { status: 'starting' }]),
};

const server = http.createServer((req, res) => {
  const path = (req.url ?? '/').split('?')[0];
  const route = routes[path];
  if (!route) {
    send(res, HTTP_NOT_FOUND, { error: 'not found' });
    return;
  }
  const [status, body] = route();
  send(res, status, body);
});

server.listen(PORT, HOST, () => {
  log('listening', { port: server.address().port });
  setTimeout(() => {
    ready = true;
    log('ready');
  }, WARMUP_MS);
});

function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log('stopping', { signal, drainMs: DRAIN_MS });
  // Keep answering while the cluster takes this pod out of the Service, then stop.
  setTimeout(() => {
    server.close(() => {
      log('stopped');
      process.exit(0);
    });
    server.closeIdleConnections();
  }, DRAIN_MS);
  // Never hang past the grace period the Deployment gives the pod.
  setTimeout(() => process.exit(1), DRAIN_MS + FORCE_EXIT_MS).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
