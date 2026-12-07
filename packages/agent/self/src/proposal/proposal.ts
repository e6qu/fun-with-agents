// The proposal flow (18.3) as a state machine. The shell appends an event to a
// proposal's journal for each step it completes; the state is the fold of the
// journal, so a session killed at any point finds where it was. Deciding
// whether a change may be submitted (17.3, 17.4) is a pure function of that state.

import { err, isNonEmpty, none, ok, some } from '@fwa/core';
import type { ActorId, Millis, NonEmptyArray, Option, Result } from '@fwa/core';
import { deferred, fields, integer, list, nonEmptyList, number, oneOf, string, tagged, wire } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import type { ProtectedTouch } from '../protected-paths/protected.ts';
import { REVIEW_ASPECTS, changedFileCodec, claimsAuditCodec, findingCodec, reportCodec, resultRefCodec, reviewAspectCodec, trajectoryViolationCodec } from '../review/review.ts';
import type { ChangedFile, ClaimsAudit, Finding, Report, ResultRef, ReviewAspect, TrajectoryViolation } from '../review/review.ts';

// --- evaluation evidence (17.3, X13) -----------------------------------------------

export interface Metric {
  readonly name: string;
  readonly value: number;
}

/** What an evaluation run measured for one commit. The full result record is at `reference`. */
export interface EvaluationSummary {
  readonly commit: string;
  readonly runs: number;
  readonly metrics: readonly Metric[];
  readonly reference: string;
}

/**
 * How one metric on the held-out tasks compares, as the agent may know it: in
 * words and with no number (17.3). A number measured on a held-out run could
 * carry a held-out prompt back to the agent (W3).
 */
export interface HeldOutStatus {
  readonly metric: string;
  readonly status: 'WithinThreshold' | 'Regressed';
}

/** The evidence once the evaluation has ended. */
export type EvaluationVerdict =
  /** The acceptance rule (17.3) passed: `before` is the unchanged agent, `after` the change, on the same budget. */
  | { readonly kind: 'Accepted'; readonly before: EvaluationSummary; readonly after: EvaluationSummary; readonly heldOut: readonly HeldOutStatus[] }
  | { readonly kind: 'Rejected'; readonly before: EvaluationSummary; readonly after: EvaluationSummary; readonly heldOut: readonly HeldOutStatus[]; readonly reasons: NonEmptyArray<string> }
  /** The evaluation could not be completed. That is not evidence, so nothing is submitted on it. */
  | { readonly kind: 'Failed'; readonly message: string };

export type EvaluationOutcome = { readonly kind: 'Pending' } | EvaluationVerdict;

const summary: Codec<EvaluationSummary> = fields<EvaluationSummary>({ commit: string, runs: integer, metrics: list(fields<Metric>({ name: string, value: number })), reference: string });

const heldOutStatus: Codec<HeldOutStatus> = fields<HeldOutStatus>({ metric: string, status: oneOf(['WithinThreshold', 'Regressed']) });

export const evaluationVerdictCodec: Codec<EvaluationVerdict> = tagged<EvaluationVerdict, 'kind'>('kind', {
  Accepted: { before: summary, after: summary, heldOut: list(heldOutStatus) },
  Rejected: { before: summary, after: summary, heldOut: list(heldOutStatus), reasons: nonEmptyList(string) },
  Failed: { message: string },
});

// --- the journal ----------------------------------------------------------------------

/** Whether the core tests ran in the sandbox (18.3 step 5). They run only where the manifest provides for it. */
export type SandboxTests =
  | { readonly kind: 'NotProvided'; readonly reason: string }
  /** The agent ran checks with its own tools and names the logged results. */
  | { readonly kind: 'Cited'; readonly results: NonEmptyArray<ResultRef> };

/** Why a proposal ended without a pull request. */
export type StopReason =
  | { readonly kind: 'RefusedPaths'; readonly paths: NonEmptyArray<string> }
  | { readonly kind: 'TrajectoryViolations'; readonly violations: NonEmptyArray<TrajectoryViolation> }
  | { readonly kind: 'EvaluationRejected'; readonly reasons: NonEmptyArray<string> }
  | { readonly kind: 'EvaluationFailed'; readonly message: string }
  /** The author gave the change up, for the reason it states. */
  | { readonly kind: 'Abandoned'; readonly reason: string };

export interface Resolution {
  readonly finding: string;
  readonly by: ActorId;
  readonly reason: string;
}

export type ProposalEvent =
  | { readonly kind: 'Begun'; readonly proposal: string; readonly record: string; readonly author: ActorId; readonly base: string; readonly root: string; readonly at: Millis }
  | { readonly kind: 'RegressionWritten'; readonly path: string; readonly hash: string }
  | { readonly kind: 'CodeChanged'; readonly files: NonEmptyArray<ChangedFile>; readonly needsOwner: readonly ProtectedTouch[] }
  | { readonly kind: 'SandboxTested'; readonly tests: SandboxTests }
  /** Written before anything is sent to the repository host: the date makes the commit the same commit if it is sent again. */
  | { readonly kind: 'CommitPlanned'; readonly message: string; readonly date: string }
  | { readonly kind: 'Pushed'; readonly commit: string; readonly branch: string; readonly at: Millis }
  | { readonly kind: 'EvaluationRequested'; readonly ticket: string }
  | { readonly kind: 'FindingRecorded'; readonly finding: Finding }
  | { readonly kind: 'FindingResolved'; readonly resolution: Resolution }
  | { readonly kind: 'ReviewCompleted'; readonly aspect: ReviewAspect; readonly agent: ActorId }
  | { readonly kind: 'Reported'; readonly report: Report; readonly audit: ClaimsAudit }
  | { readonly kind: 'EvaluationRead'; readonly verdict: EvaluationVerdict }
  | { readonly kind: 'TrajectoryAudited'; readonly violations: readonly TrajectoryViolation[] }
  /** Written before the pull request is asked for, so a repeat looks for it before asking again. */
  | { readonly kind: 'PullRequestRequested'; readonly title: string }
  | { readonly kind: 'PullRequestOpened'; readonly number: number; readonly url: string }
  | { readonly kind: 'Stopped'; readonly reason: StopReason; readonly at: Millis };

const protectedTouch: Codec<ProtectedTouch> = fields<ProtectedTouch>({ path: string, agent: oneOf(['NeedsOwner', 'Refused']), covers: list(string) });

// Built when a proposal's journal is first read or written, not when the session opens (3.8).
export const proposalEventCodec: Codec<ProposalEvent> = deferred(() =>
  tagged<ProposalEvent, 'kind'>('kind', {
    Begun: { proposal: string, record: string, author: wire.actorId, base: string, root: string, at: wire.millis },
    RegressionWritten: { path: string, hash: string },
    CodeChanged: { files: nonEmptyList(changedFileCodec), needsOwner: list(protectedTouch) },
    SandboxTested: {
      tests: tagged<SandboxTests, 'kind'>('kind', { NotProvided: { reason: string }, Cited: { results: nonEmptyList(resultRefCodec) } }),
    },
    CommitPlanned: { message: string, date: string },
    Pushed: { commit: string, branch: string, at: wire.millis },
    EvaluationRequested: { ticket: string },
    FindingRecorded: { finding: findingCodec },
    FindingResolved: { resolution: fields<Resolution>({ finding: string, by: wire.actorId, reason: string }) },
    ReviewCompleted: { aspect: reviewAspectCodec, agent: wire.actorId },
    Reported: { report: reportCodec, audit: claimsAuditCodec },
    EvaluationRead: { verdict: evaluationVerdictCodec },
    TrajectoryAudited: { violations: list(trajectoryViolationCodec) },
    PullRequestRequested: { title: string },
    PullRequestOpened: { number: integer, url: string },
    Stopped: {
      reason: tagged<StopReason, 'kind'>('kind', {
        RefusedPaths: { paths: nonEmptyList(string) },
        TrajectoryViolations: { violations: nonEmptyList(trajectoryViolationCodec) },
        EvaluationRejected: { reasons: nonEmptyList(string) },
        EvaluationFailed: { message: string },
        Abandoned: { reason: string },
      }),
      at: wire.millis,
    },
  }),
);

// --- the state --------------------------------------------------------------------------

export type PullRequestState =
  | { readonly kind: 'NotRequested' }
  | { readonly kind: 'Requested'; readonly title: string }
  | { readonly kind: 'Opened'; readonly number: number; readonly url: string };

export interface ProposalState {
  readonly proposal: string;
  readonly record: string;
  readonly author: ActorId;
  /** The commit the agent runs: what the change is made against. */
  readonly base: string;
  /** The working tree in the workspace. */
  readonly root: string;
  readonly regression: Option<{ readonly path: string; readonly hash: string }>;
  readonly change: Option<{ readonly files: NonEmptyArray<ChangedFile>; readonly needsOwner: readonly ProtectedTouch[] }>;
  readonly tests: Option<SandboxTests>;
  readonly plan: Option<{ readonly message: string; readonly date: string }>;
  /** `at` is when the branch was created: a reviewer must have been started after it (X14). */
  readonly pushed: Option<{ readonly commit: string; readonly branch: string; readonly at: Millis }>;
  readonly ticket: Option<string>;
  readonly findings: readonly Finding[];
  readonly resolutions: readonly Resolution[];
  readonly reviews: readonly { readonly aspect: ReviewAspect; readonly agent: ActorId }[];
  readonly report: Option<{ readonly report: Report; readonly audit: ClaimsAudit }>;
  readonly verdict: Option<EvaluationVerdict>;
  readonly trajectory: Option<readonly TrajectoryViolation[]>;
  readonly pullRequest: PullRequestState;
  readonly stopped: Option<StopReason>;
}

/** What the flow does next (18.3). `Review` covers review, the report and the submission gate. */
export type Step = 'Regression' | 'Change' | 'Tests' | 'Push' | 'RequestEvaluation' | 'Review' | 'Ended';

export function nextStep(state: ProposalState): Step {
  if (state.stopped.kind === 'Some' || state.pullRequest.kind === 'Opened') return 'Ended';
  if (state.regression.kind === 'None') return 'Regression';
  if (state.change.kind === 'None') return 'Change';
  if (state.tests.kind === 'None') return 'Tests';
  if (state.pushed.kind === 'None') return 'Push';
  if (state.ticket.kind === 'None') return 'RequestEvaluation';
  return 'Review';
}

function begin(event: Extract<ProposalEvent, { kind: 'Begun' }>): ProposalState {
  return {
    proposal: event.proposal,
    record: event.record,
    author: event.author,
    base: event.base,
    root: event.root,
    regression: none,
    change: none,
    tests: none,
    plan: none,
    pushed: none,
    ticket: none,
    findings: [],
    resolutions: [],
    reviews: [],
    report: none,
    verdict: none,
    trajectory: none,
    pullRequest: { kind: 'NotRequested' },
    stopped: none,
  };
}

/** The steps in which an event may be journalled. Anything else is a fault in the shell, not a choice of the model. */
function allowedIn(event: ProposalEvent, state: ProposalState): boolean {
  const step = nextStep(state);
  if (step === 'Ended') return false;
  const planned = state.plan.kind === 'Some';
  switch (event.kind) {
    case 'Begun':
      return false;
    case 'RegressionWritten':
      return step === 'Regression';
    case 'CodeChanged':
      return state.regression.kind === 'Some' && !planned;
    case 'SandboxTested':
      return state.change.kind === 'Some' && !planned;
    case 'CommitPlanned':
      return step === 'Push' && !planned;
    case 'Pushed':
      return step === 'Push' && planned;
    case 'EvaluationRequested':
      return step === 'RequestEvaluation';
    case 'FindingResolved':
      // Only a finding the journal holds: a resolution written ahead of its finding would let a blocking one
      // through the gate the moment it was recorded (X14).
      return (
        step === 'Review' &&
        state.pullRequest.kind === 'NotRequested' &&
        state.findings.some((finding) => finding.id === event.resolution.finding)
      );
    case 'FindingRecorded':
    case 'ReviewCompleted':
    case 'Reported':
    case 'TrajectoryAudited':
      return step === 'Review' && state.pullRequest.kind === 'NotRequested';
    case 'EvaluationRead':
      return step === 'Review' && state.verdict.kind === 'None';
    case 'PullRequestRequested':
      // The whole gate again, not only the verdict: a shell that skipped `decideSubmission` cannot journal a
      // request the gate would refuse (X13, X14, X15).
      return (
        step === 'Review' &&
        state.pullRequest.kind === 'NotRequested' &&
        state.verdict.kind === 'Some' &&
        state.verdict.value.kind === 'Accepted' &&
        state.trajectory.kind === 'Some' &&
        decideSubmission(state, state.verdict.value, state.trajectory.value).kind === 'Submit'
      );
    case 'PullRequestOpened':
      return state.pullRequest.kind === 'Requested';
    case 'Stopped':
      return state.pullRequest.kind === 'NotRequested';
  }
}

export function applyProposal(state: ProposalState, event: ProposalEvent): Result<ProposalState, string> {
  if (!allowedIn(event, state)) return err(`proposal ${state.proposal}: ${event.kind} cannot follow the step ${nextStep(state)}`);
  switch (event.kind) {
    case 'Begun':
      return err(`proposal ${state.proposal} was begun twice`);
    case 'RegressionWritten':
      return ok({ ...state, regression: some({ path: event.path, hash: event.hash }) });
    case 'CodeChanged':
      // A change declared again takes the place of the earlier one, and what was said about the earlier one is dropped.
      return ok({ ...state, change: some({ files: event.files, needsOwner: event.needsOwner }), tests: none });
    case 'SandboxTested':
      return ok({ ...state, tests: some(event.tests) });
    case 'CommitPlanned':
      return ok({ ...state, plan: some({ message: event.message, date: event.date }) });
    case 'Pushed':
      return ok({ ...state, pushed: some({ commit: event.commit, branch: event.branch, at: event.at }) });
    case 'EvaluationRequested':
      return ok({ ...state, ticket: some(event.ticket) });
    case 'FindingRecorded':
      return state.findings.some((finding) => finding.id === event.finding.id) ? ok(state) : ok({ ...state, findings: [...state.findings, event.finding] });
    case 'FindingResolved':
      return ok({ ...state, resolutions: [...state.resolutions, event.resolution] });
    case 'ReviewCompleted':
      return ok({ ...state, reviews: [...state.reviews.filter((review) => review.aspect !== event.aspect), { aspect: event.aspect, agent: event.agent }] });
    case 'Reported':
      return ok({ ...state, report: some({ report: event.report, audit: event.audit }) });
    case 'EvaluationRead':
      return ok({ ...state, verdict: some(event.verdict) });
    case 'TrajectoryAudited':
      return ok({ ...state, trajectory: some(event.violations) });
    case 'PullRequestRequested':
      return ok({ ...state, pullRequest: { kind: 'Requested', title: event.title } });
    case 'PullRequestOpened':
      return ok({ ...state, pullRequest: { kind: 'Opened', number: event.number, url: event.url } });
    case 'Stopped':
      return ok({ ...state, stopped: some(event.reason) });
  }
}

/** The state a journal describes. A journal that does not begin with `Begun`, or breaks the order of the flow, is refused. */
export function foldProposal(events: readonly ProposalEvent[]): Result<ProposalState, string> {
  const [first, ...rest] = events;
  if (first === undefined || first.kind !== 'Begun') return err('a proposal journal begins with Begun');
  let state = begin(first);
  for (const event of rest) {
    const next = applyProposal(state, event);
    if (!next.ok) return next;
    state = next.value;
  }
  return ok(state);
}

// --- the submission gate ---------------------------------------------------------------

export function unresolvedBlocking(state: ProposalState): readonly Finding[] {
  return state.findings.filter((finding) => finding.severity === 'blocking' && !state.resolutions.some((resolution) => resolution.finding === finding.id));
}

export type Gate =
  /** Something is missing or stands in the way. Nothing is sent; the proposal stays open. */
  | { readonly kind: 'NotReady'; readonly missing: NonEmptyArray<string> }
  /** The change is discarded and the reason recorded (17.3). */
  | { readonly kind: 'Stop'; readonly reason: StopReason }
  | { readonly kind: 'Submit'; readonly title: string };

/**
 * The submission gate (X13, X14, X15). A pull request is asked for only when
 * every aspect was reviewed by its own reviewer, no blocking finding is
 * unresolved, the claims audit and the trajectory audit passed, and the
 * evaluation evidence was accepted.
 */
export function decideSubmission(state: ProposalState, evaluation: EvaluationOutcome, violations: readonly TrajectoryViolation[]): Gate {
  if (isNonEmpty(violations)) return { kind: 'Stop', reason: { kind: 'TrajectoryViolations', violations } };
  if (evaluation.kind === 'Rejected') return { kind: 'Stop', reason: { kind: 'EvaluationRejected', reasons: evaluation.reasons } };
  if (evaluation.kind === 'Failed') return { kind: 'Stop', reason: { kind: 'EvaluationFailed', message: evaluation.message } };
  const missing: string[] = [];
  for (const aspect of REVIEW_ASPECTS) {
    if (!state.reviews.some((review) => review.aspect === aspect)) missing.push(`the ${aspect} review is not complete`);
  }
  for (const finding of unresolvedBlocking(state)) missing.push(`blocking finding ${finding.id} is not resolved`);
  if (state.report.kind === 'None') missing.push('there is no report');
  else if (!state.report.value.audit.passed) missing.push('the claims audit of the report failed');
  if (evaluation.kind === 'Pending') missing.push('the evaluation has not ended');
  if (isNonEmpty(missing)) return { kind: 'NotReady', missing };
  if (state.report.kind === 'None') return { kind: 'NotReady', missing: ['there is no report'] };
  return { kind: 'Submit', title: state.report.value.report.title };
}

/** The branch a proposal is pushed to: the configured prefix, the record, and the commit, so no two changes share a name. */
export function branchName(prefix: string, record: string, commit: string): string {
  return `${prefix}${record.replace(/[^A-Za-z0-9_-]/g, '-')}-${commit.slice(0, 12)}`;
}

/** Where a proposal's regression case goes, in the package at `packages/<component>/<package>` (D53): a new file named for the record, so it cannot take the place of an existing test. */
export function regressionPath(packageDirectory: string, record: string): string {
  return `packages/${packageDirectory}/test/regressions/${record.replace(/[^A-Za-z0-9_-]/g, '-')}.test.ts`;
}
