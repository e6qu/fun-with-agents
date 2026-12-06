// The client protocol (design 21.4, A2, A4, G4): what a client of a session
// reads and sends, on whatever transport the host offers. A client is given
// the list of conversations, the graph of links between them, any range of
// one conversation, one conversation live, the graph live, and the files of
// an agent's workspace to read; it sends user messages and a stop request,
// and reads the session's signals (design 31): what a web view of logs,
// traces and metrics shows.
// Nothing here names a transport: the calls and replies of a message channel
// (a WebSocket) are shapes like the rest, and HTTP maps them onto paths.

import type {
  ActorId,
  AgentEvent,
  Brief,
  LayerId,
  Workflow,
  ConversationEntry,
  DirectoryEvent,
  DirectoryState,
  EventSeq,
  Identity,
  ImageLimits,
  ModelRef,
  Option,
  Priority,
  Signal,
  SignalQuery,
  WorkflowEvent,
  WorkspacePath,
} from '@fwa/core';
import { IMAGE_MEDIA_TYPES } from '@fwa/core';
import { boolean, bytes, fields, integer, list, oneOf, optional, string, tagged } from '../combinators/codec.ts';
import type { Codec } from '../combinators/codec.ts';
import { signal, signalQuery } from '../otlp/otlp.ts';
import { terminalAnswer, terminalRequest } from './terminal.ts';
import { decisionChange, decisionsView } from './decisions.ts';
import type { DecisionChange, DecisionsView } from './decisions.ts';
import type { TerminalAnswer, TerminalRequest } from './terminal.ts';
import {
  actorId,
  agentEvent,
  brief,
  layerId,
  workflow,
  conversationEntry,
  directoryEvent,
  directoryState,
  eventSeq,
  modelRef,
  priority,
  workflowEvent,
  workspacePath,
} from '../wire/domain.ts';

/**
 * Raised when a frame or a body changes shape, or a request is added. A client
 * refuses a server of another version.
 *
 *   1  sessions, conversations, the graph, pages, follows, messages, stop, records
 *   2  adds the workspace's files (`WorkspaceListing`, `FilePiece`) and the
 *      calls and replies of a message channel (`ChannelCall`, `ChannelReply`);
 *      later, without a new version, the sandbox in `SessionInfo` and the
 *      prompt template commands (`CommandList`, `CommandRequest`). Only the
 *      page a server sends asks for them, and it is always that server's own.
 *   3  adds the session's signals (`Signals`), and a message may carry the
 *      W3C traceparent of the request that sent it (`SendRequest.trace`), as may a
 *      command (`CommandRequest.trace`); the channel's turns and rewind
 *      (`Turns`, `TurnDiff`, `Rewind`), added within 2 and merged here, are part of it;
 *      later, without a new version, the main agent's model (`Models`,
 *      `ChangeModel`), which only the stdio transports and the channel ask for;
 *      and the session's image limits in `SessionInfo`, which a client's page
 *      reads from the server that sent it, as the sandbox within 2;
 *      and, for the web UI's agents, workflows and observability views (32.3),
 *      what an agent or a workflow is (`Agent`), an agent's layer against its
 *      base (`Layer`), a message to any agent (`SendTo`), a cancel (`Cancel`)
 *      and where the session's signals are kept (`SignalSource`). A page asks
 *      for them only of the server that sent it; and the user's terminals
 *      (`Terminal`, 32.5), asked for in the same way; and the session's
      decisions (`Decisions`, `ChangeDecisions`, 27.7), asked for in the same way.
 */
export const CLIENT_PROTOCOL_VERSION = 3;

/** The most events one page holds. A client asks for no more. */
export const MAX_PAGE_EVENTS = 500;

/** The largest request body a server reads over HTTP. */
export const MAX_HTTP_BODY_BYTES = 1024 * 1024;

/** The largest message a client may send on a channel, as the largest body over HTTP. */
export const MAX_CHANNEL_MESSAGE_BYTES = MAX_HTTP_BODY_BYTES;

export * from './terminal.ts';
export * from './home.ts';
export * from './decisions.ts';

/** One event of one conversation, of the kind its conversation is. */
export type ConversationEvent =
  | { readonly kind: 'Agent'; readonly event: AgentEvent }
  | { readonly kind: 'Workflow'; readonly event: WorkflowEvent }
  | { readonly kind: 'Directory'; readonly event: DirectoryEvent };

export const conversationEvent: Codec<ConversationEvent> = tagged<ConversationEvent, 'kind'>('kind', {
  Agent: { event: agentEvent },
  Workflow: { event: workflowEvent },
  Directory: { event: directoryEvent },
});

export function conversationEventSeq(entry: ConversationEvent): EventSeq {
  return entry.event.seq;
}

/**
 * Which sandbox the session's programs run in (section 28): its own, made and
 * ended with it, or a named one that other sessions may share.
 */
export type SandboxPlacement = { readonly kind: 'Own' } | { readonly kind: 'Named'; readonly name: string };

/** What a client learns first: which program serves the session, and where its conversations start. */
export interface SessionInfo {
  readonly protocol: number;
  readonly identity: Identity;
  /** The conversation user messages go to. */
  readonly main: ActorId;
  /** The conversation whose events are the graph's changes. */
  readonly directory: ActorId;
  readonly sandbox: SandboxPlacement;
  /** What images a message may carry (PJ3), from the configuration: a client refuses others before sending. */
  readonly images: ImageLimits;
}

const identity: Codec<Identity> = fields<Identity>({ name: string, version: string, commit: string, host: string });

export const sandboxPlacement: Codec<SandboxPlacement> = tagged<SandboxPlacement, 'kind'>('kind', { Own: {}, Named: { name: string } });

export const sessionInfo: Codec<SessionInfo> = fields<SessionInfo>({
  protocol: integer,
  identity,
  main: actorId,
  directory: actorId,
  sandbox: sandboxPlacement,
  images: fields<ImageLimits>({ mediaTypes: list(oneOf(IMAGE_MEDIA_TYPES)), maxBytes: integer, maxPerMessage: integer }),
});

export interface ConversationList {
  readonly conversations: readonly ConversationEntry[];
}

export const conversationList: Codec<ConversationList> = fields<ConversationList>({ conversations: list(conversationEntry) });

/** The graph as it stands. Following the directory conversation from `seq` continues it without a gap. */
export const graph: Codec<DirectoryState> = directoryState;

/** A range of one conversation. `end` is the sequence number the conversation's next event will have. */
export interface EventPage {
  readonly conversation: ActorId;
  readonly events: readonly ConversationEvent[];
  readonly end: number;
}

export const eventPage: Codec<EventPage> = fields<EventPage>({
  conversation: actorId,
  events: list(conversationEvent),
  end: integer,
});

/**
 * What a client following a conversation receives, in order: every stored
 * event from the sequence number it asked for, `CaughtUp`, then each event as
 * it is committed. `Delta` is model text as it streams: it is never stored,
 * and the `assistant_message` event that follows holds the whole text.
 */
export type Frame =
  | { readonly kind: 'Event'; readonly conversation: ActorId; readonly event: ConversationEvent }
  | { readonly kind: 'CaughtUp'; readonly conversation: ActorId; readonly next: number }
  | { readonly kind: 'Delta'; readonly conversation: ActorId; readonly text: string }
  | { readonly kind: 'Fault'; readonly conversation: ActorId; readonly detail: string };

export const frame: Codec<Frame> = tagged<Frame, 'kind'>('kind', {
  Event: { conversation: actorId, event: conversationEvent },
  CaughtUp: { conversation: actorId, next: integer },
  Delta: { conversation: actorId, text: string },
  Fault: { conversation: actorId, detail: string },
});

/** A user message for the session's main conversation. */
export interface SendRequest {
  readonly text: string;
  /** Image files given with the message (PJ3), as their bytes; the session checks each against its limits. */
  readonly images: readonly Uint8Array[];
  readonly priority: Priority;
  /** The W3C traceparent the turn the message starts continues (OB2). Without one, the turn starts a trace. */
  readonly trace: Option<string>;
}

export const sendRequest: Codec<SendRequest> = fields<SendRequest>({ text: string, images: list(bytes), priority, trace: optional(string) });

/** Signals of the session, as a query picked them, oldest first (design 31). */
export interface SignalList {
  readonly signals: readonly Signal[];
}

export const signalList: Codec<SignalList> = fields<SignalList>({ signals: list(signal) });

/** The most signals one answer holds. A client asks for no more. */
export const MAX_SIGNALS = 10_000;

export { signalQuery };
export type { SignalQuery };

/**
 * A record a user asks the session to keep about the agent itself (18.1): a
 * bug, or an improvement candidate. It is stored as data, with every field
 * marked as the user's; no text in it is ever an instruction to the agent.
 */
export type RecordRequest =
  | {
      readonly kind: 'Bug';
      readonly summary: string;
      readonly expected: string;
      readonly actual: string;
      readonly severity: 'low' | 'medium' | 'high';
      readonly component: string;
      /** How to see it happen, in words. */
      readonly reproduction: string;
    }
  | { readonly kind: 'Improvement'; readonly summary: string; readonly rationale: string; readonly component: string; readonly evidence: string };

export const recordRequest: Codec<RecordRequest> = tagged<RecordRequest, 'kind'>('kind', {
  Bug: { summary: string, expected: string, actual: string, severity: oneOf(['low', 'medium', 'high']), component: string, reproduction: string },
  Improvement: { summary: string, rationale: string, component: string, evidence: string },
});

/** What became of a record: its id, and whether it was stored or only counted as seen again. */
export interface RecordReceipt {
  readonly id: string;
  readonly stored: boolean;
}

export const recordReceipt: Codec<RecordReceipt> = fields<RecordReceipt>({ id: string, stored: boolean });

/** The records a session holds. Each entry is JSON text: how often the record was seen, whether it was filed, and the record. */
export interface RecordList {
  readonly records: readonly string[];
}

export const recordList: Codec<RecordList> = fields<RecordList>({ records: list(string) });

/** Why a request was refused. `detail` is a sentence for a person. `ServerError`: the request was sound and the server failed to answer it. */
export type ClientError =
  | { readonly kind: 'Unauthorized'; readonly detail: string }
  | { readonly kind: 'NotFound'; readonly detail: string }
  | { readonly kind: 'BadRequest'; readonly detail: string }
  | { readonly kind: 'TooSlow'; readonly detail: string }
  | { readonly kind: 'ServerError'; readonly detail: string };

export const clientError: Codec<ClientError> = tagged<ClientError, 'kind'>('kind', {
  Unauthorized: { detail: string },
  NotFound: { detail: string },
  BadRequest: { detail: string },
  TooSlow: { detail: string },
  ServerError: { detail: string },
});

// --- the workspace of an agent, read-only (version 2) ----------------------------------------------

/** The most entries one listing holds. A directory with more is listed in part, and says so. */
export const MAX_LISTING_ENTRIES = 2000;

/** The most bytes one piece of a file holds. A client reads a larger file piece by piece. */
export const MAX_FILE_PIECE = 64 * 1024;

/** One entry of a directory in an agent's workspace. */
export interface WorkspaceEntry {
  readonly path: WorkspacePath;
  readonly kind: 'File' | 'Directory';
  /** Bytes for a file, zero for a directory. */
  readonly size: number;
}

/**
 * One directory of the layer an agent works in, as it is when read. Nothing
 * announces a change: a client reads again to see one.
 */
export interface WorkspaceListing {
  readonly conversation: ActorId;
  readonly path: WorkspacePath;
  /** In path order. */
  readonly entries: readonly WorkspaceEntry[];
  /** False when the directory has more than `MAX_LISTING_ENTRIES` entries and only the first are here. */
  readonly complete: boolean;
}

const workspaceEntry: Codec<WorkspaceEntry> = fields<WorkspaceEntry>({ path: workspacePath, kind: oneOf(['File', 'Directory']), size: integer });

export const workspaceListing: Codec<WorkspaceListing> = fields<WorkspaceListing>({
  conversation: actorId,
  path: workspacePath,
  entries: list(workspaceEntry),
  complete: boolean,
});

/** Bytes of one file from `offset`. `size` is the whole file's; the piece ends the file when `offset + bytes.length` reaches it. */
export interface FilePiece {
  readonly conversation: ActorId;
  readonly path: WorkspacePath;
  readonly size: number;
  readonly offset: number;
  readonly bytes: Uint8Array;
}

export const filePiece: Codec<FilePiece> = fields<FilePiece>({ conversation: actorId, path: workspacePath, size: integer, offset: integer, bytes });

// --- the turns of the main agent, and a rewind (30.4) ---------------------------------------------

/** The most characters of one turn's diff an answer holds; a longer one is cut, and says so. */
export const MAX_TURN_DIFF_CHARS = 256 * 1024;

/** What one turn changed, by file, or why that is not known (its layers were merged away, or a snapshot failed). */
export type TurnChanges =
  | { readonly kind: 'Known'; readonly files: readonly { readonly path: WorkspacePath; readonly change: 'Added' | 'Modified' | 'Removed' }[] }
  | { readonly kind: 'NotKnown'; readonly reason: string };

/** One turn of the main agent, as `fwa turns` lists it. */
export interface TurnSummary {
  readonly turn: number;
  /** The input that opened it: a rewind to it undoes the conversation from here. */
  readonly fromSeq: EventSeq;
  readonly at: number;
  readonly opening: string;
  /** `Undone` once a rewind went back to it or to a turn before it; only a `Kept` turn can be rewound to. */
  readonly state: 'Kept' | 'Undone';
  /** Whether its start was sealed and is still held, so that it can be gone back to. */
  readonly rewindable: boolean;
  /** The snapshot taken as it opened (30.4), and what became of it (6.3). */
  readonly snapshot: TurnSnapshotSummary;
  /** The last turn its changes run through: turns after it with no snapshot of their own are counted in with it. */
  readonly through: number;
  readonly changes: TurnChanges;
}

/**
 * A turn's snapshot: `None` when none was taken as it opened, `Held` with the
 * bytes its chunks hold beyond the snapshots before it, `Compacted` when
 * `project.retention` merged it, `Merged` when `filesystem.maxLayerDepth`
 * did, `Gone` when a rewind dropped it.
 */
export type TurnSnapshotSummary =
  | { readonly kind: 'None' }
  | { readonly kind: 'Held'; readonly bytes: number }
  | { readonly kind: 'Compacted' }
  | { readonly kind: 'Merged' }
  | { readonly kind: 'Gone' };

export interface TurnList {
  readonly turns: readonly TurnSummary[];
}

/** One turn's changes as a unified diff, binary files named; `complete` is false when it was cut at `MAX_TURN_DIFF_CHARS`. */
export interface TurnDiff {
  readonly turn: number;
  readonly diff: string;
  readonly complete: boolean;
}

const turnChanges: Codec<TurnChanges> = tagged<TurnChanges, 'kind'>('kind', {
  Known: { files: list(fields<{ readonly path: WorkspacePath; readonly change: 'Added' | 'Modified' | 'Removed' }>({ path: workspacePath, change: oneOf(['Added', 'Modified', 'Removed']) })) },
  NotKnown: { reason: string },
});

const turnSnapshotSummary: Codec<TurnSnapshotSummary> = tagged<TurnSnapshotSummary, 'kind'>('kind', {
  None: {},
  Held: { bytes: integer },
  Compacted: {},
  Merged: {},
  Gone: {},
});

export const turnList: Codec<TurnList> = fields<TurnList>({
  turns: list(
    fields<TurnSummary>({
      turn: integer,
      fromSeq: eventSeq,
      at: integer,
      opening: string,
      state: oneOf(['Kept', 'Undone']),
      rewindable: boolean,
      snapshot: turnSnapshotSummary,
      through: integer,
      changes: turnChanges,
    }),
  ),
});

export const turnDiff: Codec<TurnDiff> = fields<TurnDiff>({ turn: integer, diff: string, complete: boolean });

// --- prompt templates as user commands (30.2) ------------------------------------------------------

/**
 * A prompt template, as the user may run it: `/name` and its arguments. One
 * that cannot be run is listed with the reason, never left out.
 */
export type CommandEntry =
  | {
      readonly kind: 'Usable';
      readonly name: string;
      /** From its front matter, or its first line. */
      readonly description: string;
      /** What arguments it takes, as its front matter says; empty when it says nothing. */
      readonly argumentHint: string;
    }
  | { readonly kind: 'Unusable'; readonly name: string; readonly problem: string };

/** The commands of a session, in name order, and the directory they are read from, if one is configured. */
export interface CommandList {
  readonly directory: Option<WorkspacePath>;
  readonly commands: readonly CommandEntry[];
}

export const commandList: Codec<CommandList> = fields<CommandList>({
  directory: optional(workspacePath),
  commands: list(
    tagged<CommandEntry, 'kind'>('kind', {
      Usable: { name: string, description: string, argumentHint: string },
      Unusable: { name: string, problem: string },
    }),
  ),
});

/** A line the user typed that is a command, `/name args`. Its expansion is sent as a user message. */
export interface CommandRequest {
  readonly line: string;
  readonly priority: Priority;
  /** The W3C traceparent the turn the command's message starts continues, as for `SendRequest` (OB2). */
  readonly trace: Option<string>;
}

export const commandRequest: Codec<CommandRequest> = fields<CommandRequest>({ line: string, priority, trace: optional(string) });

/** A command that was run: its name, and the message it was sent as. */
export interface CommandSent {
  readonly name: string;
  readonly text: string;
}

export const commandSent: Codec<CommandSent> = fields<CommandSent>({ name: string, text: string });

// --- the main agent's model (9.3) ----------------------------------------------------------------

/**
 * The model the main agent works with, and the models it may be switched to:
 * those the configuration's roles name, of any provider the main agent's role
 * may reach. `ChangeModel` names one by its model name, or as `provider/model`
 * when two providers have a model of that name. A switch changes the model and
 * its provider and nothing else: not the role, its grants or its sandbox.
 */
export interface ModelChoices {
  readonly current: ModelRef;
  readonly choices: readonly ModelRef[];
}

export const modelChoices: Codec<ModelChoices> = fields<ModelChoices>({ current: modelRef, choices: list(modelRef) });

// --- agents and workflows, as the web UI shows them (32.3) -------------------------------------

/** Whether a person may ask something of a conversation now, and when not, why. */
export type Allowed = { readonly kind: 'Allowed' } | { readonly kind: 'NotNow'; readonly reason: string };

const allowed: Codec<Allowed> = tagged<Allowed, 'kind'>('kind', { Allowed: {}, NotNow: { reason: string } });

/** What an agent has used: its own and, set aside until they report, its children's (9.1). Spend is in millionths of a US dollar. */
export interface AgentUsage {
  readonly tokens: number;
  readonly spend: number;
  readonly modelTurns: number;
  readonly reservedTokens: number;
  readonly reservedSpend: number;
}

/** The most an agent may use: the session's bounds, narrowed by its brief when it was delegated (26.1). */
export interface AgentLimits {
  readonly tokens: number;
  readonly spend: number;
  readonly modelTurns: number;
  readonly wallMs: number;
}

/** A child as the agent that started it records it. */
export interface ChildInfo {
  readonly id: ActorId;
  readonly status: 'Running' | 'Cancelling' | 'Succeeded' | 'Failed' | 'Cancelled';
  readonly layer: LayerId;
  readonly base: LayerId;
  readonly budget: { readonly tokens: number; readonly spend: number; readonly wallMs: number };
}

export type AgentTask = { readonly kind: 'Root' } | { readonly kind: 'Delegated'; readonly parent: ActorId; readonly brief: Brief };

/**
 * An agent or a workflow as it stands: what it was asked to do, what it has
 * used, and what a person may ask of it now. Its status, result and tool calls
 * are read from its events; this holds what the events do not say.
 */
export type AgentInfo =
  | {
      readonly kind: 'Agent';
      readonly id: ActorId;
      readonly role: string;
      readonly model: ModelRef;
      /** The core's phase: Idle, Ready, AwaitingModel, AwaitingTools, Compacting or Stopped. */
      readonly phase: string;
      readonly task: AgentTask;
      readonly usage: AgentUsage;
      readonly limits: AgentLimits;
      readonly layer: LayerId;
      readonly children: readonly ChildInfo[];
      readonly message: Allowed;
      readonly cancel: Allowed;
    }
  | {
      readonly kind: 'Workflow';
      readonly id: ActorId;
      readonly spawner: ActorId;
      readonly workflow: Workflow;
      /** The sealed layer its nodes start from. */
      readonly start: LayerId;
      readonly status: 'NotStarted' | 'Running' | 'Finished';
      readonly tokens: number;
      readonly spend: number;
      readonly cancel: Allowed;
    };

const agentUsage: Codec<AgentUsage> = fields<AgentUsage>({ tokens: integer, spend: integer, modelTurns: integer, reservedTokens: integer, reservedSpend: integer });
const agentLimits: Codec<AgentLimits> = fields<AgentLimits>({ tokens: integer, spend: integer, modelTurns: integer, wallMs: integer });
const childInfo: Codec<ChildInfo> = fields<ChildInfo>({
  id: actorId,
  status: oneOf(['Running', 'Cancelling', 'Succeeded', 'Failed', 'Cancelled']),
  layer: layerId,
  base: layerId,
  budget: fields<ChildInfo['budget']>({ tokens: integer, spend: integer, wallMs: integer }),
});
const agentTask: Codec<AgentTask> = tagged<AgentTask, 'kind'>('kind', { Root: {}, Delegated: { parent: actorId, brief } });

export const agentInfo: Codec<AgentInfo> = tagged<AgentInfo, 'kind'>('kind', {
  Agent: { id: actorId, role: string, model: modelRef, phase: string, task: agentTask, usage: agentUsage, limits: agentLimits, layer: layerId, children: list(childInfo), message: allowed, cancel: allowed },
  Workflow: { id: actorId, spawner: actorId, workflow, start: layerId, status: oneOf(['NotStarted', 'Running', 'Finished']), tokens: integer, spend: integer, cancel: allowed },
});

/**
 * An agent's layer against the layer it was forked from: its work not yet
 * merged, as a unified diff cut at `MAX_TURN_DIFF_CHARS` (`complete` false when
 * cut). The main agent was forked from nothing: its changes are its turns'.
 */
export type LayerDiff =
  | { readonly kind: 'Diff'; readonly conversation: ActorId; readonly layer: LayerId; readonly base: LayerId; readonly diff: string; readonly complete: boolean }
  | { readonly kind: 'NoBase'; readonly conversation: ActorId; readonly layer: LayerId; readonly reason: string };

export const layerDiff: Codec<LayerDiff> = tagged<LayerDiff, 'kind'>('kind', {
  Diff: { conversation: actorId, layer: layerId, base: layerId, diff: string, complete: boolean },
  NoBase: { conversation: actorId, layer: layerId, reason: string },
});

/**
 * Where the session's signals are read from (design 31): its signal files, or,
 * on a host that writes them to a console, the last `keep` kept in memory.
 */
export type SignalSource = { readonly kind: 'Files' } | { readonly kind: 'Memory'; readonly keep: number; readonly reason: string };

export const signalSource: Codec<SignalSource> = tagged<SignalSource, 'kind'>('kind', { Files: {}, Memory: { keep: integer, reason: string } });

/** The answer to a rewind over HTTP: the turn the session now stands at the start of. */
export interface Rewound {
  readonly turn: number;
}

export const rewound: Codec<Rewound> = fields<Rewound>({ turn: integer });

// --- a message channel (version 2) -----------------------------------------------------------------

/**
 * What a client sends over a message channel, one call per message. The first
 * message is `Hello` with the token, and nothing else is read before it: a
 * token is never in an address or a cookie. Every other call carries an `id`
 * the client chose, and everything sent back about it names that id. A follow
 * is ended by `Unfollow` with the id the `Follow` had.
 */
export type ChannelCall =
  | { readonly kind: 'Hello'; readonly token: string }
  | { readonly kind: 'Session'; readonly id: number }
  | { readonly kind: 'Conversations'; readonly id: number }
  | { readonly kind: 'Graph'; readonly id: number }
  | { readonly kind: 'Page'; readonly id: number; readonly conversation: string; readonly from: number; readonly limit: number }
  | { readonly kind: 'Follow'; readonly id: number; readonly conversation: string; readonly from: number }
  | { readonly kind: 'Unfollow'; readonly id: number }
  | { readonly kind: 'Send'; readonly id: number; readonly request: SendRequest }
  | { readonly kind: 'Stop'; readonly id: number }
  | { readonly kind: 'Records'; readonly id: number }
  | { readonly kind: 'Record'; readonly id: number; readonly request: RecordRequest }
  | { readonly kind: 'Files'; readonly id: number; readonly conversation: string; readonly path: string }
  | { readonly kind: 'File'; readonly id: number; readonly conversation: string; readonly path: string; readonly offset: number; readonly length: number }
  | { readonly kind: 'Turns'; readonly id: number }
  | { readonly kind: 'TurnDiff'; readonly id: number; readonly turn: number }
  /** Rewinds the session to the start of `turn` (30.4). Refused, with the reason, while the session is not at rest. */
  | { readonly kind: 'Rewind'; readonly id: number; readonly turn: number }
  | { readonly kind: 'Commands'; readonly id: number }
  | { readonly kind: 'Command'; readonly id: number; readonly request: CommandRequest }
  | { readonly kind: 'Signals'; readonly id: number; readonly query: SignalQuery }
  | { readonly kind: 'Models'; readonly id: number }
  /**
   * Switches the main agent to `model`, one of the `Models` choices, by its
   * model name or as `provider/model`. It is refused while a turn runs, and
   * is an event in the log.
   */
  | { readonly kind: 'ChangeModel'; readonly id: number; readonly model: string }
  /** The session's decisions (27.7). */
  | { readonly kind: 'Decisions'; readonly id: number }
  /** A change to the session's decisions, made by the user; every agent follows it. Refused, with the reason, when it could not be made. */
  | { readonly kind: 'ChangeDecisions'; readonly id: number; readonly change: DecisionChange }
  /** What one agent or workflow is (32.3). */
  | { readonly kind: 'Agent'; readonly id: number; readonly conversation: string }
  /** An agent's layer against its base (32.3). */
  | { readonly kind: 'Layer'; readonly id: number; readonly conversation: string }
  /** A message to one agent: the main agent at any time, another only while it runs (32.3). */
  | { readonly kind: 'SendTo'; readonly id: number; readonly conversation: string; readonly request: SendRequest }
  /** Stops an agent that runs, or cancels a workflow that runs, with its nodes (32.3). */
  | { readonly kind: 'Cancel'; readonly id: number; readonly conversation: string }
  | { readonly kind: 'SignalSource'; readonly id: number }
  /** The user's terminals (32.5). */
  | { readonly kind: 'Terminal'; readonly id: number; readonly request: TerminalRequest };

export const channelCall: Codec<ChannelCall> = tagged<ChannelCall, 'kind'>('kind', {
  Hello: { token: string },
  Session: { id: integer },
  Conversations: { id: integer },
  Graph: { id: integer },
  Page: { id: integer, conversation: string, from: integer, limit: integer },
  Follow: { id: integer, conversation: string, from: integer },
  Unfollow: { id: integer },
  Send: { id: integer, request: sendRequest },
  Stop: { id: integer },
  Records: { id: integer },
  Record: { id: integer, request: recordRequest },
  Files: { id: integer, conversation: string, path: string },
  File: { id: integer, conversation: string, path: string, offset: integer, length: integer },
  Signals: { id: integer, query: signalQuery },
  Turns: { id: integer },
  TurnDiff: { id: integer, turn: integer },
  Rewind: { id: integer, turn: integer },
  Commands: { id: integer },
  Command: { id: integer, request: commandRequest },
  Models: { id: integer },
  ChangeModel: { id: integer, model: string },
  Decisions: { id: integer },
  ChangeDecisions: { id: integer, change: decisionChange },
  Agent: { id: integer, conversation: string },
  Layer: { id: integer, conversation: string },
  SendTo: { id: integer, conversation: string, request: sendRequest },
  Cancel: { id: integer, conversation: string },
  SignalSource: { id: integer },
  Terminal: { id: integer, request: terminalRequest },
});

/** The answer to one call, of the kind the call asked for. */
export type ChannelAnswer =
  | { readonly kind: 'Session'; readonly info: SessionInfo }
  | { readonly kind: 'Conversations'; readonly list: ConversationList }
  | { readonly kind: 'Graph'; readonly graph: DirectoryState }
  | { readonly kind: 'Page'; readonly page: EventPage }
  /** The follow has begun; its frames follow. */
  | { readonly kind: 'Following' }
  | { readonly kind: 'Sent' }
  | { readonly kind: 'Stopping' }
  | { readonly kind: 'Records'; readonly list: RecordList }
  | { readonly kind: 'Recorded'; readonly receipt: RecordReceipt }
  | { readonly kind: 'Files'; readonly listing: WorkspaceListing }
  | { readonly kind: 'File'; readonly piece: FilePiece }
  | { readonly kind: 'Turns'; readonly list: TurnList }
  | { readonly kind: 'TurnDiff'; readonly diff: TurnDiff }
  /** The rewind is done: the files are as they were at the start of `turn`, and the agent has been told. */
  | { readonly kind: 'Rewound'; readonly turn: number }
  | { readonly kind: 'Commands'; readonly list: CommandList }
  | { readonly kind: 'CommandSent'; readonly sent: CommandSent }
  | { readonly kind: 'Signals'; readonly list: SignalList }
  | { readonly kind: 'Models'; readonly models: ModelChoices }
  /** The switch was sent: the agent takes it once no turn is running. */
  | { readonly kind: 'ModelChanging'; readonly model: ModelRef }
  | { readonly kind: 'Decisions'; readonly decisions: DecisionsView }
  /** The change was sent to the main agent, and these are the decisions with it made. */
  | { readonly kind: 'DecisionsChanging'; readonly decisions: DecisionsView }
  | { readonly kind: 'Agent'; readonly agent: AgentInfo }
  | { readonly kind: 'Layer'; readonly layer: LayerDiff }
  /** The cancel was sent: the agent or the workflow stops at its next step. */
  | { readonly kind: 'Cancelling' }
  | { readonly kind: 'SignalSource'; readonly source: SignalSource }
  | { readonly kind: 'Terminal'; readonly answer: TerminalAnswer };

export const channelAnswer: Codec<ChannelAnswer> = tagged<ChannelAnswer, 'kind'>('kind', {
  Session: { info: sessionInfo },
  Conversations: { list: conversationList },
  Graph: { graph: directoryState },
  Page: { page: eventPage },
  Following: {},
  Sent: {},
  Stopping: {},
  Records: { list: recordList },
  Recorded: { receipt: recordReceipt },
  Files: { listing: workspaceListing },
  File: { piece: filePiece },
  Signals: { list: signalList },
  Turns: { list: turnList },
  TurnDiff: { diff: turnDiff },
  Rewound: { turn: integer },
  Commands: { list: commandList },
  CommandSent: { sent: commandSent },
  Models: { models: modelChoices },
  ModelChanging: { model: modelRef },
  Decisions: { decisions: decisionsView },
  DecisionsChanging: { decisions: decisionsView },
  Agent: { agent: agentInfo },
  Layer: { layer: layerDiff },
  Cancelling: {},
  SignalSource: { source: signalSource },
  Terminal: { answer: terminalAnswer },
});

/**
 * What a server sends over a message channel. `Welcome` answers `Hello`; a
 * refused `Hello` is `Refused` with id 0, and the channel is then closed.
 * `Frame` and `Ended` belong to the follow whose call had that id: a follow
 * ends once, with the reason when the server ended it (a slow follower is
 * `TooSlow`) and with none when the client did.
 */
export type ChannelReply =
  | { readonly kind: 'Welcome'; readonly info: SessionInfo }
  | { readonly kind: 'Answer'; readonly id: number; readonly answer: ChannelAnswer }
  | { readonly kind: 'Refused'; readonly id: number; readonly error: ClientError }
  | { readonly kind: 'Frame'; readonly id: number; readonly frame: Frame }
  | { readonly kind: 'Ended'; readonly id: number; readonly error: Option<ClientError> };

export const channelReply: Codec<ChannelReply> = tagged<ChannelReply, 'kind'>('kind', {
  Welcome: { info: sessionInfo },
  Answer: { id: integer, answer: channelAnswer },
  Refused: { id: integer, error: clientError },
  Frame: { id: integer, frame },
  Ended: { id: integer, error: optional(clientError) },
});
