// Opening a session on Node or Deno: the store, the confined workspace realm,
// the egress proxy, the provider adapters and the hook runner, wired to one
// `Session`. Opening is also how a stopped or crashed session comes back (K2).

import { mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SessionId, WorkspacePath, textPayload } from '@fwa/core';
import type { Identity, LayerId, Option } from '@fwa/core';
import { generatePrelude, generateStubs } from '@fwa/codemode';
import { createEgressProxy, environmentSecrets, fetchTransport } from '@fwa/egress';
import { admitTools, createHookRunner, describeCatalogueError, loadCatalogue, mcpTools, pluginTools, skillTools, storedRecords, withCatalogueUsage } from '@fwa/ext';
import type { McpToolEntry } from '@fwa/ext';
import { PYODIDE_PINS } from '@fwa/python';
import { parsePyodideLock } from '@fwa/python/install';
import { DIRECTORY, Session, configCodec, createWheelInstaller, describeConfigError, improveTools, parseConfig, recordedUsage, systemGraphs } from '@fwa/runtime';
import type { Config, EvaluationPort, ModelProvider, SessionNotice, SessionToolHost, Store, Telemetry } from '@fwa/runtime';
import { SELF_IMPROVEMENT_TOOL_NAMES, buildManifest, selfImprovementToolNames, selfManifestCodec, summariseManifest } from '@fwa/self';
import type { SourceFile } from '@fwa/self';
import { PositiveInt, ProjectMemory, openNodeSqlStore } from '@fwa/facts';
import { agentTools, createRegistry, delegationTools, execTools, factsIndexTool, factsTools, fileTools, gitTools, installTools, memoryTools, toolSearch } from '@fwa/tools';
import type { BuiltinTool, ToolRegistry } from '@fwa/tools';
import type { EgressProxy } from '@fwa/egress';
import { compileQuickJs, quickJsVersion, quickJsWasmSha256 } from '@fwa/wasm-tools';
import { NodeWorkspace } from './node-workspace.ts';
import { nodeTimers } from './ports.ts';
import type { RuntimeHost } from './runtime-host.ts';
import { openSqliteStore } from './sqlite-store.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');

/** This build's own tools, apart from the search over the whole manifest. */
function ownTools(): readonly BuiltinTool<SessionToolHost>[] {
  return [...fileTools, ...execTools, ...delegationTools, ...agentTools, ...factsTools, factsIndexTool, ...installTools, ...gitTools, ...memoryTools, ...skillTools, ...pluginTools, ...improveTools];
}

/**
 * The Node host's manifest (P7): every tool this build can run by itself. The
 * tools of MCP servers are added per session, from its configuration (A5).
 */
export function nodeToolRegistry(): ToolRegistry<SessionToolHost> {
  return sessionRegistry([], SELF_IMPROVEMENT_TOOL_NAMES);
}

/**
 * A session's tools: the host's own, its MCP servers', and the search that
 * loads the deferred among them (T4). Of the self-improvement tools it has
 * those its mode provides and no others (X10): in `off`, none exists for any
 * role, in the registry, the manifest, the stubs or the search.
 */
function sessionRegistry(remote: readonly BuiltinTool<SessionToolHost>[], selfImprovement: readonly string[]): ToolRegistry<SessionToolHost> {
  const own = ownTools().filter((tool) => !SELF_IMPROVEMENT_TOOL_NAMES.includes(tool.descriptor.name) || selfImprovement.includes(tool.descriptor.name));
  const tools: BuiltinTool<SessionToolHost>[] = [...own, ...remote];
  return createRegistry<SessionToolHost>([...tools, toolSearch(tools.map((tool) => tool.descriptor))]);
}

/**
 * Tools a program cannot call: those that start programs, and those that start
 * or steer other agents. A plugin call starts a program in the same realm.
 * The git tools are here as well: each holds the realm for the whole of an
 * unpack while the calling program's time limit runs, and a fault in one ends
 * the realm, and the program with it.
 */
const EXEC_TOOLS = [
  'run_code',
  'run_python',
  'shell',
  'install',
  'git_fetch',
  'git_push',
  'spawn',
  'spawn_workflow',
  'send',
  'wait',
  'cancel',
  'list_agents',
  'diff_child',
  'merge_child',
  'plugin_call',
  // Records, proposals and reviews are made by an agent's own tool calls, which are logged one by one; a program makes none (X14, X15).
  ...SELF_IMPROVEMENT_TOOL_NAMES,
];

/** Where installed Python packages live, inside every layer. */
const SITE_PACKAGES = '/.agent/site-packages';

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
  /**
   * Where a proposal's evaluation evidence comes from (17.3, X13). A session
   * whose `selfImprovement.mode` is `propose` does not open without one.
   */
  readonly evaluation: Option<EvaluationPort>;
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

function workspacePath(text: string): WorkspacePath {
  const parsed = WorkspacePath.parse(text);
  if (parsed.ok) return parsed.value;
  throw new Error(`not a workspace path: ${text}`);
}

/** Fills a new workspace: the working tree's directories, the `/self` mount and the `/tools` stubs. */
async function populate(workspace: NodeWorkspace, layer: LayerId, config: Config, manifestJson: string, sources: readonly SourceFile[], stubs: readonly { path: string; text: string }[]): Promise<void> {
  const made = new Set<string>(['/']);
  const ensure = async (directory: string): Promise<void> => {
    if (made.has(directory)) return;
    await ensure(dirname(directory));
    const reply = await workspace.fs({ kind: 'MakeDirectory', layer, path: workspacePath(directory) });
    if (reply.kind === 'FsFailed' && reply.error.kind !== 'AlreadyExists') throw new Error(`could not create ${directory}: ${reply.error.kind}`);
    made.add(directory);
  };
  const write = async (path: string, text: string): Promise<void> => {
    await ensure(dirname(path));
    const reply = await workspace.fs({ kind: 'Write', layer, path: workspacePath(path), content: textPayload(text), mode: 'CreateOrOverwrite' });
    if (reply.kind === 'FsFailed') throw new Error(`could not write ${path}: ${reply.error.kind}`);
  };
  for (const directory of [config.workingDirectory, '/.agent/offload', '/.agent/site-packages', '/self/runtime', '/tools']) await ensure(directory);
  // The directories the core itself writes into or reads from: a missing one would fail the first note or plan.
  if (config.memory.kind === 'Directory') await ensure(config.memory.path);
  if (config.compaction.mode === 'Handoff') await ensure(config.compaction.planDirectory);
  // Indented, so it can be read a part at a time.
  await write('/self/manifest.json', JSON.stringify(JSON.parse(manifestJson), null, 2));
  await write('/self/docs/DESIGN.md', readFileSync(join(repoRoot, 'docs/DESIGN.md'), 'utf8'));
  for (const source of sources) await write(`/self/src/${source.path}`, source.text);
  for (const stub of stubs) await write(stub.path, stub.text);
}

/**
 * The tools of the configured MCP servers (A5). A server's list is fetched
 * through the egress proxy when the session is created and stored with it, so
 * a reopened session needs no network and its tool definitions do not change
 * (C5, K2). A server that cannot be reached, or does not offer a configured
 * tool in a usable form, fails the opening: its tools are never left out silently.
 */
async function remoteTools(config: Config, store: Store, egress: EgressProxy, identity: Identity): Promise<readonly McpToolEntry[]> {
  const entries: McpToolEntry[] = [];
  for (const server of config.extensions.mcp.servers) {
    const catalogue = await loadCatalogue(server, {
      store,
      egress,
      client: { name: identity.name, version: identity.version },
      // The whole fetch of one list, a handful of requests, is given what one request by a tool is given.
      deadlineMs: config.deadlines.egress,
      maxPages: config.extensions.mcp.maxListPages,
    });
    if (!catalogue.ok) throw new Error(describeCatalogueError(catalogue.error));
    const admitted = admitTools(server, catalogue.value.tools, config.extensions.mcp.maxDescriptionBytes);
    if (!admitted.ok) throw new Error(describeCatalogueError(admitted.error));
    entries.push(...admitted.value);
  }
  return entries;
}

export async function openNodeSession(options: NodeSessionOptions): Promise<NodeSession> {
  const parsed = parseConfig(options.configText, nodeToolRegistry().descriptors);
  if (!parsed.ok) throw new Error(describeConfigError(parsed.error));
  const config = parsed.value;
  const session = SessionId.parse(options.session);
  if (!session.ok) throw new Error(`session name: expected ${session.error.expected}`);

  mkdirSync(join(options.directory, 'workspace'), { recursive: true });
  const store = openSqliteStore(join(options.directory, 'session.sqlite'));

  const identity = readIdentity(options.host);

  // The requests that fetched the MCP tool lists were made before any agent existed, so they are
  // in no agent's log: they are stored with the lists and counted here (E9).
  const listed = config.extensions.mcp.servers.map((server) => {
    const records = storedRecords(server, store);
    if (!records.ok) throw new Error(describeCatalogueError(records.error));
    return { role: server.listAs, records: records.value };
  });
  const egress = createEgressProxy({
    parameters: config.egress,
    secrets: environmentSecrets(config.secrets.names, options.environment),
    transport: fetchTransport(options.fetch),
    // A reopened session continues against the budgets it had already used (E9).
    initialUsage: withCatalogueUsage(recordedUsage(store, config), listed),
  });
  const tools = sessionRegistry(mcpTools(await remoteTools(config, store, egress, identity), { name: identity.name, version: identity.version }), selfImprovementToolNames(config.selfImprovement.mode));

  const sources = readSources();
  const manifest = buildManifest({
    identity,
    packages: packages(),
    executors: [
      { name: 'quickjs', version: quickJsVersion, sha256: quickJsWasmSha256 },
      { name: 'pyodide', version: PYODIDE_PINS.version, sha256: PYODIDE_PINS.wasm },
    ],
    tools: tools.descriptors,
    pythonPackages: [],
    configShape: configCodec.shape,
    documents: ['DESIGN.md'],
    sources,
  });
  const manifestJson = selfManifestCodec.encode(manifest);

  const callable = tools.descriptors.filter((descriptor) => !EXEC_TOOLS.includes(descriptor.name));
  const prelude = generatePrelude(callable);
  const require = createRequire(join(repoRoot, 'packages/python/package.json'));
  const pyodide = dirname(require.resolve('pyodide/package.json'));
  const quickjsPath = join(repoRoot, 'packages/wasm-tools/dist/quickjs.wasm');
  // The TypeScript indexer parses with the compiler this repository is itself checked with (22.7).
  const typescriptSource = createRequire(join(repoRoot, 'package.json')).resolve('typescript/lib/typescript.js');

  const opened = await NodeWorkspace.open({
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
    prelude: () => prelude,
    hardKillGraceMs: config.processKillGraceMs,
    diagnostics: options.diagnostics,
  });
  if (opened.database === 'Created') {
    await populate(opened.workspace, opened.root, config, manifestJson, sources, generateStubs(callable));
  }

  const hooks = createHookRunner({
    quickjs: await compileQuickJs(readFileSync(quickjsPath)),
    hooks: config.hooks.map((hook) => ({ name: hook.name, source: hook.source })),
    memoryBytes: 16 * 1024 * 1024,
    stackBytes: 256 * 1024,
    now: () => Date.now(),
  });

  // D31: the fact graph lives on the agent side, in its own database, never in the sandbox.
  const positive = (value: number, what: string): PositiveInt => {
    if (PositiveInt.is(value)) return value;
    throw new Error(`${what} must be a whole number of at least 1`);
  };
  const factStore = openNodeSqlStore(join(options.directory, 'facts.sqlite'));
  if (!factStore.ok) throw new Error(`the project memory could not be opened: ${factStore.error.kind}`);
  const facts = ProjectMemory.open(factStore.value, {
    limits: {
      maxPatterns: positive(config.facts.maxPatterns, 'facts.maxPatterns'),
      maxDepth: positive(config.facts.maxDepth, 'facts.maxDepth'),
      maxResults: positive(config.facts.maxResults, 'facts.maxResults'),
    },
    scanChunk: positive(256, 'scan chunk'),
    // F8: what the session records about itself is read through the same tools, and never written through them.
    systemGraphs: systemGraphs({
      store,
      directory: DIRECTORY,
      manifest,
      openedAt: nodeTimers.now(),
      workflowDeadlines: { workspaceOp: config.deadlines.workspaceOp, delivery: config.deadlines.delivery },
    }),
  });
  if (!facts.ok) throw new Error(`the project memory could not be opened: ${facts.error.kind}`);

  // The same lock file the realm loads; the realm checks it against its pinned hash (7.2).
  const lock = parsePyodideLock(readFileSync(join(pyodide, 'pyodide-lock.json'), 'utf8'));
  if (!lock.ok) throw new Error(`the interpreter's lock file does not parse at ${lock.error.path}`);
  const sitePackages = WorkspacePath.parse(SITE_PACKAGES);
  if (!sitePackages.ok) throw new Error('the site-packages directory is not a workspace path');
  const packagesPort = createWheelInstaller({ lock: lock.value, baseUrl: config.pythonWheels.baseUrl, workspace: opened.workspace, sitePackages: sitePackages.value });

  const running = new Session({
    config,
    identity,
    session: session.value,
    store,
    timers: nodeTimers,
    telemetry: options.telemetry,
    workspace: opened.workspace,
    hooks,
    egress,
    providers: options.providers,
    tools,
    packages: packagesPort,
    facts: facts.value,
    manifest: summariseManifest(manifest),
    sources: manifest.source.files,
    evaluation: options.evaluation,
    initialLayer: opened.root,
    notify: options.notify,
  });
  running.start();
  return { session: running, workspace: opened.workspace, config, manifestJson };
}

