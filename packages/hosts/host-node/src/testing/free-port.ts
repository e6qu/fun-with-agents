// A loopback port for a test to give a server whose address must be known
// before it starts (an origin in a configuration, a port a program is told).
//
// The usual trick, listening on port 0 and closing, hands back a port from the
// kernel's ephemeral range (32768 to 60999 on Linux), the same range every
// outgoing connection takes its local port from. Between the close and the
// server's listen, a browser's or a test's own connection can take it
// (EADDRINUSE), and two calls in a row can be given the same port. So the
// port is chosen below that range, checked by listening on it, and never
// handed out twice by one process.

import { createServer } from 'node:net';

const FIRST = 20_000;
const COUNT = 12_000;
const given = new Set<number>();

function listens(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

/** A loopback port that nothing listens on, outside the ephemeral range, not given before by this process. */
export async function freePort(): Promise<number> {
  for (let tries = 0; tries < 100; tries++) {
    const port = FIRST + Math.floor(Math.random() * COUNT);
    if (given.has(port)) continue;
    given.add(port);
    if (await listens(port)) return port;
  }
  throw new Error(`no free loopback port between ${String(FIRST)} and ${String(FIRST + COUNT - 1)} after 100 tries`);
}
