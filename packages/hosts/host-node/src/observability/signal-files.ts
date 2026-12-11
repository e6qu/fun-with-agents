// Signals as files (design 31, OB4): each process that writes signals has a
// set of its own in the configured directory, one file per kind of signal,
// named for the process:
//
//   <role>-<pid>-<started>.logs.jsonl
//   <role>-<pid>-<started>.traces.jsonl
//   <role>-<pid>-<started>.metrics.jsonl
//
// Each line is one OTLP/JSON export request holding one signal, so an
// OpenTelemetry Collector's `otlp_json_file` receiver can read the files as
// they are. A line is appended whole with one synchronous write, so a reader
// sees every signal emitted before it read; no file is held open, so a
// process that opens many sessions holds no descriptor for any of them. Nothing here opens a connection:
// shipping signals anywhere is the Collector's job (OB4).
//
// When an append takes a file past `maxFileBytes`, the file is renamed to the
// next numbered file of its kind (`<role>-<pid>-<started>.logs.1.jsonl`, then
// `.2`, and so on) and an empty one is made in its place at once, as
// logrotate's `create` does: a Collector that listed the file just before the
// rename then opens the new one, rather than finding nothing and logging an
// error. A rename moves whole lines, so no line is lost or split. Past `maxFiles` numbered files of a kind,
// the oldest are deleted. A reader reads a process's numbered files in order,
// then the one being written.

import { Buffer } from 'node:buffer';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { signalTime } from '@fwa/core';
import type { Signal, SignalKind, SignalQuery } from '@fwa/core';
import { otlp } from '@fwa/codec';
import type { Telemetry } from '@fwa/ports';
import { selectSignals } from '@fwa/runtime';

const SIGNAL_KINDS: readonly SignalKind[] = ['Log', 'Span', 'Metric'];

/** The part of a file's name that says which kind of signal it holds. */
const SIGNAL_FILE_PART: { readonly [K in SignalKind]: string } = { Log: 'logs', Span: 'traces', Metric: 'metrics' };

/** The suffix of the file each kind of signal is written to. */
export const SIGNAL_FILE_SUFFIX: { readonly [K in SignalKind]: string } = { Log: '.logs.jsonl', Span: '.traces.jsonl', Metric: '.metrics.jsonl' };

/** A signal file's name: the process's part, the kind, and the number of a rotated file. */
const SIGNAL_FILE_NAME = /^(.+)\.(logs|traces|metrics)(?:\.([1-9][0-9]*))?\.jsonl$/;

interface SignalFileName {
  readonly name: string;
  readonly process: string;
  readonly kind: SignalKind;
  /** The rotated file's number; the file being written has none, and is read after them. */
  readonly rotated: number;
}

function signalFileName(name: string): SignalFileName | undefined {
  const match = SIGNAL_FILE_NAME.exec(name);
  if (match === null) return undefined;
  const [, stem, part, number] = match;
  const kind = SIGNAL_KINDS.find((each) => SIGNAL_FILE_PART[each] === part);
  if (stem === undefined || kind === undefined) return undefined;
  return { name, process: stem, kind, rotated: number === undefined ? Number.POSITIVE_INFINITY : Number(number) };
}

/** The name of a process's rotated file of a kind. */
export function rotatedSignalFile(prefix: string, kind: SignalKind, rotated: number): string {
  return `${prefix}.${SIGNAL_FILE_PART[kind]}.${rotated}.jsonl`;
}

export interface SignalFilesOptions {
  /** The directory the files are in: absolute, made if absent. */
  readonly directory: string;
  /** What the process is (`session`, `sandbox`, `relay`, `cli`), the first part of its files' names. */
  readonly role: string;
  /** When the process started, the last part of its files' names, so a pid used again names other files. */
  readonly startedMs: number;
  /** The build that writes them, the version of each signal's scope. */
  readonly version: string;
  /** When an append takes a file past this many bytes, it is rotated (`observability.maxFileBytes`). */
  readonly maxFileBytes: number;
  /** The most rotated files kept of each kind (`observability.maxFiles`). */
  readonly maxFiles: number;
}

export type SignalFiles = Telemetry & {
  /** The files' common prefix, as a path. */
  readonly prefix: string;
};

/** What a process knows of its own files of one kind: no other process writes them. */
interface KindFiles {
  bytes: number;
  /** The numbers of its rotated files still kept, oldest first. */
  readonly kept: number[];
  next: number;
}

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
  const files = new Map<SignalKind, KindFiles>();
  // Learned on the first signal of a kind: what a process of the same name left, which is nothing unless its pid and start time repeat.
  const filesOf = (kind: SignalKind): KindFiles => {
    const known = files.get(kind);
    if (known !== undefined) return known;
    const path = `${prefix}${SIGNAL_FILE_SUFFIX[kind]}`;
    const kept = readdirSync(options.directory)
      .flatMap((entry) => {
        const parsed = signalFileName(entry);
        return parsed !== undefined && parsed.process === name && parsed.kind === kind && Number.isFinite(parsed.rotated) ? [parsed.rotated] : [];
      })
      .sort((a, b) => a - b);
    const made: KindFiles = { bytes: existsSync(path) ? statSync(path).size : 0, kept, next: (kept.at(-1) ?? 0) + 1 };
    files.set(kind, made);
    return made;
  };
  return {
    prefix,
    emit: (signal) => {
      const path = `${prefix}${SIGNAL_FILE_SUFFIX[signal.kind]}`;
      const line = `${otlp.otlpLine(signal.kind, source, [signal])}\n`;
      const state = filesOf(signal.kind);
      appendFileSync(path, line, { mode: 0o600 });
      state.bytes += Buffer.byteLength(line);
      if (state.bytes <= options.maxFileBytes) return;
      // The file has passed its size: it is renamed whole, and an empty one takes its name at once.
      renameSync(path, rotatedSignalFile(prefix, signal.kind, state.next));
      appendFileSync(path, '', { mode: 0o600 });
      state.kept.push(state.next);
      state.next += 1;
      state.bytes = 0;
      while (state.kept.length > options.maxFiles) {
        const oldest = state.kept.shift();
        if (oldest !== undefined) rmSync(rotatedSignalFile(prefix, signal.kind, oldest), { force: true });
      }
    },
    read: (query) => Promise.resolve(readSignalDirectory(options.directory, query)),
  };
}

/** How many times a reader starts again when files were rotated while it read. */
const READ_ATTEMPTS = 8;

function listDirectory(directory: string): readonly string[] {
  try {
    return readdirSync(directory);
  } catch (cause) {
    // No process has written a signal yet: there are none to read.
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return [];
    throw cause;
  }
}

/** The files of the kinds asked for, kind by kind as asked; in each, process by process, the rotated ones in order and the one being written last. */
function filesToRead(names: readonly string[], kinds: readonly SignalKind[]): readonly SignalFileName[] {
  const parsed = names.flatMap((name) => {
    const file = signalFileName(name);
    return file !== undefined && kinds.includes(file.kind) ? [file] : [];
  });
  return kinds.flatMap((kind) =>
    parsed.filter((file) => file.kind === kind).sort((a, b) => (a.process === b.process ? a.rotated - b.rotated : a.process < b.process ? -1 : 1)),
  );
}

/** The lines of one file, or nothing when it was rotated away or deleted after it was listed. */
function readLines(path: string): readonly string[] | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return undefined;
    throw cause;
  }
  const lines = text.split('\n');
  // What follows the last newline is a line still being written, or nothing.
  lines.pop();
  return lines;
}

/**
 * Every signal in a directory's files that a query picks, oldest first, the
 * last `query.limit` of them. A process's rotated files are read in order,
 * then the one it is writing. A last line not yet ended is one being written,
 * and is not read; any other line that does not parse is an error, naming
 * the file and the line. When a file was rotated or deleted while it was read,
 * the read starts again; if that keeps happening, it is an error.
 */
export function readSignalDirectory(directory: string, query: SignalQuery): readonly Signal[] {
  for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
    const before = listDirectory(directory);
    const signals: Signal[] = [];
    let complete = true;
    for (const file of filesToRead(before, query.kinds)) {
      const path = join(directory, file.name);
      const lines = readLines(path);
      if (lines === undefined) {
        complete = false;
        break;
      }
      for (const [index, line] of lines.entries()) {
        const parsed = otlp.readOtlpLine(line);
        if (!parsed.ok) throw new Error(`${path}:${index + 1}: not an OTLP/JSON export request: at ${parsed.error.path}, expected ${parsed.error.expected}`);
        signals.push(...parsed.value.signals);
      }
    }
    // A rotation while the files were read shows as a numbered file that was not there before: what was
    // read of the file it came from may have missed lines. A new process's files do not matter.
    const after = new Set(listDirectory(directory));
    const known = new Set(before);
    const rotated = [...after].some((name) => !known.has(name) && Number.isFinite(signalFileName(name)?.rotated ?? Number.POSITIVE_INFINITY));
    if (!complete || rotated) continue;
    // Processes write at once; by time is the order they happened in. The sort is stable, so one process's stay in its order.
    signals.sort((a, b) => signalTime(a) - signalTime(b));
    return selectSignals(signals, query);
  }
  throw new Error(`the signal files in ${directory} were rotated while they were read, ${READ_ATTEMPTS} times in a row`);
}
