// What the dialects of `fwa rpc` and `fwa acp` show of a payload in the log:
// its text, and a tool call's arguments as the JSON object the model sent.

import { readJson } from '@fwa/codec';
import { utf8Decode } from '@fwa/core';
import type { Payload } from '@fwa/core';

/** A JSON value, as the dialects' shapes are written. */
export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

/** A payload's text, or, when it is not UTF-8, a note of what it is: bytes are not put into a line of JSON. */
export function payloadText(payload: Payload): string {
  const decoded = utf8Decode(payload.bytes);
  return decoded.kind === 'Text' ? decoded.text : `[${payload.bytes.length} bytes of ${payload.mediaType}]`;
}

export function isJson(value: unknown): value is Json {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') return true;
  if (Array.isArray(value)) return value.every(isJson);
  if (typeof value === 'object') return Object.values(value).every(isJson);
  return false;
}

/** A tool call's arguments as the model sent them: a JSON object, or, when they are not one, the text under `input`. */
export function argumentsJson(payload: Payload): Json {
  const raw = payloadText(payload);
  const parsed = readJson(raw);
  if (parsed.ok && isJson(parsed.value) && typeof parsed.value === 'object' && parsed.value !== null && !Array.isArray(parsed.value)) return parsed.value;
  return { input: raw };
}
