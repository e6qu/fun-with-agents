// The server's side of WebSocket framing (RFC 6455, section 5), as pure
// functions over bytes: what the client's frames say, and the bytes of the
// server's own. Only what the client protocol needs is accepted: text
// messages, fragmented or not, pings, pongs and close. No extension is ever
// agreed, so a frame with a reserved bit set is a protocol error, and the
// protocol has no binary messages.

import { utf8Decode, utf8Encode } from '@fwa/core';

/** The close codes the server sends (RFC 6455, 7.4.1). */
export const CLOSE_NORMAL = 1000;
export const CLOSE_GOING_AWAY = 1001;
export const CLOSE_PROTOCOL_ERROR = 1002;
export const CLOSE_UNSUPPORTED_DATA = 1003;
export const CLOSE_INVALID_DATA = 1007;
export const CLOSE_POLICY_VIOLATION = 1008;
export const CLOSE_TOO_BIG = 1009;
export const CLOSE_SERVER_ERROR = 1011;
/** The server is too busy for this connection now: the client may try again later (RFC 6455 registry). */
export const CLOSE_TRY_AGAIN_LATER = 1013;

/**
 * The most frames one message may arrive in. Browsers send a text message as one
 * frame. Without a limit, empty fragments cost a client six bytes each and the
 * server a part to hold, so the size limit alone does not bound the work.
 */
export const MAX_FRAGMENTS = 64;

const OPCODES = { continuation: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa } as const;

/** What one or more of the client's frames amount to. */
export type Incoming =
  | { readonly kind: 'Message'; readonly text: string }
  | { readonly kind: 'Ping'; readonly payload: Uint8Array }
  | { readonly kind: 'Pong' }
  /** The client is closing. `code` is absent when its close frame carried none. */
  | { readonly kind: 'Close'; readonly code: { readonly kind: 'None' } | { readonly kind: 'Some'; readonly value: number }; readonly reason: string }
  /** The client broke the framing rules; the connection ends with this code. */
  | { readonly kind: 'Fail'; readonly code: number; readonly reason: string };

/** A text message whose first frames have arrived and whose last has not. */
export interface Assembly {
  readonly parts: readonly Uint8Array[];
  readonly size: number;
}

export interface ReadState {
  /** `None` between messages. */
  readonly assembly: { readonly kind: 'None' } | { readonly kind: 'Some'; readonly value: Assembly };
}

export const INITIAL_READ_STATE: ReadState = { assembly: { kind: 'None' } };

export interface ReadProgress {
  readonly incoming: readonly Incoming[];
  /** How many bytes of the input were whole frames. The rest waits for more. */
  readonly consumed: number;
  readonly state: ReadState;
}

function join(parts: readonly Uint8Array[], size: number): Uint8Array {
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** A close code a peer may send (RFC 6455, 7.4.1 and 7.4.2). */
function sendable(code: number): boolean {
  return (code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1014) || (code >= 3000 && code <= 4999);
}

/**
 * Reads every whole frame at the start of `input`. A message larger than
 * `maxMessageBytes`, counted across its fragments, fails before its payload
 * has arrived. After a `Fail` or a `Close` nothing more is read.
 */
export function readFrames(input: Uint8Array, state: ReadState, maxMessageBytes: number): ReadProgress {
  const incoming: Incoming[] = [];
  let assembly = state.assembly;
  let at = 0;
  const fail = (code: number, reason: string): ReadProgress => {
    incoming.push({ kind: 'Fail', code, reason });
    return { incoming, consumed: input.length, state: { assembly: { kind: 'None' } } };
  };

  for (;;) {
    if (input.length - at < 2) break;
    const first = input[at] ?? 0;
    const second = input[at + 1] ?? 0;
    const fin = (first & 0x80) !== 0;
    if ((first & 0x70) !== 0) return fail(CLOSE_PROTOCOL_ERROR, 'a reserved bit is set, and no extension was agreed');
    const opcode = first & 0x0f;
    if ((second & 0x80) === 0) return fail(CLOSE_PROTOCOL_ERROR, 'a frame from the client is not masked');
    let length = second & 0x7f;
    let header = 2;
    if (length === 126) {
      if (input.length - at < 4) break;
      length = ((input[at + 2] ?? 0) << 8) | (input[at + 3] ?? 0);
      header = 4;
    } else if (length === 127) {
      if (input.length - at < 10) break;
      // A length past 2^53 cannot be a message this server takes; the high bytes say so before any arithmetic.
      if ((input[at + 2] ?? 0) !== 0 || (input[at + 3] ?? 0) > 0x1f) return fail(CLOSE_TOO_BIG, `a frame is larger than ${maxMessageBytes} bytes`);
      length = 0;
      for (let index = 2; index < 10; index += 1) length = length * 256 + (input[at + index] ?? 0);
      header = 10;
    }
    const control = opcode >= 0x8;
    if (control && (!fin || length > 125)) return fail(CLOSE_PROTOCOL_ERROR, 'a control frame is fragmented or longer than 125 bytes');
    const held = assembly.kind === 'Some' ? assembly.value.size : 0;
    if (!control && held + length > maxMessageBytes) return fail(CLOSE_TOO_BIG, `a message is larger than ${maxMessageBytes} bytes`);
    if (opcode === OPCODES.continuation && assembly.kind === 'Some' && assembly.value.parts.length >= MAX_FRAGMENTS) {
      return fail(CLOSE_POLICY_VIOLATION, `a message is in more than ${MAX_FRAGMENTS} frames`);
    }
    if (input.length - at < header + 4 + length) break;

    const mask = input.subarray(at + header, at + header + 4);
    const payload = new Uint8Array(length);
    const start = at + header + 4;
    for (let index = 0; index < length; index += 1) payload[index] = (input[start + index] ?? 0) ^ (mask[index & 3] ?? 0);
    at = start + length;

    switch (opcode) {
      case OPCODES.text:
      case OPCODES.continuation: {
        if (opcode === OPCODES.text && assembly.kind === 'Some') return fail(CLOSE_PROTOCOL_ERROR, 'a new message began before the last one ended');
        if (opcode === OPCODES.continuation && assembly.kind === 'None') return fail(CLOSE_PROTOCOL_ERROR, 'a continuation frame has no message to continue');
        const parts = assembly.kind === 'Some' ? [...assembly.value.parts, payload] : [payload];
        const size = held + length;
        if (!fin) {
          assembly = { kind: 'Some', value: { parts, size } };
          break;
        }
        assembly = { kind: 'None' };
        const decoded = utf8Decode(join(parts, size));
        if (decoded.kind !== 'Text') return fail(CLOSE_INVALID_DATA, 'a text message is not UTF-8');
        incoming.push({ kind: 'Message', text: decoded.text });
        break;
      }
      case OPCODES.binary:
        return fail(CLOSE_UNSUPPORTED_DATA, 'the client protocol has no binary messages');
      case OPCODES.ping:
        incoming.push({ kind: 'Ping', payload });
        break;
      case OPCODES.pong:
        incoming.push({ kind: 'Pong' });
        break;
      case OPCODES.close: {
        if (length === 1) return fail(CLOSE_PROTOCOL_ERROR, 'a close frame has half a code');
        if (length === 0) {
          incoming.push({ kind: 'Close', code: { kind: 'None' }, reason: '' });
        } else {
          const code = ((payload[0] ?? 0) << 8) | (payload[1] ?? 0);
          if (!sendable(code)) return fail(CLOSE_PROTOCOL_ERROR, `a close frame has the code ${code}, which a peer may not send`);
          const reason = utf8Decode(payload.subarray(2));
          if (reason.kind !== 'Text') return fail(CLOSE_INVALID_DATA, 'a close reason is not UTF-8');
          incoming.push({ kind: 'Close', code: { kind: 'Some', value: code }, reason: reason.text });
        }
        return { incoming, consumed: input.length, state: { assembly: { kind: 'None' } } };
      }
      default:
        return fail(CLOSE_PROTOCOL_ERROR, `the opcode ${opcode} is not defined`);
    }
  }
  return { incoming, consumed: at, state: { assembly } };
}

function frame(opcode: number, payload: Uint8Array): Uint8Array {
  const length = payload.length;
  const header = length < 126 ? 2 : length < 0x10000 ? 4 : 10;
  const out = new Uint8Array(header + length);
  out[0] = 0x80 | opcode;
  if (length < 126) {
    out[1] = length;
  } else if (length < 0x10000) {
    out[1] = 126;
    out[2] = length >> 8;
    out[3] = length & 0xff;
  } else {
    out[1] = 127;
    let rest = length;
    for (let index = 9; index >= 2; index -= 1) {
      out[index] = rest % 256;
      rest = Math.floor(rest / 256);
    }
  }
  out.set(payload, header);
  return out;
}

/** One whole text message, unmasked, as a server sends it. */
export function textFrame(text: string): Uint8Array {
  return frame(OPCODES.text, utf8Encode(text));
}

export function pongFrame(payload: Uint8Array): Uint8Array {
  return frame(OPCODES.pong, payload);
}

/** A close frame. The reason is cut to fit the 123 bytes a close frame has room for, at a character boundary. */
export function closeFrame(code: number, reason: string): Uint8Array {
  // By code point, not UTF-16 unit: a cut between the two halves of a surrogate pair would be written as U+FFFD.
  let text = '';
  let length = 0;
  for (const point of reason) {
    const size = utf8Encode(point).length;
    if (length + size > 123) break;
    text += point;
    length += size;
  }
  const bytes = utf8Encode(text);
  const payload = new Uint8Array(2 + bytes.length);
  payload[0] = code >> 8;
  payload[1] = code & 0xff;
  payload.set(bytes, 2);
  return frame(OPCODES.close, payload);
}
