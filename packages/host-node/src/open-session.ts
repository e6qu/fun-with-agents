// Opening a session on Node or Deno: the store, the confined workspace realm
// and the egress proxy as these runtimes have them, and what the build is made
// of, read from the repository. `assembleSession` wires them to one `Session`,
// as it does on every host. Opening is also how a stopped or crashed session
// comes back (K2).

import { mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Identity } from '@fwa/core';
import { createEgressProxy, environmentSecrets, fetchTransport } from '@fwa/egress';
import { openNodeSqlStore } from '@fwa/facts/node';
import type { Config, ModelProvider, Session, SessionNotice, SessionToolHost, Telemetry } from '@fwa/runtime';
import type { SourceFile } from '@fwa/self';
import type { ToolRegistry } from '@fwa/tools';
import { SITE_PACKAGES, assembleSession, hostToolRegistry, parseSessionConfig } from './assemble-session.ts';
import { NodeWorkspace } from './node-workspace.ts';
import { nodeTimers } from './ports.ts';
import type { RuntimeHost } from './runtime-host.ts';
import { openSqliteStore } from './sqlite-store.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');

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
}

export interface NodeSession {
  readonly session: Session;
  readonly workspace: NodeWorkspace;
  readonly config: Config;
  readonly manifestJson: string;
}

function walk(directory: string, accept: (path: string) => boolean): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(directory).sort()) {
    if (entry === 'node_modules' || entry.startsWith('.')) continue;
    const full = join(directory, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full, accept));
    else if (accept(full)) out.push(full);
  }
  return out;
}

function readSources(): SourceFile[] {
  const files: SourceFile[] = [];
  for (const packageName of readdirSync(join(repoRoot, 'packages')).sort()) {
    const source = join(repoRoot, 'packages', packageName, 'src');
    try {
      statSync(source);
    } catch {
      continue;
    }
    for (const file of walk(source, (path) => path.endsWith('.ts'))) {
      files.push({ path: relative(join(repoRoot, 'packages'), file), text: readFileSync(file, 'utf8') });
    }
  }
  return files;
}

function readIdentity(host: RuntimeHost): Identity {
  const root: unknown = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  const version = typeof root === 'object' && root !== null && 'version' in root && typeof root.version === 'string' ? root.version : '0.0.0';
  const commit = host.commit(repoRoot);
  return { name: 'fun-with-agents', version, commit: commit.kind === 'Some' ? commit.value : 'unversioned', host: host.name };
}

function packages(): { name: string; version: string }[] {
  return readdirSync(join(repoRoot, 'packages'))
    .sort()
    .map((name) => {
      const manifest: unknown = JSON.parse(readFileSync(join(repoRoot, 'packages', name, 'package.json'), 'utf8'));
      const read = (key: string): string => (typeof manifest === 'object' && manifest !== null && key in manifest ? String(Reflect.get(manifest, key)) : '');
      return { name: read('name'), version: read('version') };
    });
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
    self: { identity: readIdentity(options.host), packages: packages(), sources: readSources(), design: readFileSync(join(repoRoot, 'docs/DESIGN.md'), 'utf8') },
    store,
    facts: factStore.value,
    egress: (initialUsage) =>
      createEgressProxy({
        parameters: config.egress,
        secrets: environmentSecrets(config.secrets.names, options.environment),
        transport: fetchTransport(options.fetch),
        initialUsage,
      }),
    quickjsWasm: readFileSync(quickjsPath),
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
  });
}
