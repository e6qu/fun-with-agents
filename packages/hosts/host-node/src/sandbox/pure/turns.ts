// Whose program a named sandbox's realm runs next (section 28). The realm runs
// one program at a time; the sandbox process holds the programs its sessions
// ask for and hands the realm one when it is free, taking the sessions in
// turn, so one session's queue of programs cannot keep another's waiting
// behind all of it. A session's own programs keep the order it asked for them.

import { none, some } from '@fwa/core';
import type { Option } from '@fwa/core';

/** A program waiting for its turn, and the session (member) that asked for it. */
export interface Waiting<T> {
  readonly member: string;
  readonly item: T;
}

export interface Turn<T> {
  readonly chosen: Waiting<T>;
  /** What still waits, in the order it arrived. */
  readonly rest: readonly Waiting<T>[];
}

/**
 * The next program to run. `ring` is the sandbox's members in a fixed order,
 * and `last` the member whose program ran last: the first member after it in
 * the ring with a program waiting is served, its oldest program first. A
 * waiting program of a member the ring does not name is served before the
 * rest, so nothing waits for ever.
 */
export function nextTurn<T>(waiting: readonly Waiting<T>[], ring: readonly string[], last: Option<string>): Option<Turn<T>> {
  if (waiting.length === 0) return none;
  const stranger = waiting.findIndex((entry) => !ring.includes(entry.member));
  const after = last.kind === 'Some' ? ring.indexOf(last.value) + 1 : 0;
  let index = stranger;
  for (let step = 0; index < 0 && step < ring.length; step++) {
    const member = ring[(after + step) % ring.length];
    index = waiting.findIndex((entry) => entry.member === member);
  }
  const chosen = waiting[index];
  if (chosen === undefined) return none;
  return some({ chosen, rest: [...waiting.slice(0, index), ...waiting.slice(index + 1)] });
}
