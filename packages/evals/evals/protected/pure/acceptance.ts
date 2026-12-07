// The acceptance rule (17.3, X13) as a pure function: given the results of the
// unchanged agent and of a candidate, it says accepted or rejected, with every
// reason. It does not run anything and it does not submit anything.
//
// All comparisons are exact: values are kept as fractions of whole numbers and
// compared by cross-multiplication, so a result that sits exactly on a
// threshold is decided the same way on every machine.

import { isNonEmpty, usageTotal } from '@fwa/core';
import type { Count, MicroUsd, NonEmptyArray } from '@fwa/core';
import { METRICS } from './types.ts';
import type { Metric, ResultRecord, TaskSet } from './types.ts';

/** One threshold per metric, in basis points. The same shape as the configuration's (`evaluation.acceptance`). */
export interface MetricThresholds {
  readonly solveRate: Count;
  readonly costPerSolved: Count;
  readonly tokensPerSolved: Count;
  readonly wallMsPerSolved: Count;
}

/** The configuration's `evaluation` settings. A parsed `Config`'s `evaluation` value can be passed as it is. */
export interface AcceptanceSettings {
  readonly runs: Count;
  readonly spendBudget: MicroUsd;
  readonly acceptance: { readonly minImprovement: MetricThresholds; readonly maxRegression: MetricThresholds };
}

export interface AcceptanceInput {
  /** The result records of the unchanged agent. */
  readonly baseline: readonly ResultRecord[];
  /** The result records of the candidate, from the same tasks, arms, configuration and budget. */
  readonly candidate: readonly ResultRecord[];
  /** The metric the change is meant to improve. It is measured on the development tasks. */
  readonly target: Metric;
  readonly settings: AcceptanceSettings;
}

/**
 * A metric's value as a fraction. The solve rate is solved runs over runs. A
 * per-solved metric is the total over every run, failed ones included, over
 * the solved runs; with no solved run it has no value (`denominator` is 0).
 */
export interface MetricValue {
  readonly numerator: number;
  readonly denominator: number;
}

export interface MetricChange {
  readonly metric: Metric;
  readonly set: TaskSet;
  readonly baseline: MetricValue;
  readonly candidate: MetricValue;
  /** The threshold the change was held to, in basis points. */
  readonly threshold: Count;
}

export type RejectionReason =
  /** The target metric, on the development tasks, did not improve by more than its threshold. */
  | { readonly kind: 'TargetNotImproved'; readonly change: MetricChange }
  /** A metric on the held-out tasks got worse by more than its threshold. */
  | { readonly kind: 'HeldOutRegressed'; readonly change: MetricChange }
  | { readonly kind: 'TooFewRuns'; readonly side: 'Baseline' | 'Candidate'; readonly set: TaskSet; readonly task: string; readonly arm: string; readonly runs: number; readonly required: Count }
  /** The two sides were not run on the configured budget, or not on the same one. */
  | { readonly kind: 'BudgetsDiffer'; readonly configured: MicroUsd; readonly baseline: readonly number[]; readonly candidate: readonly number[] }
  /** The two sides did not run the same thing, so comparing them says nothing. */
  | { readonly kind: 'NotComparable'; readonly what: 'Tasks' | 'Models' | 'Configurations'; readonly detail: string }
  | { readonly kind: 'NoResults'; readonly side: 'Baseline' | 'Candidate'; readonly set: TaskSet };

export type AcceptanceDecision =
  | { readonly kind: 'Accepted'; readonly target: MetricChange; readonly heldOut: readonly MetricChange[] }
  | { readonly kind: 'Rejected'; readonly reasons: NonEmptyArray<RejectionReason> };

function thresholdOf(thresholds: MetricThresholds, metric: Metric): Count {
  switch (metric) {
    case 'SolveRate':
      return thresholds.solveRate;
    case 'CostPerSolved':
      return thresholds.costPerSolved;
    case 'TokensPerSolved':
      return thresholds.tokensPerSolved;
    case 'WallMsPerSolved':
      return thresholds.wallMsPerSolved;
  }
}

/** What a run spent: the agent's model calls and its decision requests (DM9), as the budget and the arms report count it. Graders are not counted. */
export function runSpend(record: ResultRecord): number {
  return record.spend + (record.decisions.kind === 'Some' ? record.decisions.value.spend : 0);
}

/** The value of a metric over a set of records. */
export function metricValue(metric: Metric, records: readonly ResultRecord[]): MetricValue {
  const solved = records.filter((record) => record.outcome.kind === 'Solved').length;
  const total = (of: (record: ResultRecord) => number): number => records.reduce((sum, record) => sum + of(record), 0);
  switch (metric) {
    case 'SolveRate':
      return { numerator: solved, denominator: records.length };
    case 'CostPerSolved':
      return { numerator: total(runSpend), denominator: solved };
    case 'TokensPerSolved':
      return { numerator: total((record) => usageTotal(record.usage)), denominator: solved };
    case 'WallMsPerSolved':
      return { numerator: total((record) => record.wallMs), denominator: solved };
  }
}

const BASIS = 10_000n;

/**
 * Whether the candidate's value differs from the baseline's, in the given
 * direction, by more than the threshold. For the solve rate the threshold is a
 * difference between the two rates (500 is five points of a hundred). For a
 * per-solved metric, where lower is better, it is a share of the baseline's
 * value (500 is five per cent of what the unchanged agent used).
 */
function beyond(change: MetricChange, direction: 'Better' | 'Worse'): boolean {
  const bn = BigInt(change.baseline.numerator);
  const bd = BigInt(change.baseline.denominator);
  const cn = BigInt(change.candidate.numerator);
  const cd = BigInt(change.candidate.denominator);
  const t = BigInt(change.threshold);
  if (change.metric === 'SolveRate') {
    if (bd === 0n || cd === 0n) return false;
    const gain = cn * bd - bn * cd;
    return (direction === 'Better' ? gain : -gain) * BASIS > t * bd * cd;
  }
  // With no solved run a per-solved metric has no value. Having a value where the other side has none is better
  // by more than any threshold; two sides without one do not differ.
  if (bd === 0n || cd === 0n) return direction === 'Better' ? bd === 0n && cd !== 0n : cd === 0n && bd !== 0n;
  const saved = bn * cd - cn * bd;
  return (direction === 'Better' ? saved : -saved) * BASIS > t * bn * cd;
}

/** Whether the candidate's value is better than the baseline's by more than the threshold. */
export function improvedBeyond(change: MetricChange): boolean {
  return beyond(change, 'Better');
}

/** Whether the candidate's value is worse than the baseline's by more than the threshold. */
export function regressedBeyond(change: MetricChange): boolean {
  return beyond(change, 'Worse');
}

const keyOf = (record: ResultRecord): string => `${record.set} ${record.task} ${record.arm}`;

function distinct<T>(values: readonly T[]): T[] {
  return values.filter((value, index) => values.indexOf(value) === index);
}

function tooFew(side: 'Baseline' | 'Candidate', records: readonly ResultRecord[], required: Count): RejectionReason[] {
  const reasons: RejectionReason[] = [];
  for (const key of distinct(records.map(keyOf))) {
    const group = records.filter((record) => keyOf(record) === key);
    const first = group[0];
    if (first !== undefined && group.length < required) reasons.push({ kind: 'TooFewRuns', side, set: first.set, task: first.task, arm: first.arm, runs: group.length, required });
  }
  return reasons;
}

/**
 * The acceptance rule. A candidate is accepted only when all of this holds:
 * both sides ran the same tasks and arms, on the same configuration, model
 * and budget, which is the configured budget; every task has at least the
 * configured number of runs on each side; the target metric improved on the
 * development tasks by more than its threshold; and no metric got worse on
 * the held-out tasks by more than its threshold. A result exactly on a
 * threshold has not gone beyond it: it is no improvement and no regression.
 */
export function decideAcceptance(input: AcceptanceInput): AcceptanceDecision {
  const { baseline, candidate, target, settings } = input;
  const reasons: RejectionReason[] = [];
  const sides: readonly { readonly side: 'Baseline' | 'Candidate'; readonly records: readonly ResultRecord[] }[] = [
    { side: 'Baseline', records: baseline },
    { side: 'Candidate', records: candidate },
  ];
  const sets: readonly TaskSet[] = ['dev', 'held-out'];
  for (const { side, records } of sides) {
    for (const set of sets) if (!records.some((record) => record.set === set)) reasons.push({ kind: 'NoResults', side, set });
    reasons.push(...tooFew(side, records, settings.runs));
  }

  const baselineBudgets = distinct(baseline.map((record): number => record.budget));
  const candidateBudgets = distinct(candidate.map((record): number => record.budget));
  if ([...baselineBudgets, ...candidateBudgets].some((budget) => budget !== settings.spendBudget)) {
    reasons.push({ kind: 'BudgetsDiffer', configured: settings.spendBudget, baseline: baselineBudgets, candidate: candidateBudgets });
  }

  const differs = (what: 'Tasks' | 'Models' | 'Configurations', of: (record: ResultRecord) => string): void => {
    const left = distinct(baseline.map(of)).sort();
    const right = distinct(candidate.map(of)).sort();
    const onlyLeft = left.filter((value) => !right.includes(value));
    const onlyRight = right.filter((value) => !left.includes(value));
    if (onlyLeft.length > 0 || onlyRight.length > 0) reasons.push({ kind: 'NotComparable', what, detail: `only the unchanged agent has ${onlyLeft.join(', ') || 'nothing'}; only the candidate has ${onlyRight.join(', ') || 'nothing'}` });
  };
  differs('Tasks', keyOf);
  differs('Models', (record) => `${record.provider} ${record.model}`);
  differs('Configurations', (record) => record.configHash);

  const change = (metric: Metric, set: TaskSet, thresholds: MetricThresholds): MetricChange => ({
    metric,
    set,
    baseline: metricValue(metric, baseline.filter((record) => record.set === set)),
    candidate: metricValue(metric, candidate.filter((record) => record.set === set)),
    threshold: thresholdOf(thresholds, metric),
  });
  const targetChange = change(target, 'dev', settings.acceptance.minImprovement);
  if (!improvedBeyond(targetChange)) reasons.push({ kind: 'TargetNotImproved', change: targetChange });
  const heldOut = METRICS.map((metric) => change(metric, 'held-out', settings.acceptance.maxRegression));
  for (const held of heldOut) if (regressedBeyond(held)) reasons.push({ kind: 'HeldOutRegressed', change: held });

  return isNonEmpty(reasons) ? { kind: 'Rejected', reasons } : { kind: 'Accepted', target: targetChange, heldOut };
}

function shown(value: MetricValue): string {
  return value.denominator === 0 ? `no value (${value.numerator} over no solved run)` : `${value.numerator}/${value.denominator}`;
}

export function describeChange(change: MetricChange): string {
  return `${change.metric} on the ${change.set} tasks: ${shown(change.baseline)} for the unchanged agent, ${shown(change.candidate)} for the candidate, threshold ${change.threshold} basis points`;
}

export function describeRejection(reason: RejectionReason): string {
  switch (reason.kind) {
    case 'TargetNotImproved':
      return `the target did not improve beyond its threshold (${describeChange(reason.change)})`;
    case 'HeldOutRegressed':
      return `a held-out metric regressed beyond its threshold (${describeChange(reason.change)})`;
    case 'TooFewRuns':
      return `too few runs: the ${reason.side === 'Baseline' ? 'unchanged agent' : 'candidate'} has ${reason.runs} of ${reason.set} task ${reason.task} under arm ${reason.arm}, and ${reason.required} are required`;
    case 'BudgetsDiffer':
      return `budgets differ: the configured budget is ${reason.configured} micro-dollars, the unchanged agent ran on ${reason.baseline.join(', ') || 'none'} and the candidate on ${reason.candidate.join(', ') || 'none'}`;
    case 'NotComparable':
      return `the two sides are not comparable (${reason.what}): ${reason.detail}`;
    case 'NoResults':
      return `the ${reason.side === 'Baseline' ? 'unchanged agent' : 'candidate'} has no results on the ${reason.set} tasks`;
  }
}

export function describeDecision(decision: AcceptanceDecision): string {
  if (decision.kind === 'Accepted') return ['accepted', `  ${describeChange(decision.target)}`, ...decision.heldOut.map((change) => `  ${describeChange(change)}`)].join('\n');
  return ['rejected', ...decision.reasons.map((reason) => `  ${describeRejection(reason)}`)].join('\n');
}
