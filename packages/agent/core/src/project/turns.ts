// The turns of a root agent, read from its log (30.4): where each began in
// the workspace and where its changes end, so that a user can see what each
// turn changed before rewinding to it.

import type { EventSeq, LayerId, Millis } from '../base/brand.ts';
import type { Option } from '../base/result.ts';
import { none, some } from '../base/result.ts';
import type { AgentEvent } from '../agent/events.ts';
import type { CallRef } from '../agent/protocol.ts';

/** Where a turn's changes end: a sealed layer, or the layer the agent writes now. */
export type TurnEnd = { readonly kind: 'Sealed'; readonly layer: LayerId } | { readonly kind: 'Current' } | { readonly kind: 'Unknown'; readonly reason: string };

export interface TurnRecord {
  /** Counted from 1 in the order of the log, as the agent counts its user turns; a turn keeps its number after a rewind. */
  readonly turn: number;
  /** The input that opened the turn: a rewind to it cuts the conversation from here. */
  readonly fromSeq: EventSeq;
  readonly at: Millis;
  /** What opened it: the user's message, or the mail that opened it. */
  readonly opening: string;
  /**
   * The layer sealed as the turn opened, before anything in it wrote: what a
   * rewind to it goes back to. None when no snapshot was taken (30.4): turn
   * snapshots were off, the interval had not passed, or the snapshot failed.
   */
  readonly start: Option<LayerId>;
  /** Where the changes counted from `start` end. Only a turn with a start has one. */
  readonly end: TurnEnd;
  /**
   * The last turn those changes belong to. A turn that was not snapshotted
   * is counted in with the snapshotted turn before it, so this is past `turn`
   * when the turns after it have no snapshot of their own.
   */
  readonly through: number;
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
  through: number;
  state: 'Kept' | 'Undone';
}

/**
 * Lists every turn of a root agent's log. A turn opens as the agent's own
 * reducer opens one: input that reaches the agent at rest, or the first
 * message while a summary for a model change is written. Its snapshot is the
 * `TurnSnapshot` call the agent made while the turn was the latest.
 */
export function listTurns(events: readonly AgentEvent[]): readonly TurnRecord[] {
  const turns: Building[] = [];
  // How the agent rests: `Idle` before its first turn, or how it last stopped. `Running` while a turn is open.
  let rest: 'Idle' | 'Completed' | 'Stopped' | 'Running' = 'Idle';
  // While a summary for a model change is written, the first message opens the next turn (8.6).
  let switching = false;
  // Input that came during a turn and no model request has shown yet.
  let unseen = false;
  let snapshotting: Building | undefined;
  let awaitingEnd: Building | undefined;
  const endWith = (end: TurnEnd): void => {
    if (awaitingEnd !== undefined && awaitingEnd.end === undefined) {
      awaitingEnd.end = end;
      awaitingEnd.through = turns.length - (end.kind === 'Sealed' && snapshotting !== undefined ? 1 : 0);
    }
    awaitingEnd = undefined;
  };
  const open = (event: AgentEvent, text: string): void => {
    turns.push({ turn: turns.length + 1, fromSeq: event.seq, at: event.at, opening: text, start: none, end: undefined, through: turns.length + 1, state: 'Kept' });
    rest = 'Running';
  };
  for (const event of events) {
    switch (event.kind) {
      case 'user_message':
        if (rest !== 'Running') {
          open(event, event.text);
          unseen = false;
        } else if (switching && !unseen) {
          open(event, event.text);
          unseen = true;
        } else {
          unseen = true;
        }
        break;
      case 'mail_in':
        if (rest === 'Idle' || rest === 'Completed') {
          open(event, `mail from ${event.from}`);
          unseen = false;
        } else if (rest === 'Running') {
          unseen = true;
        }
        break;
      case 'model_call':
        rest = 'Running';
        if (event.purpose === 'Summary') {
          switching = event.switchTo.kind === 'SwitchTo';
        } else {
          switching = false;
          unseen = false;
        }
        break;
      case 'epoch_start':
        switching = false;
        break;
      case 'stopped':
        rest = event.reason.kind === 'Completed' ? 'Completed' : 'Stopped';
        switching = false;
        unseen = false;
        break;
      case 'tool_call': {
        if (event.ref.kind !== 'System' || event.ref.purpose !== 'TurnSnapshot') break;
        const latest = turns[turns.length - 1];
        // A log that holds a snapshot before any turn opened is not one this reads; it is left out.
        if (latest !== undefined && latest.start.kind === 'None') snapshotting = latest;
        break;
      }
      case 'layer_changed':
        if (snapshotting !== undefined && event.cause === 'Snapshot') {
          // The layer a turn opened on is where the changes counted before it end.
          endWith({ kind: 'Sealed', layer: event.sealed });
          snapshotting.start = some(event.sealed);
          awaitingEnd = snapshotting;
          snapshotting = undefined;
        }
        break;
      case 'tool_result':
        if (event.ref.kind === 'System' && event.ref.purpose === 'TurnSnapshot' && snapshotting !== undefined) {
          // The snapshot failed: the changes counted before it have no known end, and this turn no start.
          endWith({ kind: 'Unknown', reason: `the snapshot that opened turn ${snapshotting.turn} failed` });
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
    end: endOf(turn, awaitingEnd),
    through: turn === awaitingEnd && turn.end === undefined ? turns.length : turn.through,
    state: turn.state,
  }));
}

function endOf(turn: Building, awaitingEnd: Building | undefined): TurnEnd {
  if (turn.end !== undefined) return turn.end;
  if (turn.start.kind === 'None') return { kind: 'Unknown', reason: 'no snapshot was taken as it opened' };
  return turn === awaitingEnd ? { kind: 'Current' } : { kind: 'Unknown', reason: 'its end was not recorded' };
}

/** The turns nearest `turn`, one before and one after, that have a snapshot to go back to and were not undone. */
export function nearestRewindable(turns: readonly TurnRecord[], turn: number, usable: (record: TurnRecord) => boolean): { readonly before: Option<number>; readonly after: Option<number> } {
  let before: Option<number> = none;
  let after: Option<number> = none;
  for (const record of turns) {
    if (record.state !== 'Kept' || record.start.kind === 'None' || !usable(record)) continue;
    if (record.turn < turn) before = some(record.turn);
    if (record.turn > turn && after.kind === 'None') after = some(record.turn);
  }
  return { before, after };
}

/** A snapshot an agent took with its `snapshot` tool: the label it gave and the layer that was sealed. */
export interface AgentSnapshot {
  readonly label: string;
  readonly layer: LayerId;
  /** The event that recorded it. */
  readonly seq: EventSeq;
}

function sameRef(a: CallRef, b: CallRef): boolean {
  switch (a.kind) {
    case 'Model':
      return b.kind === 'Model' && a.call === b.call;
    case 'Code':
      return b.kind === 'Code' && a.execution === b.execution && a.index === b.index;
    case 'System':
      return b.kind === 'System' && a.purpose === b.purpose && a.index === b.index;
  }
}

/**
 * The snapshots an agent took with its own `snapshot` tool, oldest first. The
 * answer to such a call records the sealed layer (`layer_changed`) just before
 * the call's result; a turn's snapshot, or the one a spawn takes, is not the
 * agent's own and is left out.
 */
export function agentSnapshots(events: readonly AgentEvent[]): readonly AgentSnapshot[] {
  const asked: { readonly ref: CallRef; readonly label: string }[] = [];
  const found: AgentSnapshot[] = [];
  let sealed: { readonly layer: LayerId; readonly seq: EventSeq } | undefined;
  for (const event of events) {
    const justSealed = sealed;
    sealed = undefined;
    switch (event.kind) {
      case 'tool_call':
        if (event.ref.kind !== 'System' && event.invocation.kind === 'File' && event.invocation.op.kind === 'Snapshot') asked.push({ ref: event.ref, label: event.invocation.op.label });
        break;
      case 'layer_changed':
        if (event.cause === 'Snapshot') sealed = { layer: event.sealed, seq: event.seq };
        break;
      case 'tool_result': {
        const index = asked.findIndex((entry) => sameRef(entry.ref, event.ref));
        if (index < 0) break;
        const entry = asked[index];
        asked.splice(index, 1);
        if (entry !== undefined && justSealed !== undefined && event.outcome.kind === 'Succeeded') found.push({ label: entry.label, layer: justSealed.layer, seq: justSealed.seq });
        break;
      }
      default:
        break;
    }
  }
  return found;
}

/** The latest import the log records (30.1): what `fwa diff` and `fwa export` compare against. */
export function latestImport(events: readonly AgentEvent[]): Option<Extract<AgentEvent, { readonly kind: 'workspace_moved' }>> {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event !== undefined && event.kind === 'workspace_moved' && event.move.kind === 'Imported') return some(event);
  }
  return none;
}
