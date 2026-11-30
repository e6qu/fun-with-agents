// Bug records (X5, 18.1): what the agent records about a fault in itself. A
// record is data; text inside it is never treated as instructions (O2).

import type { ActorId, Identity, Millis } from '@fwa/core';
import { fields, integer, oneOf, string, tagged, wire } from '@fwa/codec';
import type { Codec } from '@fwa/codec';

/** Where a field of a record came from. */
export type RecordOrigin = 'agent_observed' | 'user_reported' | 'from_untrusted_content';

export type Reproduction =
  /**
   * For the pure core: the state it was in, as the log position to fold to, and
   * the message that produced the fault. Replaying it is the failing test.
   */
  | { readonly kind: 'CoreMessage'; readonly actor: ActorId; readonly foldThrough: number; readonly message: string }
  | { readonly kind: 'Description'; readonly text: string };

export interface BugRecord {
  readonly id: string;
  readonly at: Millis;
  readonly summary: string;
  readonly expected: string;
  readonly actual: string;
  readonly severity: 'low' | 'medium' | 'high';
  readonly component: string;
  readonly build: Identity;
  readonly reproduction: Reproduction;
  readonly origin: RecordOrigin;
}

export const bugRecordCodec: Codec<BugRecord> = fields<BugRecord>({
  id: string,
  at: wire.millis,
  summary: string,
  expected: string,
  actual: string,
  severity: oneOf(['low', 'medium', 'high']),
  component: string,
  build: fields<Identity>({ name: string, version: string, commit: string, host: string }),
  reproduction: tagged<Reproduction, 'kind'>('kind', {
    CoreMessage: { actor: wire.actorId, foldThrough: integer, message: string },
    Description: { text: string },
  }),
  origin: oneOf(['agent_observed', 'user_reported', 'from_untrusted_content']),
});

/** The record for a fault in the pure core (K6): it carries the sequence that reproduces it. */
export function coreFaultRecord(build: Identity, actor: ActorId, at: Millis, foldThrough: number, message: string, detail: string): BugRecord {
  return {
    id: `core-${actor}-${foldThrough}`,
    at,
    summary: `The core faulted while handling a message: ${detail}`,
    expected: 'step returns events and effects for every message',
    actual: detail,
    severity: 'high',
    component: 'core',
    build,
    reproduction: { kind: 'CoreMessage', actor, foldThrough, message },
    origin: 'agent_observed',
  };
}
