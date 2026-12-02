// `fwa export --pi-session <file>`: the main agent's conversation as a pi
// session file (pi's `docs/session-format.md`, version 3), one way. pi can
// open the file and go on from it; nothing reads one back into a session here.
//
// The file is a header line, then one entry per line, each the child of the
// one before: a session that was never branched is a single path. Entry ids
// are the log's sequence numbers in hex, so exporting the same log twice
// writes the same file.

import type { AgentEvent } from '@fwa/core';
import { piEntries } from './pi-messages.ts';
import type { Json } from './pi-messages.ts';

/** The pi session format this export writes. */
export const PI_SESSION_VERSION = 3;

function entryId(seq: number): string {
  return seq.toString(16).padStart(8, '0');
}

function iso(at: number): string {
  return new Date(at).toISOString();
}

/**
 * The file's text. `id` names the session (pi takes a UUID), `cwd` is the
 * directory pi is to work in, and `events` is the main agent's whole log.
 * A log with no event has nothing to say when it began, and is refused.
 */
export function piSessionText(id: string, cwd: string, events: readonly AgentEvent[]): string {
  const first = events[0];
  if (first === undefined) throw new Error('the session has no events yet: there is nothing to export');
  const lines: Json[] = [{ type: 'session', version: PI_SESSION_VERSION, id, timestamp: iso(first.at), cwd }];
  let parent: string | null = null;
  for (const entry of piEntries(events)) {
    const id: string = entryId(entry.seq);
    const common = { id, parentId: parent, timestamp: iso(entry.at) };
    lines.push(entry.kind === 'Message' ? { type: 'message', ...common, message: entry.message } : { type: 'model_change', ...common, provider: entry.provider, modelId: entry.modelId });
    parent = id;
  }
  return lines.map((line) => `${JSON.stringify(line)}\n`).join('');
}
