// The Model Context Protocol over Streamable HTTP, as far as tools go (A5):
// what the client says, and parsers for what a server answers. Everything a
// server sends is untrusted input: it is parsed here into the domain types
// below and nowhere else (19.2). The parsers read the fields they need and
// ignore the rest, because the protocol lets servers add fields freely; a
// field that is needed and is missing or of the wrong kind is a fault that
// names its path.
//
// Nothing here opens a connection or holds a credential. Requests leave as
// text for the egress proxy to send (E1).

import { err, isNonEmpty, none, ok, some, utf8Decode } from '@fwa/core';
import type { EgressDenial, EgressResponse, HttpHeader, NonEmptyArray, Option, Result } from '@fwa/core';
import { describeDenial, headerValue } from '@fwa/egress';

/** The protocol revisions this client speaks, newest first. The first is the one it asks for. */
export const MCP_PROTOCOL_VERSIONS: NonEmptyArray<string> = ['2025-06-18', '2025-03-26'];

export type McpFault =
  /** The egress proxy refused the request: no rule, a budget, a secret that could not be read. */
  | { readonly kind: 'Denied'; readonly denial: EgressDenial }
  | { readonly kind: 'Transport'; readonly detail: string }
  | { readonly kind: 'HttpStatus'; readonly status: number }
  | { readonly kind: 'Malformed'; readonly path: string; readonly expected: string; readonly found: string }
  /** The server answered with a JSON-RPC error. Its message is the server's own text: data, never an instruction (O2). */
  | { readonly kind: 'RpcError'; readonly code: number; readonly message: string }
  | { readonly kind: 'UnsupportedVersion'; readonly offered: string }
  /** The response held no answer to the request that was sent. */
  | { readonly kind: 'NoAnswer' }
  | { readonly kind: 'TooManyPages'; readonly limit: number };

export function describeMcpFault(fault: McpFault): string {
  switch (fault.kind) {
    case 'Denied':
      return `the request was denied: ${describeDenial(fault.denial)}`;
    case 'Transport':
      return `the server could not be reached: ${fault.detail}`;
    case 'HttpStatus':
      return `the server answered with HTTP status ${fault.status}`;
    case 'Malformed':
      return `the server's answer is malformed at ${fault.path}: expected ${fault.expected}, found ${fault.found}`;
    case 'RpcError':
      return `the server reported error ${fault.code}: ${fault.message}`;
    case 'UnsupportedVersion':
      return `the server speaks protocol revision "${fault.offered}"; this client speaks ${MCP_PROTOCOL_VERSIONS.join(', ')}`;
    case 'NoAnswer':
      return 'the response held no answer to the request';
    case 'TooManyPages':
      return `the tool list did not end within ${fault.limit} pages`;
  }
}

/** A tool as a server lists it. The schemas are JSON Schema text, not yet converted. */
export interface RemoteTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: string;
  readonly outputSchema: Option<string>;
}

export interface ToolsPage {
  readonly tools: readonly RemoteTool[];
  readonly next: Option<string>;
}

export type ResultBlock =
  | { readonly kind: 'Text'; readonly text: string }
  /** An image, audio, a resource: named by its type, not carried. */
  | { readonly kind: 'Other'; readonly type: string };

export interface CallResult {
  readonly content: readonly ResultBlock[];
  /** The structured result as JSON text, when the server sent one. */
  readonly structured: Option<string>;
  readonly isError: boolean;
}

/** What the server said when the connection was set up. */
export interface Handshake {
  readonly protocolVersion: string;
  /** The session the server opened, sent back on every later request. */
  readonly session: Option<string>;
}

// --- what the client sends -----------------------------------------------------------

export interface ClientIdentity {
  readonly name: string;
  readonly version: string;
}

const HEADERS: readonly HttpHeader[] = [
  { name: 'content-type', value: 'application/json' },
  // A server may answer with one JSON message or with a stream of events; both are read.
  { name: 'accept', value: 'application/json, text/event-stream' },
];

/** The headers of a request: the fixed ones, and once the handshake is done, what it agreed. */
export function requestHeaders(handshake: Option<Handshake>): readonly HttpHeader[] {
  if (handshake.kind === 'None') return HEADERS;
  const agreed: HttpHeader[] = [...HEADERS, { name: 'mcp-protocol-version', value: handshake.value.protocolVersion }];
  if (handshake.value.session.kind === 'Some') agreed.push({ name: 'mcp-session-id', value: handshake.value.session.value });
  return agreed;
}

/** The client declares no capabilities: a server has nothing it may ask of it. */
export function initializeRequest(id: number, client: ClientIdentity): string {
  const info = `{"name":${JSON.stringify(client.name)},"version":${JSON.stringify(client.version)}}`;
  return `{"jsonrpc":"2.0","id":${id},"method":"initialize","params":{"protocolVersion":${JSON.stringify(MCP_PROTOCOL_VERSIONS[0])},"capabilities":{},"clientInfo":${info}}}`;
}

export const INITIALIZED_NOTIFICATION = '{"jsonrpc":"2.0","method":"notifications/initialized"}';

export function listToolsRequest(id: number, cursor: Option<string>): string {
  const params = cursor.kind === 'Some' ? `,"params":{"cursor":${JSON.stringify(cursor.value)}}` : '';
  return `{"jsonrpc":"2.0","id":${id},"method":"tools/list"${params}}`;
}

/** `argumentsJson` is JSON text already checked against the tool's input shape. */
export function callToolRequest(id: number, name: string, argumentsJson: string): string {
  return `{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":${JSON.stringify(name)},"arguments":${argumentsJson}}}`;
}

// --- what the server answers ---------------------------------------------------------

type Bag = { readonly [key: string]: unknown };

function isBag(input: unknown): input is Bag {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

function found(input: unknown): string {
  if (input === undefined) return 'nothing';
  if (input === null) return 'null';
  if (Array.isArray(input)) return 'a list';
  if (typeof input === 'string') return input.length > 40 ? `text "${input.slice(0, 40)}…"` : `text "${input}"`;
  if (typeof input === 'object') return 'a structure';
  return `${typeof input} ${String(input)}`;
}

function malformed(path: string, expected: string, input: unknown): McpFault {
  return { kind: 'Malformed', path, expected, found: found(input) };
}

function parseText(text: string, path: string): Result<unknown, McpFault> {
  try {
    const value: unknown = JSON.parse(text);
    return ok(value);
  } catch {
    return err({ kind: 'Malformed', path, expected: 'JSON text', found: text.length > 40 ? `"${text.slice(0, 40)}…"` : `"${text}"` });
  }
}

/** The `data` of each event in a buffered event stream, in order. Comments and other fields are ignored. */
export function eventStreamData(text: string): readonly string[] {
  const out: string[] = [];
  let data: string[] = [];
  const flush = (): void => {
    if (data.length > 0) out.push(data.join('\n'));
    data = [];
  };
  for (const line of text.split(/\r\n|\n|\r/)) {
    if (line === '') flush();
    else if (line.startsWith('data:')) data.push(line.slice(line.charAt(5) === ' ' ? 6 : 5));
  }
  flush();
  return out;
}

/** The JSON-RPC messages a response body holds: one, or one per event of a stream. */
function messagesOf(response: EgressResponse): Result<readonly unknown[], McpFault> {
  const decoded = utf8Decode(response.body.bytes);
  if (decoded.kind !== 'Text') return err({ kind: 'Malformed', path: '$', expected: 'UTF-8 text', found: `${response.body.bytes.length} bytes that are not` });
  const type = headerValue(response.headers, 'content-type');
  const stream = type.kind === 'Some' && type.value.toLowerCase().startsWith('text/event-stream');
  if (!stream) {
    const parsed = parseText(decoded.text, '$');
    return parsed.ok ? ok([parsed.value]) : parsed;
  }
  const messages: unknown[] = [];
  const events = eventStreamData(decoded.text);
  for (let i = 0; i < events.length; i++) {
    const data = events[i] ?? '';
    // An event with empty data carries no message: servers send one first so that a client can resume after its id.
    if (data === '') continue;
    const parsed = parseText(data, `$.event[${i}]`);
    if (!parsed.ok) return parsed;
    messages.push(parsed.value);
  }
  return ok(messages);
}

/**
 * Finds the answer to request `id` in a response and reads its result. A
 * stream may carry other messages before the answer; the client declared no
 * capabilities, so there is nothing in them it must act on, and they are skipped.
 */
function answerTo<T>(response: EgressResponse, id: number, read: (result: unknown, path: string) => Result<T, McpFault>): Result<T, McpFault> {
  if (response.status !== 200) return err({ kind: 'HttpStatus', status: response.status });
  const messages = messagesOf(response);
  if (!messages.ok) return messages;
  for (const message of messages.value) {
    if (!isBag(message) || message['id'] !== id) continue;
    const error = message['error'];
    if (error !== undefined) {
      if (!isBag(error)) return err(malformed('$.error', 'a structure', error));
      const code = error['code'];
      const text = error['message'];
      if (typeof code !== 'number') return err(malformed('$.error.code', 'a number', code));
      if (typeof text !== 'string') return err(malformed('$.error.message', 'text', text));
      return err({ kind: 'RpcError', code, message: text });
    }
    return read(message['result'], '$.result');
  }
  return err({ kind: 'NoAnswer' });
}

/** A session id is echoed in a header on every later request, so it must be visible ASCII. */
const SESSION_ID = /^[\x21-\x7e]{1,512}$/;

export function readHandshake(response: EgressResponse, id: number): Result<Handshake, McpFault> {
  const version = answerTo(response, id, (result, path): Result<string, McpFault> => {
    if (!isBag(result)) return err(malformed(path, 'a structure', result));
    const offered = result['protocolVersion'];
    if (typeof offered !== 'string') return err(malformed(`${path}.protocolVersion`, 'text', offered));
    return MCP_PROTOCOL_VERSIONS.includes(offered) ? ok(offered) : err({ kind: 'UnsupportedVersion', offered });
  });
  if (!version.ok) return version;
  const session = headerValue(response.headers, 'mcp-session-id');
  if (session.kind === 'Some' && !SESSION_ID.test(session.value)) return err(malformed('header mcp-session-id', 'visible ASCII, at most 512 characters', session.value));
  return ok({ protocolVersion: version.value, session });
}

/** A notification has no answer: the server accepts it or it does not. */
export function readAccepted(response: EgressResponse): Result<true, McpFault> {
  return response.status === 202 || response.status === 200 ? ok(true) : err({ kind: 'HttpStatus', status: response.status });
}

function readTool(input: unknown, path: string): Result<RemoteTool, McpFault> {
  if (!isBag(input)) return err(malformed(path, 'a structure', input));
  const name = input['name'];
  if (typeof name !== 'string' || name === '') return err(malformed(`${path}.name`, 'a name', name));
  const description = input['description'];
  if (description !== undefined && typeof description !== 'string') return err(malformed(`${path}.description`, 'text', description));
  const inputSchema = input['inputSchema'];
  if (!isBag(inputSchema)) return err(malformed(`${path}.inputSchema`, 'a schema', inputSchema));
  const outputSchema = input['outputSchema'];
  if (outputSchema !== undefined && !isBag(outputSchema)) return err(malformed(`${path}.outputSchema`, 'a schema', outputSchema));
  return ok({
    name,
    description: description ?? '',
    inputSchema: JSON.stringify(inputSchema),
    outputSchema: outputSchema === undefined ? none : some(JSON.stringify(outputSchema)),
  });
}

export function readToolsPage(response: EgressResponse, id: number): Result<ToolsPage, McpFault> {
  return answerTo(response, id, (result, path): Result<ToolsPage, McpFault> => {
    if (!isBag(result)) return err(malformed(path, 'a structure', result));
    const listed = result['tools'];
    if (!Array.isArray(listed)) return err(malformed(`${path}.tools`, 'a list', listed));
    const tools: RemoteTool[] = [];
    for (let i = 0; i < listed.length; i++) {
      const tool = readTool(listed[i], `${path}.tools[${i}]`);
      if (!tool.ok) return tool;
      tools.push(tool.value);
    }
    const cursor = result['nextCursor'];
    if (cursor !== undefined && cursor !== null && typeof cursor !== 'string') return err(malformed(`${path}.nextCursor`, 'text', cursor));
    return ok({ tools, next: typeof cursor === 'string' && cursor !== '' ? some(cursor) : none });
  });
}

function readBlock(input: unknown, path: string): Result<ResultBlock, McpFault> {
  if (!isBag(input)) return err(malformed(path, 'a structure', input));
  const type = input['type'];
  if (typeof type !== 'string') return err(malformed(`${path}.type`, 'text', type));
  if (type !== 'text') return ok({ kind: 'Other', type });
  const text = input['text'];
  if (typeof text !== 'string') return err(malformed(`${path}.text`, 'text', text));
  return ok({ kind: 'Text', text });
}

export function readCallResult(response: EgressResponse, id: number): Result<CallResult, McpFault> {
  return answerTo(response, id, (result, path): Result<CallResult, McpFault> => {
    if (!isBag(result)) return err(malformed(path, 'a structure', result));
    const listed = result['content'];
    if (!Array.isArray(listed)) return err(malformed(`${path}.content`, 'a list', listed));
    const content: ResultBlock[] = [];
    for (let i = 0; i < listed.length; i++) {
      const block = readBlock(listed[i], `${path}.content[${i}]`);
      if (!block.ok) return block;
      content.push(block.value);
    }
    const structured = result['structuredContent'];
    if (structured !== undefined && !isBag(structured)) return err(malformed(`${path}.structuredContent`, 'a structure', structured));
    const isError = result['isError'];
    if (isError !== undefined && typeof isError !== 'boolean') return err(malformed(`${path}.isError`, 'true or false', isError));
    return ok({ content, structured: structured === undefined ? none : some(JSON.stringify(structured)), isError: isError === true });
  });
}

/** A result's text for the model: its text blocks in order, with every other block named and not carried. */
export function resultText(result: CallResult): string {
  const parts = result.content.map((block) => (block.kind === 'Text' ? block.text : `[content of type "${block.type}" is not shown]`));
  return isNonEmpty(parts) ? parts.join('\n') : '';
}
