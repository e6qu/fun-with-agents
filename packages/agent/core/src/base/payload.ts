// Opaque payloads (D24): data the agent carries without interpreting it. The
// core can store, forward, measure and hash a payload, and does not look inside.

import { MediaType, Sha256 } from './brand.ts';
import { bytesEqual, utf8Encode } from './bytes.ts';
import { sha256Hex } from './sha256.ts';

export interface Payload {
  readonly mediaType: MediaType;
  readonly bytes: Uint8Array;
}

function mediaType(text: string): MediaType {
  if (MediaType.is(text)) return text;
  throw new Error(`not a media type: ${text}`);
}

export const TEXT_PLAIN: MediaType = mediaType('text/plain');
export const APPLICATION_JSON: MediaType = mediaType('application/json');
export const OCTET_STREAM: MediaType = mediaType('application/octet-stream');

export function textPayload(text: string): Payload {
  return { mediaType: TEXT_PLAIN, bytes: utf8Encode(text) };
}

export function jsonPayload(jsonText: string): Payload {
  return { mediaType: APPLICATION_JSON, bytes: utf8Encode(jsonText) };
}

export function hashBytes(bytes: Uint8Array): Sha256 {
  const hex = sha256Hex(bytes);
  if (Sha256.is(hex)) return hex;
  throw new Error('sha256 produced a malformed digest');
}

export function hashText(text: string): Sha256 {
  return hashBytes(utf8Encode(text));
}

export function payloadHash(payload: Payload): Sha256 {
  return hashBytes(payload.bytes);
}

export function payloadSize(payload: Payload): number {
  return payload.bytes.length;
}

export function payloadEquals(a: Payload, b: Payload): boolean {
  return a.mediaType === b.mediaType && bytesEqual(a.bytes, b.bytes);
}

export function octetPayload(bytes: Uint8Array): Payload {
  return { mediaType: OCTET_STREAM, bytes };
}
