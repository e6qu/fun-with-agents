// Asking one yes/no question of a decision service and writing down what
// came of it (27.3). This is the shell's part: the request, the bounded
// repeats after a 429 or a 529, the time limit and the record. What the
// answer means is the core's (`outcomeOf`, `decisionHookAnswer`, `judgeStep`).
//
// A failure is never turned into an answer here. It becomes an `Unavailable`
// record, and what follows from that is stated by the point's own setting.

import { MicroUsd, TokenCount, decisionCost, decisionRetryable, fitState, outcomeOf } from '@fwa/core';
import type { DecisionFailure, DecisionMode, DecisionOutcome, DecisionRecord, DecisionUsage, DecisionUse, YesNoThresholds } from '@fwa/core';
import type { DecisionService } from '../config/decisions-config.ts';
import type { DecisionCallContext, Decisions, Timers } from '@fwa/ports';

/** The name the one question of a request goes under. */
const QUESTION = 'decision';

export interface YesNoAsk {
  readonly use: DecisionUse;
  readonly mode: DecisionMode;
  readonly thresholds: YesNoThresholds;
  readonly question: { readonly instructions: string; readonly yes: string; readonly no: string };
  /** The whole state. It is sent whole or not at all. */
  readonly state: string;
  /** Whether a hook's budget for the user turn was spent, which made `mode` shadow (27.4). */
  readonly budget: 'Within' | 'Spent';
}

export interface AskDeps {
  readonly decisions: Decisions;
  readonly timers: Timers;
  readonly service: DecisionService;
}

function tokens(value: number): TokenCount {
  if (TokenCount.is(value)) return value;
  throw new Error(`not a token count: ${value}`);
}

function microUsd(value: number): MicroUsd {
  if (MicroUsd.is(value)) return value;
  throw new Error(`not an amount: ${value}`);
}

const NO_USAGE: DecisionUsage = { inputTokens: tokens(0), outputTokens: tokens(0) };

/**
 * Asks, and returns the record of the decision. It always returns one: an
 * answer, the reason nothing was sent, or the failure with how many times the
 * request was repeated. `context.signal` aborts it when nobody waits any more.
 */
export async function askYesNo(deps: AskDeps, ask: YesNoAsk, context: DecisionCallContext): Promise<DecisionRecord> {
  const { decisions, timers, service } = deps;
  const record = (outcome: DecisionOutcome, usage: DecisionUsage, elapsedMs: number): DecisionRecord => ({
    use: ask.use,
    service: service.name,
    mode: ask.mode,
    thresholds: ask.thresholds,
    outcome,
    usage,
    // Only an answer is priced: a state not sent, or a request with no usable answer, records nothing spent.
    cost: microUsd(outcome.kind === 'Unavailable' || (outcome.kind === 'Undecided' && outcome.why.kind === 'StateTooLarge') ? 0 : decisionCost(usage, service.pricing)),
    elapsedMs,
    budget: ask.budget,
  });

  // DM6: a state over the limit is not cut. A cut state is another state, and nothing is sent.
  const fitted = fitState(ask.state, service.maxStateBytes);
  if (fitted.kind === 'TooLarge') return record({ kind: 'Undecided', why: { kind: 'StateTooLarge', bytes: fitted.bytes, limit: fitted.limit } }, NO_USAGE, 0);

  const started = timers.now();
  // One limit for the request and its repeats together.
  const deadline = new AbortController();
  const cancelDeadline = timers.after(service.deadlineMs, () => deadline.abort());
  const signal = AbortSignal.any([context.signal, deadline.signal]);
  const unavailable = (failure: DecisionFailure, retried: number): DecisionRecord => {
    cancelDeadline();
    return record({ kind: 'Unavailable', failure: deadline.signal.aborted ? { kind: 'TimedOut' } : failure, retried }, NO_USAGE, timers.now() - started);
  };

  let retried = 0;
  for (;;) {
    const result = await decisions.ask(
      { state: fitted.state, questions: [{ name: QUESTION, question: { kind: 'YesNo', instructions: ask.question.instructions, yes: ask.question.yes, no: ask.question.no } }] },
      { effect: context.effect, signal, record: context.record },
    );
    if (result.ok) {
      cancelDeadline();
      const answer = result.value.answers.find((entry) => entry.name === QUESTION);
      // The adapter hands on only an answer to exactly what was asked.
      if (answer === undefined || answer.answer.kind !== 'YesNo') throw new Error('the decision port returned an answer to another question than the one asked');
      return record(outcomeOf(answer.answer.yes, ask.thresholds), result.value.usage, timers.now() - started);
    }
    // The identical request may be repeated a bounded number of times after "later". Nothing else is tried.
    if (signal.aborted || !decisionRetryable(result.error) || retried >= service.retries) return unavailable(result.error, retried);
    retried++;
    await new Promise<void>((resolve) => {
      const cancel = timers.after(500 * 2 ** (retried - 1), resolve);
      signal.addEventListener('abort', () => {
        cancel();
        resolve();
      });
    });
    if (signal.aborted) return unavailable(result.error, retried);
  }
}
