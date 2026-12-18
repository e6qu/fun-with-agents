// The MCP client (A5): a few buffered JSON-RPC exchanges over HTTPS. It is
// written by hand, small, against the egress proxy's request port: every
// request it makes goes through the proxy as a role and for an effect, the
// proxy attaches whatever credential the destination is bound to, and the
// client never sees one (E1, E4). There is no standing stream, no timer and
// no reconnection loop. What a connection holds, the server's era and a
// legacy server's session, is a cache that is found again when the process
// restarts or the server has forgotten it.

import { err, jsonPayload, none, ok, some } from '@fwa/core';
import type { EgressCaller, EgressRecord, EgressResponse, HttpsUrl, Option, Result, RoleName } from '@fwa/core';
import type { EgressProxy } from '@fwa/egress';
import { paramHeaderValues } from './mcp-headers.ts';
import type { ParamHeader } from './mcp-headers.ts';
import {
  INITIALIZED_NOTIFICATION,
  MODERN_ERA,
  callToolRequest,
  discoverRequest,
  initializeRequest,
  listToolsRequest,
  readAccepted,
  readCallResult,
  readDiscovery,
  readHandshake,
  readToolsPage,
  requestHeaders,
} from './mcp-protocol.ts';
import type { CallResult, ClientIdentity, McpEra, McpFault, McpMessage, RemoteTool } from './mcp-protocol.ts';

export interface McpEndpoint {
  readonly name: string;
  readonly url: HttpsUrl;
}

/** How a request leaves: through the egress proxy, as a role, for an effect (E8). */
export interface McpVia {
  readonly egress: Pick<EgressProxy, 'request'>;
  readonly role: RoleName;
  readonly caller: EgressCaller;
  readonly signal: AbortSignal;
  /** Takes the record of every request made, including the denied and the failed. */
  readonly record: (record: EgressRecord) => void;
}

/** A set-up connection with a server. Request ids are never reused within one. */
export interface McpConnection {
  readonly era: McpEra;
  readonly client: ClientIdentity;
  nextId: number;
}

async function post(endpoint: McpEndpoint, via: McpVia, era: Option<McpEra>, message: McpMessage): Promise<Result<EgressResponse, McpFault>> {
  const outcome = await via.egress.request(
    { caller: via.caller, role: via.role, method: 'POST', url: endpoint.url, headers: requestHeaders(era, message), body: { kind: 'Body', payload: jsonPayload(message.body) } },
    via.signal,
  );
  for (const record of outcome.records) via.record(record);
  switch (outcome.kind) {
    case 'Responded':
      // Session loss takes precedence over an RPC error in the body.
      // A modern 404 may instead mean that a method is unknown.
      if (outcome.response.status === 404 && era.kind === 'Some' && era.value.kind === 'Legacy' && era.value.session.kind === 'Some') {
        return err({ kind: 'HttpStatus', status: 404 });
      }
      return ok(outcome.response);
    case 'Denied':
      return err({ kind: 'Denied', denial: outcome.denial });
    case 'TransportFailed':
      return err({ kind: 'Transport', detail: outcome.detail });
  }
}

/**
 * Sets up a connection. The client first asks `server/discover` in revision
 * 2026-07-28: a modern server answers it and needs nothing more. A server
 * that predates it is set up the older way, with `initialize` and the
 * notification that the client is ready.
 */
export async function connect(endpoint: McpEndpoint, via: McpVia, client: ClientIdentity): Promise<Result<McpConnection, McpFault>> {
  const probed = await post(endpoint, via, some(MODERN_ERA), discoverRequest(1, client));
  if (!probed.ok) return probed;
  const discovered = readDiscovery(probed.value, 1);
  if (!discovered.ok) return discovered;
  if (discovered.value.kind === 'Modern') return ok({ era: MODERN_ERA, client, nextId: 2 });
  const answered = await post(endpoint, via, none, initializeRequest(2, client));
  if (!answered.ok) return answered;
  const era = readHandshake(answered.value, 2);
  if (!era.ok) return era;
  const notified = await post(endpoint, via, some(era.value), INITIALIZED_NOTIFICATION);
  if (!notified.ok) return notified;
  const accepted = readAccepted(notified.value);
  if (!accepted.ok) return accepted;
  return ok({ era: era.value, client, nextId: 3 });
}

/** Every tool the server lists, following its pages. A list that does not end within `maxPages` is a fault. */
export async function listTools(endpoint: McpEndpoint, via: McpVia, connection: McpConnection, maxPages: number): Promise<Result<readonly RemoteTool[], McpFault>> {
  const tools: RemoteTool[] = [];
  let cursor: Option<string> = none;
  for (let page = 0; page < maxPages; page++) {
    const id = connection.nextId++;
    const answered = await post(endpoint, via, some(connection.era), listToolsRequest(id, cursor, connection.era, connection.client));
    if (!answered.ok) return answered;
    const read = readToolsPage(answered.value, id);
    if (!read.ok) return read;
    for (const tool of read.value.tools) tools.push(tool);
    if (read.value.next.kind === 'None') return ok(tools);
    cursor = read.value.next;
  }
  return err({ kind: 'TooManyPages', limit: maxPages });
}

/** `params` are the arguments the tool's schema asks to see as headers; a modern request carries them. */
export async function callTool(
  endpoint: McpEndpoint,
  via: McpVia,
  connection: McpConnection,
  name: string,
  argumentsJson: string,
  params: readonly ParamHeader[],
): Promise<Result<CallResult, McpFault>> {
  const headers = connection.era.kind === 'Modern' ? paramHeaderValues(params, argumentsJson) : ok([]);
  // The arguments were checked against the tool's input shape, so this is a schema that contradicts itself.
  if (!headers.ok) return err({ kind: 'Malformed', path: 'tool input schema x-mcp-header', expected: 'a declaration the arguments can satisfy', found: headers.error });
  const id = connection.nextId++;
  const answered = await post(endpoint, via, some(connection.era), callToolRequest(id, name, argumentsJson, connection.era, connection.client, headers.value));
  if (!answered.ok) return answered;
  return readCallResult(answered.value, id, connection.era);
}

/**
 * The connections a process holds with its servers, one per server and role:
 * a role's requests carry that role's credentials, so its connection is its
 * own. Nothing here is durable. After a restart the first call sets one up again.
 */
export class McpSessions {
  private readonly client: ClientIdentity;
  private readonly live = new Map<string, McpConnection>();
  /** Connections being set up: calls that arrive meanwhile wait for the same one, so a server is not given a session per call. */
  private readonly pending = new Map<string, Promise<Result<McpConnection, McpFault>>>();

  constructor(client: ClientIdentity) {
    this.client = client;
  }

  private async connection(endpoint: McpEndpoint, via: McpVia, key: string): Promise<Result<McpConnection, McpFault>> {
    const held = this.live.get(key);
    if (held !== undefined) return ok(held);
    const waiting = this.pending.get(key);
    if (waiting !== undefined) return waiting;
    const making = connect(endpoint, via, this.client).then((made) => {
      if (made.ok) this.live.set(key, made.value);
      return made;
    });
    this.pending.set(key, making);
    try {
      return await making;
    } finally {
      this.pending.delete(key);
    }
  }

  /** Retry a forgotten legacy session once, discarding it even if the second attempt also expires. */
  private async request<T>(endpoint: McpEndpoint, via: McpVia, send: (connection: McpConnection) => Promise<Result<T, McpFault>>): Promise<Result<T, McpFault>> {
    const key = JSON.stringify([endpoint.name, endpoint.url.host, endpoint.url.path, endpoint.url.query, via.role]);
    for (let attempt = 0; ; attempt++) {
      const connection = await this.connection(endpoint, via, key);
      if (!connection.ok) return connection;
      const result = await send(connection.value);
      const era = connection.value.era;
      if (result.ok || result.error.kind !== 'HttpStatus' || result.error.status !== 404 || era.kind !== 'Legacy' || era.session.kind !== 'Some') return result;
      if (this.live.get(key) === connection.value) this.live.delete(key);
      if (attempt > 0 || via.signal.aborted) return result;
    }
  }

  list(endpoint: McpEndpoint, via: McpVia, maxPages: number): Promise<Result<readonly RemoteTool[], McpFault>> {
    // A cursor belongs to the old session. Restart at page one on a retry.
    return this.request(endpoint, via, (connection) => listTools(endpoint, via, connection, maxPages));
  }

  call(endpoint: McpEndpoint, via: McpVia, name: string, argumentsJson: string, params: readonly ParamHeader[]): Promise<Result<CallResult, McpFault>> {
    return this.request(endpoint, via, (connection) => callTool(endpoint, via, connection, name, argumentsJson, params));
  }
}
