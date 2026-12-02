// The small ports on Node: the clock and timers, and telemetry.

import { Millis } from '@fwa/core';
import type { Telemetry, TelemetryValue, Timers } from '@fwa/runtime';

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

export interface RecordedSpan {
  readonly name: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly attributes: readonly (readonly [string, TelemetryValue])[];
}

/** Spans as newline-delimited JSON, one per line, with OpenTelemetry GenAI attribute names (O5). */
export function lineTelemetry(write: (line: string) => void): Telemetry {
  return {
    span: (name, startMs, endMs, attributes) => {
      const fields = attributes.map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`).join(',');
      write(`{"name":${JSON.stringify(name)},"startMs":${startMs},"durationMs":${endMs - startMs},"attributes":{${fields}}}`);
    },
  };
}

export const silentTelemetry: Telemetry = { span: () => undefined };
