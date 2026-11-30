// The client protocol (design 21.4, A2, A4, G4): what a client of a session
// reads and sends, on whatever transport the host offers. A client is given
// the list of conversations, the graph of links between them, any range of
// one conversation, one conversation live, and the graph live; it sends user
// messages and a stop request. Nothing here names a transport.

import type {
  ActorId,
  AgentEvent,
  ConversationEntry,
  DirectoryEvent,
  DirectoryState,
  EventSeq,
  Identity,
  Priority,
  WorkflowEvent,
} from '@fwa/core';
import { fields, integer, list, string, tagged } from './codec.ts';
import type { Codec } from './codec.ts';
import {
  actorId,
  agentEvent,
  conversationEntry,
  directoryEvent,
  directoryState,
  priority,
  workflowEvent,
} from './domain.ts';

/** Raised when a frame or a body changes shape. A client refuses a server of another version. */
export const CLIENT_PROTOCOL_VERSION = 1;

/** The most events one page holds. A client asks for no more. */
export const MAX_PAGE_EVENTS = 500;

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

/** What a client learns first: which program serves the session, and where its conversations start. */
export interface SessionInfo {
  readonly protocol: number;
  readonly identity: Identity;
  /** The conversation user messages go to. */
  readonly main: ActorId;
  /** The conversation whose events are the graph's changes. */
  readonly directory: ActorId;
}

const identity: Codec<Identity> = fields<Identity>({ name: string, version: string, commit: string, host: string });

export const sessionInfo: Codec<SessionInfo> = fields<SessionInfo>({
  protocol: integer,
  identity,
  main: actorId,
  directory: actorId,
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
  readonly priority: Priority;
}

export const sendRequest: Codec<SendRequest> = fields<SendRequest>({ text: string, priority });

/** Why a request was refused. `detail` is a sentence for a person. */
export type ClientError =
  | { readonly kind: 'Unauthorized'; readonly detail: string }
  | { readonly kind: 'NotFound'; readonly detail: string }
  | { readonly kind: 'BadRequest'; readonly detail: string }
  | { readonly kind: 'TooSlow'; readonly detail: string };

export const clientError: Codec<ClientError> = tagged<ClientError, 'kind'>('kind', {
  Unauthorized: { detail: string },
  NotFound: { detail: string },
  BadRequest: { detail: string },
  TooSlow: { detail: string },
});
