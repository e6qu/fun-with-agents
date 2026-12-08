// Decision models (3.16, section 27): what a question to one is, what comes
// back, and how an answer becomes a decision. A decision model returns a
// probability for each option of a closed question and writes no text. All of
// this is pure: the shell asks, and these functions say what the answer means.
//
// The rule that runs through this file: a decision never widens anything. A
// hook's "yes" denies or adds context; everything else, and every failure to
// decide, leaves the agent exactly where it would be without the decision.

import type { Brand, BrandError, DecisionServiceName, HookName, MicroUsd, TokenCount } from '../base/brand.ts';
import { err, none, ok, some } from '../base/result.ts';
import type { NonEmptyArray, Option, Result } from '../base/result.ts';
import type { HookAnswer, HookPoint } from './hooks.ts';
import type { DecisionState } from './decision-state.ts';

/** A probability: a finite number from 0 to 1. Created only by its parser. */
export type Probability = Brand<number, 'Probability'>;

function isProbability(value: number): value is Probability {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

export const Probability = {
  is: isProbability,
  parse(value: number): Result<Probability, BrandError> {
    return isProbability(value) ? ok(value) : err({ brand: 'Probability', expected: 'a number from 0 to 1', found: String(value) });
  },
};

// --- questions and answers ------------------------------------------------------------

export interface ChoiceOption {
  readonly name: string;
  readonly description: string;
}

export type DecisionQuestion =
  /** `yes` and `no` each say what that answer means, in words. */
  | { readonly kind: 'YesNo'; readonly instructions: string; readonly yes: string; readonly no: string }
  | { readonly kind: 'Choice'; readonly instructions: string; readonly options: NonEmptyArray<ChoiceOption> };

export interface OptionProbability {
  readonly option: string;
  readonly probability: Probability;
}

/** A probability for each option of the question asked, and for no other. */
export type DecisionAnswer =
  /** The probability of "yes"; that of "no" is the rest. */
  | { readonly kind: 'YesNo'; readonly yes: Probability }
  | { readonly kind: 'Choice'; readonly probabilities: NonEmptyArray<OptionProbability> };

export interface NamedQuestion {
  readonly name: string;
  readonly question: DecisionQuestion;
}

/**
 * One request: every question is answered independently against the same
 * state (27.2). The services are built for this: the state is read once, and
 * a question more costs only its own words.
 */
export interface DecisionRequest {
  readonly state: DecisionState;
  readonly questions: NonEmptyArray<NamedQuestion>;
  /** Where a service keeps a cache of requests that begin alike, the key it keeps this one's under (27.3). */
  readonly cacheKey: Option<string>;
}

export interface DecisionUsage {
  /** Every token of the request, those read from the service's cache and those written to it included. */
  readonly inputTokens: TokenCount;
  readonly outputTokens: TokenCount;
  /** Of `inputTokens`, those read from the service's cache, priced at its cached rate. */
  readonly cachedInputTokens: TokenCount;
  /** Of `inputTokens`, those written to the service's cache, priced at its rate for writing. */
  readonly cacheWriteTokens: TokenCount;
}

export interface NamedAnswer {
  readonly name: string;
  readonly answer: DecisionAnswer;
}

/** A question the service declined, by its name, with whatever reason it gave. A refusal is not a "no". */
export interface NamedRefusal {
  readonly name: string;
  readonly detail: string;
}

/** Every question asked is either answered or refused, once. */
export interface DecisionReply {
  readonly answers: readonly NamedAnswer[];
  readonly refused: readonly NamedRefusal[];
  readonly usage: DecisionUsage;
}

/** Why a decision service gave no usable answer. None of these is ever turned into an answer. */
export type DecisionFailure =
  /** The service answered with an error status, and, with a 429 or a 529, how long it asked to be left alone. */
  | { readonly kind: 'Status'; readonly status: number; readonly detail: string; readonly retryAfterMs: Option<number> }
  /** The egress proxy refused the request. */
  | { readonly kind: 'Denied'; readonly detail: string }
  | { readonly kind: 'Transport'; readonly detail: string }
  /** The answer does not parse, or is not an answer to what was asked. */
  | { readonly kind: 'Malformed'; readonly detail: string }
  /** The answer names another model than the configured one. */
  | { readonly kind: 'WrongModel'; readonly asked: string; readonly answered: string }
  /** The service declined to answer: a refusal, with whatever reason it gave. A refusal is not a "no". */
  | { readonly kind: 'Refused'; readonly detail: string }
  | { readonly kind: 'TimedOut' };

/** The two statuses that say "later": the only failures that are tried again. */
export function decisionRetryable(failure: DecisionFailure): boolean {
  return failure.kind === 'Status' && (failure.status === 429 || failure.status === 529);
}

export function describeDecisionFailure(failure: DecisionFailure): string {
  switch (failure.kind) {
    case 'Status':
      return `the decision service answered ${failure.status}: ${failure.detail}`;
    case 'Denied':
      return `the request to the decision service was refused: ${failure.detail}`;
    case 'Transport':
      return `the decision service could not be reached: ${failure.detail}`;
    case 'Malformed':
      return `the decision service's answer is not an answer to what was asked: ${failure.detail}`;
    case 'WrongModel':
      return `the decision service answered as model "${failure.answered}", and "${failure.asked}" was asked`;
    case 'Refused':
      return failure.detail === '' ? 'the decision service declined to answer' : `the decision service declined to answer: ${failure.detail}`;
    case 'TimedOut':
      return 'the decision service did not answer in time';
  }
}

/** A service's price, in millionths of a US dollar, as stated in configuration. */
export interface DecisionPricing {
  /** For each million tokens of the request the service reports. */
  readonly inputPerMillion: MicroUsd;
  readonly outputPerMillion: MicroUsd;
  /** For each million tokens read from the service's cache; none: at `inputPerMillion`. */
  readonly cachedInputPerMillion: Option<MicroUsd>;
  /** For each million tokens written to the service's cache; none: at `inputPerMillion`. */
  readonly cacheWritePerMillion: Option<MicroUsd>;
  /**
   * For each answer, whatever its tokens: for a service that reports no tokens
   * (a classifier billed by the time it runs) or bills each call. Zero for one
   * billed by tokens alone.
   */
  readonly perAnswer: MicroUsd;
}

/** What the tokens of one request cost, from the usage the service reported and the configured price; tokens read from or written to its cache at their own rates. */
export function decisionTokenCost(usage: DecisionUsage, pricing: DecisionPricing): number {
  const cached = Math.min(usage.cachedInputTokens, usage.inputTokens);
  const written = Math.min(usage.cacheWriteTokens, usage.inputTokens - cached);
  const plain = usage.inputTokens - cached - written;
  const rate = (option: Option<MicroUsd>): number => (option.kind === 'Some' ? option.value : pricing.inputPerMillion);
  return Math.ceil((plain * pricing.inputPerMillion + cached * rate(pricing.cachedInputPerMillion) + written * rate(pricing.cacheWritePerMillion) + usage.outputTokens * pricing.outputPerMillion) / 1_000_000);
}

/** What a request of one answer cost. Only an answer is priced: nothing sent, or no answer, costs nothing here. */
export function decisionCost(usage: DecisionUsage, pricing: DecisionPricing): number {
  return decisionTokenCost(usage, pricing) + pricing.perAnswer;
}

// --- thresholds -----------------------------------------------------------------------

/** "Yes" is decided at `yesAtLeast` or above, "no" at `noAtMost` or below, and nothing in between. */
export interface YesNoThresholds {
  readonly yesAtLeast: Probability;
  readonly noAtMost: Probability;
}

/** An option is decided when it is the most probable, at `minProbability` or above, and leads the next by `minMargin` or more. */
export interface ChoiceThresholds {
  readonly minProbability: Probability;
  readonly minMargin: Probability;
}

/** What is wrong with a pair of thresholds, if anything: the two must leave no probability that is both "yes" and "no". */
export function yesNoThresholdsProblem(thresholds: YesNoThresholds): Option<string> {
  return thresholds.noAtMost < thresholds.yesAtLeast ? none : some(`noAtMost (${thresholds.noAtMost}) must be below yesAtLeast (${thresholds.yesAtLeast})`);
}

export type YesNoDecision =
  | { readonly kind: 'Decided'; readonly answer: 'Yes' | 'No'; readonly probability: number; readonly margin: number }
  | { readonly kind: 'Undecided'; readonly probability: number; readonly margin: number };

/** `probability` is that of the more probable answer; `margin` is its lead over the other. */
export function decideYesNo(yes: Probability, thresholds: YesNoThresholds): YesNoDecision {
  const probability = Math.max(yes, 1 - yes);
  const margin = Math.abs(2 * yes - 1);
  if (yes >= thresholds.yesAtLeast) return { kind: 'Decided', answer: 'Yes', probability, margin };
  if (yes <= thresholds.noAtMost) return { kind: 'Decided', answer: 'No', probability, margin };
  return { kind: 'Undecided', probability, margin };
}

export type ChoiceDecision =
  | { readonly kind: 'Decided'; readonly option: string; readonly probability: number; readonly margin: number }
  | { readonly kind: 'Undecided'; readonly probability: number; readonly margin: number };

/** A tie for first place has no margin, so it is never decided unless `minMargin` is 0, and then the option named first wins. */
export function decideChoice(probabilities: NonEmptyArray<OptionProbability>, thresholds: ChoiceThresholds): ChoiceDecision {
  let top = probabilities[0];
  for (const entry of probabilities) if (entry.probability > top.probability) top = entry;
  let second = 0;
  for (const entry of probabilities) if (entry !== top && entry.probability > second) second = entry.probability;
  const margin = top.probability - second;
  if (top.probability >= thresholds.minProbability && margin >= thresholds.minMargin) return { kind: 'Decided', option: top.option, probability: top.probability, margin };
  return { kind: 'Undecided', probability: top.probability, margin };
}

/**
 * Checks what came back for one choice question against what was asked: every
 * option asked has a probability, no other option has one, none twice. The
 * probabilities are in the order of the question.
 */
export function choiceAnswer(options: NonEmptyArray<ChoiceOption>, given: readonly OptionProbability[]): Result<DecisionAnswer, string> {
  for (const entry of given) {
    if (!options.some((option) => option.name === entry.option)) return err(`it gives a probability for "${entry.option}", which was not an option`);
    if (given.filter((other) => other.option === entry.option).length > 1) return err(`it gives a probability for "${entry.option}" twice`);
  }
  const [first, ...rest] = options;
  const find = (option: ChoiceOption): OptionProbability | undefined => given.find((entry) => entry.option === option.name);
  const head = find(first);
  if (head === undefined) return err(`it gives no probability for the option "${first.name}"`);
  const tail: OptionProbability[] = [];
  for (const option of rest) {
    const found = find(option);
    if (found === undefined) return err(`it gives no probability for the option "${option.name}"`);
    tail.push(found);
  }
  return ok({ kind: 'Choice', probabilities: [head, ...tail] });
}

// --- decision points --------------------------------------------------------------------

/**
 * Whether an answer is acted on. In `Shadow` the question is asked and the
 * answer recorded, and the agent does exactly what it would have done without
 * it. In `Act` the answer is followed, and `whenUnavailable` says what happens
 * when there is none: the agent goes on as if undecided, or the turn stops.
 */
export type DecisionMode = { readonly kind: 'Shadow' } | { readonly kind: 'Act'; readonly whenUnavailable: 'Undecided' | 'Stop' };

/** What a decision hook's "yes" does. There is nothing else it can do. */
export type DecisionHookEffect = { readonly kind: 'Deny'; readonly reason: string } | { readonly kind: 'AddContext'; readonly text: string };

/** The hook points a decision may attach to, and no others. */
export const DECISION_HOOK_POINTS: NonEmptyArray<HookPoint> = ['BeforeToolCall', 'BeforeSpawn', 'BeforeStop', 'AfterToolCall', 'AfterModelCall', 'UserPromptSubmit', 'SubagentStop'];

/**
 * At the three points before an action "yes" denies; at the two after one it
 * adds context. At a user's message and at a child's report it adds context
 * too: a decision model never refuses what the user said (only the user
 * decides that), and a child that has reported has already ended.
 */
export function decisionEffectAt(point: HookPoint): 'Deny' | 'AddContext' | 'NotADecisionPoint' {
  switch (point) {
    case 'BeforeToolCall':
    case 'BeforeSpawn':
    case 'BeforeStop':
      return 'Deny';
    case 'AfterToolCall':
    case 'AfterModelCall':
    case 'UserPromptSubmit':
    case 'SubagentStop':
      return 'AddContext';
    case 'SessionStart':
    case 'BeforeModelCall':
    case 'BeforeEgress':
    case 'AfterEgress':
    case 'BeforeCompaction':
    case 'OnLoopDetected':
    // The other points of 26.4 are not decision points: nothing is decided there that a question would change.
    case 'SessionEnd':
    case 'AfterCompaction':
    case 'Notification':
      return 'NotADecisionPoint';
  }
}

/** Where a decision was asked for. */
export type DecisionUse =
  /**
   * `probe`: which of the hook's questions this was, when it has further ones
   * (27.4): a probe's name, or the hook's own for its own question. None for a
   * hook with one question.
   */
  | { readonly kind: 'Hook'; readonly hook: HookName; readonly point: HookPoint; readonly onYes: 'Deny' | 'AddContext'; readonly probe: Option<string> }
  /** A model-judged acceptance check, put to the decision model before the judge (27.5). */
  | { readonly kind: 'Judge'; readonly check: string };

export type DecisionOutcome =
  | { readonly kind: 'Decided'; readonly answer: 'Yes' | 'No'; readonly yes: Probability }
  | {
      readonly kind: 'Undecided';
      readonly why:
        | { readonly kind: 'BetweenThresholds'; readonly yes: Probability }
        /** The state was larger than the limit. It is never cut to fit, and nothing was sent. */
        | { readonly kind: 'StateTooLarge'; readonly bytes: number; readonly limit: number };
    }
  /** No usable answer came back. `retried` is how many times the identical request was repeated. */
  | { readonly kind: 'Unavailable'; readonly failure: DecisionFailure; readonly retried: number };

/** Everything recorded about one decision: enough to fit thresholds again from the log alone. */
export interface DecisionRecord {
  readonly use: DecisionUse;
  /** The decision service that was asked (27.2), by the name the configuration gives it. */
  readonly service: DecisionServiceName;
  readonly mode: DecisionMode;
  readonly thresholds: YesNoThresholds;
  readonly outcome: DecisionOutcome;
  readonly usage: DecisionUsage;
  readonly cost: MicroUsd;
  readonly elapsedMs: number;
  /** `Spent`: the hook had denied or added context as often as its budget allows in this user turn, so it was asked in shadow (27.4). */
  readonly budget: 'Within' | 'Spent';
  /**
   * How many other questions were in the request this one was asked in
   * (27.2). The request's tokens, and their cost, are on one record of it
   * alone, the first answered; each answer's own price is on its own.
   */
  readonly askedWith: number;
}

export function outcomeOf(yes: Probability, thresholds: YesNoThresholds): DecisionOutcome {
  const decision = decideYesNo(yes, thresholds);
  return decision.kind === 'Decided' ? { kind: 'Decided', answer: decision.answer, yes } : { kind: 'Undecided', why: { kind: 'BetweenThresholds', yes } };
}

/**
 * Why there is no answer, when there is none: no usable answer came back, or
 * the state was too large to send (DM6). Neither is an answer, so both are
 * left to the point's `whenUnavailable`: a state the model padded past the
 * limit must not pass a gate that stops when the service cannot be asked.
 */
export function lackOfAnswer(outcome: DecisionOutcome): Option<string> {
  if (outcome.kind === 'Unavailable') return some(describeDecisionFailure(outcome.failure));
  if (outcome.kind === 'Undecided' && outcome.why.kind === 'StateTooLarge') {
    return some(`the state is ${outcome.why.bytes} bytes, over the decision service's limit of ${outcome.why.limit}, so nothing was sent`);
  }
  return none;
}

/** Whether the turn stops because the answer was needed and there was none. Never in shadow mode. */
export function stopsForLackOfAnswer(mode: DecisionMode, outcome: DecisionOutcome): boolean {
  return lackOfAnswer(outcome).kind === 'Some' && mode.kind === 'Act' && mode.whenUnavailable === 'Stop';
}

/**
 * What an answer would do at a hook if it were acted on: the hook's effect on a
 * decided "yes", and nothing otherwise. The same in both modes, so a shadow
 * record says what `Act` would have done.
 */
export function hookEffectOf(outcome: DecisionOutcome, onYes: 'Deny' | 'AddContext'): 'Deny' | 'AddContext' | 'Nothing' {
  return outcome.kind === 'Decided' && outcome.answer === 'Yes' ? onYes : 'Nothing';
}

/**
 * The verdict of a decision hook (27.4). Only a decided "yes" in `Act` mode
 * does anything, and what it does is deny or add context. A decided "no",
 * `Undecided` and shadow mode are all `Allow`: the same as no hook.
 */
export function decisionHookAnswer(mode: DecisionMode, outcome: DecisionOutcome, onYes: DecisionHookEffect): HookAnswer {
  const lacking = lackOfAnswer(outcome);
  if (stopsForLackOfAnswer(mode, outcome) && lacking.kind === 'Some') {
    return { kind: 'Unavailable', detail: `${lacking.value}; this hook's whenUnavailable is "Stop"` };
  }
  if (mode.kind === 'Act' && outcome.kind === 'Decided' && outcome.answer === 'Yes') {
    return { kind: 'Verdict', verdict: onYes.kind === 'Deny' ? { kind: 'Deny', reason: onYes.reason } : { kind: 'AddContext', text: onYes.text } };
  }
  return { kind: 'Verdict', verdict: { kind: 'Allow' } };
}

/** What a decision means for a judged acceptance check (27.5). `AskJudge`: the judge model decides, as without a decision model. */
export type JudgeStep =
  | { readonly kind: 'Pass'; readonly reason: string }
  | { readonly kind: 'Fail'; readonly reason: string }
  | { readonly kind: 'AskJudge' };

function shown(probability: number): string {
  return probability.toFixed(3);
}

export function judgeStep(record: DecisionRecord): JudgeStep {
  const { mode, outcome, thresholds } = record;
  if (mode.kind === 'Shadow') return { kind: 'AskJudge' };
  switch (outcome.kind) {
    case 'Decided':
      return outcome.answer === 'Yes'
        ? { kind: 'Pass', reason: `decided by the decision model, not the judge: the probability that the criterion is met is ${shown(outcome.yes)}, at or above passAtLeast ${shown(thresholds.yesAtLeast)}` }
        : { kind: 'Fail', reason: `decided by the decision model, not the judge: the probability that the criterion is met is ${shown(outcome.yes)}, at or below failAtMost ${shown(thresholds.noAtMost)}` };
    case 'Undecided':
    case 'Unavailable': {
      const lacking = lackOfAnswer(outcome);
      return lacking.kind === 'Some' && mode.whenUnavailable === 'Stop'
        ? { kind: 'Fail', reason: `not judged: ${lacking.value}, and acceptanceJudge.decideFirst says the task stops then` }
        : { kind: 'AskJudge' };
    }
  }
}

/** Whether a decision was asked for alongside an effect, and what came of it. */
export type DecisionReport =
  | { readonly kind: 'NoDecision' }
  | { readonly kind: 'Asked'; readonly record: DecisionRecord }
  /**
   * A hook with further questions (27.4): one record for each question asked,
   * in the order asked, and the outcome the hook's rule makes of them, which is
   * that of the question that settled it.
   */
  | { readonly kind: 'Probed'; readonly records: NonEmptyArray<DecisionRecord>; readonly outcome: DecisionOutcome };

/**
 * A decision hook further along the same gate, asked in the same request as
 * the hook that was run (27.4): its report, recorded now, and acted on when
 * the gate reaches it.
 */
export interface AheadDecision {
  readonly hook: HookName;
  readonly report: DecisionReport;
}

/** The outcome a report makes: its one record's, or what the hook's rule made of several. */
export function reportOutcome(report: Exclude<DecisionReport, { readonly kind: 'NoDecision' }>): DecisionOutcome {
  return report.kind === 'Asked' ? report.record.outcome : report.outcome;
}

/** The records of a report, in the order asked. */
export function reportRecords(report: DecisionReport): readonly DecisionRecord[] {
  return report.kind === 'NoDecision' ? [] : report.kind === 'Asked' ? [report.record] : report.records;
}

// --- several questions, combined in code ------------------------------------------------

/**
 * How a hook's questions make one answer (27.4). `AllYes`: "yes" when every
 * question is a decided yes, "no" as soon as one is a decided no. `AnyYes`:
 * the other way round. Each question asks one fact; the rule that combines
 * them is code, not a model's reading of several at once.
 */
export type ProbeRule = 'AllYes' | 'AnyYes';

export const PROBE_RULES: NonEmptyArray<ProbeRule> = ['AllYes', 'AnyYes'];

export type ProbeStep = { readonly kind: 'Settled'; readonly outcome: DecisionOutcome } | { readonly kind: 'AskNext' };

function isAnswer(outcome: DecisionOutcome, answer: 'Yes' | 'No'): boolean {
  return outcome.kind === 'Decided' && outcome.answer === answer;
}

/**
 * What the outcomes of the questions answered so far, of `total`, make under
 * `rule`. An answer that settles the rule settles it whatever the others say.
 * With every question answered and none settling it, an unavailable answer
 * comes first, a state too large to send included, so that the hook's
 * `whenUnavailable` holds, then an undecided one. Every question is still asked, in one request, so each has its record
 * (27.4).
 */
export function probeStep(rule: ProbeRule, outcomes: readonly DecisionOutcome[], total: number): ProbeStep {
  const [settles, all] = rule === 'AllYes' ? (['No', 'Yes'] as const) : (['Yes', 'No'] as const);
  const settling = outcomes.find((outcome) => isAnswer(outcome, settles));
  if (settling !== undefined) return { kind: 'Settled', outcome: settling };
  if (outcomes.length < total) return { kind: 'AskNext' };
  const last = outcomes[outcomes.length - 1];
  if (last !== undefined && outcomes.every((outcome) => isAnswer(outcome, all))) return { kind: 'Settled', outcome: last };
  const unavailable = outcomes.find((outcome) => lackOfAnswer(outcome).kind === 'Some');
  if (unavailable !== undefined) return { kind: 'Settled', outcome: unavailable };
  const undecided = outcomes.find((outcome) => outcome.kind === 'Undecided');
  if (undecided !== undefined) return { kind: 'Settled', outcome: undecided };
  throw new Error('probeStep: no question was asked');
}
