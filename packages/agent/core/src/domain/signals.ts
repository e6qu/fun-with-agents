// Signals in the OpenTelemetry data model (design 31, OB1 to OB3): logs, spans
// and metrics that the imperative shell writes about its own work. The core
// writes none (OB6); these are only their shapes, the W3C trace context they
// carry, and the pure rules for choosing and summing them.

import { none, some } from '../base/result.ts';
import type { NonEmptyArray, Option } from '../base/result.ts';
import type { Brand } from '../base/brand.ts';

/** 32 lowercase hexadecimal digits, not all zero (W3C Trace Context). */
export type TraceId = Brand<string, 'TraceId'>;
/** 16 lowercase hexadecimal digits, not all zero (W3C Trace Context). */
export type SpanId = Brand<string, 'SpanId'>;

function hexId<Name extends string>(digits: number): (text: string) => text is Brand<string, Name> {
  const pattern = new RegExp(`^[0-9a-f]{${digits}}$`);
  const zero = '0'.repeat(digits);
  return (text: string): text is Brand<string, Name> => pattern.test(text) && text !== zero;
}

export const TraceId = { is: hexId<'TraceId'>(32) };
export const SpanId = { is: hexId<'SpanId'>(16) };

/** Where a signal sits in a trace: the trace, the span that is current, and whether the trace is recorded. */
export interface TraceContext {
  readonly traceId: TraceId;
  readonly spanId: SpanId;
  readonly sampled: boolean;
}

/** A `traceparent` header value of version 00 (W3C Trace Context, level 1). */
export function formatTraceparent(context: TraceContext): string {
  return `00-${context.traceId}-${context.spanId}-${context.sampled ? '01' : '00'}`;
}

/**
 * Reads a `traceparent` value. W3C Trace Context says a receiver that cannot
 * read one starts a new trace, so a value that is not one is `None`, not an
 * error. A later version is read for the fields version 00 has.
 */
export function parseTraceparent(text: string): Option<TraceContext> {
  const match = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/.exec(text.trim());
  if (match === null) return none;
  const [, version, traceId, spanId, flags, rest] = match;
  if (version === undefined || traceId === undefined || spanId === undefined || flags === undefined) return none;
  if (version === 'ff' || (version === '00' && rest !== undefined)) return none;
  if (!TraceId.is(traceId) || !SpanId.is(spanId)) return none;
  return some({ traceId, spanId, sampled: (Number.parseInt(flags, 16) & 1) === 1 });
}

/** The parts of the harness a signal can come from (31). `host` is what a host does for itself. */
export type SignalComponent = 'cli' | 'session' | 'provider' | 'egress' | 'relay' | 'realm' | 'sandbox' | 'server' | 'decisions' | 'store' | 'evals' | 'host';

export const SIGNAL_COMPONENTS: NonEmptyArray<SignalComponent> = ['cli', 'session', 'provider', 'egress', 'relay', 'realm', 'sandbox', 'server', 'decisions', 'store', 'evals', 'host'];

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export const LOG_LEVELS: NonEmptyArray<LogLevel> = ['debug', 'info', 'warn', 'error'];

/** Whether a record at `level` is kept where `threshold` is the least that is. */
export function levelAtLeast(level: LogLevel, threshold: LogLevel): boolean {
  return LOG_LEVELS.indexOf(level) >= LOG_LEVELS.indexOf(threshold);
}

export type SignalValue = string | number | boolean;

/** One attribute: an OpenTelemetry key and its value. */
export type SignalAttribute = readonly [string, SignalValue];

/**
 * The names of the correlation attributes (OB1). Every signal carries those of
 * them that apply: the session, the agent (actor), its turn, the tool call,
 * the egress request and the realm run it belongs to.
 */
export const CORRELATION = {
  session: 'session.id',
  actor: 'gen_ai.agent.id',
  turn: 'fwa.turn',
  toolCall: 'gen_ai.tool.call.id',
  egressRequest: 'fwa.egress.request.id',
  realmRun: 'fwa.realm.run.id',
} as const;

export type SpanKind = 'Internal' | 'Server' | 'Client';

export type SpanStatus = { readonly kind: 'Unset' } | { readonly kind: 'Ok' } | { readonly kind: 'Error'; readonly message: string };

/** One measurement. A counter's value is what it grew by (a delta); a histogram's is one observation. */
export type MetricPoint =
  | { readonly kind: 'Counter'; readonly value: number }
  | { readonly kind: 'Gauge'; readonly value: number }
  | { readonly kind: 'Histogram'; readonly value: number; readonly bounds: readonly number[] };

export type Signal =
  | {
      readonly kind: 'Log';
      readonly component: SignalComponent;
      readonly timeMs: number;
      readonly level: LogLevel;
      readonly message: string;
      readonly attributes: readonly SignalAttribute[];
      /** The span that was current when it was written. */
      readonly trace: Option<TraceContext>;
    }
  | {
      readonly kind: 'Span';
      readonly component: SignalComponent;
      readonly name: string;
      readonly spanKind: SpanKind;
      /** This span's own trace and span id. */
      readonly context: TraceContext;
      readonly parent: Option<SpanId>;
      readonly startMs: number;
      readonly endMs: number;
      readonly status: SpanStatus;
      readonly attributes: readonly SignalAttribute[];
    }
  | {
      readonly kind: 'Metric';
      readonly component: SignalComponent;
      readonly name: string;
      /** UCUM, as OpenTelemetry writes units: `s`, `By`, `{token}`. */
      readonly unit: string;
      readonly timeMs: number;
      readonly attributes: readonly SignalAttribute[];
      readonly point: MetricPoint;
    };

export type SignalKind = Signal['kind'];

/** When a signal happened: a span by its end. */
export function signalTime(signal: Signal): number {
  return signal.kind === 'Span' ? signal.endMs : signal.timeMs;
}

export function attributeOf(attributes: readonly SignalAttribute[], key: string): Option<SignalValue> {
  const found = attributes.find(([name]) => name === key);
  return found === undefined ? none : some(found[1]);
}

/**
 * Which signals a reader wants (OB6): of these kinds, of this session, agent
 * and component, logs at this level or above, between these times (in
 * milliseconds, both ends included), the last `limit` of them.
 */
export interface SignalQuery {
  readonly kinds: NonEmptyArray<SignalKind>;
  readonly session: Option<string>;
  readonly agent: Option<string>;
  readonly component: Option<SignalComponent>;
  readonly level: Option<LogLevel>;
  readonly since: Option<number>;
  readonly until: Option<number>;
  readonly limit: number;
}

function sameText(attributes: readonly SignalAttribute[], key: string, wanted: Option<string>): boolean {
  if (wanted.kind === 'None') return true;
  const value = attributeOf(attributes, key);
  return value.kind === 'Some' && String(value.value) === wanted.value;
}

export function signalMatches(signal: Signal, query: SignalQuery): boolean {
  if (!query.kinds.includes(signal.kind)) return false;
  if (query.component.kind === 'Some' && signal.component !== query.component.value) return false;
  if (query.level.kind === 'Some' && (signal.kind !== 'Log' || !levelAtLeast(signal.level, query.level.value))) return false;
  const time = signalTime(signal);
  if (query.since.kind === 'Some' && time < query.since.value) return false;
  if (query.until.kind === 'Some' && time > query.until.value) return false;
  return sameText(signal.attributes, CORRELATION.session, query.session) && sameText(signal.attributes, CORRELATION.actor, query.agent);
}

/** One metric's points of one attribute set, summed: a counter's total, a gauge's last value, a histogram's count and sum. */
export interface MetricTotal {
  readonly name: string;
  readonly unit: string;
  readonly kind: MetricPoint['kind'];
  readonly attributes: readonly SignalAttribute[];
  readonly count: number;
  readonly sum: number;
  readonly last: number;
}

function attributeKey(attributes: readonly SignalAttribute[]): string {
  return [...attributes]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${typeof value}:${String(value)}`)
    .join('\u0000');
}

/** Sums metric points by name and attribute set, in the order each was first seen. Logs and spans are passed over. */
export function totalMetrics(signals: readonly Signal[]): readonly MetricTotal[] {
  const totals = new Map<string, MetricTotal>();
  for (const signal of signals) {
    if (signal.kind !== 'Metric') continue;
    const key = `${signal.name}\u0001${attributeKey(signal.attributes)}`;
    const before = totals.get(key);
    const value = signal.point.value;
    totals.set(
      key,
      before === undefined
        ? { name: signal.name, unit: signal.unit, kind: signal.point.kind, attributes: signal.attributes, count: 1, sum: value, last: value }
        : { ...before, count: before.count + 1, sum: before.sum + value, last: value },
    );
  }
  return [...totals.values()];
}
