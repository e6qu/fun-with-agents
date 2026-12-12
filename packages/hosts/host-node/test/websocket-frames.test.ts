// WebSocket framing on the server's side (RFC 6455, section 5; design 21.4):
// what the client's frames are read as, and what the server writes.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { INITIAL_READ_STATE, MAX_FRAGMENTS, closeFrame, pongFrame, readFrames, textFrame } from '../src/websocket/pure/frames.ts';
import type { Incoming } from '../src/websocket/pure/frames.ts';

const LIMIT = 1024 * 1024;

/** One frame as a client writes it: masked, with the mask given so the bytes are fixed. */
function clientFrame(opcode: number, payload: Uint8Array, options: { readonly fin?: boolean; readonly masked?: boolean; readonly rsv?: number; readonly lengthAs?: 'auto' | 'long' } = {}): Uint8Array {
  const masked = options.masked ?? true;
  const length = payload.length;
  const long = options.lengthAs === 'long';
  const header = long ? 10 : length < 126 ? 2 : length < 0x10000 ? 4 : 10;
  const mask = masked ? [0x12, 0x34, 0x56, 0x78] : [];
  const out = new Uint8Array(header + mask.length + length);
  out[0] = ((options.fin ?? true) ? 0x80 : 0) | (options.rsv ?? 0) | opcode;
  if (header === 2) out[1] = length;
  else if (header === 4) {
    out[1] = 126;
    out[2] = length >> 8;
    out[3] = length & 0xff;
  } else {
    out[1] = 127;
    new DataView(out.buffer).setBigUint64(2, BigInt(length));
  }
  if (masked) out[1] = (out[1] ?? 0) | 0x80;
  out.set(mask, header);
  for (let index = 0; index < length; index += 1) out[header + mask.length + index] = (payload[index] ?? 0) ^ (masked ? (mask[index & 3] ?? 0) : 0);
  return out;
}

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

function readAll(input: Uint8Array, limit = LIMIT): readonly Incoming[] {
  const progress = readFrames(input, INITIAL_READ_STATE, limit);
  return progress.incoming;
}

test('21.4: masked text frames are read as messages, whole or in fragments, with control frames between the fragments', () => {
  assert.deepEqual(readAll(clientFrame(0x1, text('{"kind":"Hello"}'))), [{ kind: 'Message', text: '{"kind":"Hello"}' }]);
  const fragmented = concat(clientFrame(0x1, text('héllo, '), { fin: false }), clientFrame(0x9, text('are you there')), clientFrame(0x0, text('wörld'), { fin: false }), clientFrame(0x0, text('!')));
  assert.deepEqual(readAll(fragmented), [
    { kind: 'Ping', payload: text('are you there') },
    { kind: 'Message', text: 'héllo, wörld!' },
  ]);
  // Lengths that need the 16-bit and the 64-bit forms.
  const middle = 'm'.repeat(300);
  const large = 'L'.repeat(70_000);
  assert.deepEqual(readAll(concat(clientFrame(0x1, text(middle)), clientFrame(0x1, text(large)))), [
    { kind: 'Message', text: middle },
    { kind: 'Message', text: large },
  ]);
  assert.deepEqual(readAll(clientFrame(0x1, text('short'), { lengthAs: 'long' })), [{ kind: 'Message', text: 'short' }]);
});

test('21.4: a frame that has not all arrived waits, byte by byte, and continues from where it stopped', () => {
  const whole = concat(clientFrame(0x1, text('first'), { fin: false }), clientFrame(0x0, text(' and second')), clientFrame(0xa, new Uint8Array(0)));
  const incoming: Incoming[] = [];
  let state = INITIAL_READ_STATE;
  let pending: Uint8Array = new Uint8Array(0);
  for (const byte of whole) {
    const progress = readFrames(concat(pending, Uint8Array.of(byte)), state, LIMIT);
    incoming.push(...progress.incoming);
    state = progress.state;
    pending = concat(pending, Uint8Array.of(byte)).subarray(progress.consumed);
  }
  assert.deepEqual(incoming, [{ kind: 'Message', text: 'first and second' }, { kind: 'Pong' }]);
  assert.equal(pending.length, 0);
});

test('21.4: what a client must not send ends the connection with the code that says why', () => {
  const failOf = (input: Uint8Array, limit = LIMIT): { readonly code: number; readonly reason: string } => {
    const last = readAll(input, limit).at(-1);
    if (last?.kind !== 'Fail') throw new Error(`expected a failure, read ${JSON.stringify(last)}`);
    return { code: last.code, reason: last.reason };
  };
  assert.deepEqual(failOf(clientFrame(0x1, text('hi'), { masked: false })), { code: 1002, reason: 'a frame from the client is not masked' });
  assert.equal(failOf(clientFrame(0x1, text('hi'), { rsv: 0x40 })).code, 1002);
  assert.equal(failOf(clientFrame(0x3, text('hi'))).code, 1002);
  assert.deepEqual(failOf(clientFrame(0x2, Uint8Array.of(1, 2, 3))), { code: 1003, reason: 'the client protocol has no binary messages' });
  assert.equal(failOf(clientFrame(0x9, new Uint8Array(126))).code, 1002, 'a control frame longer than 125 bytes');
  assert.equal(failOf(clientFrame(0x9, text('x'), { fin: false })).code, 1002, 'a fragmented control frame');
  assert.equal(failOf(clientFrame(0x0, text('x'))).code, 1002, 'a continuation of nothing');
  assert.equal(failOf(concat(clientFrame(0x1, text('a'), { fin: false }), clientFrame(0x1, text('b')))).code, 1002, 'a new message inside another');
  assert.deepEqual(failOf(clientFrame(0x1, Uint8Array.of(0xc3, 0x28))), { code: 1007, reason: 'a text message is not UTF-8' });
  assert.equal(failOf(clientFrame(0x8, Uint8Array.of(0x03))).code, 1002, 'half a close code');
  assert.equal(failOf(clientFrame(0x8, Uint8Array.of(0x03, 0xed))).code, 1002, '1005 is never sent');

  // Too large is known from the header, before the payload is there: only the first bytes are given.
  assert.deepEqual(failOf(clientFrame(0x1, text('x'.repeat(2000))).subarray(0, 8), 1000), { code: 1009, reason: 'a message is larger than 1000 bytes' });
  // Counted across the fragments of one message.
  assert.equal(failOf(concat(clientFrame(0x1, text('x'.repeat(600)), { fin: false }), clientFrame(0x0, text('x'.repeat(600)))), 1000).code, 1009);
  // A 64-bit length no message could have.
  const huge = Uint8Array.of(0x81, 0xff, 0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff);
  assert.equal(failOf(huge).code, 1009);
});

test('21.4: a close frame is read with its code and reason, and nothing after it is read', () => {
  const close = clientFrame(0x8, concat(Uint8Array.of(0x03, 0xe8), text('bye')));
  assert.deepEqual(readAll(concat(close, clientFrame(0x1, text('late')))), [{ kind: 'Close', code: { kind: 'Some', value: 1000 }, reason: 'bye' }]);
  assert.deepEqual(readAll(clientFrame(0x8, new Uint8Array(0))), [{ kind: 'Close', code: { kind: 'None' }, reason: '' }]);
});

test('21.4: the server writes unmasked frames with the shortest length form, and a close reason that fits', () => {
  assert.deepEqual([...textFrame('hi')], [0x81, 2, 0x68, 0x69]);
  const medium = textFrame('x'.repeat(126));
  assert.deepEqual([...medium.subarray(0, 4)], [0x81, 126, 0, 126]);
  const large = textFrame('x'.repeat(65_536));
  assert.deepEqual([...large.subarray(0, 10)], [0x81, 127, 0, 0, 0, 0, 0, 1, 0, 0]);
  assert.equal(large.length, 65_546);
  assert.deepEqual([...pongFrame(text('p'))], [0x8a, 1, 0x70]);
  const closing = closeFrame(1008, 'é'.repeat(100));
  assert.equal(closing[0], 0x88);
  assert.equal(closing[1], 2 + 122, 'cut at a character boundary within 123 bytes');
  assert.deepEqual([...closing.subarray(2, 4)], [0x03, 0xf0]);
});

test('21.4: a close reason of characters outside the BMP is cut between code points, never inside a surrogate pair', () => {
  // 40 four-byte characters are 160 bytes; 30 of them, 120 bytes, fit. Cut by UTF-16 unit, 61 units would also fit,
  // as 30 characters and half of one, which is written as U+FFFD.
  const closing = closeFrame(1008, '😀'.repeat(40));
  assert.equal(closing[1], 2 + 120);
  assert.equal(new TextDecoder('utf-8', { fatal: true }).decode(closing.subarray(4)), '😀'.repeat(30));
  const mixed = closeFrame(1000, `${'a'.repeat(121)}😀b`);
  assert.equal(new TextDecoder('utf-8', { fatal: true }).decode(mixed.subarray(4)), 'a'.repeat(121), 'a character that does not fit whole is left out whole');
});

test('21.4: a message in more fragments than the server takes ends the connection at once, however small the fragments (second review, W1)', () => {
  // Zero-length continuation frames cost six bytes each on the wire and add nothing
  // to the size the limit counts. Without the limit on fragments, 80 000 of them
  // (480 KB, sent before Hello) held the event loop for over 20 seconds, since each
  // fragment copied the list of those before it.
  const empty = clientFrame(0x0, new Uint8Array(0), { fin: false });
  const many = new Uint8Array(empty.length * 20_000);
  for (let index = 0; index < 20_000; index += 1) many.set(empty, index * empty.length);
  const started = performance.now();
  const incoming = readAll(concat(clientFrame(0x1, text('{'), { fin: false }), many));
  const elapsed = performance.now() - started;
  const last = incoming.at(-1);
  assert.ok(last?.kind === 'Fail' && last.code === 1008, `read ${JSON.stringify(last)}`);
  assert.ok(elapsed < 200, `reading took ${elapsed} ms`);
  // Up to the limit, fragments are read as one message; one more fails.
  const parts = [clientFrame(0x1, text('a'), { fin: false })];
  for (let index = 1; index < MAX_FRAGMENTS - 1; index += 1) parts.push(clientFrame(0x0, text('b'), { fin: false }));
  assert.deepEqual(readAll(concat(...parts, clientFrame(0x0, text('c')))), [{ kind: 'Message', text: `a${'b'.repeat(MAX_FRAGMENTS - 2)}c` }]);
  assert.equal(readAll(concat(...parts, clientFrame(0x0, text('b'), { fin: false }), clientFrame(0x0, text('c')))).at(-1)?.kind, 'Fail');
});
