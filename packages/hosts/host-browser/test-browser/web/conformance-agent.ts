// The agent's Worker for the conformance tests (13, 17.1): the same
// `startAgent` as the shipped entry, with a model that is never asked, and the
// conformance suites of the ports whose browser implementations run in this
// Worker, on the app origin. The test calls them one case at a time through
// `fwaConformance` on this Worker's global.
//
// The stores are the host's own (`sqlite.ts`): SQLite on this origin's private files, in a pool of their own
// so that the session's databases are left alone; the actor runner's suite (DESIGN 8.4) runs over the event
// store there, killed before and after its commits. The other suites make each port as `agent.ts` and
// `assembleSession` do. The Hooks port runs twice: in place, as the Cloudflare host runs it, and on the hook
// Worker, as this host does. The decision service's adapter is given an egress proxy over a stand-in network,
// as on Node: what is checked here is that it runs in a browser's Worker. So are the egress proxy and a
// relay's client, joined to a relay's handler in this Worker. The workspace is the session's realm, reached
// as the session reaches it, through the frame on the sandbox origin.

import { WorkspacePath, none } from '@fwa/core';
import { ZERO_USAGE, createCredentialMint, keepNowhere, createEgressProxy, environmentSecrets, fetchTransport, relayEgressProxy, relayHandler } from '@fwa/egress';
import { DEFAULT_EXAMPLE, HOSTED_DECISION_SERVICE, exampleConfig, exampleDecisionHooks } from '@fwa/evals';
import { createHookRunner } from '@fwa/ext';
import { HOOK_MEMORY_BYTES, QUICKJS_STACK_BYTES, parseSessionConfig } from '@fwa/host-node/assemble';
import { MAIN_AGENT, sqlStore, systemOneDecisions } from '@fwa/runtime';
import type { Session } from '@fwa/runtime';
import type { ModelProvider, Workspace } from '@fwa/ports';
import {
  decisionsConformanceCases,
  egressConformanceCases,
  hooksConformanceCases,
  modelProviderConformanceCases,
  runnerConformanceCases,
  runnerConformanceCasesApart,
  secretsConformanceCases,
  sqlStoreConformanceCases,
  storeConformanceCases,
  telemetryConformanceCases,
  timersConformanceCases,
  workspaceConformanceCases,
} from '@fwa/runtime/conformance';
import type { ConformanceCase, EgressWorld } from '@fwa/runtime/conformance';
import { PLACEHOLDER_KEY as ANTHROPIC_PLACEHOLDER, anthropicProvider } from '@fwa/provider-anthropic';
import { PLACEHOLDER_KEY as OPENAI_PLACEHOLDER, openaiProvider } from '@fwa/provider-openai';
import { compileQuickJs } from '@fwa/wasm-tools';
import type { WasmModule } from '@fwa/wasm-tools';
import type { Database } from '@sqlite.org/sqlite-wasm';
import { PATHS } from '../../src/messages/messages.ts';
import { browserTelemetry, browserTimers, startAgent } from '../../src/web/agent.ts';
import { hookWorker } from '../../src/web/agent-hooks.ts';
import { appOriginSecrets, readSecret, writeSecret } from '../../src/web/secrets.ts';
import { factStore, openSqlitePool, storeConnection } from '../../src/web/sqlite.ts';
import type { SqlitePool } from '../../src/web/sqlite.ts';
import { installConformance } from './conformance-hooks.ts';

const refusing: ModelProvider = {
  name: 'anthropic',
  call: () => Promise.reject(new Error('the conformance tests never ask the model')),
};

async function bytes(path: string): Promise<ArrayBuffer> {
  const response = await fetch(path, { cache: 'no-cache', credentials: 'omit' });
  if (!response.ok) throw new Error(`${path}: ${response.status}`);
  return response.arrayBuffer();
}

// The pool is opened when the first case asks for it; a case's database is a new file in it.
let pool: SqlitePool | undefined;
let databases = 0;

function newDatabase(prefix: string): { readonly name: string; readonly open: () => Database } {
  const opened = pool;
  if (opened === undefined) throw new Error('the pool is not open');
  databases += 1;
  const name = `${prefix}-${databases}.sqlite`;
  return { name, open: () => opened.open(name) };
}

/** Runs each case of a suite on the stores once the pool is open. */
function onPool(suite: readonly ConformanceCase[]): readonly ConformanceCase[] {
  return suite.map((one) => ({
    name: one.name,
    run: async () => {
      pool ??= await openSqlitePool({ wasm: await bytes(PATHS.sqliteWasm), name: 'fwa-conformance-agent', files: 96, log: { info: (text) => console.log(`[sqlite] ${text}`), warn: (text) => console.warn(`[sqlite] ${text}`) } });
      await one.run();
    },
  }));
}

let quickjs: Promise<WasmModule> | undefined;
let compiled: WasmModule | undefined;
let quickjsBytes: Promise<Uint8Array> | undefined;
let fetched: Uint8Array | undefined;

/** Runs each case of the hooks suite once QuickJS is compiled, from the binary the host serves. */
function onQuickJs(suite: readonly ConformanceCase[]): readonly ConformanceCase[] {
  return suite.map((one) => ({
    name: one.name,
    run: async () => {
      quickjs ??= bytes(PATHS.quickjsWasm).then((wasm) => compileQuickJs(new Uint8Array(wasm)));
      compiled ??= await quickjs;
      await one.run();
    },
  }));
}

/** Runs each case of the hooks suite once QuickJS's bytes are read, for the hook Worker to compile. */
function onQuickJsBytes(suite: readonly ConformanceCase[]): readonly ConformanceCase[] {
  return suite.map((one) => ({
    name: one.name,
    run: async () => {
      quickjsBytes ??= bytes(PATHS.quickjsWasm).then((wasm) => new Uint8Array(wasm));
      fetched ??= await quickjsBytes;
      await one.run();
    },
  }));
}

const decisionsConfig = parseSessionConfig(
  exampleConfig({
    ...DEFAULT_EXAMPLE,
    decisions: { kind: 'On', services: [{ ...HOSTED_DECISION_SERVICE, baseUrl: 'https://decisions.conformance.test' }], hooks: exampleDecisionHooks({ kind: 'Shadow' }, ['read_file']), decideFirst: { kind: 'Off' } },
  }),
);
const decisionKeys = { FWA_DECISIONS_KEY: 'sk-decisions-conformance-5d1e', ANTHROPIC_API_KEY: 'sk-ant-conformance-77aa' };

const register = installConformance();

register(
  'Store on OPFS',
  onPool(
    storeConformanceCases(() => {
      const database = newDatabase('store');
      return { store: sqlStore(storeConnection(database.open()), database.name), reopen: () => sqlStore(storeConnection(database.open()), database.name) };
    }),
  ),
);
register(
  'SqlStore on OPFS',
  onPool(
    sqlStoreConformanceCases(() => {
      const database = newDatabase('facts');
      return { store: factStore(database.open()), reopen: () => factStore(database.open()) };
    }),
  ),
);
register(
  'ActorRunner on OPFS',
  onPool(
    runnerConformanceCases(() => {
      const database = newDatabase('runner');
      return { store: sqlStore(storeConnection(database.open()), database.name), reopen: () => sqlStore(storeConnection(database.open()), database.name) };
    }),
  ),
);
register(
  'ActorRunner on OPFS, one database per actor',
  onPool(
    runnerConformanceCasesApart(() => {
      const database = newDatabase('apart');
      return { store: sqlStore(storeConnection(database.open()), database.name), reopen: () => sqlStore(storeConnection(database.open()), database.name) };
    }),
  ),
);
register('browserTimers', timersConformanceCases(browserTimers));
register('browserTelemetry', telemetryConformanceCases(() => ({ telemetry: browserTelemetry(), keeps: true })));
register('appOriginSecrets', secretsConformanceCases(() => ({ hold: writeSecret, secrets: (names) => appOriginSecrets(names, readSecret) }), 'FWA_CONFORMANCE'));
register(
  'createHookRunner',
  onQuickJs(
    hooksConformanceCases((programs) => {
      if (compiled === undefined) throw new Error('QuickJS is not compiled yet');
      // As `assembleSession` makes it.
      return createHookRunner({ quickjs: compiled, hooks: programs, memoryBytes: 16 * 1024 * 1024, stackBytes: 256 * 1024, now: () => Date.now() });
    }),
  ),
);
register(
  'the hook Worker',
  onQuickJsBytes(
    hooksConformanceCases((programs) => {
      if (fetched === undefined) throw new Error("QuickJS's bytes are not read yet");
      // As `agent.ts` makes it; the grace past a hook's deadline is the example configuration's `processKillGraceMs`.
      return hookWorker({ script: PATHS.hookWorker, quickjsWasm: fetched, memoryBytes: HOOK_MEMORY_BYTES, stackBytes: QUICKJS_STACK_BYTES }).runner(programs, 2_000);
    }),
  ),
);
register(
  'systemOneDecisions',
  decisionsConformanceCases((service) => {
    if (decisionsConfig.decisions.kind !== 'On') throw new Error('the configuration has no decision service');
    const egress = createEgressProxy({
      parameters: decisionsConfig.egress,
      secrets: environmentSecrets(decisionsConfig.secrets.names, decisionKeys),
      transport: fetchTransport(service),
      mint: createCredentialMint({ transport: fetchTransport(service), now: Date.now, keep: keepNowhere }),
      initialUsage: { session: ZERO_USAGE, perRole: [] }, handedOut: [],
    });
    const [configured] = decisionsConfig.decisions.services;
    return { decisions: systemOneDecisions(egress, configured), model: configured.model };
  }),
);
// The Egress port as `agent.ts` makes it: the proxy itself where the page holds a key, and a client of a relay
// where a relay holds the keys, joined here to a relay's handler in this Worker. The network is a stand-in, as
// for the decision service: what is checked is that each runs in a browser's Worker.
const directProxy = (world: EgressWorld): ReturnType<typeof createEgressProxy> =>
  createEgressProxy({
    parameters: world.parameters,
    secrets: world.secrets,
    transport: fetchTransport(world.network),
    mint: createCredentialMint({ transport: fetchTransport(world.network), now: Date.now, keep: keepNowhere }),
    initialUsage: world.initialUsage,
    handedOut: [],
  });
register('createEgressProxy', egressConformanceCases(directProxy));
const RELAY_APP = 'https://app.conformance.example';
const RELAY_TOKEN = 'relay-conformance-token-0123456789abcdef';
register(
  'relayEgressProxy',
  egressConformanceCases((world) => {
    const handler = relayHandler({
      parameters: world.parameters,
      secrets: world.secrets,
      transport: fetchTransport(world.network),
      mint: createCredentialMint({ transport: fetchTransport(world.network), now: Date.now, keep: keepNowhere }),
      appOrigin: RELAY_APP,
      token: RELAY_TOKEN,
      maxRequestBytes: 1_000_000,
      maxConcurrent: 4,
      observe: { now: Date.now, refused: () => undefined, record: () => undefined },
    });
    return relayEgressProxy({
      relay: 'https://relay.conformance.example',
      token: () => RELAY_TOKEN,
      // The relay is handed the call as it would arrive on the wire. The browser states the page's origin there, and
      // a page cannot set that header itself (a Request made here drops it). The body arrives as a stream, which a
      // Request made in Firefox does not have (`body` is undefined there): it is given one from the call's bytes.
      fetch: async (input, init) => {
        const call = new Request(input, init);
        const arriving = new Headers(call.headers);
        arriving.set('origin', RELAY_APP);
        const bytes = new Uint8Array(await call.arrayBuffer());
        Object.defineProperty(call, 'headers', { value: arriving });
        Object.defineProperty(call, 'body', { value: bytes.length === 0 ? null : new Response(bytes).body });
        return (await handler)(call);
      },
      parameters: world.parameters,
      initialUsage: world.initialUsage,
      handedOut: [],
      now: Date.now,
      traceparent: () => none,
    });
  }),
);
// The vendors' SDKs as the shipped entry gives them (`agent-main.ts`), in this Worker.
register('anthropicProvider', modelProviderConformanceCases(anthropicProvider(), ANTHROPIC_PLACEHOLDER));
register('openaiProvider', modelProviderConformanceCases(openaiProvider(), OPENAI_PLACEHOLDER));

startAgent({
  providers: [refusing],
  boot: PATHS.boot,
  configure: (config) => config,
  opened: (session: Session, workspace: Workspace) => {
    register(
      'the realm Worker on the sandbox origin',
      workspaceConformanceCases(() => {
        const base = WorkspacePath.parse('/workspace');
        if (!base.ok) throw new Error('not a path');
        // The main agent's own layer: the session is idle, and each case works in a directory of its own.
        return Promise.resolve({ workspace, layer: session.stateOf(MAIN_AGENT).layer, base: base.value });
      }, 'browser'),
    );
  },
});
