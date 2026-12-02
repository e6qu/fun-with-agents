// One process's signals on Node and Deno (design 31): its signal files in
// the configured directory, behind the configuration and the egress
// redaction, samples of its memory, and, for the command line, what also
// goes to standard error.

import { isAbsolute, resolve } from 'node:path';
import process from 'node:process';
import { CORRELATION } from '@fwa/core';
import type { Signal, SignalAttribute, SignalComponent } from '@fwa/core';
import type { Telemetry } from '@fwa/ports';
import { consoleLine, discardTelemetry, observed, observer, teeTelemetry } from '@fwa/runtime';
import type { ObservabilityConfig, Observer, Redact } from '@fwa/runtime';
import { signalFiles } from './signal-files.ts';
import type { RuntimeHost } from '../hosts/runtime-host.ts';
import { repoRoot } from '../session/self-sources.ts';

/**
 * How often a process's memory is sampled. A gauge every ten seconds is
 * enough to see growth over a session and costs one line a sample.
 */
export const MEMORY_SAMPLE_MS = 10_000;

/** Where a relative `observability.directory` is: under the directory of what writes the signals (design 31). */
export function signalDirectory(settings: ObservabilityConfig, base: string): string {
  return isAbsolute(settings.directory) ? settings.directory : resolve(base, settings.directory);
}

export interface ProcessSignalsOptions {
  readonly settings: ObservabilityConfig;
  /** What a relative directory is resolved against: the session's, the sandbox's, or the relay configuration's directory. */
  readonly base: string;
  readonly role: string;
  readonly redact: Redact;
  /** Where every kept signal also goes, after redaction: standard error for `--trace`, or nowhere. */
  readonly also: Telemetry;
  readonly version: string;
  /** Attributes every memory sample carries, such as the session's id. */
  readonly attributes: readonly SignalAttribute[];
  readonly now: () => number;
}

export interface ProcessSignals {
  /** The process's telemetry: what is emitted is filtered, redacted and written; what is read is the directory's. */
  readonly telemetry: Telemetry;
  readonly directory: string;
  readonly observer: (component: SignalComponent) => Observer;
}

export function openProcessSignals(options: ProcessSignalsOptions): ProcessSignals {
  const directory = signalDirectory(options.settings, options.base);
  const files = signalFiles({
    directory,
    role: options.role,
    startedMs: options.now(),
    version: options.version,
    maxFileBytes: options.settings.maxFileBytes,
    maxFiles: options.settings.maxFiles,
  });
  const telemetry = observed(teeTelemetry(files, (signal) => options.also.emit(signal)), options.settings, options.redact);
  return {
    telemetry,
    directory,
    observer: (component) => observer(telemetry, component, options.now).with(options.attributes),
  };
}

/** One sample of this process's memory (OB3): what it holds in all, and of that its heap. */
export function sampleMemory(host: Observer): void {
  const usage = process.memoryUsage();
  host.gauge('process.memory.usage', 'By', usage.rss, [['fwa.memory', 'rss']]);
  host.gauge('process.memory.usage', 'By', usage.heapUsed, [['fwa.memory', 'heap']]);
}

/**
 * Samples memory now and every `MEMORY_SAMPLE_MS`, for a process that runs
 * for long: a server, a named sandbox, a relay. Returns the stop. A sample is
 * never a reason to keep the process alive.
 */
export function sampleMemoryEvery(host: Observer): () => void {
  sampleMemory(host);
  const timer = setInterval(() => sampleMemory(host), MEMORY_SAMPLE_MS);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * What the command line also shows on standard error: with `--trace`, every
 * signal as a line of JSON; otherwise warnings and errors, one line each, as
 * the diagnostics these signals replace were shown.
 */
export function stderrTelemetry(write: (text: string) => void, everything: boolean): Telemetry {
  return {
    emit: (signal: Signal) => {
      if (everything) write(`${consoleLine(signal)}\n`);
      else if (signal.kind === 'Log' && (signal.level === 'warn' || signal.level === 'error')) write(`! ${signal.component}: ${signal.message}\n`);
    },
    read: (query) => discardTelemetry.read(query),
  };
}

/** The build that writes signals, as each signal's scope names it: the commit checked out, when there is one. */
export function buildVersion(host: RuntimeHost): string {
  const commit = host.commit(repoRoot);
  return commit.kind === 'Some' ? commit.value : 'no commit';
}

/** The attributes a session's own process signals carry. */
export function sessionAttributes(session: string): readonly SignalAttribute[] {
  return [[CORRELATION.session, session]];
}
