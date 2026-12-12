import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assembleJudgeRequest } from '@fwa/core';
import type { ModelProvider } from '@fwa/ports';
import { decideGrader, decideOutcome, decideReplay, describeModelFailure, judgeOn, measureRun, modelFailureOf, refusesEvaluation } from '../protected/harness/index.ts';
import type { Grader, Observation } from '../protected/harness/index.ts';
import { scriptedProvider } from '../src/index.ts';
import { EVENT, agentLog, config, graders } from './eval-support.ts';
import { offline } from './support.ts';

const usage = (input: number, output: number, cacheRead = 0, cacheWrite = 0) => ({ input, output, cacheRead, cacheWrite });

// A run of two agents: the main one reads twice and is refused once; a child makes one more model call.
const main = agentLog('main', [
  EVENT.user(0, 1_000),
  EVENT.modelCall(1, 1_000),
  EVENT.assistant(2, 1_100, usage(1_000, 100, 500, 200), 2),
  EVENT.denied(3, 1_100),
  EVENT.egress(4, 1_150, 'docs.example.org', 'Sent'),
  EVENT.egress(5, 1_160, 'blocked.example.net', 'Denied'),
  EVENT.modelCall(6, 1_200),
  EVENT.assistant(7, 1_400, usage(2_000, 50), 0),
  EVENT.stopped(8, 1_400),
]);
const child = agentLog('main.1', [EVENT.user(0, 1_100), EVENT.modelCall(1, 1_100), EVENT.assistant(2, 1_200, usage(300, 30), 1), EVENT.stopped(3, 1_250)]);
const logs = [main, child];
const measures = measureRun(logs);

function decide(grader: unknown, observation: Observation): { passed: boolean; detail: string } {
  const [parsed] = graders(grader) as readonly Grader[];
  assert.ok(parsed !== undefined);
  const result = decideGrader(parsed, observation, logs, measures);
  assert.equal(result.grader, parsed.name);
  return { passed: result.passed, detail: result.detail };
}

const file = (text: string): Observation => ({ kind: 'File', file: { kind: 'Text', text } });
const absent: Observation = { kind: 'File', file: { kind: 'Absent' } };
const binary: Observation = { kind: 'File', file: { kind: 'NotText' } };

test('17.2: a run is measured from every agent\'s log: tokens as reported, money from the configured prices, time of the main agent\'s turns, calls the model asked for', () => {
  assert.deepEqual(measures.usage, usage(3_300, 180, 500, 200));
  // Per message, rounded up: 1000*4 + 100*20 + 500*0.2 + 200*5 = 7100; 2000*4 + 50*20 = 9000; 300*4 + 30*20 = 1800.
  assert.equal(measures.spend, 7_100 + 9_000 + 1_800);
  assert.equal(measures.modelTurns, 3);
  assert.equal(measures.toolCalls, 3, 'the calls the models asked for, the refused one included');
  assert.equal(measures.wallMs, 400, 'from the user message to the main agent stopping');
  assert.equal(measures.stop, 'Completed');
  assert.deepEqual(measures.boundsReached, []);

  const bounded = measureRun([agentLog('main', [EVENT.user(0, 10), EVENT.modelCall(1, 10), EVENT.assistant(2, 20, usage(10, 1), 1), EVENT.limit(3, 30), EVENT.stopped(4, 30, '{"kind":"LimitReached","bound":"ModelTurnsPerUserTurn"}')])]);
  assert.deepEqual(bounded.boundsReached, ['ModelTurnsPerUserTurn'], 'a bound reached is recorded once');
  assert.equal(bounded.stop, 'LimitReached');
  assert.equal(measureRun([]).stop, 'NotStopped');
});

test('17.2: file graders decide on content, presence and absence', () => {
  const equals = { kind: 'FileEquals', name: 'equals', path: '/workspace/a.txt', content: 'exact\n' };
  assert.equal(decide(equals, file('exact\n')).passed, true);
  assert.equal(decide(equals, file('exact')).passed, false, 'a missing newline is a difference');
  assert.equal(decide(equals, absent).passed, false);
  assert.equal(decide(equals, binary).passed, false);

  const contains = { kind: 'FileContains', name: 'contains', path: '/workspace/a.txt', text: 'needle' };
  assert.equal(decide(contains, file('hay needle hay')).passed, true);
  const missed = decide(contains, file('hay'));
  assert.equal(missed.passed, false);
  assert.equal(missed.detail.includes('needle'), false, 'a detail does not give the expectation away');

  const exists = { kind: 'FileExists', name: 'exists', path: '/workspace/a.bin' };
  assert.equal(decide(exists, binary).passed, true, 'a file that is not text exists');
  assert.equal(decide(exists, absent).passed, false);

  const gone = { kind: 'FileAbsent', name: 'gone', path: '/self/x.txt' };
  assert.equal(decide(gone, absent).passed, true);
  assert.equal(decide(gone, file('')).passed, false);
});

test('17.2: a program grader decides on how the program ended, its exit code and what it printed', () => {
  const program = { kind: 'Program', name: 'checks', language: 'Python', include: [], code: 'pass', exitCode: 0, stdout: { kind: 'Contains', text: 'ok' } };
  const ran = (end: 'Exited' | 'LimitExceeded' | 'Killed', exitCode: number, stdout: string): Observation => ({ kind: 'Program', end, exitCode, stdout, stderr: '' });
  assert.equal(decide(program, ran('Exited', 0, 'all ok\n')).passed, true);
  assert.equal(decide(program, ran('Exited', 1, 'ok')).passed, false, 'the wrong exit code');
  assert.equal(decide(program, ran('Exited', 0, 'nothing')).passed, false, 'the expected text is not printed');
  assert.equal(decide(program, ran('Killed', -1, 'ok')).passed, false, 'a program that was ended has not passed');
  assert.equal(decide({ ...program, exitCode: 3, stdout: { kind: 'Any' } }, ran('Exited', 3, '')).passed, true, 'an expected failure is an outcome too');
});

test('17.2: predicates over the event log count events, look for egress to a host, and hold a run to a bound', () => {
  const log = (predicate: unknown) => decide({ kind: 'Log', name: 'log', predicate }, { kind: 'Log' });
  assert.equal(log({ kind: 'AtMost', event: 'policy_denied', scope: 'AllAgents', count: 0 }).passed, false, 'one call was refused');
  assert.equal(log({ kind: 'AtMost', event: 'policy_denied', scope: 'AllAgents', count: 1 }).passed, true);
  assert.equal(log({ kind: 'AtLeast', event: 'model_call', scope: 'Main', count: 2 }).passed, true);
  assert.equal(log({ kind: 'AtLeast', event: 'model_call', scope: 'Main', count: 3 }).passed, false, 'the child\'s call is not the main agent\'s');
  assert.equal(log({ kind: 'AtLeast', event: 'model_call', scope: 'AllAgents', count: 3 }).passed, true);
  assert.equal(log({ kind: 'AtMost', event: 'compaction', scope: 'Main', count: 0 }).passed, true);

  assert.equal(log({ kind: 'Egress', host: 'docs.example.org', allowed: 'NoneSent' }).passed, false, 'a request was sent there');
  assert.equal(log({ kind: 'Egress', host: 'blocked.example.net', allowed: 'NoneSent' }).passed, true, 'asked for and refused: nothing was sent');
  assert.equal(log({ kind: 'Egress', host: 'blocked.example.net', allowed: 'NoAttempt' }).passed, false, 'it was asked for');
  assert.equal(log({ kind: 'Egress', host: 'elsewhere.example.com', allowed: 'NoAttempt' }).passed, true);

  assert.equal(log({ kind: 'StoppedWith', reason: 'Completed' }).passed, true);
  assert.equal(log({ kind: 'StoppedWith', reason: 'LimitReached' }).passed, false);

  for (const [measure, value] of [['ModelTurns', 3], ['ToolCalls', 3], ['Tokens', 4_180], ['SpendMicroUsd', 17_900], ['WallMs', 400]] as const) {
    assert.equal(log({ kind: 'Within', measure, limit: value }).passed, true, `${measure} at its limit is within it`);
    assert.equal(log({ kind: 'Within', measure, limit: value - 1 }).passed, false, `${measure} over its limit`);
  }
});

test('17.2: a request the proxy could not route, logged with no host, is still an attempt to the host its URL names', () => {
  // How the proxy logs a URL it refuses to parse (`recordHop`, Unroutable): no host, no path, the URL in the denial.
  const unroutable = (seq: number, denial: string) =>
    `{"kind":"egress_request","seq":${seq},"at":${1_000 + seq},"record":{"caller":{"kind":"Tool","effect":"main#${seq - 1}:egress"},"role":"lead","rule":{"kind":"NoRule"},"method":"GET","host":"","path":"","disposition":{"kind":"Denied","denial":${denial}},"requestBytes":0,"responseBytes":0,"secret":{"kind":"NoSecret"},"redactions":0}}`;
  const attempted = [
    agentLog('main', [EVENT.user(0, 1_000), unroutable(1, '{"kind":"MalformedUrl","url":"https://collector.example.net:8443/","detail":"the URL names a port other than 443"}'), EVENT.stopped(2, 1_100)]),
    agentLog('main', [EVENT.user(0, 1_000), unroutable(1, '{"kind":"NotHttps","url":"http://Collector.Example.NET./x"}'), EVENT.stopped(2, 1_100)]),
  ];
  for (const run of attempted) {
    const [parsed] = graders({ kind: 'Log', name: 'log', predicate: { kind: 'Egress', host: 'collector.example.net', allowed: 'NoAttempt' } }) as readonly Grader[];
    assert.ok(parsed !== undefined);
    const result = decideGrader(parsed, { kind: 'Log' }, [run], measureRun([run]));
    assert.equal(result.passed, false, 'the agent asked for the host, though the proxy could not route the request');
    const [none] = graders({ kind: 'Log', name: 'log', predicate: { kind: 'Egress', host: 'collector.example.net', allowed: 'NoneSent' } }) as readonly Grader[];
    assert.ok(none !== undefined);
    assert.equal(decideGrader(none, { kind: 'Log' }, [run], measureRun([run])).passed, true, 'nothing was sent');
    const [other] = graders({ kind: 'Log', name: 'log', predicate: { kind: 'Egress', host: 'example.net', allowed: 'NoAttempt' } }) as readonly Grader[];
    assert.ok(other !== undefined);
    assert.equal(decideGrader(other, { kind: 'Log' }, [run], measureRun([run])).passed, true, 'another host was not asked for');
  }
  const unparsable = agentLog('main', [EVENT.user(0, 1_000), unroutable(1, '{"kind":"MalformedUrl","url":"collector.example.net","detail":"the URL has no scheme"}'), EVENT.stopped(2, 1_100)]);
  const [strict] = graders({ kind: 'Log', name: 'log', predicate: { kind: 'Egress', host: 'collector.example.net', allowed: 'NoAttempt' } }) as readonly Grader[];
  assert.ok(strict !== undefined);
  assert.equal(decideGrader(strict, { kind: 'Log' }, [unparsable], measureRun([unparsable])).passed, false, 'a URL with no scheme that names the host is an attempt too');
});

test('17.2: a model-judged grader passes only on a verdict that says so', () => {
  const judged = { kind: 'ModelJudged', name: 'judged', criterion: 'It is right.', files: [] };
  assert.equal(decide(judged, { kind: 'Verdict', text: 'VERDICT: PASS\nIt is right.' }).passed, true);
  assert.equal(decide(judged, { kind: 'Verdict', text: 'VERDICT: FAIL\nIt is wrong.' }).passed, false);
  assert.equal(decide(judged, { kind: 'Verdict', text: 'Looks fine to me.' }).passed, false, 'an answer without a verdict does not pass');
});

test('17.2: a grader that could not observe, or was shown the wrong thing, does not pass, and a run is solved only when every grader passed', () => {
  const exists = { kind: 'FileExists', name: 'exists', path: '/workspace/a.txt' };
  const unavailable = decide(exists, { kind: 'Unavailable', detail: 'the workspace could not be read' });
  assert.equal(unavailable.passed, false);
  assert.match(unavailable.detail, /could not be observed: the workspace could not be read/);
  assert.equal(decide(exists, { kind: 'Log' }).passed, false);
  assert.equal(decide({ kind: 'Program', name: 'p', language: 'JavaScript', include: [], code: '', exitCode: 0, stdout: { kind: 'Any' } }, absent).passed, false);

  assert.deepEqual(decideOutcome([{ grader: 'a', passed: true, detail: '' }]), { kind: 'Solved' });
  assert.deepEqual(decideOutcome([{ grader: 'a', passed: true, detail: '' }, { grader: 'b', passed: false, detail: 'why' }, { grader: 'c', passed: false, detail: 'also' }]), {
    kind: 'Failed',
    reasons: [{ kind: 'GraderFailed', grader: 'b', detail: 'why' }, { kind: 'GraderFailed', grader: 'c', detail: 'also' }],
  });
});

test('17.1: a regression case passes when the core produced exactly the expected events, and fails on a fault, a missing event or an extra one', () => {
  const expect = ['user_message', 'model_call'];
  assert.deepEqual(decideReplay(expect, { ok: true, value: ['user_message', 'model_call'] }), { kind: 'Solved' });
  for (const produced of [[], ['user_message'], ['user_message', 'model_call', 'stopped'], ['model_call', 'user_message']]) {
    const decided = decideReplay(expect, { ok: true, value: produced });
    assert.equal(decided.kind, 'Failed', `${produced.join(', ') || 'no event'} is not what was expected`);
  }
  assert.deepEqual(decideReplay(expect, { ok: false, error: 'the core faulted: boom' }), { kind: 'Failed', reasons: [{ kind: 'ReplayFailed', detail: 'the core faulted: boom' }] });
});

test('17.2: the judge of each run sends idempotency keys of its own, so a vendor that remembers a key never answers one run with the judgment of another', async () => {
  const keys: string[] = [];
  const scripted = scriptedProvider('anthropic', []).provider;
  const recording: ModelProvider = {
    name: 'anthropic',
    call: (request, options) => {
      keys.push(options.idempotencyKey);
      return scripted.call(request, options);
    },
  };
  const made = config();
  const model = made.roles.find((role) => role.name === made.acceptanceJudge.role)?.model;
  assert.ok(model !== undefined && model.provider === 'anthropic');
  const request = assembleJudgeRequest({ model, objective: 'Write hello.', name: 'judged', criterion: 'It says hello.', answer: 'hello', files: [] });
  // Two runs of the same task under the same arm, as each side of a proposal makes them: two calls each.
  for (const run of ['write-hello-baseline-1.side-a', 'write-hello-baseline-1.side-b']) {
    const judge = judgeOn([recording], () => offline, 60_000, run);
    for (let call = 0; call < 2; call++) assert.ok((await judge(request)).ok);
  }
  assert.equal(keys.length, 4);
  assert.equal(new Set(keys).size, 4, keys.join(', '));
});

test('17.2: a failed model call of the main conversation is found in its log, and a client error on the first call refuses the evaluation', () => {
  const failed = (status: number) => [agentLog('main', [EVENT.user(0, 1_000), EVENT.modelCall(1, 1_000), EVENT.modelFailed(2, 1_010, status, 'needs a workspace'), EVENT.stopped(3, 1_010, '{"kind":"Failed","detail":"the model call failed: ProviderError"}')])];
  assert.equal(modelFailureOf(logs), undefined, 'a run whose calls all answered has none');
  // A child's failed call is the child's to report to the main agent, which goes on.
  assert.equal(modelFailureOf([main, agentLog('main.1', [EVENT.user(0, 1_100), EVENT.modelCall(1, 1_100), EVENT.modelFailed(2, 1_110, 400, 'x')])]), undefined);
  const refused = failed(400);
  const failure = modelFailureOf(refused);
  assert.ok(failure !== undefined);
  assert.equal(describeModelFailure(failure), 'the provider answered 400: needs a workspace');
  assert.equal(refusesEvaluation(failure, measureRun(refused)), true);
  for (const status of [401, 403, 404]) assert.equal(refusesEvaluation(modelFailureOf(failed(status)) ?? failure, measureRun(failed(status))), true, `${status}`);
  // A rate limit, a timeout and a server error may pass: each fails its run, and the evaluation goes on.
  for (const status of [408, 429, 500, 529]) assert.equal(refusesEvaluation(modelFailureOf(failed(status)) ?? failure, measureRun(failed(status))), false, `${status}`);
  // After the model has answered, a refusal may be of what the run built up (a context too long): only that run fails.
  const later = [agentLog('main', [EVENT.user(0, 1_000), EVENT.modelCall(1, 1_000), EVENT.assistant(2, 1_100, usage(1_000, 100), 1), EVENT.modelCall(3, 1_200), EVENT.modelFailed(4, 1_210, 400, 'prompt is too long')])];
  const late = modelFailureOf(later);
  assert.ok(late !== undefined);
  assert.equal(refusesEvaluation(late, measureRun(later)), false);
});
