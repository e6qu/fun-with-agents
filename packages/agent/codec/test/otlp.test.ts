import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SpanId, TraceId, formatTraceparent, none, parseTraceparent, some, totalMetrics } from '@fwa/core';
import type { Signal, TraceContext } from '@fwa/core';
import { otlp, parseJson } from '../src/index.ts';

function traceId(text: string): TraceId {
  if (!TraceId.is(text)) throw new Error(`not a trace id: ${text}`);
  return text;
}

function spanId(text: string): SpanId {
  if (!SpanId.is(text)) throw new Error(`not a span id: ${text}`);
  return text;
}

const CONTEXT: TraceContext = { traceId: traceId('4bf92f3577b34da6a3ce929d0e0e4736'), spanId: spanId('00f067aa0ba902b7'), sampled: true };
const SOURCE: otlp.SignalSource = {
  resource: [
    ['service.name', 'fwa'],
    ['process.pid', 4242],
  ],
  version: 'abc1234',
};
const AT = 1_764_000_000_123;

const LOGS: readonly Signal[] = [
  { kind: 'Log', component: 'session', timeMs: AT, level: 'error', message: 'core fault in main: a detail', attributes: [['session.id', 's1'], ['gen_ai.agent.id', 'main'], ['fwa.turn', 3]], trace: some(CONTEXT) },
  { kind: 'Log', component: 'realm', timeMs: AT + 1, level: 'debug', message: 'stderr line', attributes: [['fwa.flag', true], ['fwa.ratio', 0.25]], trace: none },
];

const SPANS: readonly Signal[] = [
  {
    kind: 'Span',
    component: 'egress',
    name: 'POST api.model.example',
    spanKind: 'Client',
    context: { traceId: CONTEXT.traceId, spanId: spanId('b7ad6b7169203331'), sampled: true },
    parent: some(CONTEXT.spanId),
    startMs: AT,
    endMs: AT + 250,
    status: { kind: 'Error', message: 'denied: NoRule' },
    attributes: [['http.request.method', 'POST']],
  },
  { kind: 'Span', component: 'session', name: 'invoke_agent', spanKind: 'Internal', context: CONTEXT, parent: none, startMs: AT, endMs: AT + 900, status: { kind: 'Ok' }, attributes: [] },
];

const METRICS: readonly Signal[] = [
  { kind: 'Metric', component: 'session', name: 'fwa.tool.calls', unit: '{call}', timeMs: AT, attributes: [['fwa.outcome', 'Ok']], point: { kind: 'Counter', value: 1 } },
  { kind: 'Metric', component: 'host', name: 'process.memory.usage', unit: 'By', timeMs: AT, attributes: [['fwa.memory', 'rss']], point: { kind: 'Gauge', value: 52_428_800 } },
  { kind: 'Metric', component: 'provider', name: 'gen_ai.client.operation.duration', unit: 's', timeMs: AT, attributes: [], point: { kind: 'Histogram', value: 0.5, bounds: [0.1, 1, 10] } },
];

test('each kind of signal is one OTLP/JSON export request per line, and reads back as the signals it was written from (OB4)', () => {
  for (const [kind, signals] of [
    ['Log', LOGS],
    ['Span', SPANS],
    ['Metric', METRICS],
  ] as const) {
    const line = otlp.otlpLine(kind, SOURCE, signals);
    assert.equal(line.includes('\n'), false, 'one line');
    const read = otlp.readOtlpLine(line);
    assert.ok(read.ok, `${kind}: ${read.ok ? '' : read.error.path}`);
    // Grouped by component into scopes, so the order is by scope; every signal is there, unchanged.
    assert.deepEqual(new Set(read.value.signals.map((signal) => JSON.stringify(signal))), new Set(signals.map((signal) => JSON.stringify(signal))));
    assert.deepEqual(read.value.source, SOURCE);
  }
});

test('the lines are written as the OTLP JSON encoding says, so an OpenTelemetry Collector reads them (OB4, D55)', () => {
  const traces = JSON.parse(otlp.otlpLine('Span', SOURCE, SPANS)) as {
    resourceSpans: { resource: { attributes: { key: string; value: object }[] }; scopeSpans: { scope: { name: string; version: string }; spans: Record<string, unknown>[] }[] }[];
  };
  const [resource] = traces.resourceSpans;
  assert.ok(resource !== undefined);
  assert.deepEqual(resource.resource.attributes, [
    { key: 'service.name', value: { stringValue: 'fwa' } },
    { key: 'process.pid', value: { intValue: '4242' } },
  ]);
  // A scope is a component, named `fwa.<component>`.
  const egress = resource.scopeSpans.find((scope) => scope.scope.name === 'fwa.egress');
  assert.deepEqual(egress?.scope, { name: 'fwa.egress', version: 'abc1234' });
  const span = egress?.spans[0];
  assert.equal(span?.['traceId'], CONTEXT.traceId);
  assert.equal(span?.['parentSpanId'], CONTEXT.spanId);
  // Times are nanoseconds as decimal text; kinds and status codes are the enumerations' numbers.
  assert.equal(span?.['startTimeUnixNano'], `${AT}000000`);
  assert.equal(span?.['kind'], 3);
  assert.deepEqual(span?.['status'], { code: 2, message: 'denied: NoRule' });

  const logs = JSON.parse(otlp.otlpLine('Log', SOURCE, LOGS)) as { resourceLogs: { scopeLogs: { logRecords: Record<string, unknown>[] }[] }[] };
  const record = logs.resourceLogs[0]?.scopeLogs[0]?.logRecords[0];
  assert.equal(record?.['severityNumber'], 17);
  assert.equal(record?.['severityText'], 'ERROR');
  assert.deepEqual(record?.['body'], { stringValue: 'core fault in main: a detail' });
  assert.equal(record?.['traceId'], CONTEXT.traceId);

  const metrics = JSON.parse(otlp.otlpLine('Metric', SOURCE, METRICS)) as { resourceMetrics: { scopeMetrics: { metrics: Record<string, Record<string, unknown>>[] }[] }[] };
  const all = metrics.resourceMetrics[0]?.scopeMetrics.flatMap((scope) => scope.metrics) ?? [];
  const sum = all.find((metric) => metric['sum'] !== undefined)?.['sum'];
  assert.equal(sum?.['aggregationTemporality'], 1, 'counters are deltas');
  assert.equal(sum?.['isMonotonic'], true);
  const histogram = all.find((metric) => metric['histogram'] !== undefined)?.['histogram'] as { dataPoints: Record<string, unknown>[] } | undefined;
  assert.deepEqual(histogram?.dataPoints[0]?.['bucketCounts'], ['0', '1', '0', '0'], 'the observation is in its bucket, counts as decimal text');
  assert.deepEqual(histogram?.dataPoints[0]?.['explicitBounds'], [0.1, 1, 10]);
});

test('a line this harness did not write in this form is refused with where it is wrong (OB4)', () => {
  for (const line of ['{}', '[]', '{"resourceSpans":[{"resource":{"attributes":[]},"scopeSpans":[{"scope":{"name":"session","version":"x"},"spans":[{"traceId":"00000000000000000000000000000000"}]}]}]}']) {
    const read = otlp.readOtlpLine(line);
    assert.equal(read.ok, false, line);
  }
});

test('a time of more digits than a fixed64 holds is refused, and one of 20 is read (OB4)', () => {
  const line = otlp.otlpLine('Log', SOURCE, LOGS);
  const time = /"timeUnixNano":"([0-9]+)"/.exec(line)?.[1];
  assert.ok(time !== undefined);
  assert.ok(otlp.readOtlpLine(line).ok);
  for (const wrong of ['9'.repeat(25), '18446744073709551615000']) assert.equal(otlp.readOtlpLine(line.replace(`"timeUnixNano":"${time}"`, `"timeUnixNano":"${wrong}"`)).ok, false, wrong);
  assert.equal(otlp.readOtlpLine(line.replace(`"timeUnixNano":"${time}"`, '"timeUnixNano":"18446744073709551615"')).ok, true, 'the largest fixed64');
});

test('the W3C traceparent is written in version 00 and read back; what is not one starts a new trace (OB2)', () => {
  const text = formatTraceparent(CONTEXT);
  assert.equal(text, '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01');
  assert.deepEqual(parseTraceparent(text), some(CONTEXT));
  assert.deepEqual(parseTraceparent(formatTraceparent({ ...CONTEXT, sampled: false })), some({ ...CONTEXT, sampled: false }));
  // A later version is read for the fields version 00 has.
  assert.deepEqual(parseTraceparent('01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-later'), some(CONTEXT));
  for (const bad of [
    'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    '00-00000000000000000000000000000000-00f067aa0ba902b7-01',
    '00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01',
    '00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01',
    '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra',
    'not a traceparent',
  ]) {
    assert.deepEqual(parseTraceparent(bad), none, bad);
  }
});

test('the flat form the client protocol carries round-trips every kind, and metric totals are summed per attribute set (OB6)', () => {
  for (const signal of [...LOGS, ...SPANS, ...METRICS]) {
    const read = otlp.signal.read(JSON.parse(otlp.signal.encode(signal)), '$');
    assert.ok(read.ok);
    assert.deepEqual(read.value, signal);
  }
  const totals = totalMetrics([...METRICS, ...METRICS]);
  assert.equal(totals.length, 3);
  const calls = totals.find((total) => total.name === 'fwa.tool.calls');
  assert.deepEqual(calls && { count: calls.count, sum: calls.sum }, { count: 2, sum: 2 });
  const read = otlp.metricTotal.read(JSON.parse(otlp.metricTotal.encode(totals[0] ?? assert.fail())), '$');
  assert.ok(read.ok);
  assert.deepEqual(read.value, totals[0]);
});

test('OB4: a signal is read only with times OTLP can write, so every signal read is written to a line that reads back', () => {
  // Found by fuzzing: a log at 1e21 ms was read, and written as "1e+21000000" nanoseconds, which no reader takes.
  const log = (timeMs: number): string => JSON.stringify({ kind: 'Log', component: 'session', timeMs, level: 'info', message: 'm', attributes: [] });
  for (const timeMs of [1e21, 100_000_000_000_000, -1, 1.5]) assert.equal(parseJson(otlp.signal, log(timeMs)).ok, false, String(timeMs));
  for (const timeMs of [0, 99_999_999_999_999]) {
    const signal = parseJson(otlp.signal, log(timeMs));
    assert.ok(signal.ok);
    const read = otlp.readOtlpLine(otlp.otlpLine('Log', SOURCE, [signal.value]));
    assert.deepEqual(read.ok ? read.value.signals : read.error, [signal.value]);
  }
  assert.throws(() => otlp.otlpLine('Log', SOURCE, [{ ...LOGS[1], timeMs: 1e21 } as Signal]), /cannot write 1e\+21 ms as OTLP nanoseconds/);
});
