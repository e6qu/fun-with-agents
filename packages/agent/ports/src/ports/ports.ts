// The ports (5.2): the interfaces a host implements so the imperative shell
// can perform what the core asks. The core never calls a port.

import type {
  ActorId,
  AssistantMessage,
  DecisionFailure,
  DecisionReply,
  DecisionRequest,
  EffectId,
  EgressRecord,
  ExecRequest,
  ExecutionId,
  FileChange,
  FsReply,
  FsRequest,
  ProgramHookAnswer,
  HookEvent,
  HookName,
  HostCallResult,
  ImageRef,
  LayerId,
  Millis,
  ModelFailure,
  ModelRequest,
  Option,
  Payload,
  Priority,
  PackageFileAccess,
  PackageSource,
  ProcessEnd,
  ProviderName,
  Result,
  Sha256,
  Signal,
  SignalQuery,
  ToolInvocation,
  TraceContext,
  WheelTarget,
  WheelUnpackReply,
  WorkspacePath,
} from '@fwa/core';
import type { GitReply, GitRequest } from '@fwa/git';
import type { NpmReply, NpmRequest } from '@fwa/npm/protocol';

export interface StoredEvent {
  readonly seq: number;
  readonly at: number;
  readonly kind: string;
  readonly version: number;
  /** The event as JSON text, exactly as its codec wrote it. */
  readonly body: string;
}

export interface StoredMessage {
  readonly id: number;
  readonly priority: Priority;
  readonly body: string;
}

export interface StoredEffect {
  readonly id: string;
  readonly mode: 'Awaited' | 'Detached';
  readonly deadlineAt: number;
  readonly body: string;
}

export interface ActorRecord {
  readonly id: ActorId;
  readonly kind: 'Agent' | 'Directory' | 'ProjectMemory' | 'Workflow';
  /** What is needed to rebuild the actor's parameters on start, as JSON text. */
  readonly spec: string;
  readonly createdAt: number;
}

export interface SearchHit {
  readonly actor: ActorId;
  readonly seq: number;
  readonly kind: string;
  readonly excerpt: string;
}

/**
 * Durable storage for a session's actors: event logs, mailboxes, outboxes and
 * small key-value state. Synchronous, like the SQLite stores every host
 * provides. There is no in-memory implementation.
 */
export interface Store {
  /** Runs `work` atomically. Everything inside commits together or not at all (D17). */
  readonly transaction: <T>(work: () => T) => T;

  readonly appendEvents: (actor: ActorId, events: readonly StoredEvent[]) => void;
  /** Events with `from <= seq <= through`, in order. */
  readonly readEvents: (actor: ActorId, from: number, through: number) => readonly StoredEvent[];
  /** The sequence number of the latest event of `kind`, if any. */
  readonly latestOfKind: (actor: ActorId, kind: string) => Option<number>;
  readonly lastSeq: (actor: ActorId) => Option<number>;

  /** Commits a message to the mailbox (K3). */
  readonly enqueue: (actor: ActorId, priority: Priority, body: string) => void;
  /** The next message by priority, then arrival. `Later` messages are offered only when `includeLater`. */
  readonly peek: (actor: ActorId, includeLater: boolean) => Option<StoredMessage>;
  readonly dequeue: (id: number) => void;
  /** How many messages wait in an actor's mailbox, of every priority (OB3). */
  readonly mailboxDepth: (actor: ActorId) => number;

  /** Records an effect to perform. An effect with an id already present is replaced and is pending again. */
  readonly putEffect: (actor: ActorId, effect: StoredEffect) => void;
  /** Marks an effect answered or delivered. Unknown ids are ignored. */
  readonly settleEffect: (actor: ActorId, id: string) => void;
  /** Unsettled rows in commit order, optionally restricted to one delivery mode. */
  readonly pendingEffects: (actor: ActorId, mode?: StoredEffect['mode']) => readonly StoredEffect[];

  readonly putActor: (record: ActorRecord) => void;
  readonly getActor: (id: ActorId) => Option<ActorRecord>;
  readonly listActors: () => readonly ActorRecord[];

  readonly getValue: (key: string) => Option<string>;
  readonly setValue: (key: string, value: string) => void;

  /** Full-text search over one actor's stored history (C2, G7): the limit applies to its hits alone. */
  readonly search: (query: string, limit: number, actor: ActorId) => readonly SearchHit[];
  /**
   * Keeps bytes an actor's log names by their hash (PJ3): an image the model
   * was shown. Stored once, however many actors and events name it.
   */
  readonly putBlob: (actor: ActorId, hash: Sha256, bytes: Uint8Array) => void;
  /** The bytes kept under `hash`, while some actor still names them. */
  readonly getBlob: (hash: Sha256) => Option<Uint8Array>;

  /** Removes an actor's conversation, and the blobs only it named. Only an explicit user action leads here (G6). */
  readonly deleteActor: (id: ActorId) => void;
}

export interface ModelCallContext {
  /** The effect's id; sent to the vendor as the idempotency key. */
  readonly idempotencyKey: EffectId;
  readonly signal: AbortSignal;
  /** The egress proxy's fetch (E10). The adapter may open no other connection. */
  readonly fetch: typeof fetch;
  /** Turns a vendor tool call into a parsed invocation: the boundary for tool arguments (19.2). */
  readonly parseToolCall: (name: string, args: Payload) => ToolInvocation;
  /** Streamed text, for clients. Only the final message is persisted (8.1). */
  readonly onDelta: (text: string) => void;
  /** The bytes of an image the request names (PJ3). The log holds only the hash; the adapter puts the bytes in the request. */
  readonly image: (image: ImageRef) => Uint8Array;
}

export interface ModelProvider {
  readonly name: ProviderName;
  readonly call: (request: ModelRequest, context: ModelCallContext) => Promise<Result<AssistantMessage, ModelFailure>>;
}

export interface ProcessResult {
  readonly end: ProcessEnd;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  /** The program's return value as JSON text, when it returned one. */
  readonly value: Option<string>;
  readonly changes: readonly FileChange[];
}

export interface HostCallRequest {
  readonly index: number;
  readonly tool: string;
  /** The arguments as JSON bytes, unparsed: they come from the untrusted realm. */
  readonly args: Payload;
}

/**
 * What a kill does to a running program that does not hear it: the shell and the WASI tools, and
 * off Node also Python, the indexers, type checks and test runs, which read the kill only once they
 * end (7.1). `Ask` leaves such a program to its hard limit: the agent's kills. `EndRealm` ends the
 * realm once the grace period has passed, as the hard limit does: a user's Ctrl+C (32.5).
 */
export type KillMode = 'Ask' | 'EndRealm';

/** What the caller of a run is told of it besides its tool calls and its end. */
export interface ExecWatch {
  /** Internal hooks and terminal state scripts use the built-in shell grammar. */
  readonly builtinShell?: boolean;
  /** The span the run is asked for in, carried to the realm with the request (OB2). */
  readonly trace: Option<TraceContext>;
  /**
   * Called once, when the program starts to run. Programs run one at a time, so one may wait its turn
   * behind others; a deadline on running it counts from here, not from when it was asked for (K4).
   */
  readonly started: () => void;
}

/** The workspace realm, reached over one message channel. Everything it says is untrusted input. */
export interface Workspace {
  /** Publish or discard a private import fork in a named sandbox (30.1). */
  readonly finishSharedImport?: (tree: LayerId, id: string, action: 'Publish' | 'Discard') => Promise<Option<LayerId>>;
  readonly fs: (request: FsRequest) => Promise<FsReply>;
  /** `watch`, where given, carries the run's span and hears when the run starts. */
  readonly exec: (request: ExecRequest, onHostCall: (call: HostCallRequest) => void, watch?: ExecWatch) => Promise<ProcessResult>;
  /** `order` is the result's place among those returned to this run (T6). */
  readonly hostReturn: (execution: ExecutionId, index: number, order: number, result: HostCallResult) => void;
  readonly kill: (execution: ExecutionId, mode: KillMode) => void;
  /** Unpacks a wheel, already downloaded, into the layer's `site-packages` or its directory of shared libraries (S10). */
  readonly installWheel: (request: WheelInstallRequest) => Promise<WheelUnpackReply>;
  /** The file side of the git tools: unpacks a fetched pack, or builds the commit a push sends (24.1). */
  readonly git: (request: GitRequest) => Promise<GitReply>;
  /** The file side of `npm_install`: reads what a project holds, and places or removes one package (7.6). */
  readonly npm: (request: NpmRequest) => Promise<NpmReply>;
}

export interface WheelInstallRequest {
  readonly layer: LayerId;
  readonly fileName: string;
  /** The hash the wheel must have: the lock file's, or the package index's; the realm checks the bytes against it. */
  readonly sha256: Sha256;
  /** Where the lock file says the wheel is unpacked. */
  readonly target: WheelTarget;
  readonly wheel: Uint8Array;
  /** The text of the wheel's record in the layer, written once its last file is: what was installed and where from. */
  readonly record: string;
}

export interface InstalledPackage {
  readonly name: string;
  readonly version: string;
  readonly state: 'Installed' | 'AlreadyInstalled';
  readonly source: PackageSource;
  readonly fileName: string;
  readonly sha256: Sha256;
}

export interface PackageInstallRequest {
  /** Requirements, as `pip` takes them: a name, perhaps with extras and a version specifier, such as "attrs>=23". */
  readonly requirements: readonly string[];
  /** Checkouts in the workspace to install as editable, each with the extras whose requirements are installed too. */
  readonly editable: readonly { readonly directory: WorkspacePath; readonly extras: readonly string[] }[];
  /** Whether what the packages depend on is installed too. */
  readonly dependencies: boolean;
  readonly layer: LayerId;
  /** The egress proxy's fetch, for the calling role. */
  readonly fetch: typeof globalThis.fetch;
  readonly access: PackageFileAccess;
}

/** Installs Python packages (S10). A host without a Python executor has one that refuses. */
export interface PackageInstaller {
  /**
   * Installs the packages asked for, and unless told not to what they depend
   * on, into the request's layer. The error is a sentence that can be shown to
   * a model.
   */
  readonly install: (request: PackageInstallRequest) => Promise<Result<readonly InstalledPackage[], string>>;
}

export interface Hooks {
  /**
   * Runs a hook function in a capability-free QuickJS instance, under a
   * deadline (H3). A `Rewrite` carries new arguments as the hook gave them;
   * the caller decides whether a rewrite may stand where the hook ran (D51).
   */
  readonly run: (hook: HookName, event: HookEvent, deadlineMs: number) => Promise<ProgramHookAnswer>;
}

/** On whose behalf a question is asked: what it sends is recorded with that effect's answer (E8). */
export interface DecisionCallContext {
  readonly effect: EffectId;
  readonly signal: AbortSignal;
  readonly record: (record: EgressRecord) => void;
}

/**
 * A decision service (27.2): given a state and closed questions, it answers
 * each with a probability per option and writes no text. One call is one
 * request through the egress proxy; the port repeats nothing and decides
 * nothing. It is not a model provider: it produces no message and nothing
 * here chooses between models.
 */
export interface Decisions {
  readonly ask: (request: DecisionRequest, context: DecisionCallContext) => Promise<Result<DecisionReply, DecisionFailure>>;
}

export interface Timers {
  readonly now: () => Millis;
  /** Calls `fire` once, after `delayMs`. Returns a function that cancels it. */
  readonly after: (delayMs: number, fire: () => void) => () => void;
}

/**
 * Where signals go (5.2, design 31): logs, spans and metrics in the
 * OpenTelemetry data model. `emit` takes one and returns at once: the agent
 * never waits for its own telemetry, and telemetry never decides anything.
 * `read` gives back the signals kept that a query matches, the last
 * `query.limit` of them, oldest first. An implementation that keeps nothing
 * reads nothing.
 */
export interface Telemetry {
  readonly emit: (signal: Signal) => void;
  readonly read: (query: SignalQuery) => Promise<readonly Signal[]>;
}
