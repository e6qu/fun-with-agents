// Signals on a console (OB1): the browser and Cloudflare hosts have no files
// of their own to write, and write each signal to their console instead, as
// one line of JSON with the same fields the files and `fwa logs` have. The
// last few are also kept in memory, for `self_traces`, `self_metrics` and the
// client protocol's signal request to read.

import { otlp } from '@fwa/codec';
import type { Signal } from '@fwa/core';
import type { Telemetry } from '@fwa/ports';
import { memoryTelemetry, teeTelemetry } from './observer.ts';

/** The parts of a console that are written to. */
export interface ConsoleLike {
  readonly log: (line: string) => void;
  readonly warn: (line: string) => void;
  readonly error: (line: string) => void;
}

/** One signal as the line a console is given. */
export function consoleLine(signal: Signal): string {
  return otlp.signal.encode(signal);
}

export function consoleTelemetry(output: ConsoleLike, keep: number): Telemetry {
  return teeTelemetry(memoryTelemetry(keep), (signal) => {
    const line = consoleLine(signal);
    if (signal.kind === 'Log' && signal.level === 'error') output.error(line);
    else if (signal.kind === 'Log' && signal.level === 'warn') output.warn(line);
    else output.log(line);
  });
}
