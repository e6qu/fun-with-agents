// zlib streams (RFC 1950, RFC 1951) as a pack needs them. A pack is a run of
// zlib streams with nothing between them that says where each ends, so the
// reader must report how much input it used; the platform's decompression
// stream does not. Output leaves in pieces and never exceeds the size the
// caller allows, so a small stream cannot be made to fill memory.
//
// The writer stores without compressing: a pack's objects need not be small.

import { err, ok } from '@fwa/core';
import type { Result } from '@fwa/core';

export type InflateError =
  | { readonly kind: 'Truncated' }
  | { readonly kind: 'Corrupt'; readonly detail: string }
  /** The stream holds more than `limit` bytes. */
  | { readonly kind: 'TooLong'; readonly limit: number }
  | { readonly kind: 'ChecksumMismatch' };

export interface Inflated {
  /** The index of the first input byte after the stream. */
  readonly next: number;
  readonly size: number;
}

interface Huffman {
  /** How many codes there are of each length. */
  readonly count: Uint16Array;
  /** The symbols in order of their codes. */
  readonly symbol: Uint16Array;
}

const MAX_BITS = 15;
const WINDOW = 32768;
const PIECE = 65536;

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DISTANCE_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DISTANCE_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/**
 * The canonical code for these code lengths. `left` is how many codes of the
 * longest length are unused: negative when the lengths claim more codes than
 * exist.
 */
function huffman(lengths: readonly number[]): { readonly code: Huffman; readonly left: number } {
  const count = new Uint16Array(MAX_BITS + 1);
  for (const length of lengths) count[length] = (count[length] ?? 0) + 1;
  let left = 1;
  for (let length = 1; length <= MAX_BITS; length++) {
    left = left * 2 - (count[length] ?? 0);
    if (left < 0) break;
  }
  const offsets = new Uint16Array(MAX_BITS + 2);
  for (let length = 1; length <= MAX_BITS; length++) offsets[length + 1] = (offsets[length] ?? 0) + (count[length] ?? 0);
  const symbol = new Uint16Array(lengths.length);
  lengths.forEach((length, index) => {
    if (length === 0) return;
    const at = offsets[length] ?? 0;
    symbol[at] = index;
    offsets[length] = at + 1;
  });
  return { code: { count, symbol }, left };
}

function fixedLengths(): number[] {
  const lengths: number[] = [];
  for (let i = 0; i < 288; i++) lengths.push(i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8);
  return lengths;
}

const FIXED_LITERALS = huffman(fixedLengths()).code;
const FIXED_DISTANCES = huffman(new Array<number>(30).fill(5)).code;

const TRUNCATED: InflateError = { kind: 'Truncated' };
const corrupt = (detail: string): InflateError => ({ kind: 'Corrupt', detail });

/**
 * Inflates the zlib stream that starts at `input[start]`. `sink` is given the
 * output in order, in pieces that are valid only during the call. Nothing past
 * `limit` bytes is produced: a longer stream is an error.
 */
export function inflateZlib(input: Uint8Array, start: number, limit: number, sink: (piece: Uint8Array) => void): Result<Inflated, InflateError> {
  let position = start;
  let bitBuffer = 0;
  let bitCount = 0;
  // Sized for the output allowed: a pack of many small objects inflates each, and buffers of the full size
  // for each made a pack of 200,000 objects of a few bytes take seventeen seconds. A distance never reaches
  // before the start of the output, so a window as long as the output holds all it can refer to.
  let windowSize = 1;
  while (windowSize < WINDOW && windowSize < limit) windowSize *= 2;
  const mask = windowSize - 1;
  const window = new Uint8Array(windowSize);
  let windowAt = 0;
  const piece = new Uint8Array(Math.max(1, Math.min(PIECE, limit)));
  let pieceAt = 0;
  let total = 0;
  let a = 1;
  let b = 0;

  const flush = (): void => {
    if (pieceAt === 0) return;
    const out = piece.subarray(0, pieceAt);
    // Adler-32, with the sums reduced often enough to stay exact.
    for (let i = 0; i < out.length; ) {
      const end = Math.min(out.length, i + 3800);
      for (; i < end; i++) {
        a += out[i] ?? 0;
        b += a;
      }
      a %= 65521;
      b %= 65521;
    }
    sink(out);
    pieceAt = 0;
  };
  /** False when the output would pass the limit. */
  const put = (byte: number): boolean => {
    if (total >= limit) return false;
    window[windowAt] = byte;
    windowAt = (windowAt + 1) & mask;
    piece[pieceAt++] = byte;
    total += 1;
    if (pieceAt === piece.length) flush();
    return true;
  };
  /** The next `need` bits, or -1 at the end of the input. */
  const bits = (need: number): number => {
    while (bitCount < need) {
      if (position >= input.length) return -1;
      bitBuffer |= (input[position++] ?? 0) << bitCount;
      bitCount += 8;
    }
    const value = bitBuffer & ((1 << need) - 1);
    bitBuffer >>>= need;
    bitCount -= need;
    return value;
  };
  /** The next symbol of `code`; -1 at the end of the input, -2 for a code that is not in it. */
  const decode = (code: Huffman): number => {
    let value = 0;
    let first = 0;
    let index = 0;
    for (let length = 1; length <= MAX_BITS; length++) {
      const bit = bits(1);
      if (bit < 0) return -1;
      value |= bit;
      const count = code.count[length] ?? 0;
      if (value - count < first) return code.symbol[index + (value - first)] ?? 0;
      index += count;
      first += count;
      first <<= 1;
      value <<= 1;
    }
    return -2;
  };

  const header = bits(16);
  if (header < 0) return err(TRUNCATED);
  const method = header & 0xff;
  const flags = header >>> 8;
  if ((method & 0x0f) !== 8 || method >>> 4 > 7 || ((method << 8) | flags) % 31 !== 0) return err(corrupt('not a zlib stream'));
  if ((flags & 0x20) !== 0) return err(corrupt('the stream needs a preset dictionary'));

  const codes = (literals: Huffman, distances: Huffman): InflateError | undefined => {
    for (;;) {
      const symbol = decode(literals);
      if (symbol === -1) return TRUNCATED;
      if (symbol === -2) return corrupt('a code that is not in the table');
      if (symbol < 256) {
        if (!put(symbol)) return { kind: 'TooLong', limit };
        continue;
      }
      if (symbol === 256) return undefined;
      const lengthIndex = symbol - 257;
      const lengthBase = LENGTH_BASE[lengthIndex];
      if (lengthBase === undefined) return corrupt('a length code out of range');
      const lengthMore = bits(LENGTH_EXTRA[lengthIndex] ?? 0);
      if (lengthMore < 0) return TRUNCATED;
      const distanceSymbol = decode(distances);
      if (distanceSymbol === -1) return TRUNCATED;
      const distanceBase = distanceSymbol < 0 ? undefined : DISTANCE_BASE[distanceSymbol];
      if (distanceBase === undefined) return corrupt('a distance code out of range');
      const distanceMore = bits(DISTANCE_EXTRA[distanceSymbol] ?? 0);
      if (distanceMore < 0) return TRUNCATED;
      const distance = distanceBase + distanceMore;
      if (distance > total) return corrupt('a distance that reaches before the start of the output');
      for (let n = lengthBase + lengthMore; n > 0; n--) {
        if (!put(window[(windowAt - distance) & mask] ?? 0)) return { kind: 'TooLong', limit };
      }
    }
  };

  const dynamic = (): InflateError | undefined => {
    const counts = bits(14);
    if (counts < 0) return TRUNCATED;
    const literalCount = (counts & 0x1f) + 257;
    const distanceCount = ((counts >>> 5) & 0x1f) + 1;
    const lengthCodeCount = (counts >>> 10) + 4;
    if (literalCount > 286 || distanceCount > 30) return corrupt('too many codes');
    const lengthLengths = new Array<number>(19).fill(0);
    for (let i = 0; i < lengthCodeCount; i++) {
      const value = bits(3);
      if (value < 0) return TRUNCATED;
      lengthLengths[CODE_LENGTH_ORDER[i] ?? 0] = value;
    }
    const lengthCode = huffman(lengthLengths);
    if (lengthCode.left !== 0) return corrupt('the code length code is not complete');
    const lengths: number[] = [];
    while (lengths.length < literalCount + distanceCount) {
      const symbol = decode(lengthCode.code);
      if (symbol === -1) return TRUNCATED;
      if (symbol === -2) return corrupt('a code that is not in the table');
      if (symbol < 16) {
        lengths.push(symbol);
        continue;
      }
      let repeated = 0;
      let times: number;
      if (symbol === 16) {
        const last = lengths[lengths.length - 1];
        if (last === undefined) return corrupt('a repeat with nothing to repeat');
        repeated = last;
        const more = bits(2);
        if (more < 0) return TRUNCATED;
        times = 3 + more;
      } else {
        const more = bits(symbol === 17 ? 3 : 7);
        if (more < 0) return TRUNCATED;
        times = (symbol === 17 ? 3 : 11) + more;
      }
      if (lengths.length + times > literalCount + distanceCount) return corrupt('too many code lengths');
      for (; times > 0; times--) lengths.push(repeated);
    }
    if ((lengths[256] ?? 0) === 0) return corrupt('no end-of-block code');
    const literalLengths = lengths.slice(0, literalCount);
    const distanceLengths = lengths.slice(literalCount);
    const literals = huffman(literalLengths);
    // An incomplete code is allowed only when it has a single code of one bit.
    const single = (lengthsOf: readonly number[]): boolean => lengthsOf.filter((length) => length !== 0).length === 1 && lengthsOf.includes(1);
    if (literals.left < 0 || (literals.left > 0 && !single(literalLengths))) return corrupt('the literal code is not valid');
    const distances = huffman(distanceLengths);
    if (distances.left < 0 || (distances.left > 0 && !single(distanceLengths) && distanceLengths.some((length) => length !== 0))) {
      return corrupt('the distance code is not valid');
    }
    return codes(literals.code, distances.code);
  };

  const stored = (): InflateError | undefined => {
    bitBuffer = 0;
    bitCount = 0;
    if (position + 4 > input.length) return TRUNCATED;
    const length = (input[position] ?? 0) | ((input[position + 1] ?? 0) << 8);
    const check = (input[position + 2] ?? 0) | ((input[position + 3] ?? 0) << 8);
    if ((length ^ check) !== 0xffff) return corrupt('a stored block whose length does not match its complement');
    position += 4;
    if (position + length > input.length) return TRUNCATED;
    for (let i = 0; i < length; i++) {
      if (!put(input[position + i] ?? 0)) return { kind: 'TooLong', limit };
    }
    position += length;
    return undefined;
  };

  for (;;) {
    const last = bits(1);
    const type = bits(2);
    if (last < 0 || type < 0) return err(TRUNCATED);
    const failed = type === 0 ? stored() : type === 1 ? codes(FIXED_LITERALS, FIXED_DISTANCES) : type === 2 ? dynamic() : corrupt('a block of a reserved type');
    if (failed !== undefined) return err(failed);
    if (last === 1) break;
  }
  flush();
  // The reader takes a byte only when it needs one, so what is left over belongs to the last byte used.
  if (position + 4 > input.length) return err(TRUNCATED);
  const expected = (((input[position] ?? 0) << 24) | ((input[position + 1] ?? 0) << 16) | ((input[position + 2] ?? 0) << 8) | (input[position + 3] ?? 0)) >>> 0;
  if (expected !== ((b << 16) | a) >>> 0) return err({ kind: 'ChecksumMismatch' });
  return ok({ next: position + 4, size: total });
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 3800);
    for (; i < end; i++) {
      a += bytes[i] ?? 0;
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/**
 * `data` as a zlib stream of stored blocks, as the parts to write in order.
 * The data itself is not copied: the parts point into it.
 */
export function zlibStored(data: Uint8Array): Uint8Array[] {
  const parts: Uint8Array[] = [Uint8Array.of(0x78, 0x01)];
  let at = 0;
  do {
    const length = Math.min(65535, data.length - at);
    const last = at + length === data.length;
    parts.push(Uint8Array.of(last ? 1 : 0, length & 255, length >>> 8, ~length & 255, (~length >>> 8) & 255));
    if (length > 0) parts.push(data.subarray(at, at + length));
    at += length;
  } while (at < data.length);
  const sum = adler32(data);
  parts.push(Uint8Array.of(sum >>> 24, (sum >>> 16) & 255, (sum >>> 8) & 255, sum & 255));
  return parts;
}
