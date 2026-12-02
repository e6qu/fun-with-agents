// The small ports on Node: the clock and timers, and where else signals go.

import { Millis } from '@fwa/core';
import type { Telemetry, Timers } from '@fwa/ports';
import { discardTelemetry } from '@fwa/runtime';

export const nodeTimers: Timers = {
  now: () => {
    const value = Date.now();
    if (Millis.is(value)) return value;
    throw new Error('the system clock returned a time before 1970');
  },
  after: (delayMs, fire) => {
    const handle = setTimeout(fire, delayMs);
    return () => clearTimeout(handle);
  },
};

/** Signals that go nowhere but the session's own files: a session opened with no other place for them. */
export const silentTelemetry: Telemetry = discardTelemetry;
