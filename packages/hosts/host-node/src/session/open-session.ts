// Opening a session on Node or Deno: the store, the confined workspace realm
// and the egress proxy as these runtimes have them, and what the build is made
// of, read from the repository. `assembleSession` wires them to one `Session`,
// as it does on every host. Opening is also how a stopped or crashed session
// comes back (K2).
//
// A session's programs run in a sandbox of its own, a realm it starts and
// ends, or in a named sandbox that other sessions may share (section 28).

import { lstatSync, mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { none, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import type { client } from '@fwa/codec';
import { createCredentialMint, createEgressProxy, fetchTransport, signalRedactor } from '@fwa/egress';
import type { Transport } from '@fwa/egress';
import { checkSignIns, nodeSecretStore } from '../sign-in/sign-in-store.ts';
import { openNodeSqlStore } from '@fwa/facts/node';
import { MAIN_AGENT, RealmClient } from '@fwa/runtime';
import type { Config, EvaluationPort, Observer, OpenedRealm, Session, SessionNotice, SessionToolHost } from '@fwa/runtime';
import type { ModelProvider, Store, Telemetry } from '@fwa/ports';
import type { ToolRegistry } from '@fwa/tools';
import { RUN_TIME_PROFILE, assembleSession, hostToolRegistry } from './assemble-session.ts';
import { processHookThread } from './hook-thread.ts';
import { parseNodeSessionConfig } from './node-config.ts';
import { NodeWorkspace } from '../realm/node-workspace.ts';
import { realmOptionsFor } from '../realm/realm-files.ts';
import { nodeTimers } from './ports.ts';
import type { RuntimeHost } from '../hosts/runtime-host.ts';
import { capacityFor } from '../sandbox/fleet/capacity.ts';
import type { Joined, NamedSandbox } from '../sandbox/sandbox-client.ts';
import { readSelfSources, repoRoot } from './self-sources.ts';
import { holdSessionDirectory } from './session-lock.ts';
import { makePrivateDirectory } from './private-directory.ts';
import { buildVersion, openProcessSignals, sampleMemory, sessionAttributes } from '../observability/process-signals.ts';
import type { ProcessSignals } from '../observability/process-signals.ts';
import { checkSwitch, saveSnapshot, snapshots } from '../sandbox/environment/snapshots.ts';
import type { SandboxSnapshot, EnvironmentSelection } from '../sandbox/environment/snapshots.ts';
export type { SandboxSnapshot, EnvironmentSelection } from '../sandbox/environment/snapshots.ts';
import { openSqliteStore } from './sqlite-store.ts';

/** The Node host's manifest (P7): every tool this build can run by itself. */
export function nodeToolRegistry(): ToolRegistry<SessionToolHost> {
  return hostToolRegistry();
}

export interface NodeSessionOptions {
  /** The runtime this process runs on, as the entry point that was started knows it (P3). */
  readonly host: RuntimeHost;
  /** Where the session lives: its event store and, with a sandbox of its own, its workspace database. Created if absent. */
  readonly directory: string;
  readonly session: string;
  /** The configuration, as JSON text. Parsed once, here (19.2). */
  readonly configText: string;
  /** Trusted host settings only. Neither callback is loaded from a workspace. */
  readonly configureEgress?: import('../session/node-config.ts').ConfigureEgress;
  readonly resolveSecret?: import('../sign-in/sign-in-store.ts').ResolveSecret;
  /** Shell runtime chosen by the operator. Other tools keep their regular executors. */
  readonly executionEnvironment?: EnvironmentSelection;
  /** Where secret values are read from, by the egress proxy alone (24.4). */
  readonly environment: { readonly [name: string]: string | undefined };
  /** The network transport under the egress proxy. Nothing else in the agent opens a connection (E1). */
  readonly fetch: typeof fetch;
  /** An explicit loopback transport for keyless model calls on the Node CLI. */
  readonly localModels?: Transport;
  readonly providers: readonly ModelProvider[];
  /**
   * Where the session's signals also go, besides its signal files (design
   * 31): standard error for the command line, or nowhere (`silentTelemetry`).
   * They reach it filtered by the configuration and redacted (OB5).
   */
  readonly telemetry: Telemetry;
  readonly notify: (notice: SessionNotice) => void;
  /**
   * Where a proposal's evaluation evidence comes from (17.3, X13). A session
   * whose `selfImprovement.mode` is `propose` does not open without one.
   */
  readonly evaluation: Option<EvaluationPort>;
}

export interface NodeSession {
  readonly sandboxSnapshot: SandboxSnapshot;
  readonly session: Session;
  readonly workspace: NodeWorkspace;
  readonly config: Config;
  readonly sandbox: client.SandboxPlacement;
  /** The session's signals: its telemetry, the directory they are written to, and observers for its parts. */
  readonly signals: ProcessSignals;
}

/**
 * The key under which a session's store records the named sandbox it was
 * made in: its id, a space, and its name. A session made with a sandbox of
 * its own has none.
 */
const SANDBOX_KEY = 'sandbox';

type Placement = { readonly kind: 'Own' } | { readonly kind: 'Named'; readonly sandbox: NamedSandbox };

/** Opens a session whose programs run in a sandbox of its own, made and ended with it. */
export function openNodeSession(options: NodeSessionOptions): Promise<NodeSession> {
  return openPlaced(options, { kind: 'Own' });
}

/**
 * Opens a session whose programs run in a named sandbox, whose working tree
 * the other sessions allocated to it share (section 28). The sandbox's
 * process must be running.
 */
export function openNodeSessionInSandbox(options: NodeSessionOptions, sandbox: NamedSandbox): Promise<NodeSession> {
  return openPlaced(options, { kind: 'Named', sandbox });
}

export interface NamedWorkspace {
  readonly name: string;
  readonly workspaces: string;
}

/** Start the workspace on demand. Session history stays in options.directory. */
export function openNodeSessionInWorkspace(options: NodeSessionOptions, workspace: NamedWorkspace): Promise<NodeSession> {
  return openNodeSessionInSandbox(options, { name: workspace.name, sandboxes: workspace.workspaces, autoStart: true });
}

/** Whether a session belongs in the sandbox that answered: it was made there, or is new and is made there now. */
function bindTo(store: Store, sandbox: NamedSandbox, joined: Joined): Option<string> {
  const recorded = store.getValue(SANDBOX_KEY);
  if (recorded.kind === 'Some') {
    const [id, name] = recorded.value.split(' ');
    if (id === joined.sandbox) return none;
    return some(
      name === joined.name
        ? `sandbox "${name}" in ${sandbox.sandboxes} was made again since this session was made in it, and the layers of its work are not in the new one`
        : `this session was made in sandbox "${name ?? ''}"; open it with --sandbox ${name ?? ''}`,
    );
  }
  if (store.getActor(MAIN_AGENT).kind === 'Some') return some('this session was made with a sandbox of its own; open it without --sandbox');
  store.setValue(SANDBOX_KEY, `${joined.sandbox} ${joined.name}`);
  return none;
}

async function openPlaced(options: NodeSessionOptions, placement: Placement): Promise<NodeSession> {
  const config = parseNodeSessionConfig(options.configText, options.configureEgress);
  // A browser's configuration names two origins and where its keys are; neither means anything here.
  if (config.browser.kind !== 'NoBrowser') throw new Error('this configuration is for the browser host (browser.kind is "Browser"); on this host it must be "NoBrowser"');

  const capacity = capacityFor(options.environment);
  const address = options.environment['FWA_SANDBOX_URL'];
  const idleMs = Number(options.environment['FWA_SANDBOX_IDLE_MS'] ?? 60_000);
  if (!Number.isSafeInteger(idleMs) || idleMs < 100 || idleMs > 86_400_000) throw new Error('FWA_SANDBOX_IDLE_MS must be 100 to 86400000');
  if (address !== undefined && (placement.kind !== 'Own' || options.host.name !== 'node')) {
    throw new Error('remote sandboxes require a private Node session');
  }
  if (address && config.secrets.names.some(source => source.variable === 'FWA_SANDBOX_TOKEN')) {
    throw new Error('FWA_SANDBOX_TOKEN is reserved for worker authentication');
  }
  const fleet = address === undefined ? undefined : await import('../sandbox/fleet/client.ts');
  const remote = address === undefined ? undefined : fleet?.transport(address, options.environment['FWA_SANDBOX_TOKEN']);
  const selected = options.executionEnvironment ?? { kind: 'Wasm' };
  if (selected.kind === 'Docker' && (options.host.name !== 'node' || remote)) {
    throw new Error('Docker environments need a local Node host without FWA_SANDBOX_URL');
  }
  const docker = selected.kind === 'Docker' ? await import('../sandbox/environment/docker.ts') : undefined;
  const database = join(options.directory, 'workspace', 'workspace.sqlite');
  makePrivateDirectory(options.directory);
  holdSessionDirectory(options.directory);
  const store = openSqliteStore(join(options.directory, 'session.sqlite'));
  const rootKey = 'private-workspace-root';
  const pinned = store.getValue(rootKey);
  const root = pinned.kind === 'Some' ? pinned.value : undefined;
  const established = root !== undefined || store.getActor(MAIN_AGENT).kind === 'Some';
  if (placement.kind === 'Own') {
    const recorded = store.getValue(SANDBOX_KEY);
    if (recorded.kind === 'Some') throw new Error(`this session was made in sandbox "${recorded.value.split(' ')[1] ?? ''}"; open it with --sandbox and --sandboxes`);
    makePrivateDirectory(join(options.directory, 'workspace'));
    const placementKey = 'private-workspace';
    const saved = store.getValue(placementKey);
    const mode = remote ? 'remote-v1' : 'local';
    const workspace = lstatSync(database, { throwIfNoEntry: false });
    if (workspace && !workspace.isFile()) throw new Error('invalid session workspace database');
    if (established && !workspace?.size) throw new Error('the session workspace database is missing or empty');
    // Pre-fleet sessions used the local SQLite schema. Never quietly send
    // an existing local workspace off-host or start over with an empty one.
    if (saved.kind === 'Some' ? saved.value !== mode : remote && (workspace || established)) {
      throw new Error('private sandbox placement changed, restore the original FWA_SANDBOX_URL setting');
    }
    if (saved.kind === 'None') store.setValue(placementKey, mode);
  } else if (store.getValue(SANDBOX_KEY).kind === 'None' && established) {
    // Said before the sandbox is asked anything, so a session that does not belong there is not made one of its members.
    throw new Error('this session was made with a sandbox of its own; open it without --sandbox');
  }
  const savedEnvironment = snapshots(store);
  if (!options.executionEnvironment && savedEnvironment.current === 'Docker') {
    throw new Error('choose --environment docker to resume or --environment wasm to switch');
  }
  const requested = selected.kind === 'Docker' ? selected.image ?? savedEnvironment.image : undefined;
  if (docker && !requested) throw new Error('choose an image first with --environment docker:IMAGE');
  const image = docker && requested ? await docker.inspectImage(requested) : undefined;
  const snapshot: SandboxSnapshot = image ? { kind: 'Docker', image } : { kind: 'Wasm' };
  checkSwitch(store, snapshot);
  const executor = docker && image ? { shell: docker.dockerShell(image, config.workingDirectory, store, options.directory) } : {};
  // D31: the fact graph lives on the agent side, in its own database, never in the sandbox.
  const factStore = openNodeSqlStore(join(options.directory, 'facts.sqlite'));
  if (!factStore.ok) throw new Error(`the project memory could not be opened: ${factStore.error.kind}`);

  // The same secrets the proxy holds: their values are redacted from every signal before it is written (OB5).
  const secretStore = nodeSecretStore(config.secrets, options.environment, options.resolveSecret);
  // A sign-in is outside the session's directory, so that nothing of the session holds it.
  checkSignIns(config.egress.credentials, config.secrets.signIns, [options.directory]);
  const secrets = secretStore.secrets;
  const signals = openProcessSignals({
    settings: config.observability,
    base: options.directory,
    role: 'session',
    redact: await signalRedactor(secretStore.ids, secrets),
    also: options.telemetry,
    version: buildVersion(options.host),
    attributes: sessionAttributes(options.session),
    now: nodeTimers.now,
  });
  sampleMemory(signals.observer('host'));

  const pyodide = dirname(createRequire(join(repoRoot, 'packages/sandbox/python/package.json')).resolve('pyodide/package.json'));
  // Loaded only for a session in a named sandbox, so that one with a sandbox of its own starts without it (3.8).
  const named = placement.kind === 'Named' ? some(await import('../sandbox/sandbox-client.ts')) : none;
  const notices = named.kind === 'Some' ? some(new named.value.SandboxNotices()) : none;
  const tokens = named.kind === 'Some' ? some(new named.value.SandboxTokens(nodeTimers.now)) : none;

  const openWorkspace = async (prelude: () => string, log: Observer): Promise<OpenedRealm> => {
    if (placement.kind === 'Own') {
      // Bind both local files and remote replicas to this session before
      // installing mounts. The session store survives a swapped workspace.
      const pin = async (opened: OpenedRealm) => {
        try {
          if (root === undefined) store.setValue(rootKey, opened.workspace.identity);
          return opened;
        } catch (error) {
          await opened.workspace.terminate();
          throw error;
        }
      };
      if (remote && fleet) {
        return import('../sandbox/sandbox-client.ts').then(({ sandboxSettingsOf }) => RealmClient.open({
          start: capacity.wrap(fleet.remoteStarter(remote, database, sandboxSettingsOf(config), established, root)),
          prelude, hardKillGraceMs: config.processKillGraceMs, idleMs, log,
        })).then(pin);
      }
      return NodeWorkspace.open({
        ...executor,
        idleMs, capacity,
        host: options.host,
        realm: realmOptionsFor(database, {
          pageCacheBytes: config.filesystem.pageCacheBytes,
          maxFileBytes: config.filesystem.maxFileBytes,
          maxLayerDepth: config.filesystem.maxLayerDepth,
          chunking: config.filesystem.chunking,
          workingDirectory: config.workingDirectory,
        }),
        ...(established ? { recovery: root === undefined ? { kind: 'Reopen' } : { kind: 'Match', root } } : {}),
        prelude,
        hardKillGraceMs: config.processKillGraceMs,
        log,
      }).then(pin);
    }
    const sandbox = placement.sandbox;
    if (sandbox.autoStart && options.host.name === 'node') {
      const { ensureWorkspace } = await import('../sandbox/sandbox-launch.ts');
      await ensureWorkspace(options.host, sandbox);
    }
    if (named.kind === 'None' || notices.kind === 'None' || tokens.kind === 'None') throw new Error('the sandbox client was not loaded');
    return RealmClient.open({
      ...executor,
      start: named.value.sandboxRealmStarter({
        sandbox,
        directory: resolve(options.directory),
        session: options.session,
        settings: named.value.sandboxSettingsOf(config),
        bind: (joined) => bindTo(store, sandbox, joined),
        notices: notices.value,
        tokens: tokens.value,
      }),
      prelude,
      hardKillGraceMs: config.processKillGraceMs,
      log,
    });
  };

  const transport = fetchTransport(options.fetch);
  const mint = createCredentialMint({ transport, now: nodeTimers.now, keep: secretStore.keep });
  const assembled = await assembleSession({
    beforeStart: () => saveSnapshot(store, snapshot),
    session: options.session,
    config,
    self: readSelfSources(options.host.name, options.host.commit),
    store,
    facts: factStore.value,
    egress: (recovered) => {
      const proxy = createEgressProxy({
        parameters: config.egress, secrets, transport, mint, initialUsage: recovered.usage, handedOut: recovered.handedOut,
        ...(options.localModels ? { localModels: options.localModels } : {}),
      });
      // In a named sandbox the other sessions' tokens are looked for too, and this one's are passed to them (E4.2).
      return tokens.kind === 'Some' ? tokens.value.through(proxy, recovered.handedOut) : proxy;
    },
    profile: image ? { ...RUN_TIME_PROFILE, dockerImage: image } : RUN_TIME_PROFILE,
    programHooks: some((hooks) => processHookThread().runner(hooks, config.processKillGraceMs)),
    pyodideLock: () => readFile(join(pyodide, 'pyodide-lock.json'), 'utf8'),
    openWorkspace,
    timers: nodeTimers,
    providers: options.providers,
    telemetry: signals.telemetry,
    notify: options.notify,
    evaluation: options.evaluation,
  });
  // What the sandbox had for this session waited for its main agent; from now on each goes to its log as it comes.
  if (notices.kind === 'Some') notices.value.attach((text) => assembled.session.noteSandbox(text));
  return { ...assembled, sandboxSnapshot: snapshot, sandbox: placement.kind === 'Own' ? { kind: 'Own' } : { kind: 'Named', name: placement.sandbox.name }, signals };
}
