// The Model Context Protocol over Streamable HTTP, as far as tools go (A5):
// what the client says, and parsers for what a server answers. Everything a
// server sends is untrusted input: it is parsed here into the domain types
// below and nowhere else (19.2). The parsers read the fields they need and
// ignore the rest, because the protocol lets servers add fields freely; a
// field that is needed and is missing or of the wrong kind is a fault that
// names its path.
//
// The client speaks revision 2026-07-28, where every request names its
// revision and there is no handshake, and falls back to the older revisions
// that open with `initialize` for a server that does not. Which one a server
// speaks is found once per connection, by the probe the protocol describes.
//
// Nothing here opens a connection or holds a credential. Requests leave as
// text for the egress proxy to send (E1).

import { err, isNonEmpty, none, ok, some, utf8Decode } from '@fwa/core';
import type { EgressDenial, EgressResponse, HttpHeader, NonEmptyArray, Option, Result } from '@fwa/core';
import { readJson } from '@fwa/codec';
import { describeDenial, headerValue } from '@fwa/egress';
import { headerSafe } from './mcp-headers.ts';

/** The protocol revision this client asks for first: the stateless one, where every request names its revision (A5). */
export const MCP_PROTOCOL_VERSION = '2026-07-28';

/**
 * The older revisions, set up with an `initialize` handshake, that this client
 * still speaks to a server that does not speak the newest, newest first. The
 * protocol does not ask a client to refuse them, and many servers speak only them.
 */
export const MCP_LEGACY_VERSIONS: NonEmptyArray<string> = ['2025-11-25', '2025-06-18', '2025-03-26'];

/** Every revision this client speaks, newest first. */
export const MCP_PROTOCOL_VERSIONS: NonEmptyArray<string> = [MCP_PROTOCOL_VERSION, ...MCP_LEGACY_VERSIONS];

export type McpFault =
  /** The egress proxy refused the request: no rule, a budget, a secret that could not be read. */
  | { readonly kind: 'Denied'; readonly denial: EgressDenial }
  | { readonly kind: 'Transport'; readonly detail: string }
  | { readonly kind: 'HttpStatus'; readonly status: number }
  | { readonly kind: 'Malformed'; readonly path: string; readonly expected: string; readonly found: string }
  /** The server answered with a JSON-RPC error. Its message is the server's own text: data, never an instruction (O2). */
  | { readonly kind: 'RpcError'; readonly code: number; readonly message: string }
  | { readonly kind: 'UnsupportedVersion'; readonly offered: readonly string[] }
  /** The server asked the client for input during the request; this client declares no capability to give any. */
  | { readonly kind: 'InputRequired' }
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
      return `the server speaks protocol revision${fault.offered.length === 1 ? '' : 's'} ${fault.offered.map((version) => `"${version}"`).join(', ')}; this client speaks ${MCP_PROTOCOL_VERSIONS.join(', ')}`;
    case 'InputRequired':
      return 'the server asked for input during the request, which this client cannot give';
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

/**
 * Which kind of server this is, found when the connection is set up. A modern
 * server keeps no state between requests: each one names its revision. A
 * legacy one is set up with a handshake and may give out a session that every
 * later request carries.
 */
export type McpEra =
  | { readonly kind: 'Modern'; readonly version: string }
  | { readonly kind: 'Legacy'; readonly version: string; readonly session: Option<string> };

export interface ClientIdentity {
  readonly name: string;
  readonly version: string;
}

/** One JSON-RPC message, with what its headers repeat from the body. */
export interface McpMessage {
  readonly method: string;
  /** The tool a call is for: repeated in the `Mcp-Name` header of a modern request. */
  readonly name: Option<string>;
  /** The `Mcp-Param-*` headers of a modern call. */
  readonly params: readonly HttpHeader[];
  readonly body: string;
}

/** The era a connection starts in: the discovery request is a modern request. */
export const MODERN_ERA: McpEra = { kind: 'Modern', version: MCP_PROTOCOL_VERSION };

const HEADERS: readonly HttpHeader[] = [
  { name: 'content-type', value: 'application/json' },
  // A server may answer with one JSON message or with a stream of events; both are read.
  { name: 'accept', value: 'application/json, text/event-stream' },
];

/**
 * The headers of a request. A modern request repeats its revision, method and
 * name in headers, so that what stands between client and server can route on
 * them; a legacy one carries the agreed revision and the session once the
 * handshake is done, and neither before it.
 */
export function requestHeaders(era: Option<McpEra>, message: McpMessage): readonly HttpHeader[] {
  if (era.kind === 'None') return HEADERS;
  const headers: HttpHeader[] = [...HEADERS, { name: 'mcp-protocol-version', value: era.value.version }];
  if (era.value.kind === 'Legacy') {
    if (era.value.session.kind === 'Some') headers.push({ name: 'mcp-session-id', value: era.value.session.value });
    return headers;
  }
  headers.push({ name: 'mcp-method', value: message.method });
  if (message.name.kind === 'Some') headers.push({ name: 'mcp-name', value: headerSafe(message.name.value) });
  headers.push(...message.params);
  return headers;
}

/** A modern request names its revision, its capabilities (none) and its client in `_meta`, every time. */
function meta(client: ClientIdentity): string {
  const info = `{"name":${JSON.stringify(client.name)},"version":${JSON.stringify(client.version)}}`;
  return `"_meta":{"io.modelcontextprotocol/protocolVersion":${JSON.stringify(MCP_PROTOCOL_VERSION)},"io.modelcontextprotocol/clientCapabilities":{},"io.modelcontextprotocol/clientInfo":${info}}`;
}

/** `fields` are `"key":value` pieces of JSON text. */
function request(id: number, method: string, era: McpEra, client: ClientIdentity, fields: readonly string[]): string {
  const all = era.kind === 'Modern' ? [...fields, meta(client)] : fields;
  const params = all.length === 0 ? '' : `,"params":{${all.join(',')}}`;
  return `{"jsonrpc":"2.0","id":${id},"method":${JSON.stringify(method)}${params}}`;
}

function plain(method: string, body: string): McpMessage {
  return { method, name: none, params: [], body };
}

/** The probe that finds a server's era: every modern server must answer it. */
export function discoverRequest(id: number, client: ClientIdentity): McpMessage {
  return plain('server/discover', request(id, 'server/discover', MODERN_ERA, client, []));
}

/** A legacy handshake. The client declares no capabilities: a server has nothing it may ask of it. */
export function initializeRequest(id: number, client: ClientIdentity): McpMessage {
  const info = `{"name":${JSON.stringify(client.name)},"version":${JSON.stringify(client.version)}}`;
  return plain('initialize', `{"jsonrpc":"2.0","id":${id},"method":"initialize","params":{"protocolVersion":${JSON.stringify(MCP_LEGACY_VERSIONS[0])},"capabilities":{},"clientInfo":${info}}}`);
}

export const INITIALIZED_NOTIFICATION: McpMessage = plain('notifications/initialized', '{"jsonrpc":"2.0","method":"notifications/initialized"}');

export function listToolsRequest(id: number, cursor: Option<string>, era: McpEra, client: ClientIdentity): McpMessage {
  const fields = cursor.kind === 'Some' ? [`"cursor":${JSON.stringify(cursor.value)}`] : [];
  return plain('tools/list', request(id, 'tools/list', era, client, fields));
}

/** `argumentsJson` is JSON text already checked against the tool's input shape; `params` are its `Mcp-Param-*` headers. */
export function callToolRequest(id: number, name: string, argumentsJson: string, era: McpEra, client: ClientIdentity, params: readonly HttpHeader[]): McpMessage {
  const body = request(id, 'tools/call', era, client, [`"name":${JSON.stringify(name)}`, `"arguments":${argumentsJson}`]);
  return { method: 'tools/call', name: some(name), params: era.kind === 'Modern' ? params : [], body };
}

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
  const parsed = readJson(text);
  if (parsed.ok) return parsed;
  const { expected } = parsed.error;
  const preview = text.length > 40 ? `"${text.slice(0, 40)}…"` : `"${text}"`;
  return err({ kind: 'Malformed', path, expected, found: expected === 'JSON text' ? preview : parsed.error.found });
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

/** The JSON-RPC error a message holds, read. */
interface RpcErrorBody {
  readonly code: number;
  readonly message: string;
  readonly data: unknown;
}

function readError(error: unknown): Result<RpcErrorBody, McpFault> {
  if (!isBag(error)) return err(malformed('$.error', 'a structure', error));
  const code = error['code'];
  const text = error['message'];
  if (typeof code !== 'number' || !Number.isSafeInteger(code)) return err(malformed('$.error.code', 'an integer', code));
  if (typeof text !== 'string') return err(malformed('$.error.message', 'text', text));
  return ok({ code, message: text, data: error['data'] });
}

type Answer = { readonly kind: 'Result'; readonly result: unknown } | { readonly kind: 'Error'; readonly error: RpcErrorBody };

/**
 * The answer to request `id` in a response body. A stream may carry other
 * messages before the answer; the client declared no capabilities, so there
 * is nothing in them it must act on, and they are skipped.
 */
function findAnswer(response: EgressResponse, id: number): Result<Option<Answer>, McpFault> {
  const messages = messagesOf(response);
  if (!messages.ok) return messages;
  for (const message of messages.value) {
    // In a legacy event stream the server can send requests using its own
    // IDs. Only responses belong to the client's request ID space.
    if (!isBag(message) || message['id'] !== id || 'method' in message) continue;
    if (message['jsonrpc'] !== '2.0') return err(malformed('$.jsonrpc', '"2.0"', message['jsonrpc']));
    if ('result' in message && 'error' in message) return err(malformed('$', 'either a result or an error', message));
    if (message['error'] !== undefined) {
      const error = readError(message['error']);
      return error.ok ? ok(some({ kind: 'Error', error: error.value })) : error;
    }
    return ok(some({ kind: 'Result', result: message['result'] }));
  }
  return ok(none);
}

/**
 * Finds the answer to request `id` and reads its result. A modern server
 * answers some errors with a status other than 200 and the JSON-RPC error in
 * the body; that error is what is reported, and the bare status only when the
 * body holds no answer.
 */
function answerTo<T>(response: EgressResponse, id: number, read: (result: unknown, path: string) => Result<T, McpFault>): Result<T, McpFault> {
  if (response.status !== 200) {
    const answer = findAnswer(response, id);
    if (answer.ok && answer.value.kind === 'Some' && answer.value.value.kind === 'Error') {
      return err({ kind: 'RpcError', code: answer.value.value.error.code, message: answer.value.value.error.message });
    }
    return err({ kind: 'HttpStatus', status: response.status });
  }
  const answer = findAnswer(response, id);
  if (!answer.ok) return answer;
  if (answer.value.kind === 'None') return err({ kind: 'NoAnswer' });
  const found = answer.value.value;
  if (found.kind === 'Error') return err({ kind: 'RpcError', code: found.error.code, message: found.error.message });
  return read(found.result, '$.result');
}

/**
 * A modern result says whether it is complete or asks the client for input
 * first. A legacy server sends neither, and the protocol says a result without
 * one is complete.
 */
function complete(result: Bag, path: string): Result<true, McpFault> {
  const type = result['resultType'];
  if (type === undefined || type === 'complete') return ok(true);
  if (type === 'input_required') return err({ kind: 'InputRequired' });
  return err(malformed(`${path}.resultType`, '"complete" or "input_required"', type));
}

// The errors only a modern server sends: a header that disagrees with the body, a capability the client lacks, a revision it does not speak.
const HEADER_MISMATCH = -32020;
const MISSING_CAPABILITY = -32021;
const UNSUPPORTED_VERSION = -32022;

/** What the discovery probe found: how the connection goes on. */
export type Discovered = { readonly kind: 'Modern' } | { readonly kind: 'Legacy' };

function strings(input: unknown, path: string): Result<readonly string[], McpFault> {
  if (!Array.isArray(input) || !input.every((item): item is string => typeof item === 'string')) return err(malformed(path, 'a list of text', input));
  return ok(input);
}

/** The newest revision both sides speak, from the list a modern server gave. */
function choose(supported: readonly string[]): Result<Discovered, McpFault> {
  if (supported.includes(MCP_PROTOCOL_VERSION)) return ok({ kind: 'Modern' });
  // A server that speaks only older revisions is set up with their handshake.
  if (MCP_LEGACY_VERSIONS.some((version) => supported.includes(version))) return ok({ kind: 'Legacy' });
  return err({ kind: 'UnsupportedVersion', offered: supported });
}

/**
 * Reads the answer to the discovery probe. A server that answers it, or
 * answers with an error only a modern server sends, is modern, and the client
 * does not fall back. A legacy server can reject the probe in several ways.
 * Authentication, authorization, rate limits and server failures are final.
 */
export function readDiscovery(response: EgressResponse, id: number): Result<Discovered, McpFault> {
  const legacy: Result<Discovered, McpFault> = ok({ kind: 'Legacy' });
  // A handshake cannot fix missing credentials, a denial or a rate limit.
  if ([401, 403, 429].includes(response.status)) return err({ kind: 'HttpStatus', status: response.status });
  if (response.status !== 200 && (response.status < 400 || response.status >= 500)) return err({ kind: 'HttpStatus', status: response.status });
  const answer = findAnswer(response, id);
  if (!answer.ok) return response.status === 200 ? answer : legacy;
  if (answer.value.kind === 'None') return response.status === 200 ? err({ kind: 'NoAnswer' }) : legacy;
  const found = answer.value.value;
  if (found.kind === 'Result') {
    if (response.status !== 200) return legacy;
    if (!isBag(found.result)) return err(malformed('$.result', 'a structure', found.result));
    const supported = strings(found.result['supportedVersions'], '$.result.supportedVersions');
    return supported.ok ? choose(supported.value) : supported;
  }
  const { code, message, data } = found.error;
  if (code === UNSUPPORTED_VERSION) {
    const supported = isBag(data) ? strings(data['supported'], '$.error.data.supported') : err(malformed('$.error.data', 'a structure', data));
    return supported.ok ? choose(supported.value) : supported;
  }
  if (code === HEADER_MISMATCH || code === MISSING_CAPABILITY) return err({ kind: 'RpcError', code, message });
  return legacy;
}

/** A session id is echoed in a header on every later request, so it must be visible ASCII. */
const SESSION_ID = /^[\x21-\x7e]{1,512}$/;

/** Reads the answer to a legacy handshake: the revision the server chose, and the session it gave out, if any. */
export function readHandshake(response: EgressResponse, id: number): Result<McpEra, McpFault> {
  const version = answerTo(response, id, (result, path): Result<string, McpFault> => {
    if (!isBag(result)) return err(malformed(path, 'a structure', result));
    const offered = result['protocolVersion'];
    if (typeof offered !== 'string') return err(malformed(`${path}.protocolVersion`, 'text', offered));
    return MCP_LEGACY_VERSIONS.includes(offered) ? ok(offered) : err({ kind: 'UnsupportedVersion', offered: [offered] });
  });
  if (!version.ok) return version;
  const session = headerValue(response.headers, 'mcp-session-id');
  if (session.kind === 'Some' && !SESSION_ID.test(session.value)) return err(malformed('header mcp-session-id', 'visible ASCII, at most 512 characters', session.value));
  return ok({ kind: 'Legacy', version: version.value, session });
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

/** A page of tools. The list's caching hints (`ttlMs`, `cacheScope`) are not read: the list is fetched once per session (C5). */
export function readToolsPage(response: EgressResponse, id: number): Result<ToolsPage, McpFault> {
  return answerTo(response, id, (result, path): Result<ToolsPage, McpFault> => {
    if (!isBag(result)) return err(malformed(path, 'a structure', result));
    const done = complete(result, path);
    if (!done.ok) return done;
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

export function readCallResult(response: EgressResponse, id: number, era?: McpEra): Result<CallResult, McpFault> {
  return answerTo(response, id, (result, path): Result<CallResult, McpFault> => {
    if (!isBag(result)) return err(malformed(path, 'a structure', result));
    const done = complete(result, path);
    if (!done.ok) return done;
    const listed = result['content'];
    if (!Array.isArray(listed)) return err(malformed(`${path}.content`, 'a list', listed));
    const content: ResultBlock[] = [];
    for (let i = 0; i < listed.length; i++) {
      const block = readBlock(listed[i], `${path}.content[${i}]`);
      if (!block.ok) return block;
      content.push(block.value);
    }
    const structured = result['structuredContent'];
    // 2026-07-28 allows any JSON value, including null. Older revisions
    // require an object. A caller parsing a standalone message has no era.
    const modern = era ? era.kind === 'Modern' : result['resultType'] === 'complete';
    if (!modern && structured !== undefined && !isBag(structured)) return err(malformed(`${path}.structuredContent`, 'a structure', structured));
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
