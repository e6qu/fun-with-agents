// The conformance suite of the Telemetry port (5.2, O5): a finished span with
// OpenTelemetry GenAI attribute names. Recording a span never fails, never
// throws and never waits: telemetry is not allowed to change what the agent
// does. An implementation that keeps spans must keep them as given; one that
// discards them (`recorded` is `None`) is checked for the first part only.

import type { Option } from '@fwa/core';
import type { Telemetry, TelemetryValue } from '../ports/ports.ts';
import { caseList, equal } from './expect.ts';
import type { ConformanceCase } from './expect.ts';

export interface SpanRecord {
  readonly name: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly attributes: readonly (readonly [string, TelemetryValue])[];
}

export interface TelemetryUnderTest {
  readonly telemetry: Telemetry;
  /** The spans kept since this subject was made, read back from where the implementation keeps them. */
  readonly recorded: Option<() => readonly SpanRecord[]>;
}

const MODEL_CALL: SpanRecord = {
  name: 'chat claude-opus-5-5',
  startMs: 1_765_000_000_000,
  endMs: 1_765_000_002_345,
  attributes: [
    ['gen_ai.operation.name', 'chat'],
    ['gen_ai.system', 'anthropic'],
    ['gen_ai.request.model', 'claude-opus-5-5'],
    ['gen_ai.usage.input_tokens', 1234],
    ['gen_ai.usage.output_tokens', 56],
    ['fwa.cost.usd', 0.0123],
    ['fwa.cached', true],
    ['fwa.retried', false],
  ],
};

const AWKWARD: SpanRecord = {
  name: 'tool "write_file"\nline two \\ ünïcode 🙂',
  startMs: 0,
  endMs: 0,
  attributes: [
    ['fwa.text', 'a "quoted" value, a backslash \\, a tab\t and a newline\n'],
    ['fwa.empty', ''],
    ['fwa.negative', -1.5],
    ['fwa.large', 9_007_199_254_740_991],
  ],
};

export function telemetryConformanceCases(make: () => TelemetryUnderTest): readonly ConformanceCase[] {
  const { cases, add } = caseList();

  add('Telemetry: a span with each kind of attribute is taken synchronously and kept as given (O5)', () => {
    const subject = make();
    const returned: unknown = subject.telemetry.span(MODEL_CALL.name, MODEL_CALL.startMs, MODEL_CALL.endMs, MODEL_CALL.attributes);
    equal(returned, undefined, 'span returns nothing: it is not waited for');
    if (subject.recorded.kind === 'Some') equal(subject.recorded.value(), [MODEL_CALL], 'the span');
  });

  add('Telemetry: text that needs escaping, empty values, no attributes and extreme numbers are kept as given', () => {
    const subject = make();
    subject.telemetry.span(AWKWARD.name, AWKWARD.startMs, AWKWARD.endMs, AWKWARD.attributes);
    subject.telemetry.span('bare', 5, 6, []);
    if (subject.recorded.kind === 'Some') equal(subject.recorded.value(), [AWKWARD, { name: 'bare', startMs: 5, endMs: 6, attributes: [] }], 'both spans');
  });

  add('Telemetry: many spans in a row are each kept, in order', () => {
    const subject = make();
    const spans: SpanRecord[] = [];
    for (let index = 0; index < 1_000; index += 1) {
      const span: SpanRecord = { name: `step ${index}`, startMs: index, endMs: index + 1, attributes: [['fwa.index', index]] };
      spans.push(span);
      subject.telemetry.span(span.name, span.startMs, span.endMs, span.attributes);
    }
    if (subject.recorded.kind === 'Some') equal(subject.recorded.value(), spans, 'every span');
  });

  return cases;
}
