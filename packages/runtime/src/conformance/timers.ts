// The conformance suite of the Timers port (5.2): the clock the shell stamps
// events with, and the wakeups that end deadlines (K4). A wakeup is never
// early, fires once, never inside the call that set it, and not at all once
// cancelled. How late it may be is the host's business; the waits here are
// generous so that a busy machine does not fail them.

import { Millis } from '@fwa/core';
import type { Timers } from '../ports/ports.ts';
import { caseList, check, equal } from './expect.ts';
import type { ConformanceCase } from './expect.ts';

/** How long a case waits for a wakeup it expects, at most. */
const PATIENCE_MS = 5_000;

function pause(timers: Timers, ms: number): Promise<void> {
  return new Promise((resolve) => {
    timers.after(ms, resolve);
  });
}

/** Waits until `done` holds, by the port's own wakeups. */
async function until(timers: Timers, done: () => boolean, what: string): Promise<void> {
  const started = timers.now();
  while (!done()) {
    if (timers.now() - started > PATIENCE_MS) throw new Error(`${what} did not happen within ${PATIENCE_MS} ms`);
    await pause(timers, 10);
  }
}

export function timersConformanceCases(timers: Timers): readonly ConformanceCase[] {
  const { cases, add } = caseList();

  add('Timers: the clock is milliseconds since 1970, the time of day, and does not go back between two calls', () => {
    const first = timers.now();
    const second = timers.now();
    check(Millis.is(first), 'a valid time');
    check(second >= first, 'the second reading is not before the first');
    // Two clocks of one machine: they agree to within a second.
    check(Math.abs(first - Date.now()) < 1_000, `the time of day (got ${first}, the platform says ${Date.now()})`);
  });

  add('Timers: a wakeup fires once, not early, and never inside the call that set it', async () => {
    const fired: number[] = [];
    const started = timers.now();
    timers.after(60, () => fired.push(timers.now()));
    equal(fired.length, 0, 'not fired inside after()');
    const zero: string[] = [];
    timers.after(0, () => zero.push('fired'));
    equal(zero.length, 0, 'a delay of zero is not fired inside after() either');
    await until(timers, () => fired.length === 1 && zero.length === 1, 'the wakeups');
    // A timer may be a little early by the wall clock where the platform rounds; never by more than its granularity.
    check((fired[0] ?? 0) - started >= 59, `not early (fired after ${(fired[0] ?? 0) - started} ms)`);
    await pause(timers, 120);
    equal(fired.length, 1, 'fired once');
  });

  add('Timers: wakeups fire in the order of their times', async () => {
    const order: string[] = [];
    timers.after(90, () => order.push('third'));
    timers.after(10, () => order.push('first'));
    timers.after(50, () => order.push('second'));
    await until(timers, () => order.length === 3, 'three wakeups');
    equal(order, ['first', 'second', 'third'], 'the order');
  });

  add('Timers: a cancelled wakeup never fires; cancelling twice or after it fired does nothing', async () => {
    const fired: string[] = [];
    const cancel = timers.after(30, () => fired.push('cancelled'));
    const late = timers.after(10, () => fired.push('kept'));
    cancel();
    cancel();
    await until(timers, () => fired.length === 1, 'the kept wakeup');
    late();
    await pause(timers, 80);
    equal(fired, ['kept'], 'only the wakeup that was not cancelled');
  });

  return cases;
}
