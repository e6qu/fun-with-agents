// Requests no URL can be made of, sent to the session's server over a raw
// socket (design 21.4, A2): the server answers 400 without a token and keeps
// serving. A target or Host that `new URL` refuses, or a method that `Request`
// refuses, thrown inside node:http's listener, would end the process.

import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { test } from 'node:test';
import { memoryTelemetry, observer } from '@fwa/runtime';
import { startHttpServer, startServer } from '../src/server/server.ts';

/** Sends `head` as written and gives everything the server answers before it closes, or within five quiet seconds. */
async function exchange(port: number, head: string): Promise<string> {
  const socket = connect(port, '127.0.0.1');
  const chunks: Buffer[] = [];
  socket.on('data', (chunk: Buffer) => chunks.push(chunk));
  // A server whose listener threw never answers: end the exchange instead of waiting for ever.
  socket.setTimeout(5000, () => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => socket.write(head));
    socket.once('close', () => resolve());
    socket.once('error', reject);
  });
  return Buffer.concat(chunks).toString('latin1');
}

const upgrade = 'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n';

test('21.4: a request whose target, Host or method makes no URL or Request is answered 400 and the server keeps serving (A2)', async () => {
  const logged = memoryTelemetry(100);
  const server = await startServer({
    host: '127.0.0.1',
    port: 0,
    api: () => Promise.resolve(new Response('unexpected\n', { status: 500 })),
    channel: () => {
      throw new Error('no channel is opened by these requests');
    },
    assets: new Map([['/', { contentType: 'text/plain; charset=utf-8', body: new TextEncoder().encode('page\n'), headers: [] }]]),
    log: observer(logged, 'server', Date.now),
    maxConnections: 16,
  });
  try {
    const bad = [
      'GET / HTTP/1.1\r\nHost: a b\r\nConnection: close\r\n\r\n',
      'GET //[ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
      'TRACE / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
      `GET //[ HTTP/1.1\r\nHost: 127.0.0.1\r\n${upgrade}\r\n`,
    ];
    for (const head of bad) {
      const answer = await exchange(server.port, head);
      assert.match(answer, /^HTTP\/1\.1 400 /, `${JSON.stringify(head)} was answered ${JSON.stringify(answer)}`);
    }
    // Still serving.
    const page = await fetch(`http://127.0.0.1:${server.port}/`);
    assert.equal(page.status, 200);
    assert.equal(await page.text(), 'page\n');
    // A refused request is the client's mistake, not the server's: nothing is logged.
    assert.deepEqual(logged.signals(), []);
  } finally {
    await server.close();
  }
});

/** Sends `head` and resets the connection at once, without waiting for an answer. */
function sendAndReset(port: number, head: string): Promise<void> {
  return new Promise<void>((resolve) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(head);
      socket.resetAndDestroy();
      resolve();
    });
    socket.once('error', () => resolve());
  });
}

test('21.4: a client that resets the connection right after an upgrade request, refused or not, does not end the server (A2)', async () => {
  const server = await startServer({
    host: '127.0.0.1',
    port: 0,
    api: () => Promise.resolve(new Response('unexpected\n', { status: 500 })),
    channel: () => ({ receive: () => undefined, closed: () => undefined }),
    assets: new Map([['/', { contentType: 'text/plain; charset=utf-8', body: new TextEncoder().encode('page\n'), headers: [] }]]),
    log: observer(memoryTelemetry(100), 'server', Date.now),
    maxConnections: 16,
  });
  try {
    const heads = [
      // No WebSocket there: refused by the server.
      `GET /nowhere HTTP/1.1\r\nHost: 127.0.0.1\r\n${upgrade}\r\n`,
      // From a page of another origin: refused by the handshake.
      `GET /v3/channel HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: http://elsewhere.example\r\n${upgrade}\r\n`,
      // Accepted.
      `GET /v3/channel HTTP/1.1\r\nHost: 127.0.0.1\r\n${upgrade}\r\n`,
    ];
    // A reset arrives before the answer is written often enough in a hundred tries that each kind is met.
    for (const head of heads) for (let attempt = 0; attempt < 100; attempt += 1) await sendAndReset(server.port, head);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const page = await fetch(`http://127.0.0.1:${server.port}/`);
    assert.equal(page.status, 200);
    assert.equal(await page.text(), 'page\n');
  } finally {
    await server.close();
  }
});

test('21.4: a kept-alive connection left idle past the time the server advertises still answers its next request, so a client whose timer fired late does not meet a closed connection', async () => {
  const server = await startServer({
    host: '127.0.0.1',
    port: 0,
    api: () => Promise.resolve(new Response('unexpected\n', { status: 500 })),
    channel: () => {
      throw new Error('no channel is opened by these requests');
    },
    assets: new Map([['/', { contentType: 'text/plain; charset=utf-8', body: new TextEncoder().encode('page\n'), headers: [] }]]),
    log: observer(memoryTelemetry(100), 'server', Date.now),
    maxConnections: 16,
  });
  const socket = connect(server.port, '127.0.0.1');
  try {
    let received = '';
    socket.on('data', (chunk: Buffer) => {
      received += chunk.toString('latin1');
    });
    let closed = false;
    socket.on('close', () => {
      closed = true;
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('error', reject);
    });
    const answered = async (count: number): Promise<void> => {
      for (let waited = 0; (received.match(/page\n/g) ?? []).length < count; waited += 10) {
        if (waited > 5000 || closed) throw new Error(`no answer ${count}: ${JSON.stringify(received)}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    socket.write('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
    await answered(1);
    const advertised = /Keep-Alive: timeout=(\d+)/i.exec(received);
    assert.ok(advertised !== null, received);
    // Idle a second past what the server advertised, as a client whose timer was late would be.
    await new Promise((resolve) => setTimeout(resolve, (Number(advertised[1]) + 1) * 1000));
    assert.equal(closed, false, 'the server has not closed the connection');
    socket.write('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
    await answered(2);
  } finally {
    socket.destroy();
    await server.close();
  }
});

test('a disconnect while an API handler opens a session releases the late response stream', { timeout: 10000 }, async () => {
  let started = (): void => undefined;
  let cancelled = (): void => undefined;
  const opening = new Promise<void>((done) => { started = done; });
  const closed = new Promise<void>((done) => { cancelled = done; });
  const server = await startHttpServer({
    host: '127.0.0.1', port: 0, maxConnections: 2,
    log: observer(memoryTelemetry(100), 'server', Date.now),
    handler: async (request) => {
      started();
      await new Promise<void>((done) => request.signal.addEventListener('abort', () => done(), { once: true }));
      return new Response(new ReadableStream({ cancel: cancelled }));
    },
  });
  const socket = connect(server.port, '127.0.0.1');
  try {
    socket.write('GET /v3/session HTTP/1.1\r\nHost: localhost\r\n\r\n');
    await opening;
    socket.destroy();
    await closed;
  } finally {
    socket.destroy();
    await server.close();
  }
});
