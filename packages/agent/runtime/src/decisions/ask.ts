// Asking yes/no questions of a decision service and writing down what came
// of each (27.3). This is the shell's part: the request, the bounded repeats
// after a 429 or a 529, the time limit and the records. What an answer means
// is the core's (`outcomeOf`, `decisionHookAnswer`, `judgeStep`).
//
// The questions about one state go in one request (27.2): the services read
// the state once and answer each question apart, so a question more costs
// only its own words. A failure is never turned into an answer here. It
// becomes an `Unavailable` record, and what follows from that is stated by
// the point's own setting.

import { MicroUsd, TokenCount, decisionRetryable, decisionTokenCost, fitState, outcomeOf } from '@fwa/core';
import type { DecisionFailure, DecisionMode, DecisionOutcome, DecisionRecord, DecisionState, DecisionUsage, DecisionUse, NonEmptyArray, Option, YesNoThresholds } from '@fwa/core';
import type { DecisionService } from '../config/decisions-config.ts';
import type { DecisionCallContext, Decisions, Timers } from '@fwa/ports';

/** One yes/no question, with what its answer is for. */
export interface YesNoAsk {
  readonly use: DecisionUse;
  readonly mode: DecisionMode;
  readonly thresholds: YesNoThresholds;
  readonly question: { readonly instructions: string; readonly yes: string; readonly no: string };
  /** Whether a hook's budget for the user turn was spent, which made `mode` shadow (27.4). */
  readonly budget: 'Within' | 'Spent';
}

/** Questions about one state, asked in one request. */
export interface AskTogether {
  /** The whole state. It is sent whole or not at all. */
  readonly state: DecisionState;
  readonly asks: NonEmptyArray<YesNoAsk>;
  /** The key the service may keep the request's cache under (27.3). */
  readonly cacheKey: Option<string>;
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

const NO_USAGE: DecisionUsage = { inputTokens: tokens(0), outputTokens: tokens(0), cachedInputTokens: tokens(0), cacheWriteTokens: tokens(0) };

/** The growing wait before the `retried`th repeat, or longer when the service asked for longer. */
function waitBefore(retried: number, failure: DecisionFailure): number {
  const backoff = 500 * 2 ** (retried - 1);
  return failure.kind === 'Status' && failure.retryAfterMs.kind === 'Some' ? Math.max(backoff, failure.retryAfterMs.value) : backoff;
}

/**
 * Asks, and returns a record for each question, in the order given. It always
 * returns them: answers, the reason nothing was sent, or the failure with how
 * many times the request was repeated. A question the service declined is
 * that question's failure alone. The request's tokens are on the first
 * answered record and nowhere else; each answer's own price is on its own.
 * `context.signal` aborts it when nobody waits any more.
 */
export async function askYesNos(deps: AskDeps, together: AskTogether, context: DecisionCallContext): Promise<NonEmptyArray<DecisionRecord>> {
  const { decisions, timers, service } = deps;
  const askedWith = together.asks.length - 1;
  const record = (ask: YesNoAsk, outcome: DecisionOutcome, usage: DecisionUsage, cost: number, elapsedMs: number): DecisionRecord => ({
    use: ask.use,
    service: service.name,
    mode: ask.mode,
    thresholds: ask.thresholds,
    outcome,
    usage,
    cost: microUsd(cost),
    elapsedMs,
    budget: ask.budget,
    askedWith,
  });
  const all = (outcome: (ask: YesNoAsk) => DecisionOutcome, elapsedMs: number): NonEmptyArray<DecisionRecord> => {
    const [first, ...rest] = together.asks;
    return [record(first, outcome(first), NO_USAGE, 0, elapsedMs), ...rest.map((ask) => record(ask, outcome(ask), NO_USAGE, 0, elapsedMs))];
  };

  // DM6: a state over the limit is not cut. A cut state is another state, and nothing is sent.
  const fitted = fitState(together.state, service.maxStateBytes);
  if (fitted.kind === 'TooLarge') return all(() => ({ kind: 'Undecided', why: { kind: 'StateTooLarge', bytes: fitted.bytes, limit: fitted.limit } }), 0);

  type Named = { readonly name: string; readonly ask: YesNoAsk };
  const [firstAsk, ...restAsks] = together.asks;
  const head: Named = { name: 'q1', ask: firstAsk };
  const tail: readonly Named[] = restAsks.map((ask, index) => ({ name: `q${index + 2}`, ask }));
  const question = (entry: Named) => ({
    name: entry.name,
    question: { kind: 'YesNo' as const, instructions: entry.ask.question.instructions, yes: entry.ask.question.yes, no: entry.ask.question.no },
  });

  const started = timers.now();
  // One limit for the request and its repeats together.
  const deadline = new AbortController();
  const cancelDeadline = timers.after(service.deadlineMs, () => deadline.abort());
  const signal = AbortSignal.any([context.signal, deadline.signal]);
  const unavailable = (failure: DecisionFailure, retried: number): NonEmptyArray<DecisionRecord> => {
    cancelDeadline();
    const why: DecisionFailure = deadline.signal.aborted ? { kind: 'TimedOut' } : failure;
    return all(() => ({ kind: 'Unavailable', failure: why, retried }), timers.now() - started);
  };

  let retried = 0;
  for (;;) {
    const result = await decisions.ask(
      { state: fitted.state, questions: [question(head), ...tail.map(question)], cacheKey: together.cacheKey },
      { effect: context.effect, signal, record: context.record },
    );
    if (result.ok) {
      cancelDeadline();
      const elapsedMs = timers.now() - started;
      const reply = result.value;
      let usageLeft = true;
      const one = (entry: Named): DecisionRecord => {
        const refusal = reply.refused.find((refused) => refused.name === entry.name);
        if (refusal !== undefined) return record(entry.ask, { kind: 'Unavailable', failure: { kind: 'Refused', detail: refusal.detail }, retried }, NO_USAGE, 0, elapsedMs);
        const answer = reply.answers.find((given) => given.name === entry.name);
        // The adapter hands on only answers to exactly what was asked.
        if (answer === undefined || answer.answer.kind !== 'YesNo') throw new Error('the decision port returned an answer to another question than the one asked');
        const carries = usageLeft;
        usageLeft = false;
        const usage = carries ? reply.usage : NO_USAGE;
        return record(entry.ask, outcomeOf(answer.answer.yes, entry.ask.thresholds), usage, (carries ? decisionTokenCost(reply.usage, service.pricing) : 0) + service.pricing.perAnswer, elapsedMs);
      };
      return [one(head), ...tail.map(one)];
    }
    // The identical request may be repeated a bounded number of times after "later". Nothing else is tried.
    if (signal.aborted || !decisionRetryable(result.error) || retried >= service.retries) return unavailable(result.error, retried);
    retried++;
    await new Promise<void>((resolve) => {
      const cancel = timers.after(waitBefore(retried, result.error), resolve);
      signal.addEventListener('abort', () => {
        cancel();
        resolve();
      });
    });
    if (signal.aborted) return unavailable(result.error, retried);
  }
}

/** One question, alone in its request: the judge's (27.5). */
export async function askYesNo(deps: AskDeps, ask: YesNoAsk & { readonly state: DecisionState; readonly cacheKey: Option<string> }, context: DecisionCallContext): Promise<DecisionRecord> {
  const [only] = await askYesNos(deps, { state: ask.state, asks: [ask], cacheKey: ask.cacheKey }, context);
  return only;
}
