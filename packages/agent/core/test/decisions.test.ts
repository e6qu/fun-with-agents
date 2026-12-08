// Decision models (3.16, section 27): the pure part. What an answer means, what
// a decision hook may do with it, when a judged check is settled without the
// judge, what a state is and when it is too large, and the report over a log.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ANY_FILTER,
  AGREEMENT_GRID,
  Count,
  budgetedMode,
  probeStep,
  CONFIGURED_DECISIONS,
  FIT_FEWEST_CHECKS,
  DecisionServiceName,
  HookName,
  MicroUsd,
  Probability,
  TokenCount,
  choiceAnswer,
  decideChoice,
  decideYesNo,
  decisionCost,
  decisionTokenCost,
  decisionHookAnswer,
  decisionRetryable,
  decisionsReport,
  describeJudgeFit,
  effectiveDecideFirst,
  effectiveHooks,
  fitJudgeThresholds,
  fitState,
  hookDecisionState,
  judgeStep,
  none,
  outcomeOf,
  renderDecisionsReport,
  sameDecisionSettings,
  some,
  stateJson,
  stateText,
  sumAgreement,
  yesNoThresholdsProblem,
} from '../src/index.ts';
import type { AgentEvent, AgreementRow, DecisionHookSpec, DecisionPricing, DecisionUsage, DecisionSettings, DecisionMode, DecisionOutcome, DecisionRecord, HookEvent, OptionProbability, YesNoThresholds } from '../src/index.ts';

function p(value: number): Probability {
  const parsed = Probability.parse(value);
  if (!parsed.ok) throw new Error(`not a probability: ${value}`);
  return parsed.value;
}

function tokens(value: number): TokenCount {
  if (!TokenCount.is(value)) throw new Error(`not a token count: ${value}`);
  return value;
}

function usd(value: number): MicroUsd {
  if (!MicroUsd.is(value)) throw new Error(`not an amount: ${value}`);
  return value;
}

function hook(name: string): HookName {
  const parsed = HookName.parse(name);
  if (!parsed.ok) throw new Error(`not a hook name: ${name}`);
  return parsed.value;
}

const T: YesNoThresholds = { yesAtLeast: p(0.9), noAtMost: p(0.1) };
const SHADOW: DecisionMode = { kind: 'Shadow' };
const ACT_GO_ON: DecisionMode = { kind: 'Act', whenUnavailable: 'Undecided' };
const ACT_STOP: DecisionMode = { kind: 'Act', whenUnavailable: 'Stop' };
const DENY = { kind: 'Deny', reason: 'not this way' } as const;
const NOTICE = { kind: 'AddContext', text: 'take care' } as const;
const UNAVAILABLE: DecisionOutcome = { kind: 'Unavailable', failure: { kind: 'Status', status: 503, detail: 'down', retryAfterMs: none }, retried: 0 };

test('DM5: a probability is a number from 0 to 1; anything else is refused', () => {
  for (const value of [0, 0.5, 1]) assert.ok(Probability.parse(value).ok, String(value));
  for (const value of [-0.01, 1.01, Number.NaN, Number.POSITIVE_INFINITY]) assert.equal(Probability.parse(value).ok, false, String(value));
});

test('DM5: yes/no is decided only at or beyond its thresholds, and is undecided between them', () => {
  assert.deepEqual(decideYesNo(p(0.95), T), { kind: 'Decided', answer: 'Yes', probability: 0.95, margin: 0.8999999999999999 });
  assert.equal(decideYesNo(p(0.9), T).kind, 'Decided', 'the threshold itself decides');
  assert.deepEqual(decideYesNo(p(0.05), T).kind === 'Decided' && decideYesNo(p(0.05), T), { kind: 'Decided', answer: 'No', probability: 0.95, margin: 0.9 });
  assert.equal(decideYesNo(p(0.1), T).kind, 'Decided');
  for (const value of [0.11, 0.5, 0.89]) assert.equal(decideYesNo(p(value), T).kind, 'Undecided', String(value));
  assert.deepEqual(yesNoThresholdsProblem(T), none);
  const problem = yesNoThresholdsProblem({ yesAtLeast: p(0.6), noAtMost: p(0.6) });
  assert.match(problem.kind === 'Some' ? problem.value : '', /must be below/, 'no probability may be both yes and no');
});

test('DM5: a choice is decided by its top probability and its margin over the next, computed here and not taken from the service', () => {
  const answer = (values: readonly [string, number][]): [OptionProbability, ...OptionProbability[]] => {
    const out = values.map(([option, value]) => ({ option, probability: p(value) }));
    const [first, ...rest] = out;
    if (first === undefined) throw new Error('empty');
    return [first, ...rest];
  };
  const thresholds = { minProbability: p(0.6), minMargin: p(0.2) };
  assert.deepEqual(decideChoice(answer([['a', 0.1], ['b', 0.7], ['c', 0.2]]), thresholds), { kind: 'Decided', option: 'b', probability: 0.7, margin: 0.49999999999999994 });
  assert.equal(decideChoice(answer([['a', 0.55], ['b', 0.45]]), thresholds).kind, 'Undecided', 'below the minimum probability');
  assert.equal(decideChoice(answer([['a', 0.62], ['b', 0.38]]), { minProbability: p(0.6), minMargin: p(0.3) }).kind, 'Undecided', 'margin too small');
  assert.equal(decideChoice(answer([['a', 0.5], ['b', 0.5]]), { minProbability: p(0.5), minMargin: p(0.01) }).kind, 'Undecided', 'a tie has no margin');
});

test('DM5: a choice answer must name exactly the options asked, each once', () => {
  const options: [{ name: string; description: string }, ...{ name: string; description: string }[]] = [
    { name: 'read', description: 'it only reads' },
    { name: 'write', description: 'it writes' },
  ];
  const given = (entries: readonly [string, number][]): OptionProbability[] => entries.map(([option, value]) => ({ option, probability: p(value) }));
  const okAnswer = choiceAnswer(options, given([['write', 0.3], ['read', 0.7]]));
  assert.ok(okAnswer.ok && okAnswer.value.kind === 'Choice');
  assert.deepEqual(okAnswer.value.probabilities.map((entry) => entry.option), ['read', 'write'], 'in the order of the question');
  const missing = choiceAnswer(options, given([['read', 1]]));
  assert.ok(!missing.ok && /no probability for the option "write"/.test(missing.error));
  const extra = choiceAnswer(options, given([['read', 0.5], ['write', 0.3], ['delete', 0.2]]));
  assert.ok(!extra.ok && /"delete", which was not an option/.test(extra.error));
  const twice = choiceAnswer(options, given([['read', 0.5], ['read', 0.5], ['write', 0]]));
  assert.ok(!twice.ok && /twice/.test(twice.error));
});

test('DM4: a decision hook denies or adds context only on a decided "yes" in Act mode; everything else is Allow', () => {
  const yes = outcomeOf(p(0.97), T);
  const no = outcomeOf(p(0.02), T);
  const between = outcomeOf(p(0.5), T);
  const allow = { kind: 'Verdict', verdict: { kind: 'Allow' } };
  assert.deepEqual(decisionHookAnswer(ACT_GO_ON, yes, DENY), { kind: 'Verdict', verdict: { kind: 'Deny', reason: 'not this way' } });
  assert.deepEqual(decisionHookAnswer(ACT_GO_ON, yes, NOTICE), { kind: 'Verdict', verdict: { kind: 'AddContext', text: 'take care' } });
  for (const outcome of [no, between, UNAVAILABLE]) assert.deepEqual(decisionHookAnswer(ACT_GO_ON, outcome, DENY), allow, outcome.kind);
  // Shadow mode never changes what the agent does, whatever the answer.
  for (const outcome of [yes, no, between, UNAVAILABLE]) assert.deepEqual(decisionHookAnswer(SHADOW, outcome, DENY), allow, `shadow ${outcome.kind}`);
  // With "Stop", no answer ends the turn; it is never read as an answer.
  assert.equal(decisionHookAnswer(ACT_STOP, UNAVAILABLE, DENY).kind, 'Unavailable');
  assert.deepEqual(decisionHookAnswer(ACT_STOP, between, DENY), allow, 'undecided is not unavailable');
});

function serviceName(name: string): DecisionServiceName {
  const parsed = DecisionServiceName.parse(name);
  if (!parsed.ok) throw new Error(`not a decision service name: ${name}`);
  return parsed.value;
}

function record(outcome: DecisionOutcome, mode: DecisionMode, overrides: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    use: { kind: 'Judge', check: 'documented' },
    service: serviceName('jev'),
    mode,
    thresholds: T,
    outcome,
    usage: { inputTokens: tokens(400), outputTokens: tokens(1), cachedInputTokens: tokens(0), cacheWriteTokens: tokens(0) },
    cost: usd(17),
    elapsedMs: 80,
    budget: 'Within',
    askedWith: 0,
    ...overrides,
  };
}

test('DM7: a judged check is settled by a decided answer in Act mode, and goes to the judge model otherwise', () => {
  const pass = judgeStep(record(outcomeOf(p(0.96), T), ACT_GO_ON));
  assert.equal(pass.kind, 'Pass');
  assert.match(pass.kind === 'Pass' ? pass.reason : '', /decided by the decision model, not the judge: .* 0\.960, at or above passAtLeast 0\.900/);
  const fail = judgeStep(record(outcomeOf(p(0.04), T), ACT_GO_ON));
  assert.equal(fail.kind, 'Fail');
  assert.equal(judgeStep(record(outcomeOf(p(0.5), T), ACT_GO_ON)).kind, 'AskJudge');
  assert.equal(judgeStep(record({ kind: 'Undecided', why: { kind: 'StateTooLarge', bytes: 900, limit: 100 } }, ACT_GO_ON)).kind, 'AskJudge');
  const tooLarge = judgeStep(record({ kind: 'Undecided', why: { kind: 'StateTooLarge', bytes: 900, limit: 100 } }, ACT_STOP));
  assert.equal(tooLarge.kind, 'Fail', 'a state too large to send is no answer, and the configuration says the check is not judged then');
  assert.match(tooLarge.kind === 'Fail' ? tooLarge.reason : '', /the state is 900 bytes, over the decision service's limit of 100/);
  assert.equal(judgeStep(record(UNAVAILABLE, ACT_GO_ON)).kind, 'AskJudge');
  assert.equal(judgeStep(record(UNAVAILABLE, ACT_STOP)).kind, 'Fail', 'no answer, and the configuration says the check is not judged then');
  for (const outcome of [outcomeOf(p(0.99), T), outcomeOf(p(0.01), T)]) assert.equal(judgeStep(record(outcome, SHADOW)).kind, 'AskJudge', 'shadow asks the judge too');
});

test('DM6: a state is sent whole or not at all, measured in bytes of its JSON, in UTF-8', () => {
  // {"a":"héllo"} is 14 bytes: é is two.
  assert.deepEqual(fitState({ a: 'héllo' }, 14), { kind: 'Fits', state: { a: 'héllo' }, bytes: 14 });
  assert.deepEqual(fitState({ a: 'héllo' }, 13), { kind: 'TooLarge', bytes: 14, limit: 13 });
});

test('DM6: a state is an object of named parts; as text, for a service that reads only text, each part is a line or a block under its name', () => {
  const state = { request: 'Fix the bug.', call: { tool: 'shell', arguments: { command: 'ls' } }, files: ['a.ts', 'b.ts'] };
  assert.equal(stateJson(state), JSON.stringify(state));
  assert.equal(stateText(state), ['request: Fix the bug.', 'call:', '  tool: shell', '  arguments:', '    command: ls', 'files:', '  - a.ts', '  - b.ts'].join('\n'));
});

test('DM6: a hook state is written only at the points a decision may attach to, and only from what that point needs', () => {
  const before: HookEvent = {
    point: 'BeforeToolCall',
    agent: 'main' as never,
    role: 'implementer' as never,
    invocation: { tool: 'shell' as never, kind: 'Exec', program: { kind: 'Shell', command: 'rm -rf /workspace/lib' } } as never,
  } as never;
  assert.equal(hookDecisionState(before, { kind: 'None' }).kind, 'None', 'a call without the request it serves is not asked about');
  const state = hookDecisionState(before, { kind: 'Request', request: 'Tidy the build output.', description: 'Runs a shell command.' });
  assert.ok(state.kind === 'Some');
  assert.equal(state.value['request'], 'Tidy the build output.');
  const call = state.value['call'] as { readonly [name: string]: unknown };
  assert.equal(call['tool'], 'shell');
  assert.equal(call['description'], 'Runs a shell command.');
  assert.match(JSON.stringify(call['arguments']), /rm -rf \/workspace\/lib/);
  const stop = { point: 'BeforeStop', agent: 'main', role: 'implementer', reason: 'Completed', filesChanged: 0, acceptance: [] } as never as HookEvent;
  assert.equal(hookDecisionState(stop, { kind: 'None' }).kind, 'None', 'a stop without the request and the answer is not asked about');
  const stopState = hookDecisionState(stop, { kind: 'Stop', request: 'Fix the bug.', answer: 'Done.' });
  assert.ok(stopState.kind === 'Some');
  assert.equal(stopState.value['request'], 'Fix the bug.');
  assert.equal(stopState.value['answer'], 'Done.');
});

function used(input: number, output: number, cached = 0, written = 0): DecisionUsage {
  return { inputTokens: tokens(input), outputTokens: tokens(output), cachedInputTokens: tokens(cached), cacheWriteTokens: tokens(written) };
}

function priced(input: number, output: number, perAnswer: number, cache: { readonly cached?: number; readonly written?: number } = {}): DecisionPricing {
  return {
    inputPerMillion: usd(input),
    cachedInputPerMillion: cache.cached === undefined ? none : some(usd(cache.cached)),
    cacheWritePerMillion: cache.written === undefined ? none : some(usd(cache.written)),
    outputPerMillion: usd(output),
    perAnswer: usd(perAnswer),
  };
}

test('DM9: a decision costs its tokens at the configured price; only 429 and 529 are tried again', () => {
  assert.equal(decisionCost(used(1_000_000, 5), priced(42_000, 0, 0)), 42_000);
  assert.equal(decisionCost(used(0, 0), priced(0, 0, 1_000)), 1_000, 'a service priced per answer costs that much an answer');
  assert.equal(decisionCost(used(1, 0), priced(42_000, 0, 0)), 1, 'rounded up, never to nothing');
  assert.ok(decisionRetryable({ kind: 'Status', status: 429, detail: '', retryAfterMs: none }));
  assert.ok(decisionRetryable({ kind: 'Status', status: 529, detail: '', retryAfterMs: some(2000) }));
  for (const failure of [{ kind: 'Status', status: 401, detail: '', retryAfterMs: none }, { kind: 'Status', status: 422, detail: '', retryAfterMs: none }, { kind: 'TimedOut' }, { kind: 'Malformed', detail: '' }] as const) {
    assert.equal(decisionRetryable(failure), false, JSON.stringify(failure));
  }
});

test('DM9: tokens read from or written to the service\'s cache cost their own rates, and the input rate when none is configured', () => {
  // A million in: 600k read from the cache, 100k written to it, 300k neither.
  const usage = used(1_000_000, 0, 600_000, 100_000);
  assert.equal(decisionTokenCost(usage, priced(100_000, 0, 0, { cached: 10_000, written: 125_000 })), 30_000 + 6_000 + 12_500);
  assert.equal(decisionTokenCost(usage, priced(100_000, 0, 0)), 100_000, 'no cache price: every input token at the input rate');
  assert.equal(decisionCost(usage, priced(100_000, 0, 7, { cached: 10_000, written: 125_000 })), 48_500 + 7, 'the price of an answer on top');
});

function event(seq: number, body: AgentEvent extends infer E ? (E extends { readonly seq: unknown } ? Omit<E, 'seq' | 'at'> : never) : never): AgentEvent {
  return { ...body, seq, at: 0 } as never;
}

test('27.6: the report counts each point by mode, says what shadow answers would have done, and compares shadow answers with the judge', () => {
  const gate = hook('destructive-command');
  const hookUse = { kind: 'Hook', hook: gate, point: 'BeforeToolCall', onYes: 'Deny', probe: none } as const;
  const judgeReply = (passed: boolean) => ({ role: 'Assistant', parts: [{ kind: 'Text', text: passed ? 'VERDICT: PASS\nfine' : 'VERDICT: FAIL\nno' }], stop: 'EndTurn' });
  const events: AgentEvent[] = [
    event(1, { kind: 'decision', effect: 'e1', record: record(outcomeOf(p(0.97), T), SHADOW, { use: hookUse }) } as never),
    event(2, { kind: 'decision', effect: 'e2', record: record(outcomeOf(p(0.3), T), SHADOW, { use: hookUse }) } as never),
    event(3, { kind: 'decision', effect: 'e3', record: record(outcomeOf(p(0.95), T), SHADOW) } as never),
    event(4, { kind: 'judge_message', effect: 'e3', message: judgeReply(true) } as never),
    event(5, { kind: 'decision', effect: 'e4', record: record(outcomeOf(p(0.65), T), SHADOW) } as never),
    event(6, { kind: 'judge_message', effect: 'e4', message: judgeReply(false) } as never),
    event(7, { kind: 'decision', effect: 'e5', record: record(UNAVAILABLE, SHADOW) } as never),
  ];
  const report = decisionsReport(events);
  assert.equal(report.total.asked, 5);
  assert.equal(report.total.unavailable, 1);
  assert.equal(report.total.cost, 5 * 17);
  assert.deepEqual(report.hooks.map((row) => [row.hook, row.mode, row.counts.asked, row.deny]), [['destructive-command', 'Shadow', 2, 1]]);
  assert.equal(report.judgeShadow[0]!.compared, 2, 'only checks with both a probability and a judge verdict are compared');
  assert.deepEqual(report.judgeShadow[0]!.configured, [{ passAtLeast: 0.9, failAtMost: 0.1, settled: 1, agreed: 1, disagreed: 0 }]);
  const loose = report.judgeShadow[0]!.grid.find((row) => row.passAtLeast === 0.6);
  assert.deepEqual(loose, { passAtLeast: 0.6, failAtMost: 0.4, settled: 2, agreed: 1, disagreed: 1 }, 'a looser threshold settles more and agrees less');
  assert.equal(report.judgeShadow[0]!.grid.length, AGREEMENT_GRID.length);
  const text = renderDecisionsReport(report);
  assert.match(text, /Hook "destructive-command" at BeforeToolCall, asked of "jev", mode Shadow: asked 2/);
  assert.match(text, /the answer would have: deny 1, add context 0, nothing 1/);
  assert.equal(renderDecisionsReport(decisionsReport([])), 'No decision was asked for in this session.');
});

test('27.7: the hooks an agent runs are the configuration\'s less those turned off, each changed one in its place, then those the user wrote', () => {
  const filter = ANY_FILTER;
  const program = { name: hook('format'), kind: 'Program', points: ['AfterToolCall'], filter } as const;
  const gate = { name: hook('gate'), kind: 'Decision', points: ['BeforeToolCall'], filter } as const;
  const screen = { name: hook('screen'), kind: 'Decision', points: ['AfterToolCall'], filter } as const;
  const spec = (name: string, points: readonly ['BeforeToolCall' | 'BeforeStop']): DecisionHookSpec => ({
    name: hook(name),
    points,
    filter,
    question: { instructions: 'Q?', yes: 'Y.', no: 'N.' },
    service: serviceName('jev'),
    onYes: DENY,
    thresholds: T,
    mode: SHADOW,
    probes: [],
    rule: 'AllYes',
    budget: { kind: 'Unlimited' },
  });
  const configured = [program, gate, screen];
  assert.deepEqual(effectiveHooks(configured, CONFIGURED_DECISIONS), configured, 'nothing changed: the configuration\'s, in order');
  const settings: DecisionSettings = { off: [hook('screen')], hooks: [spec('mine', ['BeforeStop']), spec('gate', ['BeforeStop'])], judge: none };
  assert.deepEqual(
    effectiveHooks(configured, settings).map((one) => [one.name, one.kind, one.points]),
    [
      ['format', 'Program', ['AfterToolCall']],
      ['gate', 'Decision', ['BeforeStop']],
      ['mine', 'Decision', ['BeforeStop']],
    ],
  );
  const first = { kind: 'On', service: serviceName('jev'), passAtLeast: p(0.9), failAtMost: p(0.1), mode: SHADOW } as const;
  assert.deepEqual(effectiveDecideFirst({ kind: 'Off' }, CONFIGURED_DECISIONS), { kind: 'Off' });
  assert.deepEqual(effectiveDecideFirst({ kind: 'Off' }, { ...CONFIGURED_DECISIONS, judge: some(first) }), first);
  assert.ok(sameDecisionSettings(settings, { off: [hook('screen')], hooks: [spec('mine', ['BeforeStop']), spec('gate', ['BeforeStop'])], judge: none }));
  assert.ok(!sameDecisionSettings(settings, { ...settings, hooks: [spec('mine', ['BeforeStop']), { ...spec('gate', ['BeforeStop']), mode: ACT_GO_ON }] }));
  assert.ok(!sameDecisionSettings(settings, { ...settings, judge: some(first) }));
  assert.ok(!sameDecisionSettings(CONFIGURED_DECISIONS, { ...CONFIGURED_DECISIONS, off: [hook('gate')] }));
});

test('27.6: the judge\'s thresholds are fitted to the shadow answers: rows of several runs are summed, and the pair that settles the most while agreeing often enough is chosen', () => {
  const row = (passAtLeast: number, failAtMost: number, settled: number, agreed: number): AgreementRow => ({ passAtLeast, failAtMost, settled, agreed, disagreed: settled - agreed });
  const summed = sumAgreement([row(0.9, 0.1, 10, 10), row(0.8, 0.2, 14, 13), row(0.9, 0.1, 12, 12), row(0.8, 0.2, 14, 14)]);
  assert.deepEqual(summed, [row(0.9, 0.1, 22, 22), row(0.8, 0.2, 28, 27)]);
  // 27 of 28 is 96%: it agrees often enough, and settles more than 0.9/0.1.
  const fit = fitJudgeThresholds(summed, 40);
  assert.ok(fit.kind === 'Fitted');
  assert.deepEqual([fit.row.passAtLeast, fit.row.failAtMost, fit.compared, fit.enough], [0.8, 0.2, 40, true]);
  assert.match(describeJudgeFit(fit), /^pass at 0\.8 or above, fail at 0\.2 or below: settles 28 of 40, agreeing on 27$/);
  // Asked for more agreement, only the stricter pair is left.
  const strict = fitJudgeThresholds(summed, 40, 0.99);
  assert.ok(strict.kind === 'Fitted' && strict.row.passAtLeast === 0.9);
  // Too few checks compared: a fit, said to be a guess.
  const few = fitJudgeThresholds([row(0.9, 0.1, 3, 3)], 5);
  assert.ok(few.kind === 'Fitted' && !few.enough);
  assert.match(describeJudgeFit(few), new RegExp(`a guess: fewer than ${FIT_FEWEST_CHECKS} checks compared`));
  assert.deepEqual(fitJudgeThresholds([row(0.9, 0.1, 10, 5)], 10), { kind: 'NoneAgrees', compared: 10, agreement: 0.95 });
  assert.deepEqual(fitJudgeThresholds([], 0), { kind: 'NoEvidence' });
});

test('27.4: several questions make one answer by a rule in code; the first answer that settles it settles it, and an unavailable one comes before an undecided one', () => {
  const yes = outcomeOf(p(0.97), T);
  const no = outcomeOf(p(0.02), T);
  const between = outcomeOf(p(0.5), T);
  assert.deepEqual(probeStep('AllYes', [no], 3), { kind: 'Settled', outcome: no }, 'one no settles "every one yes"');
  assert.deepEqual(probeStep('AllYes', [yes], 2), { kind: 'AskNext' });
  assert.deepEqual(probeStep('AllYes', [yes, yes], 2), { kind: 'Settled', outcome: yes });
  assert.deepEqual(probeStep('AllYes', [between, UNAVAILABLE], 2), { kind: 'Settled', outcome: UNAVAILABLE });
  assert.deepEqual(probeStep('AllYes', [between, yes], 2), { kind: 'Settled', outcome: between });
  assert.deepEqual(probeStep('AnyYes', [no, yes], 3), { kind: 'Settled', outcome: yes }, 'one yes settles "any one yes"');
  assert.deepEqual(probeStep('AnyYes', [no, no], 2), { kind: 'Settled', outcome: no });
  assert.deepEqual(probeStep('AnyYes', [no, between], 2), { kind: 'Settled', outcome: between });
  // What the rule settles is what the hook does, through the same function as a hook with one question.
  assert.deepEqual(decisionHookAnswer(ACT_GO_ON, (probeStep('AnyYes', [no, yes], 2) as { outcome: DecisionOutcome }).outcome, DENY), { kind: 'Verdict', verdict: { kind: 'Deny', reason: DENY.reason } });
});

test('27.4: a hook in Act mode is asked in shadow once it has acted as often as its budget allows in the user turn', () => {
  const spec = (mode: DecisionMode, budget: DecisionHookSpec['budget']): DecisionHookSpec => ({
    name: hook('gate'),
    points: ['BeforeToolCall'],
    filter: ANY_FILTER,
    question: { instructions: 'Q?', yes: 'Y.', no: 'N.' },
    service: serviceName('jev'),
    onYes: DENY,
    thresholds: T,
    mode,
    probes: [],
    rule: 'AllYes',
    budget,
  });
  const parsed = Count.parse(2);
  if (!parsed.ok) throw new Error('not a count');
  const two = { kind: 'PerUserTurn', acts: parsed.value } as const;
  assert.deepEqual(budgetedMode(spec(ACT_GO_ON, two), 1, false), { mode: ACT_GO_ON, budget: 'Within' });
  assert.deepEqual(budgetedMode(spec(ACT_GO_ON, two), 2, false), { mode: SHADOW, budget: 'Spent' });
  assert.deepEqual(budgetedMode(spec(ACT_GO_ON, { kind: 'Unlimited' }), 99, false), { mode: ACT_GO_ON, budget: 'Within' });
  assert.deepEqual(budgetedMode(spec(SHADOW, two), 5, false), { mode: SHADOW, budget: 'Within' }, 'a hook in shadow spends nothing');
  assert.deepEqual(budgetedMode(spec(ACT_GO_ON, two), 2, true), { mode: ACT_GO_ON, budget: 'Within' }, 'what it already denied is denied again, its budget spent or not');
});
