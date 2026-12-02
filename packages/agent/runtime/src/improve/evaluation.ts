// The evaluation evidence a proposal needs (17.3, X13), as a port. The agent
// asks for an evaluation of a commit and later reads how it ended. It never
// runs the tasks, and it never sees them or their graders (X12): what comes
// back is a verdict and two summaries.

import type { Result } from '@fwa/core';
import { fields, list, string, tagged } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import type { EgressProxy } from '@fwa/egress';
import type { EvaluationOutcome } from '@fwa/self';
import type { HostCaller } from './repository-host.ts';

export interface EvaluationRequest {
  /** The commit to evaluate: the proposal's commit, on its branch. */
  readonly commit: string;
  /** The unchanged agent it is compared against, on the same budget (17.3). */
  readonly base: string;
  /** The branch the commit is on, in the agent's repository. */
  readonly branch: string;
}

/**
 * On whose behalf a port asks: the proposal step that asked. A request the
 * port sends to the repository host goes through the session's egress proxy,
 * as the repository role, and is recorded with that step's result (E8).
 */
export interface EvaluationCaller extends HostCaller {
  readonly egress: EgressProxy;
}

export interface EvaluationPort {
  /**
   * Asks for the full evaluation, in CI, of `commit` against `base`. The
   * answer is a ticket to read the outcome with, or why none could be given.
   * Asking again for the same commit must start nothing new, and its ticket
   * reads the same evaluation: a session killed after asking asks again.
   */
  readonly request: (input: EvaluationRequest, caller: EvaluationCaller) => Promise<Result<string, string>>;
  /** How the evaluation behind `ticket` stands. `Pending` until it has ended; this never waits for it. */
  readonly read: (ticket: string, caller: EvaluationCaller) => Promise<EvaluationOutcome>;
}

// --- the candidate as a local evaluation is handed it ----------------------------------------

/** One file of the candidate that differs from the unchanged agent. */
export type CandidateFile =
  /** Its content is in the changes directory at `files/<path>`, and `blob` is its git object id on the repository host. */
  | { readonly kind: 'Written'; readonly path: string; readonly blob: string }
  | { readonly kind: 'Removed'; readonly path: string };

/**
 * What a local evaluation is handed: the candidate commit as the files in
 * which it differs from its base, read from the repository host. The harness
 * builds the candidate from the base, which it takes from its own repository,
 * and these files, and checks each file against its object id.
 */
export interface CandidateChanges {
  readonly base: string;
  readonly commit: string;
  readonly files: readonly CandidateFile[];
}

export const candidateChangesCodec: Codec<CandidateChanges> = fields<CandidateChanges>({
  base: string,
  commit: string,
  files: list(
    tagged<CandidateFile, 'kind'>('kind', {
      Written: { path: string, blob: string },
      Removed: { path: string },
    }),
  ),
});

/** The name of the manifest in a changes directory; the files are beneath `files/`. */
export const CANDIDATE_MANIFEST = 'changes.json';

/** The verdict file a local evaluation leaves, once it has ended. */
export const VERDICT_FILE = 'verdict.json';

/** Whether a path of the candidate is one a proposal may change (18.3): a source file of a package, or a regression case. */
export function isProposablePath(path: string): boolean {
  return /^packages\/[a-z0-9-]+\/[a-z0-9-]+\/src\/([A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(path) || /^packages\/[a-z0-9-]+\/[a-z0-9-]+\/test\/regressions\/[A-Za-z0-9_-][A-Za-z0-9._-]*\.test\.ts$/.test(path);
}
