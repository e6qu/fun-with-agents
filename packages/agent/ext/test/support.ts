// Shared fixtures for the extension tests. No network: the egress proxy's
// transport is an in-process fetch.

import { ActorId, CallId, Count, EffectId, EventSeq, HostName, LayerId, MicroUsd, Millis, RoleName, SecretId, ToolName, ToolSource, WorkspacePath, octetPayload, utf8Decode, utf8Encode } from '@fwa/core';
import type { AgentParameters, EgressParameters, EgressRecord, EntryInfo, ExecRequest, HttpsUrl, Option, Result } from '@fwa/core';
import { createCredentialMint, createEgressProxy, fetchTransport, parseHttpsUrl } from '@fwa/egress';
import type { EgressProxy, EgressUsageSnapshot } from '@fwa/egress';
import type { McpServerConfig } from '@fwa/runtime';
import type { ProcessResult, Workspace } from '@fwa/ports';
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
    rules: [{ id: 'tracker', roles: [LEAD, CODER], host: must(HostName.parse('mcp.example.com')), methods: ['POST'], path: { kind: 'Prefix', prefix: '/mcp' } }],
    bindings: [{ secret: TRACKER, hosts: [must(HostName.parse('mcp.example.com'))], requests: { kind: 'Every' }, attach: { kind: 'Header', header: 'Authorization', prefix: 'Bearer ' }, roles: [LEAD, CODER] }],
    credentials: [],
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
    mint: createCredentialMint({ transport: fetchTransport(fetchFn), now: Date.now }),
    initialUsage: NO_USAGE, handedOut: [],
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

/** A call's way out for a test whose tool sends nothing. */
const NO_EGRESS: Pick<EgressProxy, 'request' | 'handOut'> = {
  request: () => {
    throw new Error('this test reaches the network through the egress proxy it was given');
  },
  handOut: () => {
    throw new Error('this test hands out no token');
  },
};

/** The context of one tool call whose requests go through `egress`, as a session's do. */
export function callThrough(roleName: RoleName, effect: string, parameters: AgentParameters, egress: Pick<EgressProxy, 'request' | 'handOut'>): TestCall {
  const made = callAs(roleName, effect, parameters);
  return { ...made, call: { ...made.call, egress } };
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
      fetch: () => {
        throw new Error('this test reaches the network through the egress proxy it was given');
      },
      signal: abort.signal,
      recordEgress: (record) => records.push(record),
      egress: NO_EGRESS,
    },
  };
}

export function text(bytes: Uint8Array): string {
  const decoded = utf8Decode(bytes);
  if (decoded.kind !== 'Text') throw new Error('not UTF-8');
  return decoded.text;
}

// --- a workspace in memory ----------------------------------------------------------------

export const path = (value: string): WorkspacePath => must(WorkspacePath.parse(value));

export interface FakeWorkspace {
  /** Path to content. Directories are implied by the files beneath them. */
  readonly files: Map<string, string | Uint8Array>;
  readonly fs: Workspace['fs'];
  readonly exec: Workspace['exec'];
  readonly kill: Workspace['kill'];
  /** Every program that was started, in order. */
  readonly started: ExecRequest[];
  /** Resolves once `count` programs have started. */
  readonly whenStarted: (count: number) => Promise<void>;
  readonly killed: string[];
  /** What the next program ends with. */
  result: ProcessResult | Promise<ProcessResult>;
}

export const returned = (json: string): ProcessResult => ({ end: { kind: 'Exited', code: 0 }, stdout: new Uint8Array(0), stderr: new Uint8Array(0), value: { kind: 'Some', value: json }, changes: [] });

/** Reads and lists from a map; programs do not run, they end with `result`. */
export function fakeWorkspace(initial: { readonly [path: string]: string | Uint8Array }): FakeWorkspace {
  const files = new Map<string, string | Uint8Array>(Object.entries(initial));
  const waiting: { readonly count: number; readonly resolve: () => void }[] = [];
  const info = (entry: string, kind: EntryInfo['kind'], size: number): EntryInfo => ({ path: path(entry), kind, size, mode: 0o644, mtime: must(Millis.parse(0)), content: { kind: 'NoContent' } });
  const workspace: FakeWorkspace = {
    files,
    started: [],
    whenStarted: (count) =>
      new Promise<void>((resolve) => {
        if (workspace.started.length >= count) resolve();
        else waiting.push({ count, resolve });
      }),
    killed: [],
    result: returned('{}'),
    fs: (request) => {
      if (request.kind === 'Read') {
        const content = files.get(request.path);
        if (content === undefined) return Promise.resolve({ kind: 'FsFailed', error: { kind: 'NotFound', path: request.path } });
        const bytes = typeof content === 'string' ? utf8Encode(content) : content;
        return Promise.resolve({ kind: 'ReadDone', info: info(request.path, 'File', bytes.length), content: octetPayload(bytes), coverage: { kind: 'Whole' } });
      }
      if (request.kind === 'List') {
        if (files.has(request.path)) return Promise.resolve({ kind: 'FsFailed', error: { kind: 'NotADirectory', path: request.path } });
        const prefix = `${request.path}/`;
        const children = new Map<string, EntryInfo['kind']>();
        for (const file of files.keys()) {
          if (!file.startsWith(prefix)) continue;
          const rest = file.slice(prefix.length);
          const cut = rest.indexOf('/');
          children.set(prefix + (cut === -1 ? rest : rest.slice(0, cut)), cut === -1 ? 'File' : 'Directory');
        }
        if (children.size === 0) return Promise.resolve({ kind: 'FsFailed', error: { kind: 'NotFound', path: request.path } });
        return Promise.resolve({ kind: 'Listed', entries: [...children.entries()].sort().map(([entry, kind]) => info(entry, kind, 0)) });
      }
      throw new Error(`the fake workspace does not do ${request.kind}`);
    },
    exec: (request) => {
      workspace.started.push(request);
      for (const waiter of waiting.filter((entry) => entry.count <= workspace.started.length)) {
        waiting.splice(waiting.indexOf(waiter), 1);
        waiter.resolve();
      }
      return Promise.resolve(workspace.result);
    },
    kill: (execution) => {
      workspace.killed.push(execution);
    },
  };
  return workspace;
}
