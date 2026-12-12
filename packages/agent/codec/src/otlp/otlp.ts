// OTLP/JSON (design 31, D55): the OpenTelemetry protocol's JSON encoding of
// logs, traces and metrics, as an OpenTelemetry Collector's `otlp_json_file`
// receiver reads it, one export request per line. Written here, small, rather
// than taken from the OpenTelemetry SDK, which opens connections of its own.
//
// The encoding follows the OTLP specification's JSON rules: field names in
// lowerCamelCase, trace and span ids as lowercase hexadecimal, enumerations as
// their numbers, and 64-bit integers (times in nanoseconds, counts) as decimal
// text. Only the fields this harness writes are read back: a line it did not
// write is not taken for one it did.
//
// `signal` is the same signal flat, as the client protocol and the command line
// carry it.

import { LOG_LEVELS, SIGNAL_COMPONENTS, SpanId, TraceId, err, ok } from '@fwa/core';
import type { BrandError, LogLevel, NonEmptyArray, MetricPoint, MetricTotal, Option, Result, Signal, SignalAttribute, SignalComponent, SignalKind, SignalQuery, SignalValue, SpanKind, SpanStatus, TraceContext, TypeShape } from '@fwa/core';
import { boolean, deferred, fields, integer, list, nonEmptyList, number, oneOf, optional, parseError, parseJson, refine, string, tagged } from '../combinators/codec.ts';
import type { Codec, ParseError } from '../combinators/codec.ts';

function isRecord(input: unknown): input is { readonly [key: string]: unknown } {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

function brandError(brand: string, expected: string, found: string): BrandError {
  return { brand, expected, found };
}

export const traceId: Codec<TraceId> = refine(string, (text) => (TraceId.is(text) ? ok(text) : err(brandError('TraceId', '32 lowercase hexadecimal digits, not all zero', text))), (id) => id);

export const spanId: Codec<SpanId> = refine(string, (text) => (SpanId.is(text) ? ok(text) : err(brandError('SpanId', '16 lowercase hexadecimal digits, not all zero', text))), (id) => id);

export const traceContext: Codec<TraceContext> = fields<TraceContext>({ traceId, spanId, sampled: boolean });

/** A 64-bit integer, written as decimal text as OTLP/JSON does; read from text or a number. */
const int64: Codec<number> = {
  shape: { kind: 'String' },
  read: (input, path) => {
    const value = typeof input === 'string' && /^-?[0-9]{1,16}$/.test(input) ? Number(input) : input;
    return typeof value === 'number' && Number.isSafeInteger(value) ? ok(value) : err(parseError(path, 'a whole number as decimal text', input));
  },
  encode: (value) => JSON.stringify(String(Math.trunc(value))),
};

/**
 * The latest time, in milliseconds since 1970, that OTLP/JSON's nanoseconds
 * say: a fixed64 is written in at most 20 digits, so the milliseconds have at
 * most 14 and are held exactly.
 */
const LATEST_MS = 99_999_999_999_999;

function isSignalTime(ms: number): boolean {
  return Number.isSafeInteger(ms) && ms >= 0 && ms <= LATEST_MS;
}

/** A time in whole milliseconds, written as nanoseconds since 1970 in decimal text. */
const nanos: Codec<number> = {
  shape: { kind: 'String' },
  read: (input, path) => {
    if (typeof input !== 'string' || !/^[0-9]{1,20}$/.test(input)) return err(parseError(path, 'nanoseconds as decimal text', input));
    return ok(input.length <= 6 ? 0 : Number(input.slice(0, -6)));
  },
  encode: (ms) => {
    // A signal's times are read as `signalTime`; any other is not a time OTLP can say.
    if (!isSignalTime(ms)) throw new Error(`cannot write ${ms} ms as OTLP nanoseconds`);
    return JSON.stringify(ms === 0 ? '0' : `${ms}000000`);
  },
};

/** A signal's time: whole milliseconds since 1970, no later than OTLP can say. */
const signalTime: Codec<number> = refine(integer, (ms) => (isSignalTime(ms) ? ok(ms) : err(brandError('time', `whole milliseconds from 0 to ${LATEST_MS}`, String(ms)))), (ms) => ms);

/** OTLP's AnyValue, for the values an attribute here can have: text, a number, or a truth value. */
const anyValue: Codec<SignalValue> = {
  shape: {
    kind: 'Union',
    options: [
      { kind: 'Fields', fields: [{ name: 'stringValue', shape: { kind: 'String' }, presence: 'Required', description: '' }] },
      { kind: 'Fields', fields: [{ name: 'intValue', shape: { kind: 'String' }, presence: 'Required', description: '' }] },
      { kind: 'Fields', fields: [{ name: 'doubleValue', shape: { kind: 'Number' }, presence: 'Required', description: '' }] },
      { kind: 'Fields', fields: [{ name: 'boolValue', shape: { kind: 'Boolean' }, presence: 'Required', description: '' }] },
    ],
  },
  read: (input, path) => {
    if (!isRecord(input)) return err(parseError(path, 'an AnyValue', input));
    const keys = Object.keys(input);
    const [key] = keys;
    if (keys.length !== 1 || key === undefined) return err(parseError(path, 'an AnyValue with exactly one field', input));
    const value = input[key];
    switch (key) {
      case 'stringValue':
        return typeof value === 'string' ? ok(value) : err(parseError(`${path}.stringValue`, 'text', value));
      case 'boolValue':
        return typeof value === 'boolean' ? ok(value) : err(parseError(`${path}.boolValue`, 'true or false', value));
      case 'intValue':
        return int64.read(value, `${path}.intValue`);
      case 'doubleValue':
        return typeof value === 'number' ? ok(value) : err(parseError(`${path}.doubleValue`, 'a number', value));
      default:
        return err(parseError(`${path}.${key}`, 'stringValue, intValue, doubleValue or boolValue', value));
    }
  },
  encode: (value) => {
    if (typeof value === 'string') return `{"stringValue":${JSON.stringify(value)}}`;
    if (typeof value === 'boolean') return `{"boolValue":${String(value)}}`;
    if (Number.isSafeInteger(value)) return `{"intValue":${int64.encode(value)}}`;
    // JSON has no NaN or infinity; such a value is kept as its text rather than lost.
    return Number.isFinite(value) ? `{"doubleValue":${JSON.stringify(value)}}` : `{"stringValue":${JSON.stringify(String(value))}}`;
  },
};

interface KeyValue {
  readonly key: string;
  readonly value: SignalValue;
}

/** Attributes as OTLP's KeyValue list. */
export const attributes: Codec<readonly SignalAttribute[]> = refine<readonly KeyValue[], readonly SignalAttribute[]>(
  list(fields<KeyValue>({ key: string, value: anyValue })),
  (pairs) => ok(pairs.map((pair): SignalAttribute => [pair.key, pair.value])),
  (pairs) => pairs.map(([key, value]) => ({ key, value })),
);

/** An instrumentation scope is a component: its name is `fwa.<component>`. */
const component: Codec<SignalComponent> = refine(
  string,
  (name) => {
    const found = SIGNAL_COMPONENTS.find((candidate) => `fwa.${candidate}` === name);
    return found === undefined ? err(brandError('SignalComponent', `one of ${SIGNAL_COMPONENTS.map((c) => `fwa.${c}`).join(', ')}`, name)) : ok(found);
  },
  (value) => `fwa.${value}`,
);

// The export requests, and the larger codecs only they use, are built for the first line written (3.8): a host that
// writes no signal file, such as the browser's, never builds them.

interface Scope {
  readonly name: SignalComponent;
  readonly version: string;
}

const scope: Codec<Scope> = deferred(() => fields<Scope>({ name: component, version: string }));

interface Resource {
  readonly attributes: readonly SignalAttribute[];
}

const resource: Codec<Resource> = deferred(() => fields<Resource>({ attributes }));

// --- logs ---------------------------------------------------------------------------------------

const SEVERITY: { readonly [L in LogLevel]: number } = { debug: 5, info: 9, warn: 13, error: 17 };

interface LogRecord {
  readonly timeUnixNano: number;
  readonly observedTimeUnixNano: number;
  readonly severityNumber: number;
  readonly severityText: string;
  readonly body: SignalValue;
  readonly attributes: readonly SignalAttribute[];
  readonly traceId: Option<TraceId>;
  readonly spanId: Option<SpanId>;
  readonly flags: number;
}

const logRecord: Codec<LogRecord> = deferred(() =>
  fields<LogRecord>({
    timeUnixNano: nanos,
    observedTimeUnixNano: nanos,
    severityNumber: integer,
    severityText: string,
    body: anyValue,
    attributes,
    traceId: optional(traceId),
    spanId: optional(spanId),
    flags: integer,
  }),
);

interface ScopeLogs {
  readonly scope: Scope;
  readonly logRecords: readonly LogRecord[];
}

interface ResourceLogs {
  readonly resource: Resource;
  readonly scopeLogs: readonly ScopeLogs[];
}

interface LogsRequest {
  readonly resourceLogs: readonly ResourceLogs[];
}

const logsRequest: Codec<LogsRequest> = deferred(() =>
  fields<LogsRequest>({
    resourceLogs: list(fields<ResourceLogs>({ resource, scopeLogs: list(fields<ScopeLogs>({ scope, logRecords: list(logRecord) })) })),
  }),
);

// --- traces -------------------------------------------------------------------------------------

const SPAN_KIND: { readonly [K in SpanKind]: number } = { Internal: 1, Server: 2, Client: 3 };
const SPAN_KINDS: NonEmptyArray<SpanKind> = ['Internal', 'Server', 'Client'];

interface Status {
  readonly code: number;
  readonly message: string;
}

interface OtlpSpan {
  readonly traceId: TraceId;
  readonly spanId: SpanId;
  readonly parentSpanId: Option<SpanId>;
  readonly flags: number;
  readonly name: string;
  readonly kind: number;
  readonly startTimeUnixNano: number;
  readonly endTimeUnixNano: number;
  readonly attributes: readonly SignalAttribute[];
  readonly status: Status;
}

const otlpSpan: Codec<OtlpSpan> = deferred(() =>
  fields<OtlpSpan>({
    traceId,
    spanId,
    parentSpanId: optional(spanId),
    flags: integer,
    name: string,
    kind: integer,
    startTimeUnixNano: nanos,
    endTimeUnixNano: nanos,
    attributes,
    status: fields<Status>({ code: integer, message: string }),
  }),
);

interface ScopeSpans {
  readonly scope: Scope;
  readonly spans: readonly OtlpSpan[];
}

interface ResourceSpans {
  readonly resource: Resource;
  readonly scopeSpans: readonly ScopeSpans[];
}

interface TracesRequest {
  readonly resourceSpans: readonly ResourceSpans[];
}

const tracesRequest: Codec<TracesRequest> = deferred(() =>
  fields<TracesRequest>({
    resourceSpans: list(fields<ResourceSpans>({ resource, scopeSpans: list(fields<ScopeSpans>({ scope, spans: list(otlpSpan) })) })),
  }),
);

// --- metrics ------------------------------------------------------------------------------------

/** OTLP's AggregationTemporality: every point here is a delta, what changed since the one before. */
const DELTA = 1;

interface NumberPoint {
  readonly attributes: readonly SignalAttribute[];
  readonly startTimeUnixNano: number;
  readonly timeUnixNano: number;
  readonly value: number;
}

const numberPointFields = fields<Omit<NumberPoint, 'value'>>({ attributes, startTimeUnixNano: nanos, timeUnixNano: nanos });

/** A NumberDataPoint: its value is `asInt` (decimal text) or `asDouble`, whichever the number is. */
const numberPoint: Codec<NumberPoint> = {
  get shape(): TypeShape {
    return numberPointFields.shape;
  },
  read: (input, path) => {
    if (!isRecord(input)) return err(parseError(path, 'a data point', input));
    const { asInt, asDouble, ...rest } = input;
    const value = asInt !== undefined && asDouble === undefined ? int64.read(asInt, `${path}.asInt`) : asDouble !== undefined && asInt === undefined ? number.read(asDouble, `${path}.asDouble`) : err(parseError(path, 'one of asInt and asDouble', input));
    if (!value.ok) return value;
    const others = numberPointFields.read(rest, path);
    return others.ok ? ok({ ...others.value, value: value.value }) : others;
  },
  encode: (point) => {
    const head = numberPointFields.encode(point);
    const value = Number.isSafeInteger(point.value) ? `"asInt":${int64.encode(point.value)}` : `"asDouble":${Number.isFinite(point.value) ? JSON.stringify(point.value) : '0'}`;
    return `${head.slice(0, -1)},${value}}`;
  },
};

interface HistogramPoint {
  readonly attributes: readonly SignalAttribute[];
  readonly startTimeUnixNano: number;
  readonly timeUnixNano: number;
  readonly count: number;
  readonly sum: number;
  readonly bucketCounts: readonly number[];
  readonly explicitBounds: readonly number[];
  readonly min: number;
  readonly max: number;
}

const histogramPoint: Codec<HistogramPoint> = deferred(() =>
  fields<HistogramPoint>({
    attributes,
    startTimeUnixNano: nanos,
    timeUnixNano: nanos,
    count: int64,
    sum: number,
    bucketCounts: list(int64),
    explicitBounds: list(number),
    min: number,
    max: number,
  }),
);

type MetricData =
  | { readonly kind: 'gauge'; readonly dataPoints: readonly NumberPoint[] }
  | { readonly kind: 'sum'; readonly dataPoints: readonly NumberPoint[]; readonly aggregationTemporality: number; readonly isMonotonic: boolean }
  | { readonly kind: 'histogram'; readonly dataPoints: readonly HistogramPoint[]; readonly aggregationTemporality: number };

interface OtlpMetric {
  readonly name: string;
  readonly description: string;
  readonly unit: string;
  readonly data: MetricData;
}

const gaugeData = deferred(() => fields<{ readonly dataPoints: readonly NumberPoint[] }>({ dataPoints: list(numberPoint) }));
const sumData = deferred(() =>
  fields<{ readonly dataPoints: readonly NumberPoint[]; readonly aggregationTemporality: number; readonly isMonotonic: boolean }>({
    dataPoints: list(numberPoint),
    aggregationTemporality: integer,
    isMonotonic: boolean,
  }),
);
const histogramData = deferred(() => fields<{ readonly dataPoints: readonly HistogramPoint[]; readonly aggregationTemporality: number }>({ dataPoints: list(histogramPoint), aggregationTemporality: integer }));
const metricHead = fields<Omit<OtlpMetric, 'data'>>({ name: string, description: string, unit: string });

/** A Metric: name, description and unit, and its data under the key of its kind. */
const otlpMetric: Codec<OtlpMetric> = {
  get shape(): TypeShape {
    return metricHead.shape;
  },
  read: (input, path) => {
    if (!isRecord(input)) return err(parseError(path, 'a metric', input));
    const { gauge, sum, histogram, ...rest } = input;
    const present = [gauge, sum, histogram].filter((value) => value !== undefined).length;
    if (present !== 1) return err(parseError(path, 'exactly one of gauge, sum and histogram', input));
    let data: Result<MetricData, ParseError>;
    if (gauge !== undefined) {
      const read = gaugeData.read(gauge, `${path}.gauge`);
      data = read.ok ? ok({ kind: 'gauge', ...read.value }) : read;
    } else if (sum !== undefined) {
      const read = sumData.read(sum, `${path}.sum`);
      data = read.ok ? ok({ kind: 'sum', ...read.value }) : read;
    } else {
      const read = histogramData.read(histogram, `${path}.histogram`);
      data = read.ok ? ok({ kind: 'histogram', ...read.value }) : read;
    }
    if (!data.ok) return data;
    const head = metricHead.read(rest, path);
    return head.ok ? ok({ ...head.value, data: data.value }) : head;
  },
  encode: (metric) => {
    const head = metricHead.encode(metric);
    const data = metric.data;
    const body =
      data.kind === 'gauge'
        ? `"gauge":${gaugeData.encode({ dataPoints: data.dataPoints })}`
        : data.kind === 'sum'
          ? `"sum":${sumData.encode({ dataPoints: data.dataPoints, aggregationTemporality: data.aggregationTemporality, isMonotonic: data.isMonotonic })}`
          : `"histogram":${histogramData.encode({ dataPoints: data.dataPoints, aggregationTemporality: data.aggregationTemporality })}`;
    return `${head.slice(0, -1)},${body}}`;
  },
};

interface ScopeMetrics {
  readonly scope: Scope;
  readonly metrics: readonly OtlpMetric[];
}

interface ResourceMetrics {
  readonly resource: Resource;
  readonly scopeMetrics: readonly ScopeMetrics[];
}

interface MetricsRequest {
  readonly resourceMetrics: readonly ResourceMetrics[];
}

const metricsRequest: Codec<MetricsRequest> = deferred(() =>
  fields<MetricsRequest>({
    resourceMetrics: list(fields<ResourceMetrics>({ resource, scopeMetrics: list(fields<ScopeMetrics>({ scope, metrics: list(otlpMetric) })) })),
  }),
);

// --- between signals and export requests ---------------------------------------------------------

/** Who wrote a line: the process's resource attributes and the build's version, which is every scope's. */
export interface SignalSource {
  readonly resource: readonly SignalAttribute[];
  readonly version: string;
}

function byComponent<T extends Signal>(signals: readonly T[]): readonly (readonly [SignalComponent, readonly T[]])[] {
  const groups = new Map<SignalComponent, T[]>();
  for (const signal of signals) {
    const group = groups.get(signal.component);
    if (group === undefined) groups.set(signal.component, [signal]);
    else group.push(signal);
  }
  return [...groups];
}

function logOf(signal: Extract<Signal, { kind: 'Log' }>): LogRecord {
  return {
    timeUnixNano: signal.timeMs,
    observedTimeUnixNano: signal.timeMs,
    severityNumber: SEVERITY[signal.level],
    severityText: signal.level.toUpperCase(),
    body: signal.message,
    attributes: signal.attributes,
    traceId: signal.trace.kind === 'Some' ? { kind: 'Some', value: signal.trace.value.traceId } : { kind: 'None' },
    spanId: signal.trace.kind === 'Some' ? { kind: 'Some', value: signal.trace.value.spanId } : { kind: 'None' },
    flags: signal.trace.kind === 'Some' && signal.trace.value.sampled ? 1 : 0,
  };
}

const STATUS_CODE: { readonly [K in SpanStatus['kind']]: number } = { Unset: 0, Ok: 1, Error: 2 };

function spanOf(signal: Extract<Signal, { kind: 'Span' }>): OtlpSpan {
  return {
    traceId: signal.context.traceId,
    spanId: signal.context.spanId,
    parentSpanId: signal.parent,
    flags: signal.context.sampled ? 1 : 0,
    name: signal.name,
    kind: SPAN_KIND[signal.spanKind],
    startTimeUnixNano: signal.startMs,
    endTimeUnixNano: signal.endMs,
    attributes: signal.attributes,
    status: { code: STATUS_CODE[signal.status.kind], message: signal.status.kind === 'Error' ? signal.status.message : '' },
  };
}

function bucketCounts(value: number, bounds: readonly number[]): readonly number[] {
  // OTLP's buckets: (-inf, b0], (b0, b1], ..., (bn-1, +inf).
  const index = bounds.findIndex((bound) => value <= bound);
  const at = index === -1 ? bounds.length : index;
  return Array.from({ length: bounds.length + 1 }, (_, i) => (i === at ? 1 : 0));
}

function metricOf(signal: Extract<Signal, { kind: 'Metric' }>): OtlpMetric {
  const point = { attributes: signal.attributes, startTimeUnixNano: signal.timeMs, timeUnixNano: signal.timeMs };
  const value = signal.point;
  const data: MetricData =
    value.kind === 'Counter'
      ? { kind: 'sum', dataPoints: [{ ...point, value: value.value }], aggregationTemporality: DELTA, isMonotonic: true }
      : value.kind === 'Gauge'
        ? { kind: 'gauge', dataPoints: [{ ...point, value: value.value }] }
        : {
            kind: 'histogram',
            dataPoints: [{ ...point, count: 1, sum: value.value, bucketCounts: bucketCounts(value.value, value.bounds), explicitBounds: value.bounds, min: value.value, max: value.value }],
            aggregationTemporality: DELTA,
          };
  return { name: signal.name, description: '', unit: signal.unit, data };
}

/**
 * One line of OTLP/JSON holding these signals, which are all of one kind: an
 * export request with one resource, and a scope per component.
 */
export function otlpLine(kind: SignalKind, source: SignalSource, signals: readonly Signal[]): string {
  const res: Resource = { attributes: source.resource };
  const scopeOf = (name: SignalComponent): Scope => ({ name, version: source.version });
  switch (kind) {
    case 'Log': {
      const logs = signals.flatMap((signal) => (signal.kind === 'Log' ? [signal] : []));
      return logsRequest.encode({ resourceLogs: [{ resource: res, scopeLogs: byComponent(logs).map(([name, group]) => ({ scope: scopeOf(name), logRecords: group.map(logOf) })) }] });
    }
    case 'Span': {
      const spans = signals.flatMap((signal) => (signal.kind === 'Span' ? [signal] : []));
      return tracesRequest.encode({ resourceSpans: [{ resource: res, scopeSpans: byComponent(spans).map(([name, group]) => ({ scope: scopeOf(name), spans: group.map(spanOf) })) }] });
    }
    case 'Metric': {
      const metrics = signals.flatMap((signal) => (signal.kind === 'Metric' ? [signal] : []));
      return metricsRequest.encode({ resourceMetrics: [{ resource: res, scopeMetrics: byComponent(metrics).map(([name, group]) => ({ scope: scopeOf(name), metrics: group.map(metricOf) })) }] });
    }
  }
}

function levelOf(severity: number, path: string): Result<LogLevel, ParseError> {
  const found = LOG_LEVELS.find((level) => SEVERITY[level] === severity);
  return found === undefined ? err(parseError(path, 'severity 5, 9, 13 or 17', severity)) : ok(found);
}

function kindOf(kind: number, path: string): Result<SpanKind, ParseError> {
  const found = SPAN_KINDS.find((candidate) => SPAN_KIND[candidate] === kind);
  return found === undefined ? err(parseError(path, 'span kind 1, 2 or 3', kind)) : ok(found);
}

function statusOf(status: Status, path: string): Result<SpanStatus, ParseError> {
  if (status.code === 0) return ok({ kind: 'Unset' });
  if (status.code === 1) return ok({ kind: 'Ok' });
  if (status.code === 2) return ok({ kind: 'Error', message: status.message });
  return err(parseError(path, 'status code 0, 1 or 2', status.code));
}

function pointOf(data: MetricData, path: string): Result<readonly { readonly at: NumberPoint | HistogramPoint; readonly point: MetricPoint }[], ParseError> {
  switch (data.kind) {
    case 'gauge':
      return ok(data.dataPoints.map((at) => ({ at, point: { kind: 'Gauge', value: at.value } })));
    case 'sum':
      if (data.aggregationTemporality !== DELTA || !data.isMonotonic) return err(parseError(path, 'a monotonic sum of deltas', data.aggregationTemporality));
      return ok(data.dataPoints.map((at) => ({ at, point: { kind: 'Counter', value: at.value } })));
    case 'histogram':
      if (data.aggregationTemporality !== DELTA) return err(parseError(path, 'a histogram of deltas', data.aggregationTemporality));
      return ok(data.dataPoints.map((at) => ({ at, point: { kind: 'Histogram', value: at.sum, bounds: at.explicitBounds } })));
  }
}

/** The signals one line holds, with who wrote them. A line this harness did not write in this form is an error, with where. */
export function readOtlpLine(text: string): Result<{ readonly source: SignalSource; readonly signals: readonly Signal[] }, ParseError> {
  const raw = parseJson({ shape: { kind: 'Unknown' }, read: (input) => ok(input), encode: () => 'null' }, text);
  if (!raw.ok) return raw;
  if (!isRecord(raw.value)) return err(parseError('$', 'an export request', raw.value));
  const signals: Signal[] = [];
  let source: SignalSource = { resource: [], version: '' };
  if ('resourceLogs' in raw.value) {
    const request = logsRequest.read(raw.value, '$');
    if (!request.ok) return request;
    for (const [r, resourceLogs] of request.value.resourceLogs.entries()) {
      for (const [s, scopeLogs] of resourceLogs.scopeLogs.entries()) {
        source = { resource: resourceLogs.resource.attributes, version: scopeLogs.scope.version };
        for (const [i, record] of scopeLogs.logRecords.entries()) {
          const path = `$.resourceLogs[${r}].scopeLogs[${s}].logRecords[${i}]`;
          const level = levelOf(record.severityNumber, `${path}.severityNumber`);
          if (!level.ok) return level;
          if (typeof record.body !== 'string') return err(parseError(`${path}.body`, 'text', record.body));
          const trace: Option<TraceContext> =
            record.traceId.kind === 'Some' && record.spanId.kind === 'Some' ? { kind: 'Some', value: { traceId: record.traceId.value, spanId: record.spanId.value, sampled: (record.flags & 1) === 1 } } : { kind: 'None' };
          signals.push({ kind: 'Log', component: scopeLogs.scope.name, timeMs: record.timeUnixNano, level: level.value, message: record.body, attributes: record.attributes, trace });
        }
      }
    }
    return ok({ source, signals });
  }
  if ('resourceSpans' in raw.value) {
    const request = tracesRequest.read(raw.value, '$');
    if (!request.ok) return request;
    for (const [r, resourceSpans] of request.value.resourceSpans.entries()) {
      for (const [s, scopeSpans] of resourceSpans.scopeSpans.entries()) {
        source = { resource: resourceSpans.resource.attributes, version: scopeSpans.scope.version };
        for (const [i, span] of scopeSpans.spans.entries()) {
          const path = `$.resourceSpans[${r}].scopeSpans[${s}].spans[${i}]`;
          const kind = kindOf(span.kind, `${path}.kind`);
          if (!kind.ok) return kind;
          const status = statusOf(span.status, `${path}.status.code`);
          if (!status.ok) return status;
          signals.push({
            kind: 'Span',
            component: scopeSpans.scope.name,
            name: span.name,
            spanKind: kind.value,
            context: { traceId: span.traceId, spanId: span.spanId, sampled: (span.flags & 1) === 1 },
            parent: span.parentSpanId,
            startMs: span.startTimeUnixNano,
            endMs: span.endTimeUnixNano,
            status: status.value,
            attributes: span.attributes,
          });
        }
      }
    }
    return ok({ source, signals });
  }
  const request = metricsRequest.read(raw.value, '$');
  if (!request.ok) return request;
  for (const [r, resourceMetrics] of request.value.resourceMetrics.entries()) {
    for (const [s, scopeMetrics] of resourceMetrics.scopeMetrics.entries()) {
      source = { resource: resourceMetrics.resource.attributes, version: scopeMetrics.scope.version };
      for (const [i, metric] of scopeMetrics.metrics.entries()) {
        const points = pointOf(metric.data, `$.resourceMetrics[${r}].scopeMetrics[${s}].metrics[${i}]`);
        if (!points.ok) return points;
        for (const { at, point } of points.value) {
          signals.push({ kind: 'Metric', component: scopeMetrics.scope.name, name: metric.name, unit: metric.unit, timeMs: at.timeUnixNano, attributes: at.attributes, point });
        }
      }
    }
  }
  return ok({ source, signals });
}

const SIGNAL_KINDS: NonEmptyArray<SignalKind> = ['Log', 'Span', 'Metric'];

// --- the same signals, flat ----------------------------------------------------------------------

const metricPoint: Codec<MetricPoint> = tagged<MetricPoint, 'kind'>('kind', {
  Counter: { value: number },
  Gauge: { value: number },
  Histogram: { value: number, bounds: list(number) },
});

const spanStatus: Codec<SpanStatus> = tagged<SpanStatus, 'kind'>('kind', { Unset: {}, Ok: {}, Error: { message: string } });

const signalComponent: Codec<SignalComponent> = oneOf(SIGNAL_COMPONENTS);

/** A signal as the client protocol and the command line give it: flat, with its attributes as OTLP writes them. */
export const signal: Codec<Signal> = tagged<Signal, 'kind'>('kind', {
  Log: { component: signalComponent, timeMs: signalTime, level: oneOf(LOG_LEVELS), message: string, attributes, trace: optional(traceContext) },
  Span: {
    component: signalComponent,
    name: string,
    spanKind: oneOf(SPAN_KINDS),
    context: traceContext,
    parent: optional(spanId),
    startMs: signalTime,
    endMs: signalTime,
    status: spanStatus,
    attributes,
  },
  Metric: { component: signalComponent, name: string, unit: string, timeMs: signalTime, attributes, point: metricPoint },
});

/** What a reader asks for (OB6). */
export const signalQuery: Codec<SignalQuery> = fields<SignalQuery>({
  kinds: nonEmptyList(oneOf(SIGNAL_KINDS)),
  session: optional(string),
  agent: optional(string),
  component: optional(signalComponent),
  level: optional(oneOf(LOG_LEVELS)),
  since: optional(number),
  until: optional(number),
  limit: integer,
});

/** One metric's points of one attribute set, summed, as `self_metrics` gives them. */
export const metricTotal: Codec<MetricTotal> = fields<MetricTotal>({
  name: string,
  unit: string,
  kind: oneOf<MetricPoint['kind']>(['Counter', 'Gauge', 'Histogram']),
  attributes,
  count: integer,
  sum: number,
  last: number,
});
