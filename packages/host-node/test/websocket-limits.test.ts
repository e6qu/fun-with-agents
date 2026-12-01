// What one WebSocket connection can make the server hold before it has said who
// it is (design 21.4; second security review, W1). A real server on a port the
// system picks, and a client written by hand that sends what it likes.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { Socket } from 'node:net';
import { connect } from 'node:net';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { acceptWebSocket } from '../src/websocket/websocket.ts';
import { ByteInbox } from '../src/websocket/pure/inbox.ts';

function maskedFrame(opcode: number, payload: Uint8Array): Uint8Array {
  const mask = randomBytes(4);
  const out = new Uint8Array(6 + payload.length);
  out[0] = 0x80 | opcode;
  out[1] = 0x80 | payload.length;
  out.set(mask, 2);
  for (let index = 0; index < payload.length; index += 1) out[6 + index] = (payload[index] ?? 0) ^ (mask[index & 3] ?? 0);
  return out;
}

test('21.4: a client that sends pings and reads nothing does not make the server queue its answers without limit (W1)', async () => {
  let served: Socket | undefined;
  const server = createServer();
  server.on('upgrade', (request, socket: Socket, head: Buffer) => {
    served = socket;
    acceptWebSocket(request, socket, head, { maxMessageBytes: 1024 * 1024, open: () => ({ message: () => undefined, ended: () => undefined }) });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  const client = connect(address.port, '127.0.0.1');
  try {
    await new Promise<void>((resolve) => client.once('connect', resolve));
    client.write(`GET /v2/channel HTTP/1.1\r\nHost: 127.0.0.1:${address.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    await new Promise<void>((resolve) => client.once('data', () => resolve()));
    // From here on the client reads nothing: every pong the server writes stays with the server once the kernel's buffers are full.
    client.pause();
    const ping = maskedFrame(0x9, new Uint8Array(125).fill(0x70));
    const batch = new Uint8Array(ping.length * 1000);
    for (let index = 0; index < 1000; index += 1) batch.set(ping, index * ping.length);
    // 40 MB of pings, written as the socket takes them.
    for (let round = 0; round < 300; round += 1) {
      if (!client.write(batch)) await new Promise<void>((resolve) => client.once('drain', resolve));
    }
    await sleep(200);
    const queued = served?.writableLength ?? 0;
    assert.ok(queued <= 256 * 1024, `the server holds ${queued} bytes of answers for a client that reads nothing`);
  } finally {
    client.destroy();
    served?.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('21.4: a frame that arrives a byte at a time is gathered in linear time, not copied whole for every byte (W1)', () => {
  const inbox = new ByteInbox();
  const one = Uint8Array.of(0x61);
  const started = performance.now();
  for (let index = 0; index < 200_000; index += 1) {
    const unread = inbox.append(one);
    assert.equal(unread.length, index + 1);
  }
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 500, `gathering 200 000 single bytes took ${elapsed} ms`);
  // What is consumed is gone, and what follows it is kept in order.
  inbox.consume(199_999);
  assert.deepEqual([...inbox.append(Uint8Array.of(0x62, 0x63))], [0x61, 0x62, 0x63]);
  inbox.consume(3);
  assert.equal(inbox.append(new Uint8Array(0)).length, 0);
});
