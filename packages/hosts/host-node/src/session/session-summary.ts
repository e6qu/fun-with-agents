// A session as a list of sessions shows it (design 32.6), read without opening
// it, as `read-session.ts` does: its first message, its last event, whether it
// is at rest, and the named sandbox it was made in. Only the ends of the main
// agent's log are read, so a long session is listed as fast as a short one.

import { join } from 'node:path';
import { parseJson, wire } from '@fwa/codec';
import type { AgentEvent, Option } from '@fwa/core';
import { MAIN_AGENT } from '@fwa/runtime';
import type { Store } from '@fwa/ports';
import { readSqliteStore } from './sqlite-store.ts';

/** The key under which a session made in a named sandbox records it: "<sandbox id> <name>" (`open-session.ts`). */
const SANDBOX_KEY = 'sandbox';

/** How many events are read at once from either end of the log. */
const CHUNK = 64;

export interface SessionSummary {
  /** The start of its first message, on one line; empty when there is none. */
  readonly title: string;
  readonly lastAt: Option<number>;
  /** False when its main agent's log ends mid-turn: a message came after its last stop, or it began and never stopped. */
  readonly atRest: boolean;
  /** The named sandbox it was made in, by name; none for a sandbox of its own. */
  readonly sandbox: Option<string>;
}

/** The named sandbox the session in `directory` was made in, by name, read without reading its log. */
export function recordedSandbox(directory: string): Option<string> {
  return readSqliteStore(join(directory, 'session.sqlite'), sandboxOf);
}

function sandboxOf(store: Store): Option<string> {
  const recorded = store.getValue(SANDBOX_KEY);
  return recorded.kind === 'Some' ? { kind: 'Some', value: recorded.value.slice(recorded.value.indexOf(' ') + 1) } : { kind: 'None' };
}

/** The session in `directory`, summarised from its store, read only. `titleLength` caps the title. */
export function summariseSession(directory: string, titleLength: number): SessionSummary {
  return readSqliteStore(join(directory, 'session.sqlite'), (store) => summary(store, directory, titleLength));
}

function summary(store: Store, directory: string, titleLength: number): SessionSummary {
  const parse = (body: string, version: number, seq: number): AgentEvent => {
    const parsed = parseJson(wire.agentEvent, wire.upgradedEventText(body, version));
    if (!parsed.ok) throw new Error(`the log of ${MAIN_AGENT} in ${directory}: event ${seq} does not parse at ${parsed.error.path}`);
    return parsed.value;
  };
  const read = (from: number, through: number): readonly AgentEvent[] => store.readEvents(MAIN_AGENT, from, through).map((stored) => parse(stored.body, stored.version, stored.seq));
  const last = store.lastSeq(MAIN_AGENT);
  const sandbox = sandboxOf(store);
  if (last.kind === 'None') return { title: '', lastAt: { kind: 'None' }, atRest: true, sandbox };

  let title = '';
  for (let from = 0; from <= last.value && title === ''; from += CHUNK) {
    const first = read(from, Math.min(from + CHUNK - 1, last.value)).find((event) => event.kind === 'user_message');
    if (first !== undefined && first.kind === 'user_message') title = oneLine(first.text, titleLength);
    // A first message is near the start; past a few chunks there is none worth looking further for.
    if (from >= CHUNK * 4) break;
  }
  const end = read(last.value, last.value)[0];
  return { title, lastAt: end === undefined ? { kind: 'None' } : { kind: 'Some', value: end.at }, atRest: endsAtRest(read, last.value), sandbox };
}

/**
 * Whether the log ends at rest, as `fwa sessions list` says it, read back from its end: a stop with no message
 * after it is at rest. What follows a stop without a message (a switch of model, a hook told that the turn ended)
 * is not a turn. A log with no stop is at rest only while it has neither a message nor a model call.
 */
function endsAtRest(read: (from: number, through: number) => readonly AgentEvent[], last: number): boolean {
  let modelCalled = false;
  for (let through = last; through >= 0; through -= CHUNK) {
    const events = read(Math.max(0, through - CHUNK + 1), through);
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const kind = events[index]?.kind;
      if (kind === 'user_message') return false;
      if (kind === 'stopped') return true;
      if (kind === 'model_call') modelCalled = true;
    }
  }
  return !modelCalled;
}

function oneLine(text: string, length: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= length ? flat : `${flat.slice(0, length - 1)}…`;
}
