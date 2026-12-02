// The turns of a root agent, read from its log (30.4): where each began in
// the workspace and where its changes end, so that a user can see what each
// turn changed before rewinding to it.

import type { EventSeq, LayerId, Millis } from '../base/brand.ts';
import type { Option } from '../base/result.ts';
import { none, some } from '../base/result.ts';
import type { AgentEvent } from '../agent/events.ts';

/** Where a turn's changes end: a sealed layer, or the layer the agent writes now. */
export type TurnEnd = { readonly kind: 'Sealed'; readonly layer: LayerId } | { readonly kind: 'Current' } | { readonly kind: 'Unknown'; readonly reason: string };

export interface TurnRecord {
  /** Counted from 1 in the order of the log; a turn keeps its number after a rewind. */
  readonly turn: number;
  /** The input that opened the turn: a rewind to it cuts the conversation from here. */
  readonly fromSeq: EventSeq;
  readonly at: Millis;
  /** What opened it: the user's message, or the mail that opened it. */
  readonly opening: string;
  /** The layer sealed as the turn opened, before anything in it wrote: what a rewind to it goes back to. */
  readonly start: Option<LayerId>;
  readonly end: TurnEnd;
  /** `Undone` once a rewind went back to it or to a turn before it. */
  readonly state: 'Kept' | 'Undone';
}

interface Building {
  turn: number;
  fromSeq: EventSeq;
  at: Millis;
  opening: string;
  start: Option<LayerId>;
  end: TurnEnd | undefined;
  state: 'Kept' | 'Undone';
}

interface Input {
  readonly seq: EventSeq;
  readonly at: Millis;
  readonly text: string;
}

/**
 * Lists the turns of a root agent's log. A turn is known by the snapshot its
 * agent took as it opened (`System` purpose `TurnSnapshot`); a log written
 * with turn snapshots off has none.
 */
export function listTurns(events: readonly AgentEvent[]): readonly TurnRecord[] {
  const turns: Building[] = [];
  // The first input since the agent last came to rest opened the turn that follows it.
  let opening: Input | undefined;
  let lastInput: Input | undefined;
  let snapshotting: Building | undefined;
  let awaitingEnd: Building | undefined;
  const endWith = (end: TurnEnd): void => {
    if (awaitingEnd !== undefined && awaitingEnd.end === undefined) awaitingEnd.end = end;
    awaitingEnd = undefined;
  };
  const input = (event: AgentEvent, text: string): void => {
    lastInput = { seq: event.seq, at: event.at, text };
    if (opening === undefined) opening = lastInput;
  };
  for (const event of events) {
    switch (event.kind) {
      case 'user_message':
        input(event, event.text);
        break;
      case 'mail_in':
        input(event, `mail from ${event.from}`);
        break;
      case 'stopped':
        opening = undefined;
        break;
      case 'tool_call': {
        if (event.ref.kind !== 'System' || event.ref.purpose !== 'TurnSnapshot') break;
        const from = opening ?? lastInput ?? { seq: event.seq, at: event.at, text: '' };
        const turn: Building = { turn: turns.length + 1, fromSeq: from.seq, at: from.at, opening: from.text, start: none, end: undefined, state: 'Kept' };
        turns.push(turn);
        snapshotting = turn;
        break;
      }
      case 'layer_changed':
        if (snapshotting !== undefined && event.cause === 'Snapshot') {
          snapshotting.start = some(event.sealed);
          // The layer a turn opened on is where the turn before it ended.
          endWith({ kind: 'Sealed', layer: event.sealed });
          awaitingEnd = snapshotting;
          snapshotting = undefined;
        }
        break;
      case 'tool_result':
        if (event.ref.kind === 'System' && event.ref.purpose === 'TurnSnapshot' && snapshotting !== undefined) {
          // The snapshot failed: neither this turn's start nor the last one's end is known.
          endWith({ kind: 'Unknown', reason: `the snapshot that opened turn ${snapshotting.turn} failed` });
          awaitingEnd = snapshotting;
          snapshotting = undefined;
        }
        break;
      case 'workspace_moved':
        endWith({ kind: 'Sealed', layer: event.move.before });
        if (event.move.kind === 'Rewound') {
          const back = event.move.turn;
          for (const turn of turns) if (turn.turn >= back) turn.state = 'Undone';
        }
        break;
      default:
        break;
    }
  }
  return turns.map((turn) => ({
    turn: turn.turn,
    fromSeq: turn.fromSeq,
    at: turn.at,
    opening: turn.opening,
    start: turn.start,
    end: turn.end ?? (turn === awaitingEnd ? { kind: 'Current' } : { kind: 'Unknown', reason: 'its end was not recorded' }),
    state: turn.state,
  }));
}

/** The latest import the log records (30.1): what `fwa diff` and `fwa export` compare against. */
export function latestImport(events: readonly AgentEvent[]): Option<Extract<AgentEvent, { readonly kind: 'workspace_moved' }>> {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event !== undefined && event.kind === 'workspace_moved' && event.move.kind === 'Imported') return some(event);
  }
  return none;
}
