// Shared fixtures for the extension tests. No network: the egress proxy's
// transport is an in-process fetch.

import { ActorId, CallId, Count, EffectId, EventSeq, HostName, LayerId, MicroUsd, Millis, RoleName, SecretId, ToolName, ToolSource, utf8Decode } from '@fwa/core';
import type { AgentParameters, EgressParameters, EgressRecord, HttpsUrl, Option, Result } from '@fwa/core';
import { createEgressProxy, fetchTransport, parseHttpsUrl } from '@fwa/egress';
import type { EgressProxy, EgressUsageSnapshot } from '@fwa/egress';
import type { McpServerConfig } from '@fwa/runtime';
import type { CallContext } from '@fwa/tools';

export function must<T, E>(result: Result<T, E>): T {
  if (result.ok) return result.value;
  throw new Error(`fixture did not parse: ${JSON.stringify(result.error)}`);
}

export const role = (text: string): RoleName => must(RoleName.parse(text));
export const tool = (text: string): ToolName => must(ToolName.parse(text));
export const count = (value: number): Count => must(Count.parse(value));
export const url = (text: string): HttpsUrl => must(parseHttpsUrl(text));

export const LEAD = role('lead');
export const CODER = role('coder');

export const MCP_URL = 'https://mcp.example.com/mcp';
export const TRACKER_TOKEN = 'trk_S3cretValue-With+Odd/Chars=7719';
export const TRACKER = must(SecretId.parse('tracker-token'));

const WIDE = { requests: count(1000), bytes: count(10_000_000), spend: must(MicroUsd.parse(1_000_000)) };

/** The tracker host is allowed for both roles, and its token is attached for both. */
export function egressParameters(overrides: Partial<EgressParameters> = {}): EgressParameters {
  return {
    rules: [{ id: 'tracker', roles: [LEAD, CODER], host: must(HostName.parse('mcp.example.com')), methods: ['POST'], pathPrefix: '/mcp' }],
    bindings: [{ secret: TRACKER, hosts: [must(HostName.parse('mcp.example.com'))], attach: { kind: 'Header', header: 'Authorization', prefix: 'Bearer ' }, roles: [LEAD, CODER] }],
    budgets: {
      perSession: WIDE,
      perRole: [
        { role: LEAD, budget: WIDE },
        { role: CODER, budget: WIDE },
      ],
    },
    maxRedirects: count(3),
    maxResponseBytes: count(1_000_000),
    ...overrides,
  };
}

export const NO_USAGE: EgressUsageSnapshot = { session: { requests: 0, bytes: 0, spend: 0 }, perRole: [] };

export function proxyOver(fetchFn: typeof fetch, parameters: EgressParameters = egressParameters()): EgressProxy {
  return createEgressProxy({
    parameters,
    secrets: { read: (id) => Promise.resolve(id === TRACKER ? { ok: true, value: TRACKER_TOKEN } : { ok: false, error: { kind: 'SecretMissing', id } }) },
    transport: fetchTransport(fetchFn),
    initialUsage: NO_USAGE,
  });
}

export const TRACKER_SERVER: McpServerConfig = {
  name: 'tracker',
  url: url(MCP_URL),
  source: must(ToolSource.parse('tracker')),
  listAs: LEAD,
  tools: [
    { name: tool('issue_get'), remote: 'issues.get', access: 'ReadOnly' },
    { name: tool('issue_count'), remote: 'issues.count', access: 'ReadOnly' },
  ],
};

/** A store's key-value half, in memory. */
export function memoryValues(): { readonly values: Map<string, string>; readonly getValue: (key: string) => Option<string>; readonly setValue: (key: string, value: string) => void } {
  const values = new Map<string, string>();
  return {
    values,
    getValue: (key) => {
      const value = values.get(key);
      return value === undefined ? { kind: 'None' } : { kind: 'Some', value };
    },
    setValue: (key, value) => {
      values.set(key, value);
    },
  };
}

export interface TestCall {
  readonly call: CallContext;
  readonly records: EgressRecord[];
  readonly abort: AbortController;
}

/** The context of one tool call. `parameters` is what the calling agent runs under. */
export function callAs(roleName: RoleName, effect: string, parameters: AgentParameters, caller: CallContext['caller'] = { kind: 'Model', call: must(CallId.parse('c1')) }): TestCall {
  const records: EgressRecord[] = [];
  const abort = new AbortController();
  return {
    records,
    abort,
    call: {
      agent: must(ActorId.parse('main')),
      role: roleName,
      caller,
      layer: must(LayerId.parse('main')),
      at: must(Millis.parse(1_000)),
      seq: must(EventSeq.parse(7)),
      effect: must(EffectId.parse(effect)),
      parameters,
      signal: abort.signal,
      recordEgress: (record) => records.push(record),
    },
  };
}

export function text(bytes: Uint8Array): string {
  const decoded = utf8Decode(bytes);
  if (decoded.kind !== 'Text') throw new Error('not UTF-8');
  return decoded.text;
}
