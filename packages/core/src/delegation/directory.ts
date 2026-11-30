// The session directory actor (D28, 21.3): a pure state machine holding the
// list of conversations and the links between them. Identity and structure
// only; conversation content stays in each actor's own log.

import type { Actor, Decision } from '../agent/actor.ts';
import { EventSeq } from '../base/brand.ts';
import type { ActorId, EffectId, Millis } from '../base/brand.ts';
import type { ConversationKind, DirectoryRecord, Effect, EffectFailure, LinkKind, Priority } from '../agent/protocol.ts';

export interface ConversationEntry {
  readonly id: ActorId;
  readonly conversation: ConversationKind;
  readonly role: string;
  readonly state: string;
  readonly createdAt: Millis;
  readonly updatedAt: Millis;
}

export interface LinkEntry {
  readonly link: LinkKind;
  readonly source: ActorId;
  readonly target: ActorId;
  readonly event: { readonly actor: ActorId; readonly seq: EventSeq };
  readonly detail: string;
}

export interface DirectoryState {
  readonly seq: EventSeq;
  readonly conversations: readonly ConversationEntry[];
  readonly links: readonly LinkEntry[];
}

export type DirectoryMessage =
  | { readonly kind: 'Record'; readonly at: Millis; readonly record: DirectoryRecord }
  | { readonly kind: 'Resumed'; readonly at: Millis; readonly unanswered: readonly EffectId[] }
  | { readonly kind: 'EffectFailed'; readonly at: Millis; readonly effect: EffectId; readonly failure: EffectFailure };

export type DirectoryEvent =
  | { readonly kind: 'conversation_recorded'; readonly seq: EventSeq; readonly at: Millis; readonly entry: ConversationEntry }
  | { readonly kind: 'link_recorded'; readonly seq: EventSeq; readonly at: Millis; readonly entry: LinkEntry };

function seqOf(value: number): EventSeq {
  if (EventSeq.is(value)) return value;
  throw new Error(`not an event sequence number: ${value}`);
}

function sameLink(a: LinkEntry, b: LinkEntry): boolean {
  // D29: every link corresponds to exactly one event in exactly one log.
  return a.link === b.link && a.source === b.source && a.target === b.target && a.event.actor === b.event.actor && a.event.seq === b.event.seq;
}

function applyDirectory(state: DirectoryState, event: DirectoryEvent): DirectoryState {
  const seq = seqOf(state.seq + 1);
  switch (event.kind) {
    case 'conversation_recorded': {
      const others = state.conversations.filter((entry) => entry.id !== event.entry.id);
      return { ...state, seq, conversations: [...others, event.entry] };
    }
    case 'link_recorded':
      return { ...state, seq, links: [...state.links, event.entry] };
  }
}

function stepDirectory(state: DirectoryState, message: DirectoryMessage): Decision<DirectoryEvent, Effect> {
  if (message.kind !== 'Record') return { events: [], effects: [] };
  const record = message.record;
  switch (record.kind) {
    case 'Conversation': {
      // Delivery is at least once; a record already held is not recorded again.
      if (state.conversations.some((entry) => entry.id === record.id)) return { events: [], effects: [] };
      const entry: ConversationEntry = {
        id: record.id,
        conversation: record.conversation,
        role: record.role,
        state: 'Started',
        createdAt: record.at,
        updatedAt: record.at,
      };
      return { events: [{ kind: 'conversation_recorded', seq: state.seq, at: message.at, entry }], effects: [] };
    }
    case 'State': {
      const existing = state.conversations.find((entry) => entry.id === record.id);
      if (existing === undefined || (existing.state === record.state && existing.updatedAt === record.at)) {
        return { events: [], effects: [] };
      }
      const entry: ConversationEntry = { ...existing, state: record.state, updatedAt: record.at };
      return { events: [{ kind: 'conversation_recorded', seq: state.seq, at: message.at, entry }], effects: [] };
    }
    case 'Link': {
      const entry: LinkEntry = { link: record.link, source: record.source, target: record.target, event: record.event, detail: record.detail };
      if (state.links.some((existing) => sameLink(existing, entry))) return { events: [], effects: [] };
      return { events: [{ kind: 'link_recorded', seq: state.seq, at: message.at, entry }], effects: [] };
    }
  }
}

export const directoryActor: Actor<DirectoryState, DirectoryMessage, DirectoryEvent, Effect> = {
  initial: { seq: seqOf(0), conversations: [], links: [] },
  step: stepDirectory,
  apply: applyDirectory,
  accepts: (_state: DirectoryState, _priority: Priority) => true,
};
