// The evaluation evidence a proposal needs (17.3, X13), as a port. The agent
// asks for an evaluation of a commit and later reads how it ended. It never
// runs the tasks, and it never sees them or their graders (X12): what comes
// back is a verdict and two summaries.

import type { Result } from '@fwa/core';
import type { EvaluationOutcome } from '@fwa/self';

export interface EvaluationRequest {
  /** The commit to evaluate: the proposal's commit, on its branch. */
  readonly commit: string;
  /** The unchanged agent it is compared against, on the same budget (17.3). */
  readonly base: string;
  /** The branch the commit is on, in the agent's repository. */
  readonly branch: string;
}

export interface EvaluationPort {
  /**
   * Asks for the full evaluation, in CI, of `commit` against `base`. The
   * answer is a ticket to read the outcome with, or why none could be given.
   * Asking again for the same commit must give the same ticket and start
   * nothing new: a session killed after asking asks again.
   */
  readonly request: (input: EvaluationRequest, signal: AbortSignal) => Promise<Result<string, string>>;
  /** How the evaluation behind `ticket` stands. `Pending` until it has ended; this never waits for it. */
  readonly read: (ticket: string, signal: AbortSignal) => Promise<EvaluationOutcome>;
}
