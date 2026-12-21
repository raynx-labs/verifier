// A relay between unix sockets and local TCP ports. No dependencies: it runs with plain Node.
//
// Why it exists: in CI the student's service runs in a container with no network at all. The
// verifier is outside and cannot reach its port. This file runs in a second container that shares
// only the network of the first, listens on unix sockets in a folder that only the verifier and
// this container can see, and passes every connection on to 127.0.0.1:<port>. The verifier then
// speaks HTTP over those sockets.
//
//   node blackbox-relay.mjs <socket path>=<port> [<socket path>=<port> ...]
//
// It prints one line, "relay ready", when every socket is listening. It copies bytes and nothing
// else: it does not read, change or log what passes through.

import { chmodSync, realpathSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

export const RELAY_READY_LINE = 'relay ready';
const TARGET_HOST = '127.0.0.1';

/** Reads "<socket path>=<port>" arguments. Throws with a plain message when one is wrong. */
export function parseRelayArgs(args) {
  if (!Array.isArray(args) || args.length === 0) throw new Error('Give at least one <socket path>=<port>.');
  const seen = new Set();
  return args.map((arg) => {
    const at = String(arg).lastIndexOf('=');
    const socketPath = at > 0 ? String(arg).slice(0, at) : '';
    const port = at > 0 ? Number(String(arg).slice(at + 1)) : NaN;
    if (!socketPath.startsWith('/') || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Not a <socket path>=<port> pair: ${arg}`);
    if (seen.has(socketPath)) throw new Error(`The socket path is given twice: ${socketPath}`);
    seen.add(socketPath);
    return { socketPath, port };
  });
}

/**
 * Starts one listening socket per pair.
 * @param {{ socketPath: string, port: number }[]} pairs
 * @param {{ host?: string }} [options]
 * @returns {Promise<{ close: () => Promise<void> }>}
 */
export async function startRelay(pairs, { host = TARGET_HOST } = {}) {
  const servers = [];
  const open = new Set();
  for (const { socketPath, port } of pairs) {
    const server = createServer((client) => {
      const target = connect({ host, port });
      open.add(client).add(target);
      const end = () => {
        client.destroy();
        target.destroy();
        open.delete(client);
        open.delete(target);
      };
      // Nobody listening on the port, or either side going away, ends both sides. Nothing is retried here.
      client.on('error', end);
      target.on('error', end);
      client.on('close', end);
      target.on('close', end);
      client.pipe(target);
      target.pipe(client);
    });
    rmSync(socketPath, { force: true });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });
    // The verifier runs under another user than this relay. The folder around the socket is what keeps others out.
    chmodSync(socketPath, 0o666);
    servers.push({ server, socketPath });
  }
  return {
    async close() {
      for (const socket of open) socket.destroy();
      await Promise.all(servers.map(({ server, socketPath }) => new Promise((resolve) => {
        server.close(() => {
          rmSync(socketPath, { force: true });
          resolve();
        });
      })));
    },
  };
}

async function main() {
  let relay;
  try {
    relay = await startRelay(parseRelayArgs(process.argv.slice(2)));
  } catch (error) {
    process.stderr.write(`relay: ${error.message}\n`);
    process.exit(2);
  }
  process.stdout.write(`${RELAY_READY_LINE}\n`);
  const stop = () => {
    relay.close().then(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

function startedDirectly() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (startedDirectly()) main();
