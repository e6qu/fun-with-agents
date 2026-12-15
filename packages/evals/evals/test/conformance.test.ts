// The conformance suites of the ports (13, 17.1), against the implementations
// of the Node and Deno hosts, on whichever of the two runtimes runs this file:
// `pnpm run test` on Node, `pnpm run test:deno` on Deno. The browser host's are
// run in Chromium by `host-browser/test-browser/conformance.test.ts`. The
// workspace filesystem's suite, over the BlockStore, is run by
// `workspace-host/test/node.test.ts` on both runtimes.
//
// Each implementation is made as the host makes it for a session
// (`open-session.ts`, `assemble-session.ts`).

import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { after, test } from 'node:test';
import { WorkspacePath, none, some } from '@fwa/core';
import { generatePrelude } from '@fwa/codemode';
import { ZERO_USAGE, createCredentialMint, keepNowhere, createEgressProxy, environmentSecrets, fetchTransport, relayEgressProxy, relayHandler } from '@fwa/egress';
import type { EgressProxy } from '@fwa/egress';
import { createHookRunner } from '@fwa/ext';
import { openNodeSqlStore } from '@fwa/facts/node';
import { NodeWorkspace, nodeTimers, openSqliteStore, signalFiles, silentTelemetry, typescriptCompiler } from '@fwa/host-node';
import { nodeToolRegistry } from '@fwa/host-node';
import { parseSessionConfig } from '@fwa/host-node/assemble';
import { SandboxTokens } from '@fwa/host-node/sandbox';
import { observer, systemOneDecisions } from '@fwa/runtime';
import {
  CONFORMANCE_HOST_TOOL,
  decisionsConformanceCases,
  egressConformanceCases,
  hooksConformanceCases,
  modelProviderConformanceCases,
  secretsConformanceCases,
  sqlStoreConformanceCases,
  runnerConformanceCases,
  runnerConformanceCasesApart,
  storeConformanceCases,
  telemetryConformanceCases,
  timersConformanceCases,
  workspaceConformanceCases,
} from '@fwa/runtime/conformance';
import type { ConformanceCase, EgressWorld } from '@fwa/runtime/conformance';
import { PLACEHOLDER_KEY as ANTHROPIC_PLACEHOLDER, messageProviders } from '@fwa/provider-anthropic';
import { PLACEHOLDER_KEY as OPENAI_PLACEHOLDER, localProviders, openaiProviders } from '@fwa/provider-openai';
import { compileQuickJs, wasiToolPins } from '@fwa/wasm-tools';
import { DEFAULT_EXAMPLE, HOSTED_DECISION_SERVICE, exampleConfig, exampleDecisionHooks } from '../src/index.ts';
import { host, tempDirectory } from './support.ts';

const runtime = host.name === 'deno' ? 'Deno' : 'Node';
const repository = join(import.meta.dirname, '../../../..');
const directories: string[] = [];
const scratch = (name: string): string => {
  const directory = tempDirectory(`conformance-${name}`);
  directories.push(directory);
  return directory;
};
let databases = 0;
const database = (directory: string, name: string): string => {
  databases += 1;
  return join(directory, `${name}-${databases}.sqlite`);
};

function run(port: string, cases: readonly ConformanceCase[]): void {
  for (const { name, run: body } of cases) test(`${name} [${port} on ${runtime}]`, { timeout: 180_000 }, body);
}

// The stores: SQLite files, as a session keeps them.

// Signal files, written as OTLP/JSON and read back through their codec: each case has a directory of its own.
const signalDirectories = scratch('signals');
let signalCase = 0;
run(
  'signalFiles',
  telemetryConformanceCases(() => ({ telemetry: signalFiles({ directory: join(signalDirectories, String(signalCase++)), role: 'test', startedMs: 1, version: 'test', maxFileBytes: 16_777_216, maxFiles: 8 }), keeps: true })),
);

const stores = scratch('stores');
run(
  'openSqliteStore',
  storeConformanceCases(() => {
    const file = database(stores, 'session');
    return { store: openSqliteStore(file), reopen: () => openSqliteStore(file) };
  }),
);

run(
  'ActorRunner on openSqliteStore',
  runnerConformanceCases(() => {
    const file = database(stores, 'runner');
    return { store: openSqliteStore(file), reopen: () => openSqliteStore(file) };
  }),
);

run(
  'ActorRunner on openSqliteStore, one database per actor',
  runnerConformanceCasesApart(() => {
    const file = database(stores, 'apart');
    return { store: openSqliteStore(file), reopen: () => openSqliteStore(file) };
  }),
);

const openFacts = (file: string) => {
  const opened = openNodeSqlStore(file);
  if (!opened.ok) throw new Error(`the fact store could not be opened: ${opened.error.kind}`);
  return opened.value;
};
run(
  'openNodeSqlStore',
  sqlStoreConformanceCases(() => {
    const file = database(stores, 'facts');
    return { store: openFacts(file), reopen: () => openFacts(file) };
  }),
);

run('nodeTimers', timersConformanceCases(nodeTimers));

run('silentTelemetry', telemetryConformanceCases(() => ({ telemetry: silentTelemetry, keeps: false })));

// The process's own environment, which is what both command lines give the egress proxy.
const held: string[] = [];
after(() => {
  for (const name of held) delete process.env[name];
});
run(
  'environmentSecrets',
  secretsConformanceCases(
    () => ({
      hold: (variable, value) => {
        held.push(variable);
        process.env[variable] = value;
        return Promise.resolve();
      },
      secrets: (names) => environmentSecrets(names, process.env),
    }),
    'FWA_CONFORMANCE',
  ),
);

// The hook runner as `assembleSession` makes it: QuickJS read from the build, 16 MiB, 256 KiB of stack.
const quickjsPath = join(repository, 'packages/sandbox/wasm-tools/dist/quickjs.wasm');
const quickjs = await compileQuickJs(readFileSync(quickjsPath));
run(
  'createHookRunner',
  hooksConformanceCases((programs) => createHookRunner({ quickjs, hooks: programs, memoryBytes: 16 * 1024 * 1024, stackBytes: 256 * 1024, now: () => Date.now() })),
);

// The decision service's adapter through the egress proxy as the session makes it, with a configuration
// whose decision service is on; the stand-in is the network under the proxy.
const decisionsConfig = parseSessionConfig(
  exampleConfig({ ...DEFAULT_EXAMPLE, decisions: { kind: 'On', services: [{ ...HOSTED_DECISION_SERVICE, baseUrl: 'https://decisions.conformance.test' }], hooks: exampleDecisionHooks({ kind: 'Shadow' }, ['read_file']), decideFirst: { kind: 'Off' } } }),
);
const decisionKeys = { FWA_DECISIONS_KEY: 'sk-decisions-conformance-5d1e', ANTHROPIC_API_KEY: 'sk-ant-conformance-77aa' };
run(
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

// The Egress port as each kind of session has it: the proxy in the agent's process (`open-session.ts`), the
// same inside a named sandbox, which also shares the tokens handed out (`sandbox-client.ts`), and a client of
// a relay that holds the secrets (`fwa relay`, `cli-relay.ts`), joined here without a socket.
const directProxy = (world: EgressWorld): ReturnType<typeof createEgressProxy> =>
  createEgressProxy({
    parameters: world.parameters,
    secrets: world.secrets,
    transport: fetchTransport(world.network),
    mint: createCredentialMint({ transport: fetchTransport(world.network), now: Date.now, keep: keepNowhere }),
    initialUsage: world.initialUsage,
    handedOut: [],
  });
run('createEgressProxy', egressConformanceCases(directProxy));
run('SandboxTokens.through', egressConformanceCases((world) => new SandboxTokens(Date.now).through(directProxy(world), [])));
const RELAY_APP = 'https://app.conformance.example';
const RELAY_TOKEN = 'relay-conformance-token-0123456789abcdef';
run(
  'relayEgressProxy',
  egressConformanceCases((world): EgressProxy => {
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
      // What a browser does: it states the page's origin itself.
      fetch: async (input, init) => {
        const call = new Request(input, init);
        call.headers.set('origin', RELAY_APP);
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

// The vendors' SDKs behind the port, as both command lines give them to the session.
for (const provider of messageProviders()) run(provider.name + 'Provider', modelProviderConformanceCases(provider, ANTHROPIC_PLACEHOLDER));
for (const provider of [...openaiProviders(), ...localProviders()]) run(provider.name + 'Provider', modelProviderConformanceCases(provider, OPENAI_PLACEHOLDER));

// The workspace realm: a confined process of this runtime.

const realms: NodeWorkspace[] = [];
after(async () => {
  for (const realm of realms) await realm.terminate();
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});
run(
  'NodeWorkspace',
  workspaceConformanceCases(async () => {
    const directory = scratch('realm');
    mkdirSync(join(directory, 'workspace'), { recursive: true });
    const tool = nodeToolRegistry().descriptors.filter((descriptor) => descriptor.name === CONFORMANCE_HOST_TOOL);
    const prelude = generatePrelude(tool);
    // The realm as `openNodeSession` starts it, with the shipped configuration's limits.
    const pyodide = dirname(createRequire(join(repository, 'packages/sandbox/python/package.json')).resolve('pyodide/package.json'));
    const opened = await NodeWorkspace.open({
      host,
      realm: {
        database: join(directory, 'workspace', 'workspace.sqlite'),
        pageCacheBytes: 8 * 1024 * 1024,
        maxFileBytes: 64 * 1024 * 1024,
        maxLayerDepth: 16,
        chunking: { minBytes: 16_384, averageBytes: 65_536, maxBytes: 262_144 },
        stackBytes: 256 * 1024,
        quickjsWasm: quickjsPath,
        python: { kind: 'Pyodide', wasm: join(pyodide, 'pyodide.asm.wasm'), stdlib: join(pyodide, 'python_stdlib.zip'), lock: join(pyodide, 'pyodide-lock.json') },
        typescript: typescriptCompiler(repository),
        wasiTools: wasiToolPins.map((pin) => ({ name: pin.name, wasm: join(repository, `packages/sandbox/wasm-tools/dist/${pin.name}.wasm`), sha256: pin.sha256 })),
        sitePackages: '/.agent/site-packages',
        workspaceMount: '/workspace',
      },
      prelude: () => prelude,
      hardKillGraceMs: 2_000,
      log: observer(silentTelemetry, 'realm', Date.now),
    });
    realms.push(opened.workspace);
    // The directories a session makes before its first agent runs.
    for (const made of ['/workspace', '/.agent', '/.agent/site-packages']) {
      const directory = WorkspacePath.parse(made);
      if (!directory.ok) throw new Error(`not a path: ${made}`);
      const reply = await opened.workspace.fs({ kind: 'MakeDirectory', layer: opened.root, path: directory.value });
      if (reply.kind !== 'DirectoryMade') throw new Error(`${made} could not be made: ${reply.kind}`);
    }
    const base = WorkspacePath.parse('/workspace');
    if (!base.ok) throw new Error('not a path');
    return { workspace: opened.workspace, layer: opened.root, base: base.value };
  }, runtime.toLowerCase()),
);
