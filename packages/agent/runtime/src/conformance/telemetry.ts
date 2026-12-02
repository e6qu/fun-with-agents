// The conformance suite of the Telemetry port (5.2, design 31): logs, spans and
// metrics in the OpenTelemetry data model. `emit` takes a signal and returns
// at once: the agent never waits for its telemetry. An implementation that
// keeps signals (`keeps` is true) must read them back as they were given, and
// filter them as a query asks (OB6); one that keeps none is checked for the
// first part only, and must read nothing.

import { CORRELATION, SpanId, TraceId, none, some } from '@fwa/core';
import type { Signal, SignalQuery, TraceContext } from '@fwa/core';
import type { Telemetry } from '@fwa/ports';
import { caseList, equal } from './expect.ts';
import type { ConformanceCase } from './expect.ts';

export interface TelemetryUnderTest {
  readonly telemetry: Telemetry;
  /** Whether the implementation keeps what it is given, so that `read` finds it. */
  readonly keeps: boolean;
}

function traceId(text: string): TraceId {
  if (TraceId.is(text)) return text;
  throw new Error(`not a trace id: ${text}`);
}

function spanId(text: string): SpanId {
  if (SpanId.is(text)) return text;
  throw new Error(`not a span id: ${text}`);
}

const TRACE: TraceContext = { traceId: traceId('4bf92f3577b34da6a3ce929d0e0e4736'), spanId: spanId('00f067aa0ba902b7'), sampled: true };

const MODEL_CALL: Extract<Signal, { kind: 'Span' }> = {
  kind: 'Span',
  component: 'provider',
  name: 'chat claude-opus-5-5',
  spanKind: 'Client',
  context: { ...TRACE, spanId: spanId('b7ad6b7169203331') },
  parent: some(TRACE.spanId),
  startMs: 1_765_000_000_000,
  endMs: 1_765_000_002_345,
  status: { kind: 'Ok' },
  attributes: [
    [CORRELATION.session, 's1'],
    [CORRELATION.actor, 'main'],
    ['gen_ai.operation.name', 'chat'],
    ['gen_ai.system', 'anthropic'],
    ['gen_ai.request.model', 'claude-opus-5-5'],
    ['gen_ai.usage.input_tokens', 1234],
    ['gen_ai.usage.output_tokens', 56],
    ['fwa.cost.usd', 0.0123],
    ['fwa.cached', true],
  ],
};

const LOG: Signal = {
  kind: 'Log',
  component: 'session',
  timeMs: 1_765_000_000_100,
  level: 'warn',
  message: 'tool "write_file"\nline two \\ ünïcode 🙂',
  attributes: [
    [CORRELATION.session, 's1'],
    [CORRELATION.actor, 'main'],
    ['fwa.text', 'a "quoted" value, a backslash \\, a tab\t and a newline\n'],
    ['fwa.empty', ''],
    ['fwa.negative', -1.5],
    ['fwa.large', 9_007_199_254_740_991],
  ],
  trace: some(TRACE),
};

const METRIC: Signal = {
  kind: 'Metric',
  component: 'session',
  name: 'gen_ai.client.token.usage',
  unit: '{token}',
  timeMs: 1_765_000_002_345,
  attributes: [
    [CORRELATION.session, 's1'],
    [CORRELATION.actor, 'main'],
    ['gen_ai.token.type', 'input'],
  ],
  point: { kind: 'Histogram', value: 1234, bounds: [1, 4, 16, 64, 256, 1024, 4096] },
};

const EVERYTHING: SignalQuery = { kinds: ['Log', 'Span', 'Metric'], session: none, agent: none, component: none, level: none, since: none, until: none, limit: 10_000 };

function logAt(timeMs: number, level: 'debug' | 'info' | 'warn' | 'error', session: string, agent: string): Signal {
  return { kind: 'Log', component: 'session', timeMs, level, message: `at ${timeMs}`, attributes: [[CORRELATION.session, session], [CORRELATION.actor, agent]], trace: none };
}

export function telemetryConformanceCases(make: () => TelemetryUnderTest): readonly ConformanceCase[] {
  const { cases, add } = caseList();

  add('Telemetry: a log, a span and a metric are taken synchronously and read back as given (31)', async () => {
    const subject = make();
    for (const signal of [LOG, MODEL_CALL, METRIC]) {
      const returned: unknown = subject.telemetry.emit(signal);
      equal(returned, undefined, 'emit returns nothing: it is not waited for');
    }
    equal(await subject.telemetry.read(EVERYTHING), subject.keeps ? [LOG, MODEL_CALL, METRIC] : [], 'the signals');
  });

  add('Telemetry: a counter and a gauge, and a span with no parent and an error, are read back as given', async () => {
    const subject = make();
    const counter: Signal = { kind: 'Metric', component: 'egress', name: 'fwa.egress.requests', unit: '{request}', timeMs: 5, attributes: [], point: { kind: 'Counter', value: 1 } };
    const gauge: Signal = { kind: 'Metric', component: 'host', name: 'process.memory.usage', unit: 'By', timeMs: 6, attributes: [], point: { kind: 'Gauge', value: 52_428_800 } };
    const failed: Signal = { ...MODEL_CALL, parent: none, status: { kind: 'Error', message: 'the provider said 529' }, attributes: [] };
    subject.telemetry.emit(counter);
    subject.telemetry.emit(gauge);
    subject.telemetry.emit(failed);
    equal(await subject.telemetry.read(EVERYTHING), subject.keeps ? [counter, gauge, failed] : [], 'the signals');
  });

  add('Telemetry: a query picks by kind, session, agent, component, level and time, and keeps the last of its limit (OB6)', async () => {
    const subject = make();
    const signals = [logAt(10, 'debug', 's1', 'main'), logAt(20, 'info', 's1', 'main.1'), logAt(30, 'warn', 's2', 'main'), logAt(40, 'error', 's1', 'main'), MODEL_CALL];
    for (const signal of signals) subject.telemetry.emit(signal);
    if (!subject.keeps) {
      equal(await subject.telemetry.read(EVERYTHING), [], 'nothing is kept');
      return;
    }
    const [debug, info, warn, error] = signals;
    equal(await subject.telemetry.read({ ...EVERYTHING, kinds: ['Span'] }), [MODEL_CALL], 'spans');
    equal(await subject.telemetry.read({ ...EVERYTHING, kinds: ['Log'], session: some('s1') }), [debug, info, error], 'one session');
    equal(await subject.telemetry.read({ ...EVERYTHING, kinds: ['Log'], agent: some('main') }), [debug, warn, error], 'one agent');
    equal(await subject.telemetry.read({ ...EVERYTHING, component: some('provider') }), [MODEL_CALL], 'one component');
    equal(await subject.telemetry.read({ ...EVERYTHING, level: some('warn') }), [warn, error], 'warnings and errors');
    equal(await subject.telemetry.read({ ...EVERYTHING, kinds: ['Log'], since: some(20), until: some(30) }), [info, warn], 'between two times');
    equal(await subject.telemetry.read({ ...EVERYTHING, kinds: ['Log'], limit: 2 }), [warn, error], 'the last two');
  });

  add('Telemetry: many signals in a row are each kept, in order', async () => {
    const subject = make();
    const signals: Signal[] = [];
    for (let index = 0; index < 1_000; index += 1) {
      const signal: Signal = { kind: 'Metric', component: 'session', name: 'fwa.step', unit: '1', timeMs: index, attributes: [['fwa.index', index]], point: { kind: 'Counter', value: 1 } };
      signals.push(signal);
      subject.telemetry.emit(signal);
    }
    equal(await subject.telemetry.read(EVERYTHING), subject.keeps ? signals : [], 'every signal');
  });

  return cases;
}
