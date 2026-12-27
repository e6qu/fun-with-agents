// Putting a session together from its parts, the same way on every host: the
// tools, the self-manifest, the workspace's first contents, the hook runner,
// the project memory and the wheel installer, wired to one `Session`. A host
// opens what differs (the store, the realm, the egress proxy) and reads what
// the build is made of, from files on Node and Deno, from the app origin in
// the browser. Nothing here touches a file, a process or the network.

import { OFFLOAD_DIRECTORY, SessionId, WorkspacePath, isLocalSource, none, some } from '@fwa/core';
import type { Identity, LayerId, Option } from '@fwa/core';
import { generatePrelude, generateStubs } from '@fwa/codemode';
import type { EgressProxy, RecoveredEgress } from '@fwa/egress';
import { admitTools, createHookRunner, describeCatalogueError, loadCatalogue, mcpTools, pluginTools, skillTools, storedRecords, unknownHook, withCatalogueUsage } from '@fwa/ext';
import type { HookSource, McpToolEntry } from '@fwa/ext';
import { PositiveInt, ProjectMemory } from '@fwa/facts';
import type { SqlStore } from '@fwa/facts';
import { PYODIDE_PINS, parsePyodideLock } from '@fwa/python/install';
import type { PyodideLock } from '@fwa/python/install';
import { DIRECTORY, Session, TraceBook, configCodec, correlation, observer, createWheelInstaller, describeConfigError, improveTools, parseConfig, recordedEgress, systemGraphs, decisionsFor } from '@fwa/runtime';
import type { CompiledPackages, Config, EvaluationPort, Observer, OpenedRealm, RealmClient, SessionNotice, SessionToolHost } from '@fwa/runtime';
import type { Hooks, ModelProvider, Store, Telemetry, Timers } from '@fwa/ports';
import type { WasmModule } from '@fwa/wasm-tools';
import { SELF_IMPROVEMENT_TOOL_NAMES, buildManifest, selfImprovementToolNames, selfManifestCodec, summariseManifest } from '@fwa/self';
import type { DocumentFile, SelfManifest, SourceFile } from '@fwa/self';
import { agentTools, createRegistry, delegationTools, diffTool, execTools, factsIndexTool, factsTools, fileTools, gitTools, installTools, memoryTools, npmTools, toolSearch, typecheckRefused, typecheckTool } from '@fwa/tools';
import type { BuiltinTool, ToolRegistry } from '@fwa/tools';
import { quickJsVersion, quickJsWasmSha256, wasiToolPins } from '@fwa/wasm-tools';
import { expectedMounts, settleBuildMounts } from './self-mount.ts';
import type { ExpectedMounts } from './self-mount.ts';

/** This build's own tools, apart from the search over the whole manifest. */
function ownTools(): readonly BuiltinTool<SessionToolHost>[] {
  return [...fileTools, ...execTools, ...delegationTools, ...agentTools, ...factsTools, factsIndexTool, typecheckTool, diffTool, ...installTools, ...gitTools, ...npmTools, ...memoryTools, ...skillTools, ...pluginTools, ...improveTools];
}

/** What a host can run of this build, beyond what every host runs (P7). */
export interface HostProfile {
  readonly dockerImage?: string;
  /** Whether the host runs WASI tools (D5). Without them, `run_command` is not one of its tools. */
  readonly wasiTools: 'Run' | 'NotOnThisHost';
  readonly compiledPython: CompiledPackages;
  /**
   * Whether the host's realm can check types (30.3). Where it cannot, `typecheck`
   * stays one of its tools, so a model that knows it is told why, in the tool's
   * description and in the answer to every call.
   */
  readonly typecheck: { readonly kind: 'Run' } | { readonly kind: 'NotOnThisHost'; readonly reason: string };
}

/** Node, Deno and the browser: WASI tools, type checks, and compiled Python packages installed at run time. */
export const RUN_TIME_PROFILE: HostProfile = { wasiTools: 'Run', compiledPython: { kind: 'AtRunTime' }, typecheck: { kind: 'Run' } };

/** The tools of this build a host with this profile cannot run. */
function withheld(profile: HostProfile): readonly string[] {
  return profile.wasiTools === 'Run' ? [] : ['run_command'];
}

/**
 * The host's manifest (P7): every tool this build can run by itself. The
 * tools of MCP servers are added per session, from its configuration (A5).
 */
export function hostToolRegistry(profile: HostProfile = RUN_TIME_PROFILE): ToolRegistry<SessionToolHost> {
  return sessionRegistry([], SELF_IMPROVEMENT_TOOL_NAMES, profile);
}

/**
 * A session's tools: the host's own, its MCP servers', and the search that
 * loads the deferred among them (T4). Of the self-improvement tools it has
 * those its mode provides and no others (X10): in `off`, none exists for any
 * role, in the registry, the manifest, the stubs or the search.
 */
function sessionRegistry(remote: readonly BuiltinTool<SessionToolHost>[], selfImprovement: readonly string[], profile: HostProfile, compact = false): ToolRegistry<SessionToolHost> {
  const typecheck = profile.typecheck;
  const own = ownTools()
    .filter((tool) => !SELF_IMPROVEMENT_TOOL_NAMES.includes(tool.descriptor.name) || selfImprovement.includes(tool.descriptor.name))
    .filter((tool) => !withheld(profile).includes(tool.descriptor.name))
    .map((tool) => (tool.descriptor.name === typecheckTool.descriptor.name && typecheck.kind === 'NotOnThisHost' ? typecheckRefused(typecheck.reason) : tool));
  // Local models may have an 8K window. Keep the grants unchanged and let
  // tool_search load the larger definitions only when they are needed.
  const upfront = ['read_file', 'write_file', 'edit_file', 'list_dir', 'glob', 'grep', 'shell'];
  const builtins = compact ? own.map((tool): BuiltinTool<SessionToolHost> =>
    upfront.includes(tool.descriptor.name) ? tool : { ...tool, descriptor: { ...tool.descriptor, loading: 'Deferred' } }) : own;
  const tools: BuiltinTool<SessionToolHost>[] = [...builtins, ...remote];
  if (profile.dockerImage) {
    const index = tools.findIndex(tool => tool.descriptor.name === 'shell');
    const shell = tools[index];
    if (shell) tools[index] = { ...shell, descriptor: { ...shell.descriptor,
      description: `Run native /bin/sh commands and installed tools in a fresh offline Docker container (${profile.dockerImage}). For HTTPS use fwa-fetch with a single JSON argument shaped like web_fetch (url, optional method, headers and body) or JSON on stdin. The proxy supplies configured credentials. Never include secret values. Files under /workspace persist across runs. Only regular files and directories can be saved. If the tree changes concurrently, review and retry. JavaScript and Python tools outside shell still run in the built-in sandbox.`,
    } };
  }
  return createRegistry<SessionToolHost>([...tools, toolSearch(tools.map((tool) => tool.descriptor), compact)]);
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
  'run_command',
  'run_tests',
  'install',
  'git_fetch',
  'git_push',
  'npm_install',
  'spawn',
  'spawn_workflow',
  'plan',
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
export const SITE_PACKAGES = '/.agent/site-packages';

/** The stack given to QuickJS, for programs in a realm and for program hooks, on every host. */
export const QUICKJS_STACK_BYTES = 256 * 1024;

/** The memory a program hook's QuickJS instance may use, on every host. */
export const HOOK_MEMORY_BYTES = 16 * 1024 * 1024;

/**
 * Program hooks run on the thread that asks for them (H3): while one runs,
 * nothing else on that thread does, up to the hook's deadline. For a host
 * with no thread to give them (Cloudflare); the Node host runs them on a
 * thread of their own (hook-thread.ts), and the browser host on a Worker of
 * their own, through the same queue (hook-queue.ts).
 */
export function hooksOnThisThread(quickjs: WasmModule): (hooks: readonly HookSource[]) => Hooks {
  return (hooks) => createHookRunner({ quickjs, hooks, memoryBytes: HOOK_MEMORY_BYTES, stackBytes: QUICKJS_STACK_BYTES, now: () => Date.now() });
}

/** What the build is made of, for the self-manifest and the `/self` mount (section 16). */
export interface SelfSources {
  readonly identity: Identity;
  readonly packages: readonly { readonly name: string; readonly version: string }[];
  readonly sources: readonly SourceFile[];
  /** The text of `docs/DESIGN.md`. */
  readonly design: string;
}

export interface AssembleOptions {
  /** Commit the selected environment after mounts succeed and before replay. */
  readonly beforeStart?: () => void;
  readonly session: string;
  /** The configuration, already parsed with `parseSessionConfig` (19.2). */
  readonly config: Config;
  readonly self: SelfSources;
  readonly store: Store;
  /** The project memory's own database (D31): on the agent side, never in the sandbox. */
  readonly facts: SqlStore;
  /**
   * Makes the egress proxy, given what the session had already done through
   * it (its budgets used, E9, and the tokens handed out, E4.2), and the trace
   * book that says which span each request is made in, for a proxy that
   * carries the trace on (OB2).
   */
  readonly egress: (recovered: RecoveredEgress, traces: TraceBook) => EgressProxy;
  readonly profile: HostProfile;
  /**
   * How this host runs the configuration's program hooks (H3): where it has
   * threads, on one of their own, so that a hook that runs to its deadline
   * holds nothing else. None where the agent cannot run WebAssembly (a
   * component under wasmtime): a configuration with a program hook does not
   * open there.
   */
  readonly programHooks: Option<(hooks: readonly HookSource[]) => Hooks>;
  /**
   * Reads the interpreter's lock file, the same one the realm loads. It is
   * read when the session opens, so that one that does not parse stops the
   * open, and again for each installation: the parsed list is not held by a
   * session that installs nothing (3.8).
   */
  readonly pyodideLock: () => Promise<string>;
  /**
   * Starts the confined workspace realm. `prelude` returns the script that
   * defines a program's `tools` object; `log` is where the realm's client
   * logs what goes wrong with no request to fail.
   */
  readonly openWorkspace: (prelude: () => string, log: Observer) => Promise<OpenedRealm>;
  readonly timers: Timers;
  readonly providers: readonly ModelProvider[];
  /** Where the session's signals go: the host's, already behind the configuration and the egress redaction (OB5). */
  readonly telemetry: Telemetry;
  readonly notify: (notice: SessionNotice) => void;
  /**
   * Where a proposal's evaluation evidence comes from (17.3, X13). A session
   * whose `selfImprovement.mode` is `propose` does not open without one.
   */
  readonly evaluation: Option<EvaluationPort>;
}

/**
 * A session, once its mounts are written. The manifest's text (megabytes: it
 * holds the schemas) is in `/self/manifest.json` and is not kept here, so that
 * a running session does not carry it (3.8); what needs it reads that file.
 */
export interface AssembledSession {
  readonly session: Session;
  readonly workspace: RealmClient;
  readonly config: Config;
}

/** Parses the configuration against this build's tools. A configuration that does not parse stops the start (19.2). */
export function parseSessionConfig(configText: string, profile: HostProfile = RUN_TIME_PROFILE): Config {
  const parsed = parseConfig(configText, hostToolRegistry(profile).descriptors);
  if (!parsed.ok) throw new Error(describeConfigError(parsed.error));
  return parsed.value;
}

function parentOf(path: string): string {
  const cut = path.lastIndexOf('/');
  return cut <= 0 ? '/' : path.slice(0, cut);
}

function workspacePath(text: string): WorkspacePath {
  const parsed = WorkspacePath.parse(text);
  if (parsed.ok) return parsed.value;
  throw new Error(`not a workspace path: ${text}`);
}

/**
 * The directories a new workspace needs beside its read-only mounts: the
 * working tree's, and those the core itself writes into or reads from, where a
 * missing one would fail the first note or plan.
 */
async function makeDirectories(workspace: RealmClient, layer: LayerId, config: Config): Promise<void> {
  const made = new Set<string>(['/']);
  const ensure = async (directory: string): Promise<void> => {
    if (made.has(directory)) return;
    await ensure(parentOf(directory));
    const reply = await workspace.fs({ kind: 'MakeDirectory', layer, path: workspacePath(directory) });
    if (reply.kind === 'FsFailed' && reply.error.kind !== 'AlreadyExists') throw new Error(`could not create ${directory}: ${reply.error.kind}`);
    made.add(directory);
  };
  for (const directory of [config.workingDirectory, OFFLOAD_DIRECTORY, SITE_PACKAGES]) await ensure(directory);
  if (config.memory.kind === 'Directory') await ensure(config.memory.path);
  if (config.compaction.mode === 'Handoff') await ensure(config.compaction.planDirectory);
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
      maxDescriptionBytes: config.extensions.mcp.maxDescriptionBytes,
    });
    if (!catalogue.ok) throw new Error(describeCatalogueError(catalogue.error));
    const admitted = admitTools(server, catalogue.value.tools, config.extensions.mcp.maxDescriptionBytes);
    if (!admitted.ok) throw new Error(describeCatalogueError(admitted.error));
    entries.push(...admitted.value);
  }
  return entries;
}

interface AgentSide {
  readonly egress: EgressProxy;
  readonly tools: ToolRegistry<SessionToolHost>;
  readonly callable: ToolRegistry<SessionToolHost>['descriptors'];
  readonly manifest: SelfManifest;
  readonly mounts: ExpectedMounts;
  readonly hooks: Hooks;
  readonly facts: ProjectMemory;
  readonly readLock: () => Promise<PyodideLock>;
}

/** What of a session needs no realm, made while the realm starts. */
async function agentSide(options: AssembleOptions, identity: Identity, programHooks: readonly HookSource[], traces: TraceBook): Promise<AgentSide> {
  const { config, store, timers } = options;
  // The requests that fetched the MCP tool lists were made before any agent existed, so they are
  // in no agent's log: they are stored with the lists and counted here (E9).
  const listed = config.extensions.mcp.servers.map((server) => {
    const records = storedRecords(server, store);
    if (!records.ok) throw new Error(describeCatalogueError(records.error));
    return { role: server.listAs, records: records.value };
  });
  // A reopened session continues against the budgets it had already used (E9), and with the tokens it handed out known (E4.2).
  const recorded = recordedEgress(store, config);
  const egress = options.egress({ usage: withCatalogueUsage(recorded.usage, listed), handedOut: recorded.handedOut }, traces);
  const compact = config.roles.every((role) => isLocalSource(role.model.provider) && role.tools.some((name) => name === 'tool_search'));
  const tools = sessionRegistry(
    mcpTools(await remoteTools(config, store, egress, identity), { name: identity.name, version: identity.version }),
    selfImprovementToolNames(config.selfImprovement.mode), options.profile, compact,
  );

  const documents: DocumentFile[] = [{ name: 'DESIGN.md', text: options.self.design }];
  const manifest = buildManifest({
    identity,
    packages: [...options.self.packages],
    executors: [
      { name: 'quickjs', version: quickJsVersion, sha256: quickJsWasmSha256 },
      { name: 'pyodide', version: PYODIDE_PINS.version, sha256: PYODIDE_PINS.wasm },
      // The WASI tools (D5): each binary is part of what this build runs, so each is in its identity.
      ...(options.profile.wasiTools === 'Run' ? wasiToolPins.map((tool) => ({ name: tool.name, version: tool.version, sha256: tool.sha256 })) : []),
    ],
    // The mounted build is shared. Shell selection and image identity
    // belong to this conversation's tool description, not its peers.
    // Keep options out of the callback scope shared with readLock.
    // Capturing it there retains the full source tree for the session.
    tools: !options.profile.dockerImage ? tools.descriptors : tools.descriptors.map(descriptor => {
      if (descriptor.name !== 'shell') return descriptor;
      const original = execTools.find(tool => tool.descriptor.name === 'shell');
      return original ? { ...descriptor, description: original.descriptor.description } : descriptor;
    }),
    // The compiled packages a deployment was built with are part of it (7.2); elsewhere they are installed at run time.
    pythonPackages: options.profile.compiledPython.kind === 'Bundled' ? options.profile.compiledPython.wheels.map((wheel) => `${wheel.name} ${wheel.version}`) : [],
    configShape: configCodec.shape,
    documents,
    sources: [...options.self.sources],
  });
  const callable = tools.descriptors.filter((descriptor) => !EXEC_TOOLS.includes(descriptor.name));
  const mounts = expectedMounts(store, config.filesystem.chunking, {
    manifest,
    manifestJson: selfManifestCodec.encode(manifest),
    documents,
    sources: options.self.sources,
    stubs: generateStubs(callable),
  });

  const hooks: Hooks =
    options.programHooks.kind === 'Some'
      ? options.programHooks.value(programHooks)
      : // There are no program hooks (the caller checked), so nothing names one.
        { run: async (hook) => unknownHook(hook) };

  const positive = (value: number, what: string): PositiveInt => {
    if (PositiveInt.is(value)) return value;
    throw new Error(`${what} must be a whole number of at least 1`);
  };
  const facts = ProjectMemory.open(options.facts, {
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
      openedAt: timers.now(),
      workflowDeadlines: { workspaceOp: config.deadlines.workspaceOp, delivery: config.deadlines.delivery },
    }),
  });
  if (!facts.ok) throw new Error(`the project memory could not be opened: ${facts.error.kind}`);

  // The same lock file the realm loads; the realm checks it against its pinned hash (7.2). Only the reader is
  // taken from the options: a closure that named them would keep all they hold, the build's sources among them.
  const lockText = options.pyodideLock;
  const readLock = async (): Promise<PyodideLock> => {
    const lock = parsePyodideLock(await lockText());
    if (!lock.ok) throw new Error(`the interpreter's lock file does not parse at ${lock.error.path}`);
    return lock.value;
  };
  // Read now so that a lock file that does not parse stops the open; what it lists is read again when it is needed.
  await readLock();
  return { egress, tools, callable, manifest, mounts, hooks, facts: facts.value, readLock };
}

export async function assembleSession(options: AssembleOptions): Promise<AssembledSession> {
  const { config, store, timers } = options;
  const session = SessionId.parse(options.session);
  if (!session.ok) throw new Error(`session name: expected ${session.error.expected}`);
  // A decision hook has no program: the session asks the decision service for it (27.4).
  const programHooks = config.hooks.flatMap((hook) => (hook.kind === 'Program' ? [{ name: hook.name, source: hook.source }] : []));
  if (options.programHooks.kind === 'None' && programHooks.length > 0) {
    throw new Error(`this host cannot run program hooks (it has no QuickJS beside the agent), and the configuration has ${programHooks.map((hook) => hook.name).join(', ')}`);
  }
  const identity = options.self.identity;
  // What an operator should see and no agent does, such as a session's mounts changing builds.
  const log = observer(options.telemetry, 'session', timers.now).with(correlation({ session: session.value }));
  const traces = new TraceBook();

  // Started first, to load its interpreters while this side is made (3.8). Only a program asks for the prelude,
  // so `preludeText` is defined before it is called. A failure to start is reported where the realm is awaited.
  const realm = options.openWorkspace(() => preludeText(), log.as('realm'));
  void realm.catch(() => undefined);
  let side: AgentSide;
  try {
    side = await agentSide(options, identity, programHooks, traces);
  } catch (cause) {
    // Nothing else will hold the realm.
    void realm.then(
      (started) => started.workspace.terminate(),
      () => undefined,
    );
    throw cause;
  }
  const { egress, tools, callable, manifest, mounts, hooks, facts, readLock } = side;

  // Made for the first program, not when the session opens (3.8): tens of kilobytes a session that runs no program never needs.
  let prelude: Option<string> = none;
  const preludeText = (): string => {
    if (prelude.kind === 'Some') return prelude.value;
    const text = generatePrelude(callable);
    prelude = some(text);
    return text;
  };

  const opened = await realm;
  try {
    // Before any agent runs, on every host: `/self` is the running build's, or the session is not opened (X2).
    await settleBuildMounts(
      { workspace: opened.workspace, root: opened.root, store, now: timers.now, log },
      mounts,
      () => makeDirectories(opened.workspace, opened.root, config),
    );
    const sitePackages = WorkspacePath.parse(SITE_PACKAGES);
    if (!sitePackages.ok) throw new Error('the site-packages directory is not a workspace path');
    const packagesPort = createWheelInstaller({ lock: readLock, compiled: options.profile.compiledPython, baseUrl: config.pythonWheels.baseUrl, index: config.pythonWheels.index, workspace: opened.workspace, sitePackages: sitePackages.value, workspaceMount: config.workingDirectory });

    const running = new Session({
      config,
      identity,
      session: session.value,
      store,
      timers,
      telemetry: options.telemetry,
      traces,
      workspace: opened.workspace,
      hooks,
      // 27.2: each decision service is asked through the same proxy as everything else, as its own role.
      decisions: new Map(config.decisions.kind === 'On' ? config.decisions.services.map((service) => [service.name, decisionsFor(egress, service)] as const) : []),
      egress,
      providers: options.providers,
      tools,
      callableFromCode: callable.map((descriptor) => descriptor.name),
      packages: packagesPort,
      facts,
      manifest: summariseManifest(manifest),
      sources: manifest.source.files,
      evaluation: options.evaluation,
      initialLayer: opened.root,
      notify: options.notify,
    });
    options.beforeStart?.();
    running.start();
    return { session: running, workspace: opened.workspace, config };
  } catch (cause) {
    // Includes mount failures, provider validation in the constructor and recovery.
    await opened.workspace.terminate();
    throw cause;
  }
}
