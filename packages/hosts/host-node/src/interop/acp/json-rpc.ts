// JSON-RPC 2.0 as the Agent Client Protocol carries it over standard input and
// output: one message a line. Written here rather than taken from a package:
// the framing is small, and what is read is checked here, where a client that
// does not speak it is told why.
//
// Batches are not taken: ACP sends none, and a batch would let one line hold
// many requests whose answers are written in an order the client cannot tell
// apart from single ones.

import { readJson } from '@fwa/codec';
import type { Json } from '../payload-json.ts';
import { isJson } from '../payload-json.ts';

/** The ids JSON-RPC allows: a number or a string. A null id is only for an answer to a request whose id was not read. */
export type RequestId = number | string;

/** The codes JSON-RPC 2.0 defines, and the one ACP adds for a session it does not have. */
export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;
export const RESOURCE_NOT_FOUND = -32002;

export type Params = { readonly [key: string]: Json };

/** One message from the client, read. */
export type Incoming =
  | { readonly kind: 'Request'; readonly id: RequestId; readonly method: string; readonly params: Params }
  | { readonly kind: 'Notification'; readonly method: string; readonly params: Params }
  /** An answer to a request this side made. This agent makes none, so one is only noted. */
  | { readonly kind: 'Response'; readonly id: RequestId | null }
  /** What could not be read, with the answer it gets: the id when one was read, or null. */
  | { readonly kind: 'Invalid'; readonly id: RequestId | null; readonly code: number; readonly message: string };

function isObject(value: unknown): value is { readonly [key: string]: unknown } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function idOf(value: unknown): RequestId | null | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (value === null) return null;
  return undefined;
}

/** Reads one line as a JSON-RPC 2.0 message. */
export function readMessage(line: string): Incoming {
  const decoded = readJson(line);
  if (!decoded.ok) {
    if (decoded.error.expected !== 'JSON text') return { kind: 'Invalid', id: null, code: INVALID_REQUEST, message: decoded.error.expected };
    return { kind: 'Invalid', id: null, code: PARSE_ERROR, message: 'the line is not JSON' };
  }
  const parsed = decoded.value;
  if (Array.isArray(parsed)) return { kind: 'Invalid', id: null, code: INVALID_REQUEST, message: 'batches are not taken: send one message a line' };
  if (!isObject(parsed)) return { kind: 'Invalid', id: null, code: INVALID_REQUEST, message: 'a message is a JSON object' };
  const id = idOf(parsed['id']);
  const known = id === undefined ? null : id;
  if (parsed['jsonrpc'] !== '2.0') return { kind: 'Invalid', id: known, code: INVALID_REQUEST, message: '"jsonrpc" must be "2.0"' };
  if ('id' in parsed && id === undefined) return { kind: 'Invalid', id: null, code: INVALID_REQUEST, message: '"id" must be a whole number or a string' };
  const method = parsed['method'];
  if (method === undefined) {
    if ('result' in parsed || 'error' in parsed) return { kind: 'Response', id: known };
    return { kind: 'Invalid', id: known, code: INVALID_REQUEST, message: 'a message needs "method", or is an answer with "result" or "error"' };
  }
  if (typeof method !== 'string') return { kind: 'Invalid', id: known, code: INVALID_REQUEST, message: '"method" must be a string' };
  const raw = parsed['params'];
  // ACP's parameters are always an object; one that is left out is an empty one.
  if (raw !== undefined && !(isObject(raw) && isJson(raw))) return { kind: 'Invalid', id: known, code: INVALID_PARAMS, message: '"params" must be an object' };
  const params: Params = raw === undefined ? {} : (raw as Params);
  if (id === undefined) return { kind: 'Notification', method, params };
  if (id === null) return { kind: 'Invalid', id: null, code: INVALID_REQUEST, message: 'a request\'s "id" must not be null' };
  return { kind: 'Request', id, method, params };
}

export function resultLine(id: RequestId, result: Json): string {
  return JSON.stringify({ jsonrpc: '2.0', id, result });
}

export function errorLine(id: RequestId | null, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });
}

export function notificationLine(method: string, params: Json): string {
  return JSON.stringify({ jsonrpc: '2.0', method, params });
}
