// The server half of the Model Context Protocol over stdio, for tools only:
// what `fwa mcp serve` says to the client that started it (29.3, I3). One
// JSON-RPC message per line in, one per line out; nothing else is written to
// standard output.
//
// It serves both eras of the protocol. A request that names its revision in
// `_meta` is served statelessly by revision 2026-07-28; an `initialize`
// request selects the older handshake for the rest of the process, as the
// clients in use today send it. The server never asks the client anything,
// so nothing here waits on the client.
//
// What a call does is not decided here: every call goes to `ServedTools`,
// which hands it to a session, where policy, hooks and bounds apply.
//
// Each request is a server span named as the OpenTelemetry conventions for MCP
// name it (31, OB2). A request whose `_meta` carries a W3C `traceparent`
// continues the client's trace, and the turn a call runs in is inside it.

import { readJson } from '@fwa/codec';
import { none, parseTraceparent } from '@fwa/core';
import type { SignalAttribute, SpanStatus, TraceContext } from '@fwa/core';
import { MCP_LEGACY_VERSIONS, MCP_PROTOCOL_VERSION, MCP_PROTOCOL_VERSIONS } from '@fwa/ext';
import type { Observer } from '@fwa/runtime';

/** A tool as it is listed: the input schema is JSON Schema text. */
export interface ServedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: string;
}

/** What a call came to, for the client. */
export interface ServedResult {
  readonly text: string;
  readonly isError: boolean;
}

export interface ServedTools {
  readonly list: () => readonly ServedTool[];
  /** `key` names the request, so that a cancellation can find it; `trace` is its span, which the call's turn continues. */
  readonly call: (name: string, argumentsJson: string, key: string, trace: TraceContext) => Promise<ServedResult>;
  /** The client no longer wants the answer to request `key`. */
  readonly cancel: (key: string) => void;
}

export interface ServerIdentity {
  readonly name: string;
  readonly version: string;
}

type Bag = { readonly [key: string]: unknown };

function isBag(input: unknown): input is Bag {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

type RequestId = string | number;

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const UNSUPPORTED_VERSION = -32022;

const VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
const CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities';
const SERVER_INFO_KEY = 'io.modelcontextprotocol/serverInfo';

/** How a request's span ends: when it is answered, refused, or cancelled by the client. */
type End = (status: SpanStatus, attributes?: readonly SignalAttribute[]) => void;

/** A message that is not a request has no span. */
const NO_SPAN: End = () => undefined;

/** The end of a call whose tool failed: answered, and an error all the same (the MCP conventions' `tool_error`). */
function toolFailed(end: End): End {
  return (status, attributes) => (status.kind === 'Ok' ? end({ kind: 'Error', message: 'the tool call failed' }, [['error.type', 'tool_error']]) : end(status, attributes));
}

/** The trace context a request's `_meta` names, as the MCP conventions of OpenTelemetry carry it. */
function metaTrace(meta: unknown): ReturnType<typeof parseTraceparent> {
  const traceparent = isBag(meta) ? meta['traceparent'] : undefined;
  return typeof traceparent === 'string' ? parseTraceparent(traceparent) : none;
}

type Era = { readonly kind: 'Modern' } | { readonly kind: 'Legacy' };

export class McpStdioServer {
  private readonly tools: ServedTools;
  private readonly identity: ServerIdentity;
  private readonly write: (line: string) => void;
  private readonly instructions: string;
  private readonly observe: Observer;
  /** The revision an `initialize` agreed, once one has been received. */
  private legacy: string | undefined;
  private readonly running = new Map<string, Promise<void>>();
  /** Requests the client cancelled: the protocol says no answer is sent for them. */
  private readonly cancelled = new Set<string>();

  /** `observe` is where each request's span and each malformed message's log go (31). */
  constructor(tools: ServedTools, identity: ServerIdentity, instructions: string, write: (line: string) => void, observe: Observer) {
    this.tools = tools;
    this.identity = identity;
    this.instructions = instructions;
    this.write = write;
    this.observe = observe;
  }

  /** Waits for every call in progress to be answered or dropped. */
  async settled(): Promise<void> {
    while (this.running.size > 0) await Promise.all([...this.running.values()]);
  }

  private send(message: object): void {
    // JSON.stringify escapes every line break inside strings, so a message is one line.
    this.write(`${JSON.stringify(message)}\n`);
  }

  private answer(end: End, id: RequestId, result: object): void {
    if (this.cancelled.delete(JSON.stringify(id))) return end({ kind: 'Error', message: 'cancelled by the client' });
    this.send({ jsonrpc: '2.0', id, result });
    end({ kind: 'Ok' });
  }

  private fail(end: End, id: RequestId | null, code: number, message: string, data?: object): void {
    if (id !== null && this.cancelled.delete(JSON.stringify(id))) return end({ kind: 'Error', message: 'cancelled by the client' });
    this.send({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } });
    end({ kind: 'Error', message }, [['rpc.jsonrpc.error_code', code]]);
  }

  /** A modern result says it is complete and who answered; a legacy one is as the older revisions had it. */
  private result(era: Era, fields: object): object {
    return era.kind === 'Modern' ? { resultType: 'complete', ...fields, _meta: { [SERVER_INFO_KEY]: this.identity } } : fields;
  }

  /** Handles one line from the client. A call's answer is written when the call ends. */
  receive(line: string): void {
    if (line.trim() === '') return;
    const parsed = readJson(line);
    if (!parsed.ok) {
      if (parsed.error.expected !== 'JSON text') return this.fail(NO_SPAN, null, INVALID_REQUEST, 'Invalid request: message nested too deeply');
      // What the line held is not logged: it is the client's, and only its shape is wrong.
      this.observe.warn('a line from the MCP client is not JSON');
      this.fail(NO_SPAN, null, PARSE_ERROR, 'Parse error: a line is not JSON');
      return;
    }
    const message = parsed.value;
    if (!isBag(message)) {
      this.observe.warn('a message from the MCP client is not a JSON object');
      this.fail(NO_SPAN, null, INVALID_REQUEST, 'Invalid request: a message is a JSON object');
      return;
    }
    const id = message['id'];
    const method = message['method'];
    const hasId = typeof id === 'string' || (typeof id === 'number' && Number.isSafeInteger(id));
    if (!hasId && 'id' in message) {
      return this.fail(NO_SPAN, null, INVALID_REQUEST, 'Invalid request: the id must be a string or a safe integer');
    }
    // An answer from the client to a request: this server sends none, so there is nothing to match it to.
    if (hasId && method === undefined && ('result' in message || 'error' in message)) return;
    // A duplicate is a different request. Do not consume a cancellation
    // belonging to the original call when reporting the invalid ID.
    if (hasId && this.running.has(JSON.stringify(id))) {
      return this.send({ jsonrpc: '2.0', id, error: { code: INVALID_REQUEST, message: 'Invalid request: a request with this id is still running' } });
    }
    if (message['jsonrpc'] !== '2.0' || typeof method !== 'string') {
      this.observe.warn('a message from the MCP client is not a JSON-RPC 2.0 request');
      this.fail(NO_SPAN, hasId ? id : null, INVALID_REQUEST, 'Invalid request: "jsonrpc" must be "2.0" and "method" a string');
      return;
    }
    const params = 'params' in message ? message['params'] : {};
    if (!isBag(params)) {
      this.observe.warn(`the params of an MCP ${method} are not an object`, [['mcp.method.name', method]]);
      if (hasId) this.fail(NO_SPAN, id, INVALID_PARAMS, 'Invalid params: "params" must be an object');
      return;
    }
    if (!hasId) {
      this.notified(method, params);
      return;
    }
    this.requested(id, method, params);
  }

  private notified(method: string, params: Bag): void {
    if (method !== 'notifications/cancelled') return;
    const target = params['requestId'];
    if (typeof target !== 'string' && typeof target !== 'number') return;
    const key = JSON.stringify(target);
    // A request that has been answered already, or never existed, is not remembered: its id may be used again.
    if (!this.running.has(key) || this.cancelled.has(key)) return;
    this.cancelled.add(key);
    this.tools.cancel(key);
  }

  private requested(id: RequestId, method: string, params: Bag): void {
    const meta = params['_meta'];
    const tool = method === 'tools/call' && typeof params['name'] === 'string' ? params['name'] : undefined;
    const named: readonly SignalAttribute[] = tool === undefined ? [] : [['gen_ai.tool.name', tool], ['gen_ai.operation.name', 'execute_tool']];
    const attributes: readonly SignalAttribute[] = [['mcp.method.name', method], ['jsonrpc.request.id', String(id)], ...named];
    const span = this.observe.within(metaTrace(meta)).start(tool === undefined ? method : `${method} ${tool}`, 'Server', attributes);
    const end: End = span.end;
    const requested = isBag(meta) ? meta[VERSION_KEY] : undefined;
    let era: Era;
    if (requested !== undefined) {
      if (typeof requested !== 'string') return this.fail(end, id, INVALID_PARAMS, `Invalid params: _meta["${VERSION_KEY}"] must be a string`);
      if (requested !== MCP_PROTOCOL_VERSION) {
        return this.fail(end, id, UNSUPPORTED_VERSION, 'Unsupported protocol version', { supported: MCP_PROTOCOL_VERSIONS, requested });
      }
      if (!isBag(meta) || !isBag(meta[CAPABILITIES_KEY])) return this.fail(end, id, INVALID_PARAMS, `Invalid params: _meta["${CAPABILITIES_KEY}"] is required`);
      era = { kind: 'Modern' };
    } else if (method === 'initialize') {
      const asked = params['protocolVersion'];
      // The older negotiation: the client's revision when this server speaks it, otherwise the newest it does.
      this.legacy = typeof asked === 'string' && MCP_LEGACY_VERSIONS.includes(asked) ? asked : MCP_LEGACY_VERSIONS[0];
      return this.answer(end, id, {
        protocolVersion: this.legacy,
        capabilities: { tools: { listChanged: false } },
        serverInfo: this.identity,
        instructions: this.instructions,
      });
    } else if (this.legacy !== undefined) {
      era = { kind: 'Legacy' };
    } else {
      return this.fail(end, id, INVALID_PARAMS, `Invalid params: _meta["${VERSION_KEY}"] is required (this server speaks ${MCP_PROTOCOL_VERSIONS.join(', ')}; the older revisions start with initialize)`);
    }

    switch (method) {
      case 'server/discover':
        return this.answer(end, id, this.result(era, { supportedVersions: MCP_PROTOCOL_VERSIONS, capabilities: { tools: {} }, instructions: this.instructions, ttlMs: 0, cacheScope: 'private' }));
      case 'ping':
        // The newest revision has no ping: it holds no connection to keep alive.
        if (era.kind === 'Modern') return this.fail(end, id, METHOD_NOT_FOUND, 'Method not found: ping');
        return this.answer(end, id, {});
      case 'tools/list': {
        // One page holds every tool: there is no cursor this server gave out.
        if (params['cursor'] !== undefined) return this.fail(end, id, INVALID_PARAMS, 'Invalid params: this server gives out no cursor');
        const tools = this.tools.list().map((tool) => ({ name: tool.name, description: tool.description, inputSchema: JSON.parse(tool.inputSchema) as unknown }));
        // The list can change (a deferred tool is loaded), so a client keeps none of it.
        return this.answer(end, id, this.result(era, era.kind === 'Modern' ? { tools, ttlMs: 0, cacheScope: 'private' } : { tools }));
      }
      case 'tools/call':
        return this.call(end, span.context, id, era, params);
      default:
        return this.fail(end, id, METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  private call(end: End, trace: TraceContext, id: RequestId, era: Era, params: Bag): void {
    const name = params['name'];
    const args = 'arguments' in params ? params['arguments'] : {};
    if (typeof name !== 'string' || name === '') return this.fail(end, id, INVALID_PARAMS, 'Invalid params: "name" must be a tool name');
    if (!isBag(args)) return this.fail(end, id, INVALID_PARAMS, 'Invalid params: "arguments" must be an object');
    const key = JSON.stringify(id);
    const done = this.tools.call(name, JSON.stringify(args), key, trace).then(
      // A tool's own error is answered as a result, and its span says it failed, as the MCP conventions have it.
      (result) => this.answer(result.isError ? toolFailed(end) : end, id, this.result(era, { content: [{ type: 'text', text: result.text }], isError: result.isError })),
      (cause: unknown) => this.fail(end, id, -32603, `Internal error: ${cause instanceof Error ? cause.message : String(cause)}`),
    );
    const tracked = done.finally(() => {
      this.running.delete(key);
      this.cancelled.delete(key);
    });
    this.running.set(key, tracked);
  }
}
