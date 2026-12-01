// Opening a session on Node or Deno: the store, the confined workspace realm
// and the egress proxy as these runtimes have them, and what the build is made
// of, read from the repository. `assembleSession` wires them to one `Session`,
// as it does on every host. Opening is also how a stopped or crashed session
// comes back (K2).

import { mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { some } from '@fwa/core';
import type { Option } from '@fwa/core';
import { createEgressProxy, environmentSecrets, fetchTransport } from '@fwa/egress';
import { openNodeSqlStore } from '@fwa/facts/node';
import type { Config, EvaluationPort, ModelProvider, Session, SessionNotice, SessionToolHost, Telemetry } from '@fwa/runtime';
import type { ToolRegistry } from '@fwa/tools';
import { compileQuickJs, wasiToolPins } from '@fwa/wasm-tools';
import { RUN_TIME_PROFILE, SITE_PACKAGES, assembleSession, hostToolRegistry, parseSessionConfig } from './assemble-session.ts';
import { NodeWorkspace } from '../realm/node-workspace.ts';
import { nodeTimers } from './ports.ts';
import type { RuntimeHost } from '../hosts/runtime-host.ts';
import { readSelfSources, repoRoot } from './self-sources.ts';
import { openSqliteStore } from './sqlite-store.ts';

/** The Node host's manifest (P7): every tool this build can run by itself. */
export function nodeToolRegistry(): ToolRegistry<SessionToolHost> {
  return hostToolRegistry();
}

export interface NodeSessionOptions {
  /** The runtime this process runs on, as the entry point that was started knows it (P3). */
  readonly host: RuntimeHost;
  /** Where the session lives: its event store and its workspace database. Created if absent. */
  readonly directory: string;
  readonly session: string;
  /** The configuration, as JSON text. Parsed once, here (19.2). */
  readonly configText: string;
  /** Where secret values are read from, by the egress proxy alone (24.4). */
  readonly environment: { readonly [name: string]: string | undefined };
  /** The network transport under the egress proxy. Nothing else in the agent opens a connection (E1). */
  readonly fetch: typeof fetch;
  readonly providers: readonly ModelProvider[];
  readonly telemetry: Telemetry;
  readonly notify: (notice: SessionNotice) => void;
  readonly diagnostics: (text: string) => void;
  /**
   * Where a proposal's evaluation evidence comes from (17.3, X13). A session
   * whose `selfImprovement.mode` is `propose` does not open without one.
   */
  readonly evaluation: Option<EvaluationPort>;
}

export interface NodeSession {
  readonly session: Session;
  readonly workspace: NodeWorkspace;
  readonly config: Config;
  readonly manifestJson: string;
}

export async function openNodeSession(options: NodeSessionOptions): Promise<NodeSession> {
  const config = parseSessionConfig(options.configText);
  // A browser's configuration names two origins and where its keys are; neither means anything here.
  if (config.browser.kind !== 'NoBrowser') throw new Error('this configuration is for the browser host (browser.kind is "Browser"); on this host it must be "NoBrowser"');

  mkdirSync(join(options.directory, 'workspace'), { recursive: true });
  const store = openSqliteStore(join(options.directory, 'session.sqlite'));
  // D31: the fact graph lives on the agent side, in its own database, never in the sandbox.
  const factStore = openNodeSqlStore(join(options.directory, 'facts.sqlite'));
  if (!factStore.ok) throw new Error(`the project memory could not be opened: ${factStore.error.kind}`);

  const require = createRequire(join(repoRoot, 'packages/python/package.json'));
  const pyodide = dirname(require.resolve('pyodide/package.json'));
  const quickjsPath = join(repoRoot, 'packages/wasm-tools/dist/quickjs.wasm');
  // The TypeScript indexer parses with the compiler this repository is itself checked with (22.7).
  const typescriptSource = createRequire(join(repoRoot, 'package.json')).resolve('typescript/lib/typescript.js');

  return assembleSession({
    session: options.session,
    config,
    self: readSelfSources(options.host.name, options.host.commit),
    store,
    facts: factStore.value,
    egress: (initialUsage) =>
      createEgressProxy({
        parameters: config.egress,
        secrets: environmentSecrets(config.secrets.names, options.environment),
        transport: fetchTransport(options.fetch),
        initialUsage,
      }),
    profile: RUN_TIME_PROFILE,
    quickjs: some(await compileQuickJs(readFileSync(quickjsPath))),
    pyodideLock: readFileSync(join(pyodide, 'pyodide-lock.json'), 'utf8'),
    openWorkspace: (prelude) =>
      NodeWorkspace.open({
        host: options.host,
        realm: {
          database: join(options.directory, 'workspace', 'workspace.sqlite'),
          pageCacheBytes: config.filesystem.pageCacheBytes,
          maxFileBytes: config.filesystem.maxFileBytes,
          maxLayerDepth: config.filesystem.maxLayerDepth,
          stackBytes: 256 * 1024,
          quickjsWasm: quickjsPath,
          python: { kind: 'Pyodide', wasm: join(pyodide, 'pyodide.asm.wasm'), stdlib: join(pyodide, 'python_stdlib.zip'), lock: join(pyodide, 'pyodide-lock.json') },
          typescript: { kind: 'Compiler', source: typescriptSource },
          wasiTools: wasiToolPins.map((tool) => ({ name: tool.name, wasm: join(repoRoot, `packages/wasm-tools/dist/${tool.name}.wasm`), sha256: tool.sha256 })),
          sitePackages: SITE_PACKAGES,
          workspaceMount: config.workingDirectory,
        },
        prelude,
        hardKillGraceMs: config.processKillGraceMs,
        diagnostics: options.diagnostics,
      }),
    timers: nodeTimers,
    providers: options.providers,
    telemetry: options.telemetry,
    notify: options.notify,
    diagnostics: options.diagnostics,
    evaluation: options.evaluation,
  });
}
