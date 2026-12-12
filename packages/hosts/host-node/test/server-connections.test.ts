// The connections an HTTP server of this host holds open at once (C1.2,
// `server.maxConnections`): one more is answered 503 and closed before what it
// sends is served, a warning is logged and the refusal is counted; those
// within the limit are served, and once one closes the next is served again.
// The same server is `fwa serve`'s, `fwa relay`'s, `fwa egress serve`'s and
// the browser host's two origins'. Runs on Node and on Deno.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { discardTelemetry, memoryTelemetry, observer } from '@fwa/runtime';
import type { Signal } from '@fwa/core';
import { startEgressServe } from '../src/cli/cli-egress.ts';
import { startRelay } from '../src/cli/cli-relay.ts';
import { CONNECTIONS_REFUSED, startHttpServer, startServer } from '../src/server/server.ts';
import type { RunningServer } from '../src/server/server.ts';
import { repoRoot, tempDirectory } from './support.ts';

const GET = 'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n';
const UPGRADE = 'GET /v3/channel HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n';

/** Sends `head` and gives everything the server answers before it closes the connection, or within five quiet seconds. */
async function exchange(port: number, head: string): Promise<string> {
  const socket = connect(port, '127.0.0.1');
  const chunks: Buffer[] = [];
  socket.on('data', (chunk: Buffer) => chunks.push(chunk));
  socket.setTimeout(5000, () => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => socket.write(head));
    socket.once('close', () => resolve());
    socket.once('error', reject);
  });
  return Buffer.concat(chunks).toString('latin1');
}

/** A connection kept open: once `head` is sent, until the server's answer has a whole head, or at once when there is none to send. */
async function held(port: number, head: string): Promise<{ readonly socket: Socket; readonly answer: string }> {
  const socket = connect(port, '127.0.0.1');
  socket.on('error', () => undefined);
  let answer = '';
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => {
      if (head === '') resolve();
      else socket.write(head);
    });
    socket.on('data', (chunk: Buffer) => {
      answer += chunk.toString('latin1');
      if (answer.includes('\r\n\r\n')) resolve();
    });
    socket.once('close', () => resolve());
    socket.once('error', reject);
  });
  return { socket, answer };
}

/** Ends this side of `socket` and waits until the server has closed it too, for at most five seconds. */
function close(socket: Socket): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.destroyed) resolve();
    const late = setTimeout(() => reject(new Error('the server kept the connection open five seconds after its client ended its side')), 5000);
    socket.once('close', () => {
      clearTimeout(late);
      resolve();
    });
    socket.end();
  });
}

async function until(condition: () => boolean, what: string): Promise<void> {
  for (const started = Date.now(); !condition(); ) {
    if (Date.now() - started > 5000) throw new Error(`waited five seconds for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** The first answer to `GET /` that is not a refusal: the server takes connections again once one of the full ones has closed on its side too. */
async function servedAgain(port: number): Promise<string> {
  for (const started = Date.now(); ; ) {
    const answer = await exchange(port, GET);
    if (!answer.startsWith('HTTP/1.1 503 ') || Date.now() - started > 5000) return answer;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function refusedCount(signals: readonly Signal[]): number {
  return signals.reduce((sum, signal) => sum + (signal.kind === 'Metric' && signal.name === CONNECTIONS_REFUSED && signal.point.kind === 'Counter' ? signal.point.value : 0), 0);
}

function warnings(signals: readonly Signal[]): readonly string[] {
  return signals.flatMap((signal) => (signal.kind === 'Log' && signal.level === 'warn' ? [signal.message] : []));
}

test('C1.2: past server.maxConnections a connection is answered 503 and closed unserved, counted and logged; those within are served', async () => {
  const logged = memoryTelemetry(1000);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let arrived = 0;
  const server = await startHttpServer({
    host: '127.0.0.1',
    port: 0,
    log: observer(logged, 'server', Date.now),
    maxConnections: 3,
    handler: async () => {
      arrived += 1;
      await gate;
      return new Response('served\n');
    },
  });
  try {
    const within = [GET, GET, GET].map((head) => exchange(server.port, head));
    await until(() => arrived === 3, 'three requests to arrive');
    const refused = await Promise.all([exchange(server.port, GET), exchange(server.port, GET)]);
    for (const answer of refused) {
      assert.match(answer, /^HTTP\/1\.1 503 Service Unavailable\r\n/, answer);
      assert.match(answer, /\r\n\r\nthis server holds 3 connections at once, and all are open; try again later\n$/, answer);
    }
    assert.equal(arrived, 3, 'a refused connection\'s request was handled');
    assert.equal(refusedCount(logged.signals()), 2);
    // One warning when refusing begins, not one for each refusal.
    const warned = warnings(logged.signals());
    assert.equal(warned.length, 1, warned.join('\n'));
    assert.match(warned[0] ?? '', /a connection was refused: 3 are open, as many as server\.maxConnections allows/);

    release();
    for (const answer of await Promise.all(within)) assert.match(answer, /^HTTP\/1\.1 200 OK\r\n[^]*\r\n\r\n(7\r\n)?served\n/, answer);
    assert.match(await servedAgain(server.port), /^HTTP\/1\.1 200 OK\r\n/);
  } finally {
    release();
    await server.close();
  }
});

test('C1.2: a WebSocket holds a connection while it is open, an upgrade past the limit is answered 503 and opens no channel, and a client that ends its side frees its connection', async () => {
  const logged = memoryTelemetry(1000);
  let channels = 0;
  const server = await startServer({
    host: '127.0.0.1',
    port: 0,
    api: () => Promise.resolve(new Response('unexpected\n', { status: 500 })),
    channel: () => {
      channels += 1;
      return { receive: () => undefined, closed: () => undefined };
    },
    assets: new Map([['/', { contentType: 'text/plain; charset=utf-8', body: new TextEncoder().encode('page\n'), headers: [] }]]),
    log: observer(logged, 'server', Date.now),
    maxConnections: 2,
  });
  const sockets: Socket[] = [];
  try {
    for (let index = 0; index < 2; index += 1) {
      const open = await held(server.port, UPGRADE);
      sockets.push(open.socket);
      assert.match(open.answer, /^HTTP\/1\.1 101 /, open.answer);
    }
    assert.equal(channels, 2);
    const third = await exchange(server.port, UPGRADE);
    assert.match(third, /^HTTP\/1\.1 503 /, third);
    assert.match(await exchange(server.port, GET), /^HTTP\/1\.1 503 /);
    assert.equal(channels, 2, 'a refused upgrade opened a channel');
    assert.equal(refusedCount(logged.signals()), 2);

    // Its client ends its side without the closing handshake: left half open, the socket would hold the connection for ever.
    const first = sockets.shift();
    if (first !== undefined) await close(first);
    assert.match(await servedAgain(server.port), /^HTTP\/1\.1 200 OK\r\n[^]*\r\n\r\npage\n$/);
  } finally {
    for (const socket of sockets) socket.destroy();
    await server.close();
  }
});

/** Holds `server`'s one connection with a client that sends nothing, shows the next is refused, lets it go, and gives the next answer. */
async function heldThenServed(server: RunningServer): Promise<{ readonly refused: string; readonly served: string }> {
  const idle = await held(server.port, '');
  try {
    // Accepted, though it has sent nothing: an idle connection counts.
    const refused = await exchange(server.port, GET);
    await close(idle.socket);
    return { refused, served: await servedAgain(server.port) };
  } finally {
    idle.socket.destroy();
  }
}

/** The shipped example `name`, with `server.maxConnections` set to 1. */
function withOneConnection(name: string): string {
  const parsed = JSON.parse(readFileSync(join(repoRoot, 'examples', name), 'utf8')) as { server: { maxConnections: number } };
  parsed.server.maxConnections = 1;
  return JSON.stringify(parsed);
}

test('C1.2: `fwa relay` and `fwa egress serve` hold no more connections than their configuration\'s server.maxConnections', async () => {
  const quiet = { also: discardTelemetry, now: Date.now, version: 'test' };
  const noNetwork = (): Promise<Response> => Promise.reject(new Error('no network in this test'));
  const relay = await startRelay({
    configText: withOneConnection('relay.json'),
    environment: { ANTHROPIC_API_KEY: 'sk-test-not-a-key' },
    fetch: noNetwork,
    host: '127.0.0.1',
    port: 0,
    token: 'relay-test-token-0123456789abcdef0123456789',
    maxRequestBytes: 1000,
    maxConcurrent: 1,
    base: tempDirectory('relay-connections'),
    ...quiet,
  });
  try {
    const { refused, served } = await heldThenServed(relay);
    assert.match(refused, /^HTTP\/1\.1 503 /, refused);
    // Served: the relay's own answer to a request with no origin and no token.
    assert.doesNotMatch(served, /^HTTP\/1\.1 503 /, served);
  } finally {
    await relay.close();
  }

  const edge = await startEgressServe({
    configText: withOneConnection('config.claude.json'),
    role: 'implementer',
    directory: tempDirectory('egress-connections'),
    environment: { ANTHROPIC_API_KEY: 'sk-test-not-a-key' },
    fetch: noNetwork,
    host: '127.0.0.1',
    port: 0,
    token: 'edge-test-token-0123456789abcdef0123456789',
    maxRequestBytes: 1000,
    maxConcurrent: 1,
    ...quiet,
  });
  try {
    const { refused, served } = await heldThenServed(edge);
    assert.match(refused, /^HTTP\/1\.1 503 /, refused);
    assert.doesNotMatch(served, /^HTTP\/1\.1 503 /, served);
  } finally {
    await edge.close();
  }
});
