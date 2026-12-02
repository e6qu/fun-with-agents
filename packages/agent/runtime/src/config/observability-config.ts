// The observability section of the configuration (31, OB5): where a process
// writes its signal files, the least level of log each component keeps, and
// which of the three kinds of signal are written at all, and when a file is
// rotated and how many rotated files are kept. Like every setting, each is
// required.

import { LOG_LEVELS, err, ok } from '@fwa/core';
import type { LogLevel, SignalComponent } from '@fwa/core';
import { fields, integer, oneOf, refine, string } from '@fwa/codec';
import type { Codec } from '@fwa/codec';

export type Switch = 'on' | 'off';

export type ComponentLevels = { readonly [C in SignalComponent]: LogLevel };

export interface ObservabilityConfig {
  /**
   * The directory the signal files are written in, one set per process. A
   * relative path is taken from the place of the process that writes: a
   * session's directory, a named sandbox's directory, or the directory of the
   * relay's configuration file. An absolute path puts every process's files in
   * one place.
   */
  readonly directory: string;
  /** The least level of log each component writes. */
  readonly levels: ComponentLevels;
  readonly signals: { readonly logs: Switch; readonly traces: Switch; readonly metrics: Switch };
  /**
   * When an append takes one of a process's files past this many bytes, the
   * file is rotated: renamed to the next numbered file of its kind, and a new
   * one is begun. A line is never split: a file holds whole lines.
   */
  readonly maxFileBytes: number;
  /** The most rotated files kept of each kind for each process. Past this, the oldest are deleted. */
  readonly maxFiles: number;
}

export interface ObservabilitySettings {
  readonly observability: ObservabilityConfig;
}

const level: Codec<LogLevel> = oneOf(LOG_LEVELS);
const onOff: Codec<Switch> = oneOf(['on', 'off']);

// The mapped type makes the compiler require a codec for every component.
const levels: Codec<ComponentLevels> = fields<ComponentLevels>({
  cli: level,
  session: level,
  provider: level,
  egress: level,
  relay: level,
  realm: level,
  sandbox: level,
  server: level,
  decisions: level,
  store: level,
  evals: level,
  host: level,
});

const directory: Codec<string> = refine(
  string,
  // Deno separates the entries of a permission list with commas, and the directory is in one.
  (text) => (text === '' || text.includes(',') || text.includes('\u0000') ? err({ brand: 'SignalDirectory', expected: 'a directory: not empty, with no comma', found: text }) : ok(text)),
  (text) => text,
);

/** A whole number of at least one. */
const positive: Codec<number> = refine(
  integer,
  (value) => (value >= 1 ? ok(value) : err({ brand: 'Integer', expected: 'a whole number of at least 1', found: String(value) })),
  (value) => value,
);

export const observabilityConfig: Codec<ObservabilityConfig> = fields<ObservabilityConfig>(
  {
    directory,
    levels,
    signals: fields({ logs: onOff, traces: onOff, metrics: onOff }),
    maxFileBytes: positive,
    maxFiles: positive,
  },
  {
    directory: 'Where signal files are written. Relative to the directory of the process that writes them.',
    levels: 'The least level of log each component writes: debug, info, warn or error.',
    signals: 'Which signals are written: logs, traces and metrics, each on or off.',
    maxFileBytes: 'When an append takes a signal file past this many bytes, it is renamed to the next numbered file of its kind and a new one is begun. Lines are never split.',
    maxFiles: 'The most numbered (rotated) files kept of each kind for each process; past this the oldest are deleted.',
  },
);
