// The byte patterns a secret value is recognised by (design 24.3, E6, E7).
//
// For one secret value the patterns are:
//
//   - the value itself, as UTF-8;
//   - the value percent-encoded: everything but unreserved characters, and the
//     `encodeURIComponent` set, each with upper- and lower-case hex, and each
//     again with a space written as `+`;
//   - the value as it is written inside a JSON string, with and without the
//     optional `\/` escape;
//   - the value's bytes in hexadecimal, lower- and upper-case, as a service
//     that echoes a request may show them (a dump of its bytes);
//   - the value inside base64 and base64url text. Base64 encodes three bytes
//     at a time, so a value can sit at three alignments. For each alignment the
//     pattern is the run of characters fixed by the value alone, which is found
//     whatever precedes or follows it (`base64("user:" + value)` included).
//     A second pattern per alignment adds the final character as it is when
//     the value ends the encoded data.
//
// Encoded patterns shorter than `MIN_ENCODED_PATTERN_BYTES` are not derived:
// they would match ordinary text. The value itself is always a pattern. An
// empty value has no patterns; the imperative shell refuses to use one.
//
// What is not caught, stated plainly: when a value sits in the middle of base64
// text, the one character on each side that mixes its bits with a neighbour's
// is left in place (at most four bits of the first and of the last byte).

import { concatBytes, none, some, toBase64, utf8Encode } from '@fwa/core';
import type { Option, SecretId } from '@fwa/core';

export interface SecretValue {
  readonly id: SecretId;
  readonly value: string;
}

export interface SecretPattern {
  readonly id: SecretId;
  readonly bytes: Uint8Array;
}

/** Patterns prepared for scanning. Built once per set of secrets. */
export interface SecretPatterns {
  readonly all: readonly SecretPattern[];
  /** 256 entries, indexed by a pattern's first byte; each longest first. */
  readonly byFirstByte: readonly (readonly SecretPattern[])[];
  /** Length of the longest pattern; zero when there are none. */
  readonly longest: number;
}

export const MIN_ENCODED_PATTERN_BYTES = 8;

const HEX_UPPER = '0123456789ABCDEF';
const HEX_LOWER = '0123456789abcdef';
const UNRESERVED = /^[A-Za-z0-9._~-]$/;
const URI_COMPONENT = /^[A-Za-z0-9._~!'()*-]$/;

function percentEncode(bytes: Uint8Array, keep: RegExp, hex: string, spaceAsPlus: boolean): string {
  let out = '';
  for (const byte of bytes) {
    const character = String.fromCharCode(byte);
    if (byte < 0x80 && keep.test(character)) out += character;
    else if (spaceAsPlus && byte === 0x20) out += '+';
    else out += `%${hex.charAt(byte >> 4)}${hex.charAt(byte & 15)}`;
  }
  return out;
}

const JSON_SHORT_ESCAPES: readonly (readonly [number, string])[] = [
  [0x08, '\\b'],
  [0x09, '\\t'],
  [0x0a, '\\n'],
  [0x0c, '\\f'],
  [0x0d, '\\r'],
  [0x22, '\\"'],
  [0x5c, '\\\\'],
];

/** `text` as the contents of a JSON string. Characters above ASCII are left as they are. */
function jsonEscape(text: string, escapeSlash: boolean): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const short = JSON_SHORT_ESCAPES.find(([escaped]) => escaped === code);
    if (short !== undefined) out += short[1];
    else if (code < 0x20) out += `\\u00${HEX_LOWER.charAt(code >> 4)}${HEX_LOWER.charAt(code & 15)}`;
    else if (escapeSlash && code === 0x2f) out += '\\/';
    else out += text.charAt(i);
  }
  return out;
}

function base64Forms(bytes: Uint8Array): readonly string[] {
  const forms: string[] = [];
  for (let lead = 0; lead < 3; lead++) {
    const encoded = toBase64(concatBytes([new Uint8Array(lead), bytes]));
    // Characters that carry bits of the bytes before the value.
    const start = lead === 0 ? 0 : lead + 1;
    const partial = (lead + bytes.length) % 3;
    // Without padding; the last character is partly padding bits when `partial` is not zero.
    const terminalEnd = partial === 0 ? encoded.length : encoded.length - (partial === 1 ? 2 : 1);
    const stableEnd = partial === 0 ? terminalEnd : terminalEnd - 1;
    forms.push(encoded.slice(start, stableEnd));
    if (terminalEnd !== stableEnd) forms.push(encoded.slice(start, terminalEnd));
  }
  return forms;
}

function hexOf(bytes: Uint8Array, digits: string): string {
  let out = '';
  for (const byte of bytes) out += `${digits.charAt(byte >> 4)}${digits.charAt(byte & 15)}`;
  return out;
}

function toBase64Url(text: string): string {
  return text.replaceAll('+', '-').replaceAll('/', '_');
}

/** Every pattern for one secret value, without duplicates. */
export function secretPatterns(secret: SecretValue): readonly SecretPattern[] {
  const raw = utf8Encode(secret.value);
  if (raw.length === 0) return [];
  const seen: string[] = [secret.value];
  const patterns: SecretPattern[] = [{ id: secret.id, bytes: raw }];
  const derived: string[] = [];
  for (const keep of [UNRESERVED, URI_COMPONENT]) {
    for (const hex of [HEX_UPPER, HEX_LOWER]) {
      derived.push(percentEncode(raw, keep, hex, false), percentEncode(raw, keep, hex, true));
    }
  }
  if (secret.value.includes(' ')) derived.push(secret.value.replaceAll(' ', '+'));
  derived.push(jsonEscape(secret.value, false), jsonEscape(secret.value, true));
  derived.push(hexOf(raw, HEX_LOWER), hexOf(raw, HEX_UPPER));
  for (const form of base64Forms(raw)) derived.push(form, toBase64Url(form));
  for (const text of derived) {
    if (text.length < MIN_ENCODED_PATTERN_BYTES || seen.includes(text)) continue;
    seen.push(text);
    patterns.push({ id: secret.id, bytes: utf8Encode(text) });
  }
  return patterns;
}

export function compileSecretPatterns(secrets: readonly SecretValue[]): SecretPatterns {
  const all: SecretPattern[] = [];
  const buckets: SecretPattern[][] = [];
  for (let i = 0; i < 256; i++) buckets.push([]);
  let longest = 0;
  for (const secret of secrets) {
    for (const pattern of secretPatterns(secret)) {
      all.push(pattern);
      buckets[pattern.bytes[0] ?? 0]?.push(pattern);
      if (pattern.bytes.length > longest) longest = pattern.bytes.length;
    }
  }
  for (const bucket of buckets) bucket.sort((a, b) => b.bytes.length - a.bytes.length);
  return { all, byFirstByte: buckets, longest };
}

function matchesAt(data: Uint8Array, at: number, pattern: Uint8Array, length: number): boolean {
  for (let k = 0; k < length; k++) {
    if (data[at + k] !== pattern[k]) return false;
  }
  return true;
}

export type Probe =
  | { readonly kind: 'NoMatch' }
  | { readonly kind: 'Match'; readonly pattern: SecretPattern }
  /** The data ends inside what may be a pattern; only more data can tell. */
  | { readonly kind: 'NeedMore' };

const NO_MATCH: Probe = { kind: 'NoMatch' };
const NEED_MORE: Probe = { kind: 'NeedMore' };

/**
 * What starts at `at`: the longest pattern found there. When `final` is false
 * and the data ends inside a possible pattern, the answer is `NeedMore`, even
 * if a shorter pattern already matches, so that the longest always wins.
 */
export function probe(patterns: SecretPatterns, data: Uint8Array, at: number, final: boolean): Probe {
  const first = data[at];
  if (first === undefined) return NO_MATCH;
  const candidates = patterns.byFirstByte[first];
  if (candidates === undefined || candidates.length === 0) return NO_MATCH;
  const remaining = data.length - at;
  for (const pattern of candidates) {
    const length = pattern.bytes.length;
    if (length > remaining) {
      if (!final && matchesAt(data, at, pattern.bytes, remaining)) return NEED_MORE;
      continue;
    }
    if (matchesAt(data, at, pattern.bytes, length)) return { kind: 'Match', pattern };
  }
  return NO_MATCH;
}

/** The secret whose pattern occurs first in `data`, if any. */
export function findPattern(patterns: SecretPatterns, data: Uint8Array): Option<SecretId> {
  if (patterns.longest === 0) return none;
  for (let at = 0; at < data.length; at++) {
    const found = probe(patterns, data, at, true);
    if (found.kind === 'Match') return some(found.pattern.id);
  }
  return none;
}

function hexValue(code: number | undefined): number {
  if (code === undefined) return -1;
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  return -1;
}

/** Decodes every well-formed `%XX`; anything else is kept as it is. */
export function percentDecodeBytes(data: Uint8Array): Uint8Array {
  // Decoding never lengthens, so one buffer of the input's size holds it: a request body can be large.
  const out = new Uint8Array(data.length);
  let length = 0;
  for (let i = 0; i < data.length; i++) {
    const byte = data[i] ?? 0;
    const high = byte === 0x25 ? hexValue(data[i + 1]) : -1;
    const low = high < 0 ? -1 : hexValue(data[i + 2]);
    if (low < 0) {
      out[length++] = byte;
      continue;
    }
    out[length++] = high * 16 + low;
    i += 2;
  }
  return out.subarray(0, length);
}

/**
 * Looks for a secret in `data` as it stands and, when it holds percent signs,
 * in its percent-decoded form, so no mix of encoded and plain characters hides
 * a value.
 */
export function findSecretInBytes(patterns: SecretPatterns, data: Uint8Array): Option<SecretId> {
  const plain = findPattern(patterns, data);
  if (plain.kind === 'Some' || !data.includes(0x25)) return plain;
  return findPattern(patterns, percentDecodeBytes(data));
}

export function findSecretInText(patterns: SecretPatterns, text: string): Option<SecretId> {
  return findSecretInBytes(patterns, utf8Encode(text));
}
