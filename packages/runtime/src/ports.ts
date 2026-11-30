// The ports (5.2): the interfaces a host implements so the imperative shell
// can perform what the core asks. The core never calls a port.

import type {
  ActorId,
  AssistantMessage,
  EffectId,
  ExecRequest,
  ExecutionId,
  FileChange,
  FsReply,
  FsRequest,
  HookAnswer,
  HookEvent,
  HookName,
  HostCallResult,
  Millis,
  ModelFailure,
  ModelRequest,
  Option,
  Payload,
  Priority,
  ProcessEnd,
  ProviderName,
  Result,
  ToolInvocation,
} from '@fwa/core';

// --- Store ----------------------------------------------------------------------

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

  /** Records an effect to perform. An effect with an id already present is replaced and is pending again. */
  readonly putEffect: (actor: ActorId, effect: StoredEffect) => void;
  /** Marks an effect answered or delivered. Unknown ids are ignored. */
  readonly settleEffect: (actor: ActorId, id: string) => void;
  readonly pendingEffects: (actor: ActorId) => readonly StoredEffect[];

  readonly putActor: (record: ActorRecord) => void;
  readonly getActor: (id: ActorId) => Option<ActorRecord>;
  readonly listActors: () => readonly ActorRecord[];

  readonly getValue: (key: string) => Option<string>;
  readonly setValue: (key: string, value: string) => void;

  /** Full-text search over stored history (C2). */
  readonly search: (query: string, limit: number) => readonly SearchHit[];
  /** Removes an actor's conversation. Only an explicit user action leads here (G6). */
  readonly deleteActor: (id: ActorId) => void;
}

// --- model -----------------------------------------------------------------------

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
}

export interface ModelProvider {
  readonly name: ProviderName;
  readonly call: (request: ModelRequest, context: ModelCallContext) => Promise<Result<AssistantMessage, ModelFailure>>;
}

// --- workspace ---------------------------------------------------------------------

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

/** The workspace realm, reached over one message channel. Everything it says is untrusted input. */
export interface Workspace {
  readonly fs: (request: FsRequest) => Promise<FsReply>;
  readonly exec: (request: ExecRequest, onHostCall: (call: HostCallRequest) => void) => Promise<ProcessResult>;
  /** `order` is the result's place among those returned to this run (T6). */
  readonly hostReturn: (execution: ExecutionId, index: number, order: number, result: HostCallResult) => void;
  readonly kill: (execution: ExecutionId) => void;
}

// --- the rest ------------------------------------------------------------------------

export interface Hooks {
  /** Runs a hook function in a capability-free QuickJS instance, under a deadline (H3). */
  readonly run: (hook: HookName, event: HookEvent, deadlineMs: number) => Promise<HookAnswer>;
}

export interface Timers {
  readonly now: () => Millis;
  /** Calls `fire` once, after `delayMs`. Returns a function that cancels it. */
  readonly after: (delayMs: number, fire: () => void) => () => void;
}

export type TelemetryValue = string | number | boolean;

export interface Telemetry {
  /** Records a finished span with OpenTelemetry GenAI attribute names (O5). */
  readonly span: (name: string, startMs: number, endMs: number, attributes: readonly (readonly [string, TelemetryValue])[]) => void;
}
