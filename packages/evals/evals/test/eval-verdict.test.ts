// The verdict a proposal reads (17.3, 18.3, X12): the acceptance rule's
// decision, two summaries, and reasons that name no held-out task.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { METRICS, count, decideAcceptance, describeForAgent, microUsd, verdictOf } from '../src/index.ts';
import type { AcceptanceSettings, ResultRecord } from '../src/index.ts';
import { runsOf } from './eval-support.ts';

const thresholds = { solveRate: count(500), costPerSolved: count(500), tokensPerSolved: count(500), wallMsPerSolved: count(500) };
const settings: AcceptanceSettings = { runs: count(2), spendBudget: microUsd(20_000_000), acceptance: { minImprovement: thresholds, maxRegression: thresholds } };

function side(commit: string, devSolved: number, heldOutTask: string): ResultRecord[] {
  return [...runsOf({ commit, set: 'dev', task: 'dev-one' }, 2, devSolved), ...runsOf({ commit, set: 'held-out', task: heldOutTask }, 2, 2)];
}

test('an accepted change becomes a verdict with both sides summarised on the development tasks only (17.3, W3)', () => {
  const baseline = side('base', 1, 'secret-task');
  const candidate = side('cand', 2, 'secret-task');
  const verdict = verdictOf(decideAcceptance({ baseline, candidate, target: 'SolveRate', settings }), { records: baseline, reference: 'base.jsonl' }, { records: candidate, reference: 'cand.jsonl' });
  assert.equal(verdict.kind, 'Accepted');
  if (verdict.kind !== 'Accepted') return;
  assert.equal(verdict.before.commit, 'base');
  assert.equal(verdict.after.commit, 'cand');
  assert.equal(verdict.after.reference, 'cand.jsonl');
  assert.equal(verdict.before.runs, baseline[0]?.runs);
  assert.deepEqual(
    verdict.after.metrics.map((metric) => `${metric.name}=${String(metric.value)}`),
    ['SolveRate on dev tasks=1', 'CostPerSolved on dev tasks=1000', 'TokensPerSolved on dev tasks=1000', 'WallMsPerSolved on dev tasks=1000'],
  );
});

test('W3: no number measured on a held-out task reaches the agent, and a held-out regression names its metric only', () => {
  const baseline = side('base', 1, 'secret-task');
  const candidate = side('cand', 2, 'secret-task');
  const verdict = verdictOf(decideAcceptance({ baseline, candidate, target: 'SolveRate', settings }), { records: baseline, reference: 'b' }, { records: candidate, reference: 'c' });
  if (verdict.kind === 'Failed') assert.fail(verdict.message);
  for (const summary of [verdict.before, verdict.after]) assert.ok(summary.metrics.every((metric) => !metric.name.includes('held-out')), JSON.stringify(summary.metrics));
  const change = { metric: 'TokensPerSolved' as const, set: 'held-out' as const, baseline: { numerator: 123456789, denominator: 1 }, candidate: { numerator: 987654321, denominator: 1 }, threshold: count(1000) };
  const text = describeForAgent({ kind: 'HeldOutRegressed', change });
  assert.equal(text, 'a held-out metric regressed beyond its threshold: TokensPerSolved');
  assert.doesNotMatch(text, /123456789|987654321/);
});

test('W3: for each held-out metric the agent reads only whether it stayed within its threshold or regressed, and no number of the held-out runs', () => {
  const baseline = side('base', 1, 'secret-task');
  const within = { metric: 'SolveRate', status: 'WithinThreshold' } as const;
  const accepted = verdictOf(decideAcceptance({ baseline, candidate: side('cand', 2, 'secret-task'), target: 'SolveRate', settings }), { records: baseline, reference: 'b' }, { records: side('cand', 2, 'secret-task'), reference: 'c' });
  assert.equal(accepted.kind, 'Accepted');
  assert.deepEqual(accepted.kind === 'Accepted' && accepted.heldOut, METRICS.map((metric) => ({ ...within, metric })));

  // The candidate solves no held-out run, and its failures cost 777777 micro-dollars and 31415 tokens: a number someone could choose.
  const candidate = [
    ...runsOf({ commit: 'cand', set: 'dev', task: 'dev-one' }, 2, 2),
    ...runsOf({ commit: 'cand', set: 'held-out', task: 'secret-task', spend: 777_777, tokens: 31_415 }, 2, 0),
  ];
  const rejected = verdictOf(decideAcceptance({ baseline, candidate, target: 'SolveRate', settings }), { records: baseline, reference: 'b' }, { records: candidate, reference: 'c' });
  assert.equal(rejected.kind, 'Rejected');
  if (rejected.kind !== 'Rejected') return;
  assert.deepEqual(rejected.heldOut, [
    { metric: 'SolveRate', status: 'Regressed' },
    { metric: 'CostPerSolved', status: 'Regressed' },
    { metric: 'TokensPerSolved', status: 'Regressed' },
    { metric: 'WallMsPerSolved', status: 'Regressed' },
  ]);
  const told = JSON.stringify(rejected);
  assert.doesNotMatch(told, /777777|1555554|31415|62830|secret/, told);
});

test('X12: the reasons of a rejection name no held-out task, and still say what went wrong', () => {
  const baseline = side('base', 1, 'secret-task');
  // The candidate ran another held-out task, and too few runs of it.
  const candidate = [...runsOf({ commit: 'cand', set: 'dev', task: 'dev-one' }, 2, 1), ...runsOf({ commit: 'cand', set: 'held-out', task: 'other-secret' }, 1, 1)];
  const decision = decideAcceptance({ baseline, candidate, target: 'SolveRate', settings });
  const verdict = verdictOf(decision, { records: baseline, reference: 'b' }, { records: candidate, reference: 'c' });
  assert.equal(verdict.kind, 'Rejected');
  if (verdict.kind !== 'Rejected') return;
  const text = verdict.reasons.join('\n');
  assert.doesNotMatch(text, /secret/);
  assert.match(text, /too few runs: the candidate has 1 runs of a held-out task, and 2 are required/);
  assert.match(text, /the two sides are not comparable: they did not run the same tasks under the same arms/);
  assert.match(text, /the target did not improve beyond its threshold/);
  // A development task is named, as the agent may read the development tasks.
  assert.match(describeForAgent({ kind: 'TooFewRuns', side: 'Candidate', set: 'dev', task: 'dev-one', arm: 'baseline', runs: 1, required: count(2) }), /dev task dev-one/);
});

test('a result log that holds no run, or runs of two commits, gives no verdict but a failure (17.3)', () => {
  const baseline = side('base', 1, 'h');
  const mixed = [...side('one', 2, 'h'), ...side('two', 2, 'h')];
  const failed = verdictOf(decideAcceptance({ baseline, candidate: mixed, target: 'SolveRate', settings }), { records: baseline, reference: 'b' }, { records: mixed, reference: 'c' });
  assert.deepEqual(failed, { kind: 'Failed', message: "the candidate's results: the result log holds runs of more than one commit: one, two" });
  const empty = verdictOf(decideAcceptance({ baseline: [], candidate: baseline, target: 'SolveRate', settings }), { records: [], reference: 'b' }, { records: baseline, reference: 'c' });
  assert.deepEqual(empty, { kind: 'Failed', message: "the unchanged agent's results: the result log holds no record" });
});
