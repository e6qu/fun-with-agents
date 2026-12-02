// The one way the imperative shell writes signals (design 31): an observer
// for one component writes logs, spans and metrics in the OpenTelemetry data
// model to the host's Telemetry port, with the correlation attributes and the
// current span it was made with on every one (OB1, OB2). The core writes
// nothing (OB6).
//
// What is kept, and in what form, is the host's: files on Node and Deno, the
// console in a browser or a Worker. What passes is decided here, once, for
// every host: the level each component keeps, the kinds that are on, and the
// egress redaction, which every signal goes through before a host sees it (OB5).

import { CORRELATION, levelAtLeast, none, signalMatches, some } from '@fwa/core';
import type { LogLevel, Option, Signal, SignalAttribute, SignalComponent, SignalQuery, SpanId, SpanKind, SpanStatus, TraceContext, TraceId } from '@fwa/core';
import { TraceId as TraceIdBrand, SpanId as SpanIdBrand } from '@fwa/core';
import type { Telemetry } from '@fwa/ports';
import type { ObservabilityConfig } from '../config/observability-config.ts';

/** A span that has begun. It is written when it ends, once. */
export interface OpenSpan {
  readonly context: TraceContext;
  readonly startMs: number;
  readonly end: (status: SpanStatus, attributes?: readonly SignalAttribute[]) => void;
}

export interface Observer {
  readonly component: SignalComponent;
  readonly now: () => number;
  /** The span signals from here are written in, if any. */
  readonly trace: Option<TraceContext>;
  readonly log: (level: LogLevel, message: string, attributes?: readonly SignalAttribute[]) => void;
  readonly debug: (message: string, attributes?: readonly SignalAttribute[]) => void;
  readonly info: (message: string, attributes?: readonly SignalAttribute[]) => void;
  readonly warn: (message: string, attributes?: readonly SignalAttribute[]) => void;
  readonly error: (message: string, attributes?: readonly SignalAttribute[]) => void;
  /** Begins a span inside the current one, or a new trace when there is none. */
  readonly start: (name: string, kind: SpanKind, attributes?: readonly SignalAttribute[]) => OpenSpan;
  /** Writes a span that began at `startMs` and ends now. */
  readonly span: (name: string, kind: SpanKind, startMs: number, status: SpanStatus, attributes?: readonly SignalAttribute[]) => TraceContext;
  /** Adds to a counter. */
  readonly count: (name: string, unit: string, value: number, attributes?: readonly SignalAttribute[]) => void;
  /** Says what a quantity is now. */
  readonly gauge: (name: string, unit: string, value: number, attributes?: readonly SignalAttribute[]) => void;
  /** Records one observation of a distribution, in buckets with these upper bounds. */
  readonly histogram: (name: string, unit: string, value: number, bounds: readonly number[], attributes?: readonly SignalAttribute[]) => void;
  /** The same observer, with these attributes on every signal as well. A key given again replaces the earlier value. */
  readonly with: (attributes: readonly SignalAttribute[]) => Observer;
  /** The same observer, writing inside another span. */
  readonly within: (trace: Option<TraceContext>) => Observer;
  /** The same observer, for another component. */
  readonly as: (component: SignalComponent) => Observer;
}

/** The bucket bounds the OpenTelemetry GenAI conventions give for an operation's duration, in seconds. */
export const DURATION_BOUNDS: readonly number[] = [0.01, 0.02, 0.04, 0.08, 0.16, 0.32, 0.64, 1.28, 2.56, 5.12, 10.24, 20.48, 40.96, 81.92];

/** The bucket bounds the OpenTelemetry GenAI conventions give for token counts. */
export const TOKEN_BOUNDS: readonly number[] = [1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216, 67108864];

function hex(bytes: number): string {
  const random = crypto.getRandomValues(new Uint8Array(bytes));
  return [...random].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** A new random trace id (W3C Trace Context). */
export function newTraceId(): TraceId {
  for (;;) {
    const id = hex(16);
    if (TraceIdBrand.is(id)) return id;
  }
}

/** A new random span id. */
export function newSpanId(): SpanId {
  for (;;) {
    const id = hex(8);
    if (SpanIdBrand.is(id)) return id;
  }
}

function merged(base: readonly SignalAttribute[], more: readonly SignalAttribute[]): readonly SignalAttribute[] {
  if (more.length === 0) return base;
  const keys = new Set(more.map(([key]) => key));
  return [...base.filter(([key]) => !keys.has(key)), ...more];
}

/** An observer for `component`, writing to `telemetry`, in no span yet and with no attributes. */
export function observer(telemetry: Telemetry, component: SignalComponent, now: () => number): Observer {
  return make(telemetry, component, now, [], none);
}

function make(telemetry: Telemetry, component: SignalComponent, now: () => number, base: readonly SignalAttribute[], trace: Option<TraceContext>): Observer {
  const log = (level: LogLevel, message: string, attributes: readonly SignalAttribute[] = []): void => {
    telemetry.emit({ kind: 'Log', component, timeMs: now(), level, message, attributes: merged(base, attributes), trace });
  };
  const write = (name: string, kind: SpanKind, context: TraceContext, startMs: number, status: SpanStatus, attributes: readonly SignalAttribute[]): void => {
    telemetry.emit({
      kind: 'Span',
      component,
      name,
      spanKind: kind,
      context,
      parent: trace.kind === 'Some' ? some(trace.value.spanId) : none,
      startMs,
      endMs: now(),
      status,
      attributes,
    });
  };
  const contextHere = (): TraceContext => ({ traceId: trace.kind === 'Some' ? trace.value.traceId : newTraceId(), spanId: newSpanId(), sampled: trace.kind === 'Some' ? trace.value.sampled : true });
  const metric = (name: string, unit: string, point: Extract<Signal, { kind: 'Metric' }>['point'], attributes: readonly SignalAttribute[]): void => {
    telemetry.emit({ kind: 'Metric', component, name, unit, timeMs: now(), attributes: merged(base, attributes), point });
  };
  return {
    component,
    now,
    trace,
    log,
    debug: (message, attributes) => log('debug', message, attributes),
    info: (message, attributes) => log('info', message, attributes),
    warn: (message, attributes) => log('warn', message, attributes),
    error: (message, attributes) => log('error', message, attributes),
    start: (name, kind, attributes = []) => {
      const context = contextHere();
      const startMs = now();
      let ended = false;
      return {
        context,
        startMs,
        end: (status, more = []) => {
          if (ended) return;
          ended = true;
          write(name, kind, context, startMs, status, merged(merged(base, attributes), more));
        },
      };
    },
    span: (name, kind, startMs, status, attributes = []) => {
      const context = contextHere();
      write(name, kind, context, startMs, status, merged(base, attributes));
      return context;
    },
    count: (name, unit, value, attributes = []) => metric(name, unit, { kind: 'Counter', value }, attributes),
    gauge: (name, unit, value, attributes = []) => metric(name, unit, { kind: 'Gauge', value }, attributes),
    histogram: (name, unit, value, bounds, attributes = []) => metric(name, unit, { kind: 'Histogram', value, bounds }, attributes),
    with: (attributes) => make(telemetry, component, now, merged(base, attributes), trace),
    within: (inside) => make(telemetry, component, now, base, inside),
    as: (other) => make(telemetry, other, now, base, trace),
  };
}

/** The correlation attributes (OB1) of what is known, in the order the design lists them. */
export function correlation(ids: {
  readonly session?: string;
  readonly actor?: string;
  readonly turn?: number;
  readonly toolCall?: string;
  readonly egressRequest?: string;
  readonly realmRun?: string;
}): readonly SignalAttribute[] {
  const out: SignalAttribute[] = [];
  if (ids.session !== undefined) out.push([CORRELATION.session, ids.session]);
  if (ids.actor !== undefined) out.push([CORRELATION.actor, ids.actor]);
  if (ids.turn !== undefined) out.push([CORRELATION.turn, ids.turn]);
  if (ids.toolCall !== undefined) out.push([CORRELATION.toolCall, ids.toolCall]);
  if (ids.egressRequest !== undefined) out.push([CORRELATION.egressRequest, ids.egressRequest]);
  if (ids.realmRun !== undefined) out.push([CORRELATION.realmRun, ids.realmRun]);
  return out;
}

// --- what passes --------------------------------------------------------------------------------

/** Replaces every secret value in a text with its marker. */
export type Redact = (text: string) => string;

function redactSignal(signal: Signal, redact: Redact): Signal {
  const attributes = signal.attributes.map(([key, value]): SignalAttribute => [redact(key), typeof value === 'string' ? redact(value) : value]);
  switch (signal.kind) {
    case 'Log':
      return { ...signal, message: redact(signal.message), attributes };
    case 'Span':
      return { ...signal, name: redact(signal.name), status: signal.status.kind === 'Error' ? { kind: 'Error', message: redact(signal.status.message) } : signal.status, attributes };
    case 'Metric':
      return { ...signal, name: redact(signal.name), unit: redact(signal.unit), attributes };
  }
}

/** Whether the configuration keeps a signal: its kind is on, and a log is at its component's level or above. */
export function kept(settings: ObservabilityConfig, signal: Signal): boolean {
  switch (signal.kind) {
    case 'Log':
      return settings.signals.logs === 'on' && levelAtLeast(signal.level, settings.levels[signal.component]);
    case 'Span':
      return settings.signals.traces === 'on';
    case 'Metric':
      return settings.signals.metrics === 'on';
  }
}

/**
 * The host's telemetry behind the configuration and the egress redaction
 * (OB5): a signal the settings do not keep is dropped here, and every text in
 * one that is kept passes `redact` before the host sees it.
 */
export function observed(sink: Telemetry, settings: ObservabilityConfig, redact: Redact): Telemetry {
  return {
    emit: (signal) => {
      if (kept(settings, signal)) sink.emit(redactSignal(signal, redact));
    },
    read: (query) => sink.read(query),
  };
}

/** The last `query.limit` signals that match, oldest first. */
export function selectSignals(signals: Iterable<Signal>, query: SignalQuery): readonly Signal[] {
  const out: Signal[] = [];
  for (const signal of signals) if (signalMatches(signal, query)) out.push(signal);
  return out.slice(Math.max(0, out.length - query.limit));
}

/** Signals kept in memory, the last `limit` of them: for tests, and for a host that keeps no files. */
export function memoryTelemetry(limit: number): Telemetry & { readonly signals: () => readonly Signal[] } {
  const kept: Signal[] = [];
  return {
    emit: (signal) => {
      kept.push(signal);
      if (kept.length > limit) kept.shift();
    },
    read: (query) => Promise.resolve(selectSignals(kept, query)),
    signals: () => [...kept],
  };
}

/** Writes every signal to `sink` as well as to `telemetry`, and reads from `telemetry`. */
export function teeTelemetry(telemetry: Telemetry, sink: (signal: Signal) => void): Telemetry {
  return {
    emit: (signal) => {
      sink(signal);
      telemetry.emit(signal);
    },
    read: (query) => telemetry.read(query),
  };
}

/** Keeps nothing and reads nothing. */
export const discardTelemetry: Telemetry = { emit: () => undefined, read: () => Promise.resolve([]) };
