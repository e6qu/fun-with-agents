// The evidence a proposal reads (17.3, 18.3): the acceptance rule's decision
// turned into the verdict the agent's session journals. It is made here, in
// the protected location, from the two result logs, and only the verdict
// leaves: two summaries of metrics and the reasons for a rejection (X12).
// Neither names a held-out task, and neither gives a number measured on one
// (W3 of docs/SECURITY-REVIEW.md, owner's decision of 2026-12-01): those numbers
// come from the session log the candidate's own code wrote, so a candidate could
// encode a held-out prompt in them. For each held-out metric the agent learns
// only whether it stayed within its threshold or regressed; people read the
// numbers in the result logs. The harness now measures tokens, money and time
// itself (17.2), but a candidate still chooses what its runs send, and so
// still steers those numbers: they stay out of the verdict.

import type { NonEmptyArray } from '@fwa/core';
import type { EvaluationSummary, EvaluationVerdict, HeldOutStatus, Metric as SummaryMetric } from '@fwa/self';
import { describeRejection, metricValue } from './acceptance.ts';
import type { AcceptanceDecision, RejectionReason } from './acceptance.ts';
import { METRICS } from './types.ts';
import type { ResultRecord } from './types.ts';

/** One side of a comparison: its records, and where the agent's reviewers can find the whole log. */
export interface VerdictSide {
  readonly records: readonly ResultRecord[];
  readonly reference: string;
}

/** The one commit a side's records name, or why there is not exactly one. */
export function commitOf(records: readonly ResultRecord[]): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: string } {
  const commits = records.map((record) => record.commit).filter((commit, index, all) => all.indexOf(commit) === index);
  const [only, ...others] = commits;
  if (only === undefined) return { ok: false, error: 'the result log holds no record' };
  if (others.length > 0) return { ok: false, error: `the result log holds runs of more than one commit: ${commits.join(', ')}` };
  return { ok: true, value: only };
}

/**
 * Every metric of a side on the development tasks, as a number. A per-solved
 * metric with no solved run has no value and is left out: the reasons say so.
 * Held-out metrics are not given as numbers (W3).
 */
export function summariseSide(commit: string, side: VerdictSide): EvaluationSummary {
  const metrics: SummaryMetric[] = [];
  const records = side.records.filter((record) => record.set === 'dev');
  for (const metric of METRICS) {
    const value = metricValue(metric, records);
    if (value.denominator > 0) metrics.push({ name: `${metric} on dev tasks`, value: value.numerator / value.denominator });
  }
  const runs = side.records.reduce((most, record) => Math.max(most, record.runs), 0);
  return { commit, runs, metrics, reference: side.reference };
}

/**
 * A reason as the agent may read it. Reasons about development tasks are
 * given as they are. A reason about held-out tasks drops the names of tasks
 * and arms (X12); a held-out metric that regressed is named, without its
 * numbers (W3). How many runs a side has is the harness's count, not a
 * measurement of the candidate's, and is kept.
 */
export function describeForAgent(reason: RejectionReason): string {
  switch (reason.kind) {
    case 'TooFewRuns':
      return reason.set === 'held-out'
        ? `too few runs: the ${reason.side === 'Baseline' ? 'unchanged agent' : 'candidate'} has ${reason.runs} runs of a held-out task, and ${reason.required} are required`
        : describeRejection(reason);
    case 'NotComparable':
      return reason.what === 'Tasks' ? 'the two sides are not comparable: they did not run the same tasks under the same arms' : describeRejection(reason);
    case 'HeldOutRegressed':
      // The metric's name and no number: the numbers are measured on held-out runs (W3).
      return `a held-out metric regressed beyond its threshold: ${reason.change.metric}`;
    case 'TargetNotImproved':
    case 'BudgetsDiffer':
    case 'NoResults':
      return describeRejection(reason);
  }
}

/** Each metric on the held-out tasks, as within its threshold or regressed beyond it, and nothing more (W3). */
export function heldOutStatuses(decision: AcceptanceDecision): readonly HeldOutStatus[] {
  const regressed = decision.kind === 'Rejected' ? decision.reasons.flatMap((reason) => (reason.kind === 'HeldOutRegressed' ? [reason.change.metric] : [])) : [];
  return METRICS.map((metric) => ({ metric, status: regressed.includes(metric) ? 'Regressed' : 'WithinThreshold' }));
}

/** The verdict for `candidate` against the unchanged agent `baseline`, under the acceptance rule's decision. */
export function verdictOf(decision: AcceptanceDecision, baseline: VerdictSide, candidate: VerdictSide): EvaluationVerdict {
  const before = commitOf(baseline.records);
  const after = commitOf(candidate.records);
  if (!before.ok) return { kind: 'Failed', message: `the unchanged agent's results: ${before.error}` };
  if (!after.ok) return { kind: 'Failed', message: `the candidate's results: ${after.error}` };
  const summaries = { before: summariseSide(before.value, baseline), after: summariseSide(after.value, candidate), heldOut: heldOutStatuses(decision) };
  if (decision.kind === 'Accepted') return { kind: 'Accepted', ...summaries };
  const reasons: NonEmptyArray<string> = [describeForAgent(decision.reasons[0]), ...decision.reasons.slice(1).map(describeForAgent)];
  return { kind: 'Rejected', ...summaries, reasons };
}
