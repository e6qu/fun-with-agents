// The Node host's WebSocket server reading a client's frames (RFC 6455), as
// its connection reads them: each piece the socket hands over is added to the
// bytes not yet framed, and every whole frame is read, until the client closes
// or breaks the framing rules.

import { ByteInbox } from '../../../packages/hosts/host-node/src/websocket/pure/inbox.ts';
import { INITIAL_READ_STATE, MAX_FRAGMENTS, closeFrame, readFrames, textFrame } from '../../../packages/hosts/host-node/src/websocket/pure/frames.ts';
import type { Incoming, ReadState } from '../../../packages/hosts/host-node/src/websocket/pure/frames.ts';
import { bytesInput, holds, same } from '../harness.ts';
import type { Target } from '../harness.ts';
import { concatBytes, mutateBytes, randomText } from '../mutate.ts';
import { Random } from '../random.ts';
import { cut } from './providers.ts';

const encoder = new TextEncoder();

/** The first byte of an input picks the largest message taken. */
const LIMITS = [125, 4096, 1 << 20] as const;

/** A frame as a client sends it: masked, with its length in the shortest form or, as the RFC allows, a longer one. */
function clientFrame(random: Random, fin: boolean, opcode: number, payload: Uint8Array): Uint8Array {
  const length = payload.length;
  const form = random.chance(0.9) ? (length < 126 ? 0 : length < 0x10000 ? 1 : 2) : random.pick([1, 2]);
  const header: number[] = [(fin ? 0x80 : 0) | opcode];
  if (form === 0) header.push(0x80 | length);
  else if (form === 1) header.push(0x80 | 126, (length >> 8) & 0xff, length & 0xff);
  else {
    header.push(0x80 | 127);
    for (let shift = 7; shift >= 0; shift--) header.push(Math.floor(length / 2 ** (shift * 8)) & 0xff);
  }
  const mask = Uint8Array.of(random.below(256), random.below(256), random.below(256), random.below(256));
  const masked = payload.map((byte, index) => byte ^ (mask[index & 3] ?? 0));
  return concatBytes([Uint8Array.from(header), mask, masked]);
}

/** A server's frame as a client would send it: the same bytes, masked. */
function masked(random: Random, frame: Uint8Array): Uint8Array {
  const length = frame[1] ?? 0;
  const header = length === 126 ? 4 : length === 127 ? 10 : 2;
  return clientFrame(random, true, (frame[0] ?? 0) & 0x0f, frame.subarray(header));
}

function messageFrames(random: Random, text: string): Uint8Array[] {
  const bytes = encoder.encode(text);
  if (random.chance(0.6) || bytes.length < 2) return [random.chance(0.5) ? masked(random, textFrame(text)) : clientFrame(random, true, 0x1, bytes)];
  const frames: Uint8Array[] = [];
  const pieces = random.between(2, Math.min(bytes.length, random.chance(0.9) ? 8 : MAX_FRAGMENTS + 2));
  let at = 0;
  for (let piece = 0; piece < pieces; piece++) {
    const end = piece === pieces - 1 ? bytes.length : random.between(at, bytes.length);
    frames.push(clientFrame(random, piece === pieces - 1, piece === 0 ? 0x1 : 0x0, bytes.subarray(at, end)));
    at = end;
    if (piece < pieces - 1 && random.chance(0.2)) frames.push(clientFrame(random, true, random.pick([0x9, 0xa]), encoder.encode(randomText(random, random.size(0, 20)))));
  }
  return frames;
}

function generateFrames(random: Random): Uint8Array {
  const frames: Uint8Array[] = [];
  for (let i = random.size(1, 12); i > 0; i--) {
    frames.push(
      ...random.weighted<() => Uint8Array[]>([
        [6, () => messageFrames(random, randomText(random, random.weighted([[6, random.size(0, 200)], [1, random.between(4000, 70_000)]])))],
        [2, () => [clientFrame(random, true, random.pick([0x9, 0xa]), encoder.encode(randomText(random, random.size(0, 125))))]],
        [1, () => [masked(random, closeFrame(random.pick([1000, 1001, 1005, 1006, 3000, 4999, 5000, 0, 999]), randomText(random, random.size(0, 200))))]],
        [1, () => [clientFrame(random, random.chance(0.8), random.below(16), encoder.encode(randomText(random, random.size(0, 130))))]],
      ])(),
    );
  }
  const stream = concatBytes(frames);
  return random.chance(0.3) ? mutateBytes(random, stream) : stream;
}

/** What the server does with `pieces`: everything the client said, up to and including a close or a failure. */
function read(pieces: readonly Uint8Array[], limit: number): Incoming[] {
  const inbox = new ByteInbox();
  let state: ReadState = INITIAL_READ_STATE;
  const out: Incoming[] = [];
  for (const piece of pieces) {
    const progress = readFrames(inbox.append(piece), state, limit);
    state = progress.state;
    inbox.consume(progress.consumed);
    for (const incoming of progress.incoming) {
      out.push(incoming);
      if (incoming.kind === 'Close' || incoming.kind === 'Fail') return out;
    }
  }
  return out;
}

/**
 * Any bytes from a client are read to the same messages, pings, close or
 * failure however the socket cuts them. No message is larger than the limit,
 * and nothing is read after a close or a failure. A server's text and close
 * frames, masked, are read back to their text and code.
 */
const websocket: Target = {
  name: 'host-node.websocket',
  about: "a WebSocket client's frames, read by the Node host's server, cut at any byte",
  generate: (random) => {
    if (random.chance(0.1)) {
      const text = randomText(random, random.size(0, 300));
      return concatBytes([Uint8Array.of(2, 0xff), encoder.encode(text)]);
    }
    return concatBytes([Uint8Array.of(random.below(LIMITS.length)), generateFrames(random)]);
  },
  check: (input) => {
    const bytes = bytesInput(input);
    const limit = LIMITS[bytes[0] ?? 0];
    if (limit === undefined) return;
    if (bytes[1] === 0xff) {
      const text = new TextDecoder().decode(bytes.subarray(2));
      const random = Random.of(text.length, 0);
      const echoed = read([masked(random, textFrame(text)), masked(random, closeFrame(4000, text))], limit);
      const expected = encoder.encode(text).length > limit ? [{ kind: 'Fail', code: 1009 }] : [{ kind: 'Message', text }, { kind: 'Close', code: { kind: 'Some', value: 4000 } }];
      holds(same(echoed.map((one) => (one.kind === 'Fail' ? { kind: one.kind, code: one.code } : one.kind === 'Close' ? { kind: one.kind, code: one.code } : one)), expected), () => `a server frame read back as ${JSON.stringify(echoed)}`);
      return;
    }
    const stream = bytes.subarray(1);
    const whole = read([stream], limit);
    const pieces = cut(stream);
    const pieced = read(pieces, limit);
    holds(same(whole, pieced), () => `read whole: ${JSON.stringify(whole).slice(0, 300)}; in ${pieces.length} pieces: ${JSON.stringify(pieced).slice(0, 300)}`);
    for (const [index, incoming] of whole.entries()) {
      if (incoming.kind === 'Message') holds(encoder.encode(incoming.text).length <= limit, () => `a message of ${encoder.encode(incoming.text).length} bytes was taken, over the limit of ${limit}`);
      if (incoming.kind === 'Close' || incoming.kind === 'Fail') holds(index === whole.length - 1, () => 'something was read after a close or a failure');
    }
  },
};

export const websocketTargets: readonly Target[] = [websocket];
