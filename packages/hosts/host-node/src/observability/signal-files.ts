// Signals as files (design 31, OB4): each process that writes signals has a
// set of its own in the configured directory, one file per kind of signal,
// named for the process:
//
//   <role>-<pid>-<started>.logs.jsonl
//   <role>-<pid>-<started>.traces.jsonl
//   <role>-<pid>-<started>.metrics.jsonl
//
// Each line is one OTLP/JSON export request holding one signal, so an
// OpenTelemetry Collector's `otlpjsonfile` receiver can read the files as
// they are. A line is appended whole with one synchronous write, so a reader
// sees every signal emitted before it read; no file is held open, so a
// process that opens many sessions holds no descriptor for any of them. Nothing here opens a connection:
// shipping signals anywhere is the Collector's job (OB4).

import { appendFileSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { signalTime } from '@fwa/core';
import type { Signal, SignalKind, SignalQuery } from '@fwa/core';
import { otlp } from '@fwa/codec';
import type { Telemetry } from '@fwa/ports';
import { selectSignals } from '@fwa/runtime';

/** The suffix of the file each kind of signal is written to. */
export const SIGNAL_FILE_SUFFIX: { readonly [K in SignalKind]: string } = { Log: '.logs.jsonl', Span: '.traces.jsonl', Metric: '.metrics.jsonl' };

export interface SignalFilesOptions {
  /** The directory the files are in: absolute, made if absent. */
  readonly directory: string;
  /** What the process is (`session`, `sandbox`, `relay`, `cli`), the first part of its files' names. */
  readonly role: string;
  /** When the process started, the last part of its files' names, so a pid used again names other files. */
  readonly startedMs: number;
  /** The build that writes them, the version of each signal's scope. */
  readonly version: string;
}

export type SignalFiles = Telemetry & {
  /** The files' common prefix, as a path. */
  readonly prefix: string;
};

/** Writes this process's signals to its files, and reads every process's from the directory. */
export function signalFiles(options: SignalFilesOptions): SignalFiles {
  // Only the user who runs the agent reads what it did.
  mkdirSync(options.directory, { recursive: true, mode: 0o700 });
  const name = `${options.role}-${process.pid}-${options.startedMs}`;
  const prefix = join(options.directory, name);
  const source: otlp.SignalSource = {
    resource: [
      ['service.name', 'fwa'],
      ['service.instance.id', name],
      ['fwa.role', options.role],
      ['process.pid', process.pid],
    ],
    version: options.version,
  };
  return {
    prefix,
    emit: (signal) => appendFileSync(`${prefix}${SIGNAL_FILE_SUFFIX[signal.kind]}`, `${otlp.otlpLine(signal.kind, source, [signal])}\n`, { mode: 0o600 }),
    read: (query) => Promise.resolve(readSignalDirectory(options.directory, query)),
  };
}

/**
 * Every signal in a directory's files that a query picks, oldest first, the
 * last `query.limit` of them. A last line not yet ended is one being written,
 * and is not read; any other line that does not parse is an error, naming
 * the file and the line.
 */
export function readSignalDirectory(directory: string, query: SignalQuery): readonly Signal[] {
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch (cause) {
    // No process has written a signal yet: there are none to read.
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return [];
    throw cause;
  }
  const signals: Signal[] = [];
  for (const kind of query.kinds) {
    for (const file of names.filter((entry) => entry.endsWith(SIGNAL_FILE_SUFFIX[kind])).sort()) {
      const lines = readFileSync(join(directory, file), 'utf8').split('\n');
      // What follows the last newline is a line still being written, or nothing.
      lines.pop();
      for (const [index, line] of lines.entries()) {
        const parsed = otlp.readOtlpLine(line);
        if (!parsed.ok) throw new Error(`${join(directory, file)}:${index + 1}: not an OTLP/JSON export request: at ${parsed.error.path}, expected ${parsed.error.expected}`);
        signals.push(...parsed.value.signals);
      }
    }
  }
  // Processes write at once; by time is the order they happened in. The sort is stable, so one process's stay in its order.
  signals.sort((a, b) => signalTime(a) - signalTime(b));
  return selectSignals(signals, query);
}
