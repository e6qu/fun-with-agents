import assert from 'node:assert/strict';
import { test } from 'node:test';
import { some } from '@fwa/core';
import { armTotals, count, decideAcceptance, describeDecision, improvedBeyond, metricValue, microUsd, regressedBeyond } from '../src/index.ts';
import type { AcceptanceDecision, AcceptanceSettings, Metric, RejectionReason, ResultRecord } from '../src/index.ts';
import { config, runsOf } from './eval-support.ts';
import type { RecordFields } from './eval-support.ts';

// Thresholds chosen so that a result can sit exactly on each: 25 points of solve rate, a tenth of a per-solved metric.
const thresholds = { solveRate: count(2_500), costPerSolved: count(1_000), tokensPerSolved: count(1_000), wallMsPerSolved: count(1_000) };
const settings: AcceptanceSettings = { runs: count(2), spendBudget: microUsd(20_000_000), acceptance: { minImprovement: thresholds, maxRegression: thresholds } };

/** Two tasks of a set, two runs each, `solved` of the four solved, each run with the given cost. */
function side(set: 'dev' | 'held-out', solved: number, fields: RecordFields = {}): ResultRecord[] {
  const first = Math.min(solved, 2);
  return [...runsOf({ ...fields, set, task: `${set}-one` }, 2, first), ...runsOf({ ...fields, set, task: `${set}-two` }, 2, solved - first)];
}

const baseline = [...side('dev', 1), ...side('held-out', 4)];

function decide(candidate: readonly ResultRecord[], target: Metric = 'SolveRate', against: readonly ResultRecord[] = baseline, using: AcceptanceSettings = settings): AcceptanceDecision {
  return decideAcceptance({ baseline: against, candidate, target, settings: using });
}

function reasons(decision: AcceptanceDecision): readonly RejectionReason['kind'][] {
  return decision.kind === 'Rejected' ? decision.reasons.map((reason) => reason.kind) : [];
}

test('17.3, X13: a candidate is accepted when the target improves beyond its threshold on the development tasks and nothing regresses on the held-out ones', () => {
  const decision = decide([...side('dev', 3), ...side('held-out', 4)]);
  assert.equal(decision.kind, 'Accepted');
  if (decision.kind !== 'Accepted') return;
  assert.deepEqual(decision.target, { metric: 'SolveRate', set: 'dev', baseline: { numerator: 1, denominator: 4 }, candidate: { numerator: 3, denominator: 4 }, threshold: 2_500 });
  assert.deepEqual(decision.heldOut.map((change) => change.metric), ['SolveRate', 'CostPerSolved', 'TokensPerSolved', 'WallMsPerSolved']);
  assert.match(describeDecision(decision), /^accepted\n/);
});

test('17.3: the solve rate exactly on its threshold has not improved; one run more has', () => {
  // 1 of 4 to 2 of 4 is 25 points, which is the threshold and not more than it.
  const on = decide([...side('dev', 2), ...side('held-out', 4)]);
  assert.deepEqual(reasons(on), ['TargetNotImproved']);
  assert.match(describeDecision(on), /the target did not improve beyond its threshold \(SolveRate on the dev tasks: 1\/4 for the unchanged agent, 2\/4 for the candidate, threshold 2500 basis points\)/);
  assert.equal(decide([...side('dev', 3), ...side('held-out', 4)]).kind, 'Accepted');
  assert.deepEqual(reasons(decide([...side('dev', 1), ...side('held-out', 4)])), ['TargetNotImproved'], 'no change is no improvement');
  assert.deepEqual(reasons(decide([...side('dev', 0), ...side('held-out', 4)])), ['TargetNotImproved'], 'a worse target is no improvement');
});

test('17.3: each per-solved target exactly a tenth lower has not improved; one unit lower than that has', () => {
  const all = [...side('dev', 4), ...side('held-out', 4)];
  for (const [target, field] of [['CostPerSolved', 'spend'], ['TokensPerSolved', 'tokens'], ['WallMsPerSolved', 'wallMs']] as const) {
    // The unchanged agent uses 1000 per run, 4000 over four solved runs. Exactly a tenth lower is 3600.
    const on = [...side('dev', 4, { [field]: 900 }), ...side('held-out', 4)];
    assert.deepEqual(reasons(decide(on, target, all)), ['TargetNotImproved'], `${target} on the threshold`);
    const [first, ...rest] = side('dev', 4, { [field]: 900 });
    assert.ok(first !== undefined);
    const beyond = [...runsOf({ set: 'dev', task: 'dev-one', [field]: 899 }, 1, 1), ...rest, ...side('held-out', 4)];
    assert.equal(decide(beyond, target, all).kind, 'Accepted', `${target} one unit beyond the threshold`);
  }
});

test('17.3: a held-out metric exactly on its regression threshold is not a regression; one unit beyond is, and it is named', () => {
  const improved = side('dev', 3);
  // Solve rate: 4 of 4 to 3 of 4 is 25 points, the threshold. 2 of 4 is beyond it.
  assert.equal(decide([...improved, ...side('held-out', 3)]).kind, 'Rejected', 'a failed run costs as much and solves less: the per-solved metrics regress');
  const cheaper = (solved: number) => [...improved, ...side('held-out', solved, { spend: 750, tokens: 750, wallMs: 750 })];
  assert.equal(decide(cheaper(3)).kind, 'Accepted', 'the solve rate exactly on the threshold, with the per-solved metrics no worse');
  const dropped = decide([...improved, ...side('held-out', 2, { spend: 500, tokens: 500, wallMs: 500 })]);
  assert.deepEqual(reasons(dropped), ['HeldOutRegressed']);
  assert.match(describeDecision(dropped), /a held-out metric regressed beyond its threshold \(SolveRate on the held-out tasks: 4\/4 for the unchanged agent, 2\/4 for the candidate/);

  for (const [metric, field] of [['CostPerSolved', 'spend'], ['TokensPerSolved', 'tokens'], ['WallMsPerSolved', 'wallMs']] as const) {
    // 4000 over four solved runs for the unchanged agent. A tenth more is 4400.
    assert.equal(decide([...improved, ...side('held-out', 4, { [field]: 1_100 })]).kind, 'Accepted', `${metric} on the threshold`);
    const [, ...rest] = side('held-out', 4, { [field]: 1_100 });
    const beyond = decide([...improved, ...runsOf({ set: 'held-out', task: 'held-out-one', [field]: 1_101 }, 1, 1), ...rest]);
    assert.deepEqual(reasons(beyond), ['HeldOutRegressed'], `${metric} one unit beyond the threshold`);
    assert.equal(beyond.kind === 'Rejected' && beyond.reasons[0].kind === 'HeldOutRegressed' && beyond.reasons[0].change.metric, metric);
  }
});

test('17.3: improving the target does not excuse a held-out regression, and every reason is given', () => {
  const decision = decide([...side('dev', 2), ...side('held-out', 4, { spend: 5_000 })]);
  assert.deepEqual(reasons(decision), ['TargetNotImproved', 'HeldOutRegressed']);
});

test('17.3: too few runs on either side is a rejection that names the task', () => {
  const short = [...runsOf({ set: 'dev', task: 'dev-one' }, 1, 1), ...runsOf({ set: 'dev', task: 'dev-two' }, 2, 2), ...side('held-out', 4)];
  const candidateShort = decide(short);
  assert.deepEqual(reasons(candidateShort), ['TooFewRuns']);
  assert.deepEqual(candidateShort.kind === 'Rejected' && candidateShort.reasons[0], { kind: 'TooFewRuns', side: 'Candidate', set: 'dev', task: 'dev-one', arm: 'baseline', runs: 1, required: 2 });
  assert.match(describeDecision(candidateShort), /too few runs: the candidate has 1 of dev task dev-one under arm baseline, and 2 are required/);

  const baselineShort = decide([...side('dev', 3), ...side('held-out', 4)], 'SolveRate', short);
  assert.ok(reasons(baselineShort).includes('TooFewRuns'));
  assert.equal(baselineShort.kind === 'Rejected' && baselineShort.reasons.some((reason) => reason.kind === 'TooFewRuns' && reason.side === 'Baseline'), true);

  // Exactly the configured count is enough; the same results are too few when the configuration asks for three.
  const good = [...side('dev', 3), ...side('held-out', 4)];
  assert.equal(decide(good).kind, 'Accepted');
  assert.equal(reasons(decide(good, 'SolveRate', baseline, { ...settings, runs: count(3) })).filter((kind) => kind === 'TooFewRuns').length, 8, 'four tasks on each of the two sides');
});

test('17.3: results made on different budgets, or not on the configured one, are rejected', () => {
  const candidate = [...side('dev', 3, { budget: 30_000_000 }), ...side('held-out', 4, { budget: 30_000_000 })];
  const differ = decide(candidate);
  assert.deepEqual(reasons(differ), ['BudgetsDiffer']);
  assert.deepEqual(differ.kind === 'Rejected' && differ.reasons[0], { kind: 'BudgetsDiffer', configured: 20_000_000, baseline: [20_000_000], candidate: [30_000_000] });
  assert.match(describeDecision(differ), /budgets differ: the configured budget is 20000000 micro-dollars, the unchanged agent ran on 20000000 and the candidate on 30000000/);

  // The same budget on both sides is still refused when it is not the configured one.
  const both = decide(candidate, 'SolveRate', [...side('dev', 1, { budget: 30_000_000 }), ...side('held-out', 4, { budget: 30_000_000 })]);
  assert.deepEqual(reasons(both), ['BudgetsDiffer']);
});

test('17.3: results that are not of the same tasks, model or configuration are not compared', () => {
  const good = [...side('dev', 3), ...side('held-out', 4)];
  const otherModel = decide(good.map((record) => ({ ...record, model: 'openai/gpt-5.2' })));
  assert.deepEqual(reasons(otherModel), ['NotComparable']);
  assert.equal(otherModel.kind === 'Rejected' && otherModel.reasons[0].kind === 'NotComparable' && otherModel.reasons[0].what, 'Models');

  const scripted = decide(good.map((record) => ({ ...record, provider: 'Scripted' as const })));
  assert.deepEqual(reasons(scripted), ['NotComparable'], 'a scripted run is not compared with a live one');

  const otherConfig = decide(good.map((record) => ({ ...record, configHash: 'hash-2' })));
  assert.equal(otherConfig.kind === 'Rejected' && otherConfig.reasons[0].kind === 'NotComparable' && otherConfig.reasons[0].what, 'Configurations');

  const fewerTasks = decide([...side('dev', 3), ...runsOf({ set: 'held-out', task: 'held-out-one' }, 2, 2)]);
  assert.ok(reasons(fewerTasks).includes('NotComparable'), 'a candidate that skipped a held-out task is not compared');
  assert.match(describeDecision(fewerTasks), /only the unchanged agent has held-out held-out-two baseline/);
});

test('17.3: a side with no development or no held-out results is rejected', () => {
  const noHeldOut = decide(side('dev', 3));
  assert.ok(reasons(noHeldOut).includes('NoResults'));
  assert.equal(noHeldOut.kind === 'Rejected' && noHeldOut.reasons.some((reason) => reason.kind === 'NoResults' && reason.side === 'Candidate' && reason.set === 'held-out'), true);
  const nothing = decide([], 'SolveRate', []);
  assert.equal(nothing.kind === 'Rejected' && nothing.reasons.filter((reason) => reason.kind === 'NoResults').length, 4);
});

test('17.3: a per-solved metric counts what failed runs used, and has no value when nothing was solved', () => {
  const records = [...runsOf({ spend: 1_000, tokens: 10, wallMs: 5 }, 4, 1)];
  assert.deepEqual(metricValue('SolveRate', records), { numerator: 1, denominator: 4 });
  assert.deepEqual(metricValue('CostPerSolved', records), { numerator: 4_000, denominator: 1 }, 'the three failed runs were paid for too');
  assert.deepEqual(metricValue('TokensPerSolved', records), { numerator: 40, denominator: 1 });
  assert.deepEqual(metricValue('WallMsPerSolved', records), { numerator: 20, denominator: 1 });

  const none = { numerator: 4_000, denominator: 0 };
  const some = { numerator: 4_000, denominator: 2 };
  const change = (baselineValue: typeof none, candidateValue: typeof none) => ({ metric: 'CostPerSolved' as const, set: 'held-out' as const, baseline: baselineValue, candidate: candidateValue, threshold: count(1_000) });
  assert.equal(regressedBeyond(change(some, none)), true, 'a candidate that solves nothing has regressed');
  assert.equal(improvedBeyond(change(some, none)), false);
  assert.equal(improvedBeyond(change(none, some)), true, 'solving something where nothing was solved is an improvement');
  assert.equal(regressedBeyond(change(none, none)), false);
  assert.equal(improvedBeyond(change(none, none)), false);
});

test('17.3, DM9: cost per solved task counts the decision requests a run made, as the arms report does', () => {
  const asked = (fields: RecordFields): ResultRecord => {
    const plain = runsOf(fields, 1, 1)[0]!;
    return { ...plain, decisions: some({ calls: 2, inputTokens: 400, outputTokens: 8, spend: microUsd(250), counts: { asked: 2, decidedYes: 0, decidedNo: 2, undecided: 0, tooLarge: 0, unavailable: 0, inputTokens: 400, outputTokens: 8, cost: 250 }, judge: [] }) };
  };
  const records = [asked({ spend: 1_000 }), ...runsOf({ spend: 1_000 }, 1, 0)];
  assert.deepEqual(metricValue('CostPerSolved', records), { numerator: 2_250, denominator: 1 });
  // The arms report's figure for the same runs, the decision request included.
  assert.deepEqual(armTotals('baseline', records).costPerSolved, some(2_250));
});

test('12, 17.3: the configuration\'s evaluation settings are what the rule takes', () => {
  const evaluation = config().evaluation;
  const decision = decideAcceptance({ baseline: [], candidate: [], target: 'CostPerSolved', settings: evaluation });
  assert.equal(decision.kind, 'Rejected');
  assert.equal(evaluation.runs, 3);
  assert.equal(evaluation.spendBudget, 20_000_000);
});
