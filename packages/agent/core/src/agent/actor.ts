// The actor contract (D7, D16, DESIGN 8.4). An actor is a pure state machine:
// `step` decides, `apply` evolves, and state is the fold of `apply` over the
// log. Each host has one runtime that drives it; the contract is the same
// everywhere.

import type { Priority } from './protocol.ts';

export interface Decision<E, F> {
  readonly events: readonly E[];
  readonly effects: readonly F[];
}

export interface Actor<S, M, E, F> {
  readonly initial: S;
  /** Decides. Never performs anything; effects leave as data. */
  readonly step: (state: S, message: M) => Decision<E, F>;
  /** Evolves. Total over events the same actor produced. */
  readonly apply: (state: S, event: E) => S;
  /** Whether the mailbox may hand over a message of this priority in this state: the one selective receive (8.4). */
  readonly accepts: (state: S, priority: Priority) => boolean;
}

export function fold<S, E>(apply: (state: S, event: E) => S, initial: S, events: readonly E[]): S {
  let state = initial;
  for (const event of events) state = apply(state, event);
  return state;
}
