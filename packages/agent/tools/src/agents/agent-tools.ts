// Tools the imperative shell runs on the agent side: recall over stored
// history (C2, 9.2), the `self` tools (X3, X4, section 16) and the hand-out
// of a minted credential's token (24.3). They are ordinary effects answered
// with data.

import { jsonPayload, textPayload } from '@fwa/core';
import type { ActorId, Option, SecretId, ToolRunOutcome } from '@fwa/core';
import { fields, integer, optional, parseJson, string, wire } from '@fwa/codec';
import type { HandedOutToken } from '@fwa/egress';
import { agentTool, describe, toolName } from '../registry/definition.ts';
import type { AgentTool } from '../registry/definition.ts';

export interface HistoryHit {
  readonly conversation: string;
  readonly seq: number;
  readonly kind: string;
  readonly excerpt: string;
}

/** What the agent-side tools need from their host. Every answer is data, already serialised at the edge. */
export interface ToolHost {
  readonly searchHistory: (agent: ActorId, query: string, limit: number) => readonly HistoryHit[];
  /** The self-manifest as JSON text (X1). */
  readonly selfManifest: () => string;
  /** The running configuration as JSON text. It holds secret ids, never values (X3, L5). */
  readonly selfConfig: () => string;
  readonly selfState: (agent: ActorId) => string;
  /** Events of the agent's own conversation as JSON text, one per line (G7). */
  readonly selfEvents: (agent: ActorId, fromSeq: number, limit: number, kind: Option<string>) => string;
  /** The session's counters and its metrics as written (design 31), as JSON text. */
  readonly selfMetrics: () => Promise<string>;
  /** The session's last `limit` spans as written (design 31), as JSON text. */
  readonly selfTraces: (limit: number) => Promise<string>;
}

const succeeded = (json: string): ToolRunOutcome => ({ kind: 'Succeeded', content: jsonPayload(json) });

interface RecallInput {
  readonly query: string;
  readonly limit: Option<number>;
}

const recall = agentTool<RecallInput, ToolHost>(
  describe(
    'recall',
    'ReadOnly',
    'Search the stored history of this conversation, including what was compacted away. Returns matching events with their sequence numbers; read one in full with self_events.',
  ),
  fields<RecallInput>({ query: string, limit: optional(integer) }, { query: 'Words to search for.', limit: 'At most this many hits; 10 when omitted.' }),
  async (input, host, call) => {
    const limit = input.limit.kind === 'Some' ? input.limit.value : 10;
    if (limit < 1 || limit > 100) return { kind: 'Failed', message: 'limit must be between 1 and 100' };
    const hits = host.searchHistory(call.agent, input.query, limit);
    if (hits.length === 0) return { kind: 'Succeeded', content: textPayload('(no matches)') };
    return { kind: 'Succeeded', content: textPayload(hits.map((hit) => `#${hit.seq} ${hit.kind}: ${hit.excerpt}`).join('\n')) };
  },
);

type NoInput = { readonly [key in never]: never };
const noInput = fields<NoInput>({});

const selfDescribe = agentTool<NoInput, ToolHost>(
  describe('self_describe', 'ReadOnly', 'Your own build in brief: identity, version, commit, host, packages, executors, tool names, budgets. The complete manifest, with every schema and source file hash, is /self/manifest.json.'),
  noInput,
  async (_input, host) => succeeded(host.selfManifest()),
);

const selfConfig = agentTool<NoInput, ToolHost>(
  describe('self_config', 'ReadOnly', 'Your running configuration, read-only: roles, policy, bounds, loop thresholds, egress rules. Secrets appear by id and hooks by name.'),
  noInput,
  async (_input, host) => succeeded(host.selfConfig()),
);

const selfState = agentTool<NoInput, ToolHost>(
  describe('self_state', 'ReadOnly', 'Your current runtime state: phase, counters against each bound, todo list, children, epoch.'),
  noInput,
  async (_input, host, call) => succeeded(host.selfState(call.agent)),
);

interface EventsInput {
  readonly from: Option<number>;
  readonly limit: Option<number>;
  readonly kind: Option<string>;
}

const selfEvents = agentTool<EventsInput, ToolHost>(
  describe('self_events', 'ReadOnly', 'Read your own event log: everything you have done, including errors and killed processes. One JSON event per line.'),
  fields<EventsInput>(
    { from: optional(integer), limit: optional(integer), kind: optional(string) },
    { from: 'First sequence number; 0 when omitted.', limit: 'At most this many events; 50 when omitted.', kind: 'Only events of this kind, such as "error" or "tool_call".' },
  ),
  async (input, host, call) => {
    const from = input.from.kind === 'Some' ? input.from.value : 0;
    const limit = input.limit.kind === 'Some' ? input.limit.value : 50;
    if (from < 0 || limit < 1 || limit > 500) return { kind: 'Failed', message: 'from must be at least 0 and limit between 1 and 500' };
    const text = host.selfEvents(call.agent, from, limit, input.kind);
    return { kind: 'Succeeded', content: textPayload(text === '' ? '(no events)' : text) };
  },
);

const selfMetrics = agentTool<NoInput, ToolHost>(
  describe('self_metrics', 'ReadOnly', 'Token, cost and timing counters for this session.'),
  noInput,
  async (_input, host) => succeeded(await host.selfMetrics()),
);

/** The largest number of spans `self_traces` returns at once. */
export const TRACE_LIMIT = 200;

interface TracesInput {
  readonly limit: Option<number>;
}

const selfTraces = agentTool<TracesInput, ToolHost>(
  describe('self_traces', 'ReadOnly', 'Recent spans (model calls, tool calls, egress requests) with durations.'),
  fields<TracesInput>({ limit: optional(integer) }, { limit: `At most this many spans, between 1 and ${TRACE_LIMIT}; 50 when omitted.` }),
  async (input, host) => {
    const limit = input.limit.kind === 'Some' ? input.limit.value : 50;
    // The host takes the last `limit` spans, so zero or a negative number would not mean "none".
    if (limit < 1 || limit > TRACE_LIMIT) return { kind: 'Failed', message: `limit must be between 1 and ${TRACE_LIMIT}` };
    return succeeded(await host.selfTraces(limit));
  },
);

interface CredentialTokenInput {
  readonly credential: SecretId;
}

/** The tool that hands out a minted credential's token (24.3). */
export const CREDENTIAL_TOKEN_TOOL = toolName('credential_token');

/**
 * What `credential_token` answers with, as JSON: the agent reads it, and a
 * session opened again reads it from the log (E4.2). The seal is the proxy's,
 * for a proxy that did not hand the token out, or no longer remembers doing
 * so, to check before it looks for the token as one of its own.
 */
interface HandedOutAnswer {
  readonly credential: SecretId;
  readonly token: string;
  /** ISO 8601. */
  readonly expiresAt: string;
  readonly seal: string;
}

const handedOutAnswer = fields<HandedOutAnswer>({ credential: wire.secretId, token: string, expiresAt: string, seal: string });

/**
 * The token a `credential_token` call's output hands out, or `undefined` for
 * an output that is not one: a log written by a build whose answer differs,
 * such as one from before answers carried a seal, whose token no proxy can
 * check and so holds.
 */
export function handedOutOf(output: string): HandedOutToken | undefined {
  const parsed = parseJson(handedOutAnswer, output);
  if (!parsed.ok) return undefined;
  const expiresAt = Date.parse(parsed.value.expiresAt);
  return Number.isNaN(expiresAt) ? undefined : { credential: parsed.value.credential, value: parsed.value.token, expiresAt, seal: parsed.value.seal };
}

/**
 * The current token of a minted credential, for an agent of a role the
 * configuration hands it out to (24.3). The proxy refuses any other: a stored
 * secret is never handed out, and a token only with at most an hour to live.
 * The proxy's request for a new token, when it makes one, is recorded with
 * the result (E8).
 */
const credentialToken = agentTool<CredentialTokenInput, ToolHost>(
  describe(
    CREDENTIAL_TOKEN_TOOL,
    'ReadOnly',
    'Get the current token of a credential the configuration hands out to your role, for a program that must hold it itself. It expires within the hour; ask again for a fresh one. The egress proxy already attaches it to the requests its bindings cover, so web_fetch needs none.',
  ),
  fields<CredentialTokenInput>({ credential: wire.secretId }, { credential: 'The id of the credential, as self_config lists it under egress.credentials.' }),
  async (input, _host, call) => {
    const outcome = await call.egress.handOut({ caller: { kind: 'Tool', effect: call.effect }, role: call.role, credential: input.credential }, call.signal);
    for (const record of outcome.records) call.recordEgress(record);
    if (outcome.kind === 'Withheld') return { kind: 'Failed', message: outcome.detail };
    const answer: HandedOutAnswer = { credential: input.credential, token: outcome.token, expiresAt: new Date(outcome.expiresAt).toISOString(), seal: outcome.seal };
    return succeeded(JSON.stringify(answer));
  },
);

export const agentTools: readonly AgentTool<ToolHost>[] = [recall, selfDescribe, selfConfig, selfState, selfEvents, selfMetrics, selfTraces, credentialToken];
