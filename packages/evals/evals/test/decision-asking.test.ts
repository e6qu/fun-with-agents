// Asking a decision service several yes/no questions about one state in one
// request (27.2, 27.3): a record for each question, a refusal that is its
// question's alone, the request's tokens counted once, and the repeats after
// "later" that wait as long as the service asked.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Count, EffectId, MicroUsd, TokenCount, none, some } from '@fwa/core';
import type { DecisionFailure, DecisionReply, DecisionRequest, Millis, Probability, Result } from '@fwa/core';
import { parseSessionConfig } from '@fwa/host-node/assemble';
import { askYesNos } from '@fwa/runtime';
import type { DecisionService, YesNoAsk } from '@fwa/runtime';
import type { Decisions, Timers } from '@fwa/ports';
import { DEFAULT_EXAMPLE, HOSTED_DECISION_SERVICE, exampleConfig, exampleDecisionHooks } from '../src/index.ts';

function branded<T>(parse: (value: number) => Result<T, unknown>, value: number): T {
  const parsed = parse(value);
  if (!parsed.ok) throw new Error(`not valid: ${value}`);
  return parsed.value;
}

const configured = parseSessionConfig(exampleConfig({ ...DEFAULT_EXAMPLE, decisions: { kind: 'On', services: [HOSTED_DECISION_SERVICE], hooks: exampleDecisionHooks({ kind: 'Shadow' }, ['read_file']), decideFirst: { kind: 'Off' } } }));
assert.ok(configured.decisions.kind === 'On');
const JEV: DecisionService = configured.decisions.services[0]!;

/** Jev with a price for each kind of token and for each answer, so where each lands can be seen. */
const SERVICE: DecisionService = {
  ...JEV,
  retries: branded(Count.parse, 2),
  deadlineMs: branded(Count.parse, 60_000),
  pricing: {
    inputPerMillion: branded(MicroUsd.parse, 1_000_000),
    cachedInputPerMillion: some(branded(MicroUsd.parse, 100_000)),
    cacheWritePerMillion: none,
    outputPerMillion: branded(MicroUsd.parse, 0),
    perAnswer: branded(MicroUsd.parse, 5),
  },
};

function ask(name: string): YesNoAsk {
  return {
    use: { kind: 'Hook', hook: name as never, point: 'BeforeToolCall', onYes: 'Deny', probe: none },
    mode: { kind: 'Act', whenUnavailable: 'Undecided' },
    thresholds: { yesAtLeast: 0.9 as Probability, noAtMost: 0.1 as Probability },
    question: { instructions: `Is it ${name}?`, yes: `It is ${name}.`, no: `It is not ${name}.` },
    budget: 'Within',
  };
}

const STATE = { request: 'Tidy up.', call: { tool: 'shell', arguments: 'rm -rf build' } };

/** Timers whose waits are recorded and pass at once; the limit on the whole ask never fires. */
function timers(): { readonly timers: Timers; readonly waits: number[] } {
  const waits: number[] = [];
  let clock = 0;
  return {
    waits,
    timers: {
      now: () => (clock += 10) as Millis,
      after: (delayMs, fire) => {
        if (delayMs === SERVICE.deadlineMs) return () => undefined;
        waits.push(delayMs);
        const handle = setTimeout(fire, 0);
        return () => clearTimeout(handle);
      },
    },
  };
}

function port(replies: readonly ((request: DecisionRequest) => Result<DecisionReply, DecisionFailure>)[]): { readonly decisions: Decisions; readonly sent: DecisionRequest[] } {
  const sent: DecisionRequest[] = [];
  return {
    sent,
    decisions: {
      ask: async (request) => {
        sent.push(request);
        const next = replies[sent.length - 1];
        if (next === undefined) throw new Error('asked more often than expected');
        return next(request);
      },
    },
  };
}

function usage(input: number, cached: number) {
  return { inputTokens: branded(TokenCount.parse, input), outputTokens: branded(TokenCount.parse, 3), cachedInputTokens: branded(TokenCount.parse, cached), cacheWriteTokens: branded(TokenCount.parse, 0) };
}

function answering(yes: readonly number[], refused: readonly string[] = []) {
  return (request: DecisionRequest): Result<DecisionReply, DecisionFailure> => ({
    ok: true,
    value: {
      answers: request.questions.flatMap((question, index) => (refused.includes(question.name) ? [] : [{ name: question.name, answer: { kind: 'YesNo' as const, yes: yes[index] as Probability } }])),
      refused: refused.map((name) => ({ name, detail: `declined ${name}` })),
      usage: usage(2_000, 1_000),
    },
  });
}

const CONTEXT = { effect: branded((value: number) => EffectId.parse(`main#${value}:decision`), 1), signal: new AbortController().signal, record: () => undefined };

test('27.2: the questions about one state go in one request; each has its record, and the request\'s tokens are paid once', async () => {
  const service = port([answering([0.95, 0.5, 0.02])]);
  const clock = timers();
  const records = await askYesNos({ decisions: service.decisions, timers: clock.timers, service: SERVICE }, { state: STATE, asks: [ask('a'), ask('b'), ask('c')], cacheKey: some('fwa-key') }, CONTEXT);
  assert.equal(service.sent.length, 1, 'one request');
  assert.deepEqual(service.sent[0]!.questions.map((question) => question.name), ['q1', 'q2', 'q3']);
  assert.deepEqual(service.sent[0]!.state, STATE);
  assert.deepEqual(service.sent[0]!.cacheKey, some('fwa-key'));
  assert.deepEqual(records.map((record) => record.outcome.kind === 'Decided' ? record.outcome.answer : record.outcome.kind), ['Yes', 'Undecided', 'No']);
  assert.deepEqual(records.map((record) => record.askedWith), [2, 2, 2]);
  // 1,000 plain tokens at 1 USD a million and 1,000 read from the cache at 0.10: 1,100 micro-USD, once; 5 an answer.
  assert.deepEqual(records.map((record) => record.cost), [1_105, 5, 5]);
  assert.deepEqual(records.map((record) => record.usage.inputTokens), [2_000, 0, 0]);
  assert.deepEqual(clock.waits, []);
});

test('27.2: a question the service declines is that question\'s failure alone; the tokens go on the first answered record', async () => {
  const service = port([answering([0.95, 0.97], ['q1'])]);
  const records = await askYesNos({ decisions: service.decisions, timers: timers().timers, service: SERVICE }, { state: STATE, asks: [ask('a'), ask('b')], cacheKey: none }, CONTEXT);
  assert.deepEqual(records[0]!.outcome, { kind: 'Unavailable', failure: { kind: 'Refused', detail: 'declined q1' }, retried: 0 });
  assert.equal(records[0]!.cost, 0, 'a refusal is not an answer, and costs nothing here');
  assert.deepEqual(records[1]!.outcome, { kind: 'Decided', answer: 'Yes', yes: 0.97 });
  assert.equal(records[1]!.cost, 1_105);
});

test('DM6: a state over the limit is sent for no question, and every question is undecided', async () => {
  const service = port([]);
  const records = await askYesNos({ decisions: service.decisions, timers: timers().timers, service: { ...SERVICE, maxStateBytes: branded(Count.parse, 10) } }, { state: STATE, asks: [ask('a'), ask('b')], cacheKey: none }, CONTEXT);
  assert.equal(service.sent.length, 0);
  assert.deepEqual(records.map((record) => record.outcome.kind), ['Undecided', 'Undecided']);
});

test('27.3: after a 429 or a 529 the request is repeated after the wait the service asked for, or the growing one when it asked for less', async () => {
  const later = (retryAfterMs: ReturnType<typeof some<number>> | typeof none) => (): Result<DecisionReply, DecisionFailure> => ({ ok: false, error: { kind: 'Status', status: 429, detail: 'later', retryAfterMs } });
  const service = port([later(some(3_000)), later(some(100)), answering([0.95])]);
  const clock = timers();
  const [record] = await askYesNos({ decisions: service.decisions, timers: clock.timers, service: SERVICE }, { state: STATE, asks: [ask('a')], cacheKey: none }, CONTEXT);
  assert.equal(service.sent.length, 3);
  assert.deepEqual(clock.waits, [3_000, 1_000], 'the service\'s 3 s, then the growing 1 s rather than its 0.1 s');
  assert.deepEqual(record!.outcome, { kind: 'Decided', answer: 'Yes', yes: 0.95 });

  const exhausted = port([later(none), later(none), later(none)]);
  const records = await askYesNos({ decisions: exhausted.decisions, timers: timers().timers, service: SERVICE }, { state: STATE, asks: [ask('a'), ask('b')], cacheKey: none }, CONTEXT);
  assert.equal(exhausted.sent.length, 3, 'the first request and two repeats');
  assert.deepEqual(records.map((entry) => entry.outcome.kind === 'Unavailable' ? entry.outcome.retried : -1), [2, 2], 'every question unavailable, with the repeats counted');

  const refused = port([() => ({ ok: false, error: { kind: 'Status', status: 401, detail: 'no key', retryAfterMs: none } })]);
  const clockRefused = timers();
  await askYesNos({ decisions: refused.decisions, timers: clockRefused.timers, service: SERVICE }, { state: STATE, asks: [ask('a')], cacheKey: none }, CONTEXT);
  assert.equal(refused.sent.length, 1, 'a 401 is not repeated');
  assert.deepEqual(clockRefused.waits, []);
});

test('DM2: a decision service named by an alias that moves to each release is refused', () => {
  for (const model of ['jev-latest', 'gpt-6-luna-preview']) {
    const text = exampleConfig({ ...DEFAULT_EXAMPLE, decisions: { kind: 'On', services: [{ ...HOSTED_DECISION_SERVICE, model }], hooks: exampleDecisionHooks({ kind: 'Shadow' }, ['read_file']), decideFirst: { kind: 'Off' } } });
    assert.throws(() => parseSessionConfig(text), new RegExp(`model "${model}" is an alias`));
  }
});
