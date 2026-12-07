// The `decisions` report (27.6): what a session's log says about its decisions.
// It is a pure function of the events, so thresholds can be judged, and fitted
// again, from a log alone. Nothing here asks anything.

import type { DecisionServiceName, HookName } from '../base/brand.ts';
import { none, some } from '../base/result.ts';
import type { Option } from '../base/result.ts';
import type { AgentEvent } from '../agent/events.ts';
import { assistantText } from '../agent/context.ts';
import { parseVerdict } from '../delegation/judge.ts';
import { Probability, decideYesNo, hookEffectOf } from './decisions.ts';
import type { DecisionRecord, YesNoThresholds } from './decisions.ts';
import type { HookPoint } from './hooks.ts';

export interface DecisionCounts {
  /** Every decision recorded, sent or not. */
  readonly asked: number;
  readonly decidedYes: number;
  readonly decidedNo: number;
  /** The answer fell between the thresholds. */
  readonly undecided: number;
  /** The state was larger than the limit: nothing was sent. */
  readonly tooLarge: number;
  readonly unavailable: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** In millionths of a US dollar. */
  readonly cost: number;
}

export interface HookDecisionRow {
  readonly hook: HookName;
  /** Which of the hook's further questions (27.4); none for its own. Each is fitted on its own records. */
  readonly probe: Option<string>;
  /** The service that was asked: a hook may be moved to another during a session. */
  readonly service: DecisionServiceName;
  readonly point: HookPoint;
  readonly mode: 'Shadow' | 'Act';
  readonly counts: DecisionCounts;
  /** How often the answer denied (`Act`) or would have denied (`Shadow`). */
  readonly deny: number;
  /** How often the answer added context (`Act`) or would have (`Shadow`). */
  readonly addContext: number;
  /** How often the hook was asked in shadow because its budget for the user turn was spent (27.4). */
  readonly budgetSpent: number;
}

/** How the decision model's answers compare with the judge model's at one pair of thresholds. */
export interface AgreementRow {
  readonly passAtLeast: number;
  readonly failAtMost: number;
  /** Checks the decision model would have settled: judge calls that would not have been made. */
  readonly settled: number;
  readonly agreed: number;
  readonly disagreed: number;
}

export interface JudgeDecisionRow {
  readonly service: DecisionServiceName;
  readonly mode: 'Shadow' | 'Act';
  readonly counts: DecisionCounts;
}

/** One service's shadow answers against the judge model's verdicts: each model's thresholds are its own. */
export interface JudgeShadowReport {
  readonly service: DecisionServiceName;
  /** Checks that have both a probability from the decision model and a reply from the judge model. */
  readonly compared: number;
  /** One row for each pair of thresholds the log's shadow decisions were recorded under. */
  readonly configured: readonly AgreementRow[];
  readonly grid: readonly AgreementRow[];
}

export interface DecisionsReport {
  readonly total: DecisionCounts;
  readonly hooks: readonly HookDecisionRow[];
  readonly judge: readonly JudgeDecisionRow[];
  /** One entry for each service whose shadow answers can be compared with the judge's, in the order first seen. */
  readonly judgeShadow: readonly JudgeShadowReport[];
}

const NO_COUNTS: DecisionCounts = { asked: 0, decidedYes: 0, decidedNo: 0, undecided: 0, tooLarge: 0, unavailable: 0, inputTokens: 0, outputTokens: 0, cost: 0 };

function counted(counts: DecisionCounts, record: DecisionRecord): DecisionCounts {
  const outcome = record.outcome;
  return {
    asked: counts.asked + 1,
    decidedYes: counts.decidedYes + (outcome.kind === 'Decided' && outcome.answer === 'Yes' ? 1 : 0),
    decidedNo: counts.decidedNo + (outcome.kind === 'Decided' && outcome.answer === 'No' ? 1 : 0),
    undecided: counts.undecided + (outcome.kind === 'Undecided' && outcome.why.kind === 'BetweenThresholds' ? 1 : 0),
    tooLarge: counts.tooLarge + (outcome.kind === 'Undecided' && outcome.why.kind === 'StateTooLarge' ? 1 : 0),
    unavailable: counts.unavailable + (outcome.kind === 'Unavailable' ? 1 : 0),
    inputTokens: counts.inputTokens + record.usage.inputTokens,
    outputTokens: counts.outputTokens + record.usage.outputTokens,
    cost: counts.cost + record.cost,
  };
}

function probability(value: number): Probability {
  if (Probability.is(value)) return value;
  throw new Error(`not a probability: ${value}`);
}

/** The other thresholds the judge's shadow answers are compared at: symmetric pairs, from loose to strict. */
export const AGREEMENT_GRID: readonly YesNoThresholds[] = [0.6, 0.7, 0.8, 0.9, 0.95, 0.99].map((pass) => ({
  yesAtLeast: probability(pass),
  noAtMost: probability(Math.round((1 - pass) * 100) / 100),
}));

interface Pair {
  readonly yes: Probability;
  readonly judgePassed: boolean;
}

function agreement(pairs: readonly Pair[], thresholds: YesNoThresholds): AgreementRow {
  let settled = 0;
  let agreed = 0;
  for (const pair of pairs) {
    const decision = decideYesNo(pair.yes, thresholds);
    if (decision.kind !== 'Decided') continue;
    settled++;
    if ((decision.answer === 'Yes') === pair.judgePassed) agreed++;
  }
  return { passAtLeast: thresholds.yesAtLeast, failAtMost: thresholds.noAtMost, settled, agreed, disagreed: settled - agreed };
}

/** The probability of "yes" a record holds, when the service gave one. */
function yesOf(record: DecisionRecord): Option<Probability> {
  const outcome = record.outcome;
  if (outcome.kind === 'Decided') return some(outcome.yes);
  if (outcome.kind === 'Undecided' && outcome.why.kind === 'BetweenThresholds') return some(outcome.why.yes);
  return none;
}

/** `events` may be those of several agents of one session, in any order between agents. */
export function decisionsReport(events: readonly AgentEvent[]): DecisionsReport {
  let total = NO_COUNTS;
  const hooks: HookDecisionRow[] = [];
  const judge: JudgeDecisionRow[] = [];
  const judgeReplies = new Map<string, boolean>();
  for (const event of events) {
    if (event.kind === 'judge_message') judgeReplies.set(event.effect, parseVerdict(assistantText(event.message)).passed);
  }
  const shadows = new Map<DecisionServiceName, { readonly pairs: Pair[]; readonly configured: YesNoThresholds[] }>();
  for (const event of events) {
    if (event.kind !== 'decision') continue;
    const record = event.record;
    total = counted(total, record);
    const use = record.use;
    if (use.kind === 'Hook') {
      const probe = use.probe.kind === 'Some' ? use.probe.value : undefined;
      const at = hooks.findIndex(
        (row) => row.hook === use.hook && (row.probe.kind === 'Some' ? row.probe.value : undefined) === probe && row.service === record.service && row.point === use.point && row.mode === record.mode.kind,
      );
      const row: HookDecisionRow = hooks[at] ?? { hook: use.hook, probe: use.probe, service: record.service, point: use.point, mode: record.mode.kind, counts: NO_COUNTS, deny: 0, addContext: 0, budgetSpent: 0 };
      const effect = hookEffectOf(record.outcome, use.onYes);
      const next: HookDecisionRow = {
        ...row,
        counts: counted(row.counts, record),
        deny: row.deny + (effect === 'Deny' ? 1 : 0),
        addContext: row.addContext + (effect === 'AddContext' ? 1 : 0),
        budgetSpent: row.budgetSpent + (record.budget === 'Spent' ? 1 : 0),
      };
      if (at < 0) hooks.push(next);
      else hooks[at] = next;
      continue;
    }
    const at = judge.findIndex((row) => row.service === record.service && row.mode === record.mode.kind);
    const row: JudgeDecisionRow = judge[at] ?? { service: record.service, mode: record.mode.kind, counts: NO_COUNTS };
    const next: JudgeDecisionRow = { ...row, counts: counted(row.counts, record) };
    if (at < 0) judge.push(next);
    else judge[at] = next;
    if (record.mode.kind !== 'Shadow') continue;
    const yes = yesOf(record);
    const judgePassed = judgeReplies.get(event.effect);
    if (yes.kind === 'None' || judgePassed === undefined) continue;
    const shadow = shadows.get(record.service) ?? { pairs: [], configured: [] };
    shadows.set(record.service, shadow);
    shadow.pairs.push({ yes: yes.value, judgePassed });
    if (!shadow.configured.some((known) => known.yesAtLeast === record.thresholds.yesAtLeast && known.noAtMost === record.thresholds.noAtMost)) {
      shadow.configured.push(record.thresholds);
    }
  }
  return {
    total,
    hooks,
    judge,
    judgeShadow: [...shadows].map(([service, { pairs, configured }]) => ({
      service,
      compared: pairs.length,
      configured: configured.map((thresholds) => agreement(pairs, thresholds)),
      grid: AGREEMENT_GRID.map((thresholds) => agreement(pairs, thresholds)),
    })),
  };
}

/** The agreement a fit asks for unless told otherwise: the decision model agrees with the judge model on at least this share of what it settles. */
export const FIT_AGREEMENT = 0.95;

/** Fewer compared checks than this, and a fit is shown as a guess. */
export const FIT_FEWEST_CHECKS = 30;

/** The thresholds a fit chooses, and how much the evidence holds. */
export type JudgeFit =
  | { readonly kind: 'NoEvidence' }
  /** No row of the grid agrees often enough on what it settles. */
  | { readonly kind: 'NoneAgrees'; readonly compared: number; readonly agreement: number }
  | { readonly kind: 'Fitted'; readonly row: AgreementRow; readonly compared: number; readonly agreement: number; readonly enough: boolean };

/** Agreement rows of several runs, summed threshold by threshold: rows of one pair of thresholds are added, in the order first seen. */
export function sumAgreement(rows: readonly AgreementRow[]): readonly AgreementRow[] {
  const out: AgreementRow[] = [];
  for (const row of rows) {
    const at = out.findIndex((known) => known.passAtLeast === row.passAtLeast && known.failAtMost === row.failAtMost);
    const known = out[at];
    if (known === undefined) out.push(row);
    else out[at] = { ...known, settled: known.settled + row.settled, agreed: known.agreed + row.agreed, disagreed: known.disagreed + row.disagreed };
  }
  return out;
}

/**
 * Fits the judge's `decideFirst` thresholds from shadow answers (27.6): of the
 * rows that agree with the judge model on at least `agreement` of what they
 * settle, the one that settles most, which saves the most judge calls; on a
 * tie, the one that agrees more. A fit on fewer than `FIT_FEWEST_CHECKS`
 * compared checks is a guess, and says so.
 */
export function fitJudgeThresholds(rows: readonly AgreementRow[], compared: number, agreement: number = FIT_AGREEMENT): JudgeFit {
  if (compared === 0) return { kind: 'NoEvidence' };
  const share = (row: AgreementRow): number => (row.settled === 0 ? 0 : row.agreed / row.settled);
  const good = rows.filter((row) => row.settled > 0 && share(row) >= agreement);
  if (good.length === 0) return { kind: 'NoneAgrees', compared, agreement };
  const best = good.reduce((chosen, row) => (row.settled > chosen.settled || (row.settled === chosen.settled && share(row) > share(chosen)) ? row : chosen));
  return { kind: 'Fitted', row: best, compared, agreement, enough: compared >= FIT_FEWEST_CHECKS };
}

/** A fit in words, for the command line and the evaluation's report. */
export function describeJudgeFit(fit: JudgeFit): string {
  switch (fit.kind) {
    case 'NoEvidence':
      return 'no shadow answer to fit thresholds to';
    case 'NoneAgrees':
      return `no thresholds tried agree with the judge model on ${Math.round(fit.agreement * 100)}% of what they settle, over ${fit.compared} checks: keep this point in shadow`;
    case 'Fitted':
      return `pass at ${fit.row.passAtLeast} or above, fail at ${fit.row.failAtMost} or below: settles ${fit.row.settled} of ${fit.compared}, agreeing on ${fit.row.agreed}${fit.enough ? '' : ` (a guess: fewer than ${FIT_FEWEST_CHECKS} checks compared)`}`;
  }
}

function usd(microUsd: number): string {
  return `${(microUsd / 1_000_000).toFixed(6)} USD`;
}

function countsText(counts: DecisionCounts): string {
  return [
    `asked ${counts.asked}`,
    `decided ${counts.decidedYes + counts.decidedNo} (yes ${counts.decidedYes}, no ${counts.decidedNo})`,
    `undecided ${counts.undecided + counts.tooLarge} (between thresholds ${counts.undecided}, state too large ${counts.tooLarge})`,
    `unavailable ${counts.unavailable}`,
    `tokens ${counts.inputTokens} in, ${counts.outputTokens} out`,
    `cost ${usd(counts.cost)}`,
  ].join('; ');
}

function agreementText(row: AgreementRow, compared: number): string {
  return `  pass at ${row.passAtLeast} or above, fail at ${row.failAtMost} or below: would settle ${row.settled} of ${compared} (judge calls saved), agreeing with the judge on ${row.agreed} and disagreeing on ${row.disagreed}`;
}

/** The report as text, for the command line. */
export function renderDecisionsReport(report: DecisionsReport): string {
  const lines: string[] = [];
  if (report.total.asked === 0) return 'No decision was asked for in this session.';
  lines.push(`All decisions: ${countsText(report.total)}`);
  for (const row of report.hooks) {
    const which = row.probe.kind === 'Some' ? `, question "${row.probe.value}"` : '';
    lines.push('', `Hook "${row.hook}"${which} at ${row.point}, asked of "${row.service}", mode ${row.mode}: ${countsText(row.counts)}`);
    const verb = row.mode === 'Shadow' ? 'would have' : 'did';
    // A hook with further questions acts on what its rule makes of them all, so one question's yes is a yes, not an act.
    if (row.probe.kind === 'Some') lines.push(`  this question was a decided yes ${row.deny + row.addContext} times; what the hook did follows from its rule`);
    else lines.push(`  the answer ${verb}: deny ${row.deny}, add context ${row.addContext}, nothing ${row.counts.asked - row.deny - row.addContext}`);
    if (row.budgetSpent > 0) lines.push(`  asked in shadow ${row.budgetSpent} times because the hook's budget for the user turn was spent`);
  }
  for (const row of report.judge) {
    lines.push('', `Judged acceptance checks put to decision service "${row.service}" first, mode ${row.mode}: ${countsText(row.counts)}`);
    if (row.mode === 'Act') lines.push(`  judge calls not made: ${row.counts.decidedYes + row.counts.decidedNo}`);
  }
  for (const shadow of report.judgeShadow) {
    lines.push('', `Shadow answers of "${shadow.service}" compared with the judge model's verdicts: ${shadow.compared}`);
    lines.push(' at the configured thresholds:');
    for (const row of shadow.configured) lines.push(agreementText(row, shadow.compared));
    lines.push(' at other thresholds:');
    for (const row of shadow.grid) lines.push(agreementText(row, shadow.compared));
    lines.push(` fitted: ${describeJudgeFit(fitJudgeThresholds([...shadow.configured, ...shadow.grid], shadow.compared))}`);
  }
  return lines.join('\n');
}
