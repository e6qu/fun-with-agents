// MCP servers as tool sources (A5, T2, T4). A server's tools become
// agent-side tools: each has a descriptor like any other tool, so a call
// passes the same policy, hooks, budgets and logging (T3), and is callable
// from code through the generated stubs.
//
// When the tool list is fetched. A session's tool definitions must not change
// under it (C5), and a session must reopen without the network (K2). So the
// list is fetched once, when a session is created, and stored with the
// session. A server that cannot be reached then, or whose answer is
// malformed, or that does not offer a configured tool, or whose schema for
// one cannot be used, fails the session's creation with a typed error: none
// of its tools is dropped silently. A reopened session reads the stored list.
// After that, an unreachable or misbehaving server is a typed failure of the
// call that met it.

import { EffectId, err, jsonPayload, none, ok, some, textPayload, unknownShape, utf8Decode, utf8Encode } from '@fwa/core';
import type { EgressRecord, EgressUsage, HttpsUrl, Option, Result, RoleName, ToolDescriptor, ToolName, ToolRunOutcome, TypeShape } from '@fwa/core';
import { conformsTo, fields, list, optional, parseJson, parseJsonSchema, string, wire } from '@fwa/codec';
import type { Codec, ParseError } from '@fwa/codec';
import { addUsage, usageOfRecord } from '@fwa/egress';
import type { EgressProxy, EgressUsageSnapshot } from '@fwa/egress';
import type { McpServerConfig, McpToolConfig } from '@fwa/runtime';
import type { Store } from '@fwa/ports';
import type { AgentTool } from '@fwa/tools';
import { McpSessions } from './mcp-client.ts';
import type { McpVia } from './mcp-client.ts';
import { paramHeaders } from './mcp-headers.ts';
import type { ParamHeader } from './mcp-headers.ts';
import { describeMcpFault, resultText } from './mcp-protocol.ts';
import type { CallResult, ClientIdentity, McpFault, RemoteTool } from './mcp-protocol.ts';

/** What a server listed when the session was created, and every request made to fetch it, a failed fetch's too (E8, E9). */
export interface StoredCatalogue {
  readonly url: HttpsUrl;
  /** Absent in older stores. Records may also include failed refreshes by other roles. */
  readonly listAs: Option<RoleName>;
  readonly tools: readonly RemoteTool[];
  readonly records: readonly EgressRecord[];
}

const remoteTool: Codec<RemoteTool> = fields<RemoteTool>({ name: string, description: string, inputSchema: string, outputSchema: optional(string) });

export const storedCatalogueCodec: Codec<StoredCatalogue> = fields<StoredCatalogue>({
  url: wire.httpsUrl,
  listAs: optional(wire.roleName),
  tools: list(remoteTool),
  records: list(wire.egressRecord),
});

/** Why a configured tool cannot be offered. */
export type ToolRejection =
  | { readonly kind: 'NotOffered' }
  | { readonly kind: 'Ambiguous' }
  | { readonly kind: 'DescriptionTooLong'; readonly bytes: number; readonly limit: number }
  | { readonly kind: 'InputSchemaMalformed'; readonly error: ParseError }
  /** A tool's arguments are a structure of named fields; a schema that says anything else cannot be offered to a model. */
  | { readonly kind: 'InputNotAStructure'; readonly found: TypeShape['kind'] }
  | { readonly kind: 'OutputSchemaMalformed'; readonly error: ParseError }
  /** The schema asks for an argument as a header in a way the protocol does not allow; the protocol says such a tool is left out. */
  | { readonly kind: 'ParamHeaderInvalid'; readonly problem: string };

export type CatalogueError =
  | { readonly kind: 'ServerFailed'; readonly server: string; readonly fault: McpFault }
  | { readonly kind: 'ToolRejected'; readonly server: string; readonly tool: ToolName; readonly remote: string; readonly rejection: ToolRejection }
  | { readonly kind: 'StoredUnreadable'; readonly server: string; readonly error: ParseError };

function describeRejection(rejection: ToolRejection): string {
  switch (rejection.kind) {
    case 'NotOffered':
      return 'the server does not list it';
    case 'Ambiguous':
      return 'the server lists that name more than once';
    case 'DescriptionTooLong':
      return `its description is ${rejection.bytes} bytes, over extensions.mcp.maxDescriptionBytes (${rejection.limit})`;
    case 'InputSchemaMalformed':
      return `its input schema is malformed at ${rejection.error.path}: expected ${rejection.error.expected}, found ${rejection.error.found}`;
    case 'InputNotAStructure':
      return `its input schema does not describe a structure of named fields (it converts to ${rejection.found})`;
    case 'OutputSchemaMalformed':
      return `its output schema is malformed at ${rejection.error.path}: expected ${rejection.error.expected}, found ${rejection.error.found}`;
    case 'ParamHeaderInvalid':
      return `its input schema cannot be used over HTTP: ${rejection.problem}`;
  }
}

export function describeCatalogueError(error: CatalogueError): string {
  switch (error.kind) {
    case 'ServerFailed':
      return `MCP server "${error.server}": its tool list could not be fetched: ${describeMcpFault(error.fault)}`;
    case 'ToolRejected':
      return `MCP server "${error.server}": tool "${error.tool}" (the server's "${error.remote}") cannot be offered: ${describeRejection(error.rejection)}`;
    case 'StoredUnreadable':
      return `MCP server "${error.server}": its stored tool list does not parse at ${error.error.path}: expected ${error.error.expected}`;
  }
}

/** One configured tool, with the descriptor built from what its server listed. */
export interface McpToolEntry {
  readonly server: McpServerConfig;
  readonly tool: McpToolConfig;
  readonly descriptor: ToolDescriptor;
  /** The arguments the server asked to see as headers. */
  readonly params: readonly ParamHeader[];
}

function admit(server: McpServerConfig, tool: McpToolConfig, listed: readonly RemoteTool[], maxDescriptionBytes: number): Result<McpToolEntry, ToolRejection> {
  const matches = listed.filter((candidate) => candidate.name === tool.remote);
  if (matches.length > 1) return err({ kind: 'Ambiguous' });
  const remote = matches[0];
  if (remote === undefined) return err({ kind: 'NotOffered' });
  const bytes = utf8Encode(remote.description).length;
  if (bytes > maxDescriptionBytes) return err({ kind: 'DescriptionTooLong', bytes, limit: maxDescriptionBytes });
  const input = parseJsonSchema(remote.inputSchema);
  if (!input.ok) return err({ kind: 'InputSchemaMalformed', error: input.error });
  if (input.value.kind !== 'Fields') return err({ kind: 'InputNotAStructure', found: input.value.kind });
  const params = paramHeaders(remote.inputSchema);
  if (!params.ok) return err({ kind: 'ParamHeaderInvalid', problem: params.error });
  // T5: a tool that declares no output schema is typed `unknown`, explicitly.
  let output: TypeShape = unknownShape;
  if (remote.outputSchema.kind === 'Some') {
    const declared = parseJsonSchema(remote.outputSchema.value);
    if (!declared.ok) return err({ kind: 'OutputSchemaMalformed', error: declared.error });
    output = declared.value;
  }
  return ok({
    server,
    tool,
    params: params.value,
    descriptor: {
      name: tool.name,
      source: server.source,
      // The description is the server's own text. It is fixed when the session is created, so a
      // server cannot change what the model reads about a tool afterwards; and it is marked as third-party.
      description: `Tool "${remote.name}" of the MCP server "${server.name}". The server describes it as: ${remote.description === '' ? '(no description)' : remote.description}`,
      input: input.value,
      output,
      // Stated in configuration: what a server says about its own tools is not trusted (O2).
      access: tool.access,
      polling: { kind: 'NotPolling' },
      // T4: the definition is not in a request until the model has searched for it.
      loading: 'Deferred',
    },
  });
}

/** The descriptors of the tools the configuration allows, from what the server listed. Every configured tool is admitted or the whole list is refused. */
export function admitTools(server: McpServerConfig, listed: readonly RemoteTool[], maxDescriptionBytes: number): Result<readonly McpToolEntry[], CatalogueError> {
  const entries: McpToolEntry[] = [];
  for (const tool of server.tools) {
    const entry = admit(server, tool, listed, maxDescriptionBytes);
    if (!entry.ok) return err({ kind: 'ToolRejected', server: server.name, tool: tool.name, remote: tool.remote, rejection: entry.error });
    entries.push(entry.value);
  }
  return ok(entries);
}

export interface CatalogueDeps {
  readonly store: Pick<Store, 'getValue' | 'setValue'>;
  readonly egress: Pick<EgressProxy, 'request'>;
  readonly client: ClientIdentity;
  /** How long the fetch of one server's list may take in all. */
  readonly deadlineMs: number;
  /** How many pages a tool list may have. */
  readonly maxPages: number;
  /** Cache only listings that the session can admit under its configured limit. */
  readonly maxDescriptionBytes?: number;
}

function sameUrl(a: HttpsUrl, b: HttpsUrl): boolean {
  return a.host === b.host && a.path === b.path && a.query === b.query;
}

function catalogueKey(server: McpServerConfig): string {
  return `mcp-catalogue:${server.source}`;
}

/** The effect id the fetch of a server's list is recorded under. It belongs to no agent: it happens before any exists. */
function catalogueEffect(server: McpServerConfig): EffectId {
  const id = EffectId.parse(`mcp-catalogue:${server.source}`);
  if (id.ok) return id.value;
  throw new Error(`tool source "${server.source}" does not make an effect id`);
}

/** What one fetch of a server's list found, and the requests it made whether it succeeded or not. */
interface Fetched {
  readonly listed: Result<readonly RemoteTool[], CatalogueError>;
  readonly records: readonly EgressRecord[];
}

async function fetchCatalogue(server: McpServerConfig, deps: CatalogueDeps): Promise<Fetched> {
  const records: EgressRecord[] = [];
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), deps.deadlineMs);
  const via: McpVia = { egress: deps.egress, role: server.listAs, caller: { kind: 'Tool', effect: catalogueEffect(server) }, signal: abort.signal, record: (record) => records.push(record) };
  try {
    const listed = await new McpSessions(deps.client).list(server, via, deps.maxPages);
    if (!listed.ok) return { listed: err({ kind: 'ServerFailed', server: server.name, fault: listed.error }), records };
    return { listed: ok(listed.value), records };
  } finally {
    clearTimeout(timer);
  }
}

/** The requests already made to fetch a server's list, as stored: none for a session that has not fetched it yet. */
export function storedRecords(server: McpServerConfig, store: Pick<Store, 'getValue'>): Result<readonly EgressRecord[], CatalogueError> {
  const stored = store.getValue(catalogueKey(server));
  if (stored.kind === 'None') return ok([]);
  const parsed = parseJson(storedCatalogueCodec, stored.value);
  return parsed.ok ? ok(parsed.value.records) : err({ kind: 'StoredUnreadable', server: server.name, error: parsed.error });
}

/**
 * Reuse a complete listing only for the endpoint and role that fetched it.
 * A different role may have different credentials and see different tools.
 */
export async function loadCatalogue(server: McpServerConfig, deps: CatalogueDeps): Promise<Result<StoredCatalogue, CatalogueError>> {
  const key = catalogueKey(server);
  const stored = deps.store.getValue(key);
  // Before any fetch nothing is listed; every server has a configured tool, so an empty list makes the next open fetch.
  let previous: StoredCatalogue = { url: server.url, listAs: none, tools: [], records: [] };
  if (stored.kind === 'Some') {
    const parsed = parseJson(storedCatalogueCodec, stored.value);
    if (!parsed.ok) return err({ kind: 'StoredUnreadable', server: server.name, error: parsed.error });
    previous = parsed.value;
    // Infer ownership of older catalogs only when all their requests agree.
    const first = previous.records[0];
    if (previous.listAs.kind === 'None' && first && previous.records.every((record) => record.role === first.role)) {
      previous = { ...previous, listAs: some(first.role) };
    }
    const sameRole = previous.listAs.kind === 'Some' && previous.listAs.value === server.listAs;
    // A lower description limit on reopen must not change previously pinned definitions.
    if (sameRole && sameUrl(previous.url, server.url) && admitTools(server, previous.tools, Number.MAX_SAFE_INTEGER).ok) return ok(previous);
  }
  const fetched = await fetchCatalogue(server, deps);
  // The records of every fetch are kept, a failed one's too: its requests were made and count against the budgets (E9).
  const records = [...previous.records, ...fetched.records];
  if (!fetched.listed.ok) {
    // The list stays what it was, so the next open fetches again; only the requests are added.
    if (fetched.records.length > 0) deps.store.setValue(key, storedCatalogueCodec.encode({ ...previous, records }));
    return fetched.listed;
  }
  const catalogue: StoredCatalogue = { url: server.url, listAs: some(server.listAs), tools: fetched.listed.value, records };
  // A malformed refresh must not overwrite previously usable definitions.
  // Return the new listing for the caller's precise admission error.
  const usable = admitTools(server, catalogue.tools, deps.maxDescriptionBytes ?? Number.MAX_SAFE_INTEGER).ok;
  deps.store.setValue(key, storedCatalogueCodec.encode(usable ? catalogue : { ...previous, records }));
  return ok(catalogue);
}

/**
 * Adds the requests that fetched the tool lists to the usage rebuilt from the
 * agents' logs, so a reopened session continues against the same budgets (E9).
 * They are in no agent's log: they were made before any agent existed.
 */
export function withCatalogueUsage(usage: EgressUsageSnapshot, fetched: readonly { readonly role: RoleName; readonly records: readonly EgressRecord[] }[]): EgressUsageSnapshot {
  let session: EgressUsage = usage.session;
  const perRole = new Map<RoleName, EgressUsage>(usage.perRole.map((entry) => [entry.role, entry.usage]));
  for (const { records } of fetched) {
    for (const record of records) {
      // The listing role in today's configuration may differ from the one that paid.
      const { role } = record;
      // Every hop the proxy charged, as it charged it: a refused or failed one that was sent counts too.
      const used = usageOfRecord(record);
      session = addUsage(session, used);
      perRole.set(role, addUsage(perRole.get(role) ?? { requests: 0, bytes: 0, spend: 0 }, used));
    }
  }
  return { session, perRole: [...perRole.entries()].map(([role, roleUsage]) => ({ role, usage: roleUsage })) };
}

/**
 * What an MCP tool needs from its host: nothing. Its one way out is the call's
 * own egress (E1), which asks the egress hooks about each request (26.3).
 */
export type McpHost = Readonly<Record<never, never>>;

function problem(error: ParseError): string {
  return `${error.path}: expected ${error.expected}, found ${error.found}`;
}

/**
 * A call's result for the caller. It is data from a third party, never an
 * instruction (O2); like any tool result it is offloaded when large (C4).
 */
export function callOutcome(entry: McpToolEntry, result: CallResult): ToolRunOutcome {
  const text = resultText(result);
  if (result.isError) return { kind: 'Failed', message: `the tool reported an error: ${text === '' ? '(no detail)' : text}` };
  const declared = entry.descriptor.output;
  if (declared.kind === 'Unknown') {
    if (text !== '') return { kind: 'Succeeded', content: textPayload(text) };
    return { kind: 'Succeeded', content: result.structured.kind === 'Some' ? jsonPayload(result.structured.value) : textPayload('') };
  }
  // The tool declared what it returns: the structured result must be there and must conform.
  if (result.structured.kind === 'None') return { kind: 'Failed', message: 'the tool declares an output schema and returned no structured result' };
  const conforms = conformsTo(declared, result.structured.value);
  if (!conforms.ok) return { kind: 'Failed', message: `the tool's structured result does not match its declared output: ${problem(conforms.error)}` };
  return { kind: 'Succeeded', content: jsonPayload(result.structured.value) };
}

function mcpTool(entry: McpToolEntry, sessions: McpSessions): AgentTool<McpHost> {
  const { descriptor, server, tool } = entry;
  const argumentsText = (bytes: Uint8Array): Result<string, string> => {
    const decoded = utf8Decode(bytes);
    if (decoded.kind !== 'Text') return err('the arguments are not UTF-8 text');
    const conforms = conformsTo(descriptor.input, decoded.text);
    return conforms.ok ? ok(decoded.text) : err(problem(conforms.error));
  };
  return {
    kind: 'Agent',
    descriptor,
    parse: (args) => {
      const text = argumentsText(args.bytes);
      return text.ok ? { kind: 'Opaque', tool: descriptor.name, args } : { kind: 'Invalid', tool: descriptor.name, args, problem: text.error };
    },
    run: async (args, host, call) => {
      const text = argumentsText(args.bytes);
      if (!text.ok) return { kind: 'Failed', message: `invalid arguments: ${text.error}` };
      const via: McpVia = { egress: call.egress, role: call.role, caller: { kind: 'Tool', effect: call.effect }, signal: call.signal, record: call.recordEgress };
      const result = await sessions.call(server, via, tool.remote, text.value, entry.params);
      if (result.ok) return callOutcome(entry, result.value);
      // E11: a request the proxy refused is a denial naming the missing rule, not a failure to retry.
      if (result.error.kind === 'Denied') return { kind: 'Denied', denial: { kind: 'Egress', denial: result.error.denial } };
      return { kind: 'Failed', message: `MCP server "${server.name}": ${describeMcpFault(result.error)}` };
    },
  };
}

/** The agent-side tools for the admitted entries. They share the process's sessions with their servers. */
export function mcpTools(entries: readonly McpToolEntry[], client: ClientIdentity): readonly AgentTool<McpHost>[] {
  const sessions = new McpSessions(client);
  return entries.map((entry) => mcpTool(entry, sessions));
}
