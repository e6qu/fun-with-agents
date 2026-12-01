// pkt-line framing, the unit of git's wire protocols: four hex digits of length
// (which count themselves), then that much data. Lengths 0, 1 and 2 are the
// flush, delimiter and response-end markers and carry no data.

import { concatBytes, err, ok, utf8Decode, utf8Encode } from '@fwa/core';
import type { Result } from '@fwa/core';

/** The most data one pkt-line may carry. */
export const PKT_MAX_DATA = 65516;

export type Pkt =
  | { readonly kind: 'Data'; readonly data: Uint8Array }
  | { readonly kind: 'Flush' }
  | { readonly kind: 'Delimiter' }
  | { readonly kind: 'ResponseEnd' };

export type PktHeader = { readonly kind: 'Data'; readonly length: number } | { readonly kind: 'Flush' } | { readonly kind: 'Delimiter' } | { readonly kind: 'ResponseEnd' };

const HEX = '0123456789abcdef';

function hexDigit(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  return -1;
}

/** Reads the four length digits. The error is the reason they are not a length. */
export function parsePktHeader(four: Uint8Array): Result<PktHeader, string> {
  if (four.length !== 4) return err('a pkt-line length is four hex digits');
  let length = 0;
  for (const code of four) {
    const digit = hexDigit(code);
    if (digit < 0) return err('a pkt-line length is not hex digits');
    length = length * 16 + digit;
  }
  if (length === 0) return ok({ kind: 'Flush' });
  if (length === 1) return ok({ kind: 'Delimiter' });
  if (length === 2) return ok({ kind: 'ResponseEnd' });
  if (length === 3) return err('a pkt-line length of 3');
  if (length - 4 > PKT_MAX_DATA) return err('a pkt-line longer than the protocol allows');
  return ok({ kind: 'Data', length: length - 4 });
}

export function pktData(data: Uint8Array): Uint8Array {
  if (data.length > PKT_MAX_DATA) throw new Error(`a pkt-line cannot carry ${data.length} bytes`);
  const length = data.length + 4;
  const header = HEX.charAt((length >> 12) & 15) + HEX.charAt((length >> 8) & 15) + HEX.charAt((length >> 4) & 15) + HEX.charAt(length & 15);
  return concatBytes([utf8Encode(header), data]);
}

/** One line of text as a pkt-line, with the newline the protocol puts after it. */
export function pktLine(text: string): Uint8Array {
  return pktData(utf8Encode(`${text}\n`));
}

export const PKT_FLUSH: Uint8Array = utf8Encode('0000');
export const PKT_DELIMITER: Uint8Array = utf8Encode('0001');

/** The text of a data pkt-line, without its one trailing newline. A line that is not UTF-8 is an error. */
export function pktText(data: Uint8Array): Result<string, string> {
  const decoded = utf8Decode(data);
  if (decoded.kind !== 'Text') return err('a line that is not text');
  return ok(decoded.text.endsWith('\n') ? decoded.text.slice(0, -1) : decoded.text);
}

/** Every pkt-line of a complete buffer. */
export function parsePkts(input: Uint8Array): Result<readonly Pkt[], string> {
  const out: Pkt[] = [];
  let at = 0;
  while (at < input.length) {
    if (at + 4 > input.length) return err('the data ends inside a pkt-line length');
    const header = parsePktHeader(input.subarray(at, at + 4));
    if (!header.ok) return header;
    at += 4;
    if (header.value.kind !== 'Data') {
      out.push({ kind: header.value.kind });
      continue;
    }
    if (at + header.value.length > input.length) return err('the data ends inside a pkt-line');
    out.push({ kind: 'Data', data: input.subarray(at, at + header.value.length) });
    at += header.value.length;
  }
  return ok(out);
}
