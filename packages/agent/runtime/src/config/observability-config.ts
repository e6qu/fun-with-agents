// The observability section of the configuration (31, OB5): where a process
// writes its signal files, the least level of log each component keeps, and
// which of the three kinds of signal are written at all. Like every setting,
// each is required.

import { LOG_LEVELS, err, ok } from '@fwa/core';
import type { LogLevel, SignalComponent } from '@fwa/core';
import { fields, oneOf, refine, string } from '@fwa/codec';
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

export const observabilityConfig: Codec<ObservabilityConfig> = fields<ObservabilityConfig>(
  {
    directory,
    levels,
    signals: fields({ logs: onOff, traces: onOff, metrics: onOff }),
  },
  {
    directory: 'Where signal files are written. Relative to the directory of the process that writes them.',
    levels: 'The least level of log each component writes: debug, info, warn or error.',
    signals: 'Which signals are written: logs, traces and metrics, each on or off.',
  },
);
