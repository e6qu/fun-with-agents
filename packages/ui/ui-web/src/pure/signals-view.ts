// The session's signals as the web UI shows them (design 31, 32.3, UI7):
// log records filtered by level, component and correlation id; spans as a
// tree with their timing as text; metric points summed into a table. The
// signals are read with the same reader as `fwa logs|traces|metrics`; this
// only arranges what it returned.

import { CORRELATION, LOG_LEVELS, SIGNAL_COMPONENTS, attributeOf, levelAtLeast, totalMetrics } from '@fwa/core';
import type { LogLevel, MetricTotal, Signal, SignalAttribute, SignalComponent, SpanStatus } from '@fwa/core';
import { formatCount, formatDecimal, formatQuantity } from './format.ts';

type LogSignal = Extract<Signal, { readonly kind: 'Log' }>;
type SpanSignal = Extract<Signal, { readonly kind: 'Span' }>;

/** The correlation ids a signal carries, by the name the UI gives them. */
export interface Correlation {
  readonly name: 'session' | 'agent' | 'turn' | 'tool call' | 'egress request' | 'realm run' | 'trace';
  readonly value: string;
}

const NAMED: readonly { readonly key: string; readonly name: Correlation['name'] }[] = [
  { key: CORRELATION.session, name: 'session' },
  { key: CORRELATION.actor, name: 'agent' },
  { key: CORRELATION.turn, name: 'turn' },
  { key: CORRELATION.toolCall, name: 'tool call' },
  { key: CORRELATION.egressRequest, name: 'egress request' },
  { key: CORRELATION.realmRun, name: 'realm run' },
];

export function correlationsOf(attributes: readonly SignalAttribute[], traceId: string | undefined): readonly Correlation[] {
  const found: Correlation[] = [];
  for (const { key, name } of NAMED) {
    const value = attributeOf(attributes, key);
    if (value.kind === 'Some') found.push({ name, value: String(value.value) });
  }
  if (traceId !== undefined) found.push({ name: 'trace', value: traceId });
  return found;
}

/** Where a signal leads in the UI: the agent it names, or the main agent when it names only the session. */
export function signalTarget(correlations: readonly Correlation[]): { readonly kind: 'Agent'; readonly agent: string } | { readonly kind: 'Session' } | { readonly kind: 'None' } {
  const agent = correlations.find((correlation) => correlation.name === 'agent');
  if (agent !== undefined) return { kind: 'Agent', agent: agent.value };
  return correlations.some((correlation) => correlation.name === 'session') ? { kind: 'Session' } : { kind: 'None' };
}

export interface LogFilter {
  readonly level: LogLevel | undefined;
  readonly component: SignalComponent | undefined;
  /** Any correlation id, or a trace id, matched whole. */
  readonly correlation: string;
}

export interface LogRow {
  readonly key: string;
  readonly timeMs: number;
  readonly level: LogLevel;
  readonly component: SignalComponent;
  readonly message: string;
  readonly correlations: readonly Correlation[];
  /** The other attributes, as `key=value`. */
  readonly attributes: readonly string[];
}

function otherAttributes(attributes: readonly SignalAttribute[]): readonly string[] {
  const named = new Set(NAMED.map((entry) => entry.key));
  return attributes.filter(([key]) => !named.has(key)).map(([key, value]) => `${key}=${String(value)}`);
}

export function logRows(signals: readonly Signal[], filter: LogFilter): readonly LogRow[] {
  const wanted = filter.correlation.trim();
  const rows: LogRow[] = [];
  signals.forEach((signal, index) => {
    if (signal.kind !== 'Log') return;
    if (filter.level !== undefined && !levelAtLeast(signal.level, filter.level)) return;
    if (filter.component !== undefined && signal.component !== filter.component) return;
    const correlations = correlationsOf(signal.attributes, signal.trace.kind === 'Some' ? signal.trace.value.traceId : undefined);
    if (wanted !== '' && !correlations.some((correlation) => correlation.value === wanted)) return;
    rows.push(logRow(signal, index, correlations));
  });
  return rows;
}

function logRow(signal: LogSignal, index: number, correlations: readonly Correlation[]): LogRow {
  return { key: `log-${index}`, timeMs: signal.timeMs, level: signal.level, component: signal.component, message: signal.message, correlations, attributes: otherAttributes(signal.attributes) };
}

/** The components the signals came from, in the order the core names them. */
export function componentsIn(signals: readonly Signal[]): readonly SignalComponent[] {
  const seen = new Set<SignalComponent>(signals.map((signal) => signal.component));
  return SIGNAL_COMPONENTS.filter((component) => seen.has(component));
}

export const LEVELS: readonly LogLevel[] = LOG_LEVELS;

export interface SpanRow {
  readonly key: string;
  readonly traceId: string;
  readonly name: string;
  readonly component: SignalComponent;
  /** How deep in its trace: a root span is 0. */
  readonly depth: number;
  /** From the start of its trace's first span, in milliseconds. */
  readonly offsetMs: number;
  readonly durationMs: number;
  /** The whole trace's span, from its first start to its last end, which the bars are drawn against. */
  readonly traceMs: number;
  readonly status: string;
  readonly failed: boolean;
  readonly correlations: readonly Correlation[];
}

function describeStatus(status: SpanStatus): string {
  return status.kind === 'Error' ? `error: ${status.message}` : status.kind === 'Ok' ? 'ok' : 'unset';
}

/**
 * The spans as trees, one per trace, the trace that started first first; in
 * each, a span's children follow it, the one that started first first. A span
 * whose parent is not among the signals is a root of its trace.
 */
export function spanRows(signals: readonly Signal[]): readonly SpanRow[] {
  const spans: SpanSignal[] = [];
  for (const signal of signals) if (signal.kind === 'Span') spans.push(signal);
  const byTrace = new Map<string, SpanSignal[]>();
  for (const span of spans) byTrace.set(span.context.traceId, [...(byTrace.get(span.context.traceId) ?? []), span]);
  const earliest = (list: readonly SpanSignal[]): number => Math.min(...list.map((span) => span.startMs));
  const traces = [...byTrace.entries()].sort(([a, left], [b, right]) => earliest(left) - earliest(right) || (a < b ? -1 : a > b ? 1 : 0));
  const rows: SpanRow[] = [];
  for (const [traceId, members] of traces) {
    const start = earliest(members);
    const end = Math.max(...members.map((span) => span.endMs));
    const ids = new Set<string>(members.map((span) => span.context.spanId));
    const children = new Map<string, SpanSignal[]>();
    const roots: SpanSignal[] = [];
    for (const span of members) {
      if (span.parent.kind === 'Some' && ids.has(span.parent.value) && span.parent.value !== span.context.spanId) children.set(span.parent.value, [...(children.get(span.parent.value) ?? []), span]);
      else roots.push(span);
    }
    const order = (list: readonly SpanSignal[]): readonly SpanSignal[] => [...list].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
    const seen = new Set<string>();
    const visit = (span: SpanSignal, depth: number): void => {
      if (seen.has(span.context.spanId)) return;
      seen.add(span.context.spanId);
      rows.push({
        key: `${traceId}/${span.context.spanId}`,
        traceId,
        name: span.name,
        component: span.component,
        depth,
        offsetMs: span.startMs - start,
        durationMs: Math.max(0, span.endMs - span.startMs),
        traceMs: Math.max(1, end - start),
        status: describeStatus(span.status),
        failed: span.status.kind === 'Error',
        correlations: correlationsOf(span.attributes, traceId),
      });
      for (const child of order(children.get(span.context.spanId) ?? [])) visit(child, depth + 1);
    };
    for (const root of order(roots)) visit(root, 0);
    // Spans caught in a cycle of parents are shown at the top, not lost.
    for (const span of order(members)) visit(span, 0);
  }
  return rows;
}

export interface MetricRow {
  readonly key: string;
  readonly name: string;
  readonly unit: string;
  readonly kind: MetricTotal['kind'];
  readonly attributes: string;
  readonly count: number;
  /** The number the row is drawn by: a counter's total, a gauge's last value, a histogram's mean. */
  readonly value: number;
  readonly said: string;
}

/** A number as text with at most three decimals, no trailing zeros, and thousands separated. */
export function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  return formatDecimal(value, 3);
}

/** A duration in milliseconds, as text a reader can say. */
export function formatMs(ms: number): string {
  // Compared as it is written, to one place: 999.96 ms is 1 s, not 1,000 ms.
  return Math.round(ms * 10) / 10 < 1000 ? formatQuantity(ms, 'ms') : formatQuantity(ms / 1000, 's');
}

export function metricRows(signals: readonly Signal[]): readonly MetricRow[] {
  return totalMetrics(signals).map((total, index) => {
    const value = total.kind === 'Counter' ? total.sum : total.kind === 'Gauge' ? total.last : total.count === 0 ? 0 : total.sum / total.count;
    // Units as a person says them: "1,200 tokens", "15.3 MB", "$0.0123", not `{token}` or `By`.
    const quantity = (amount: number): string => formatQuantity(amount, total.unit);
    const said =
      total.kind === 'Counter'
        ? `${quantity(total.sum)} in all`
        : total.kind === 'Gauge'
          ? `${quantity(total.last)} last`
          : `${formatCount(total.count)} ${total.count === 1 ? 'observation' : 'observations'}, mean ${quantity(value)}, sum ${quantity(total.sum)}`;
    return {
      key: `metric-${index}`,
      name: total.name,
      unit: total.unit,
      kind: total.kind,
      attributes: total.attributes.map(([key, attribute]) => `${key}=${String(attribute)}`).join(', '),
      count: total.count,
      value,
      said,
    };
  });
}
