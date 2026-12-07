// Reading a session without opening it: what `fwa log`, `records` and
// `decisions` print comes from the store alone. Opening the session would
// recover it (K2), which repeats the model calls an interrupted turn had
// unanswered and replays its programs, start a realm, and join a named
// sandbox; none of that is wanted to look at what happened, and the session
// may be open in another process while it is looked at.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseJson, wire } from '@fwa/codec';
import type { ActorId, AgentEvent } from '@fwa/core';
import { recordReport } from '@fwa/runtime';
import type { Store } from '@fwa/ports';
import { openSqliteStoreForReading } from './sqlite-store.ts';

export interface SessionReading {
  /** The agents of the session, each one that has a log. */
  readonly agents: () => readonly ActorId[];
  /** An agent's whole log, in order. */
  readonly events: (agent: ActorId) => readonly AgentEvent[];
  /** The records about the agent itself the session holds (18.1), as `Session.records` gives them. */
  readonly records: () => readonly string[];
}

/** The session in `directory`, for reading. A directory that holds no session is refused, and nothing is made in it. */
export function readSessionStore(directory: string): SessionReading {
  const file = join(directory, 'session.sqlite');
  if (!existsSync(file)) throw new Error(`no session in ${directory}: it holds no session.sqlite`);
  return sessionReading(openSqliteStoreForReading(file));
}

/** A session's store, read as `readSessionStore` reads it; for a reader that closes the store itself (`readSqliteStore`). */
export function sessionReading(store: Store): SessionReading {
  return {
    agents: () => store.listActors().flatMap((record) => (record.kind === 'Agent' ? [record.id] : [])),
    events: (agent) =>
      store.readEvents(agent, 0, Number.MAX_SAFE_INTEGER).map((stored) => {
        const parsed = parseJson(wire.agentEvent, wire.upgradedEventText(stored.body, stored.version));
        if (!parsed.ok) throw new Error(`log of ${agent}: event ${stored.seq} does not parse at ${parsed.error.path}`);
        return parsed.value;
      }),
    records: () => recordReport(store),
  };
}
