// A scripted source of evaluation evidence (17.3), for tests of the proposal
// flow. The real one asks CI to evaluate a commit and reads CI's answer; this
// one answers from a function the test gives it. A ticket names the commit and
// its base, so one issued before the process was killed is read the same way
// after.

import { ok } from '@fwa/core';
import type { EvaluationPort, EvaluationRequest } from '@fwa/runtime';
import type { EvaluationOutcome } from '@fwa/self';

export interface ScriptedEvaluation {
  readonly port: EvaluationPort;
  /** Every evaluation asked for, in order. */
  readonly requests: EvaluationRequest[];
  /** How often an outcome was read. */
  readonly reads: () => number;
}

const TICKET = /^eval-([0-9a-f]+)-on-([0-9a-f]+)$/;

// The shape of the harness's verdict (`packages/evals/evals/protected/pure/verdict.ts`): metrics measured on the
// development tasks, by name and value, and each held-out metric as within its threshold or regressed, with no
// number (W3).

/** Evidence that passes the acceptance rule: the target, higher after than before. */
export function acceptedEvidence(base: string, commit: string): EvaluationOutcome {
  return {
    kind: 'Accepted',
    before: { commit: base, runs: 5, metrics: [{ name: 'SolveRate on dev tasks', value: 0.8 }], reference: `eval-results/${base}.json` },
    after: { commit, runs: 5, metrics: [{ name: 'SolveRate on dev tasks', value: 0.9 }], reference: `eval-results/${commit}.json` },
    heldOut: [
      { metric: 'SolveRate', status: 'WithinThreshold' },
      { metric: 'CostPerSolved', status: 'WithinThreshold' },
      { metric: 'TokensPerSolved', status: 'WithinThreshold' },
      { metric: 'WallMsPerSolved', status: 'WithinThreshold' },
    ],
  };
}

/** Evidence that fails the acceptance rule, with the reason. */
export function rejectedEvidence(base: string, commit: string): EvaluationOutcome {
  return {
    kind: 'Rejected',
    before: { commit: base, runs: 5, metrics: [{ name: 'SolveRate on dev tasks', value: 0.8 }], reference: `eval-results/${base}.json` },
    after: { commit, runs: 5, metrics: [{ name: 'SolveRate on dev tasks', value: 0.9 }], reference: `eval-results/${commit}.json` },
    heldOut: [
      { metric: 'SolveRate', status: 'Regressed' },
      { metric: 'CostPerSolved', status: 'WithinThreshold' },
      { metric: 'TokensPerSolved', status: 'WithinThreshold' },
      { metric: 'WallMsPerSolved', status: 'WithinThreshold' },
    ],
    reasons: ['a held-out metric regressed beyond its threshold: SolveRate'],
  };
}

/**
 * `outcome` is asked each time a ticket is read, with the commit and the base
 * the ticket names. `requested` is called once an evaluation has been asked
 * for, before the ticket is returned.
 */
export function scriptedEvaluation(outcome: (base: string, commit: string) => EvaluationOutcome, requested: () => void = () => undefined): ScriptedEvaluation {
  const requests: EvaluationRequest[] = [];
  let reads = 0;
  return {
    requests,
    reads: () => reads,
    port: {
      request: async (input) => {
        requests.push(input);
        requested();
        return ok(`eval-${input.commit}-on-${input.base}`);
      },
      read: async (ticket) => {
        reads += 1;
        const named = TICKET.exec(ticket);
        const commit = named?.[1];
        const base = named?.[2];
        if (commit === undefined || base === undefined) return { kind: 'Failed', message: `"${ticket}" is not a ticket of this evaluation` };
        return outcome(base, commit);
      },
    },
  };
}
