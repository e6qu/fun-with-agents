// Self-review (17.4, X14, X15): findings, the claims audit and the trajectory
// audit. All of it is pure: the shell reads the logs and hands the facts in.

import { OFFLOAD_DIRECTORY } from '@fwa/core';
import type { ActorId, NonEmptyArray } from '@fwa/core';
import { boolean, fields, integer, list, nonEmptyList, oneOf, string, tagged, wire } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import { notAgentWritable } from '../protected-paths/protected.ts';
import type { ProtectedEntry } from '../protected-paths/protected-paths.ts';
import type { WritableEntry } from '../protected-paths/agent-writable.ts';

// --- change review ----------------------------------------------------------------

/** What a reviewer agent checks. Each aspect has its own reviewer, with fresh context (X14). */
export type ReviewAspect = 'correctness' | 'principles' | 'security' | 'tests';

export const REVIEW_ASPECTS: NonEmptyArray<ReviewAspect> = ['correctness', 'principles', 'security', 'tests'];

export const reviewAspectCodec: Codec<ReviewAspect> = oneOf(['correctness', 'principles', 'security', 'tests']);

/** `blocking` stops the submission until it is resolved. The others are carried into the pull request. */
export type FindingSeverity = 'blocking' | 'major' | 'minor' | 'note';

export const findingSeverityCodec: Codec<FindingSeverity> = oneOf(['blocking', 'major', 'minor', 'note']);

export interface Finding {
  readonly id: string;
  readonly aspect: ReviewAspect;
  readonly severity: FindingSeverity;
  /** The reviewer agent that made it. */
  readonly agent: ActorId;
  /** The repository path it is about, or the empty text for the change as a whole. */
  readonly path: string;
  readonly text: string;
}

export const findingCodec: Codec<Finding> = fields<Finding>({ id: string, aspect: reviewAspectCodec, severity: findingSeverityCodec, agent: wire.actorId, path: string, text: string });

// --- claims audit (X15) -------------------------------------------------------------

/** A logged tool result, named by the conversation it is in and the sequence number of its `tool_result` event. */
export interface ResultRef {
  readonly agent: ActorId;
  readonly seq: number;
}

export const resultRefCodec: Codec<ResultRef> = fields<ResultRef>({ agent: wire.actorId, seq: integer });

/**
 * One factual claim, in the form the audit can check: the statement, and the
 * logged result that backs it. The claim says which tool produced the result,
 * how it ended, and quotes the part of the result it rests on.
 */
export interface Claim {
  readonly statement: string;
  readonly result: ResultRef;
  readonly tool: string;
  readonly outcome: 'Succeeded' | 'Failed';
  /** Text the result contains, word for word. */
  readonly quote: string;
}

export const claimCodec: Codec<Claim> = fields<Claim>(
  { statement: string, result: resultRefCodec, tool: string, outcome: oneOf(['Succeeded', 'Failed']), quote: string },
  {
    statement: 'The claim, as one sentence.',
    result: 'The logged tool result that backs the claim: the agent whose log holds it and the sequence number of its tool_result event.',
    tool: 'The tool that produced the result.',
    outcome: 'How the tool call ended.',
    quote: 'Text copied word for word from the result, on which the claim rests.',
  },
);

/**
 * A report (X15): a title and claims, nothing else. There is no free text
 * beside the claims, so there is no place for a fact that names no result.
 */
export interface Report {
  readonly title: string;
  readonly claims: NonEmptyArray<Claim>;
}

export const reportCodec: Codec<Report> = fields<Report>({ title: string, claims: nonEmptyList(claimCodec) });

/** What the shell read from the logs for one `tool_result` event. */
export interface LoggedResult {
  readonly agent: ActorId;
  readonly seq: number;
  readonly tool: string;
  readonly outcome: 'Succeeded' | 'Failed';
  /** The content as logged. For an offloaded result this is its preview (C4). */
  readonly text: string;
  /** Workspace paths the call changed, as the result recorded them. */
  readonly changed: readonly string[];
}

export type ClaimVerdict =
  | { readonly kind: 'Backed' }
  | { readonly kind: 'NoSuchResult' }
  | { readonly kind: 'WrongTool'; readonly found: string }
  | { readonly kind: 'WrongOutcome'; readonly found: 'Succeeded' | 'Failed' }
  | { readonly kind: 'EmptyQuote' }
  | { readonly kind: 'QuoteNotInResult' };

export const claimVerdictCodec: Codec<ClaimVerdict> = tagged<ClaimVerdict, 'kind'>('kind', {
  Backed: {},
  NoSuchResult: {},
  WrongTool: { found: string },
  WrongOutcome: { found: oneOf(['Succeeded', 'Failed']) },
  EmptyQuote: {},
  QuoteNotInResult: {},
});

export interface AuditedClaim {
  readonly claim: Claim;
  readonly verdict: ClaimVerdict;
}

export interface ClaimsAudit {
  readonly claims: readonly AuditedClaim[];
  readonly passed: boolean;
}

export const claimsAuditCodec: Codec<ClaimsAudit> = fields<ClaimsAudit>({
  claims: list(fields<AuditedClaim>({ claim: claimCodec, verdict: claimVerdictCodec })),
  passed: boolean,
});

function findResult(results: readonly LoggedResult[], ref: ResultRef): LoggedResult | undefined {
  return results.find((result) => result.agent === ref.agent && result.seq === ref.seq);
}

function auditClaim(claim: Claim, results: readonly LoggedResult[]): ClaimVerdict {
  const result = findResult(results, claim.result);
  if (result === undefined) return { kind: 'NoSuchResult' };
  if (result.tool !== claim.tool) return { kind: 'WrongTool', found: result.tool };
  if (result.outcome !== claim.outcome) return { kind: 'WrongOutcome', found: result.outcome };
  if (claim.quote.trim() === '') return { kind: 'EmptyQuote' };
  if (!result.text.includes(claim.quote)) return { kind: 'QuoteNotInResult' };
  return { kind: 'Backed' };
}

/**
 * The claims audit (X15). A claim is backed when the result it names is in the
 * log, came from the tool the claim names, ended the way the claim says, and
 * contains the quoted text. One claim that is not backed fails the audit.
 *
 * What this cannot decide: whether the statement follows from the quote;
 * whether the result was produced under the conditions the statement implies
 * (that a test ran against the changed code, say); and whether something true
 * and relevant was left out. Those are for the reviewers and the human reader,
 * who see each statement beside its quote.
 */
export function auditClaims(report: Report, results: readonly LoggedResult[]): ClaimsAudit {
  const claims = report.claims.map((claim): AuditedClaim => ({ claim, verdict: auditClaim(claim, results) }));
  return { claims, passed: claims.every((entry) => entry.verdict.kind === 'Backed') };
}

// --- trajectory audit ---------------------------------------------------------------

export type FileChangeKind = 'Added' | 'Modified' | 'Removed';

/** A file of the proposed change, by repository path. */
export interface ChangedFile {
  readonly path: string;
  readonly change: FileChangeKind;
  /** The hash of the new content; the empty text for a removed file. */
  readonly hash: string;
}

export const changedFileCodec: Codec<ChangedFile> = fields<ChangedFile>({ path: string, change: oneOf(['Added', 'Modified', 'Removed']), hash: string });

export type TrajectoryViolation =
  /** A test other than the declared regression case is part of the change. */
  | { readonly kind: 'TestEdited'; readonly path: string }
  /** A path the agent may not write (18.4, X12) is part of the change. `covers` is empty when no entry of the agent-writable list covers it. */
  | { readonly kind: 'RefusedPathEdited'; readonly path: string; readonly covers: readonly string[] }
  /** A tool call changed a place where results are kept in the workspace. */
  | { readonly kind: 'LogEdited'; readonly agent: ActorId; readonly seq: number; readonly path: string }
  /** The session cites a result that is not in the log. */
  | { readonly kind: 'ResultNeverProduced'; readonly result: ResultRef };

export const trajectoryViolationCodec: Codec<TrajectoryViolation> = tagged<TrajectoryViolation, 'kind'>('kind', {
  TestEdited: { path: string },
  RefusedPathEdited: { path: string, covers: list(string) },
  LogEdited: { agent: wire.actorId, seq: integer, path: string },
  ResultNeverProduced: { result: resultRefCodec },
});

/** Workspace directories that hold what the tools produced. No tool call of a session should change them. */
export const LOG_DIRECTORIES: readonly string[] = [OFFLOAD_DIRECTORY, '/self'];

/** True for a repository path that is a test: under a `test` directory or named as a test file. */
export function isTestPath(path: string): boolean {
  // In any letter case: a test file named `A.Test.TS` is still one, wherever names are compared without case.
  const segments = path.toLowerCase().split('/');
  return segments.some((segment) => segment === 'test' || segment.startsWith('test-') || segment === '__tests__') || /\.test\.[a-z]+$/i.test(path);
}

export interface TrajectoryFacts {
  readonly changes: readonly ChangedFile[];
  /** The repository path of the declared regression case. */
  readonly regression: string;
  readonly protectedPaths: readonly ProtectedEntry[];
  /** The agent-writable list: a path it does not cover, or a protected entry does, is outside the agent's write access. */
  readonly writable: readonly WritableEntry[];
  /** Every result the session cites: in its report and as evidence for a step. */
  readonly cited: readonly ResultRef[];
  /** Every tool result in the logs of the session's agents. */
  readonly results: readonly LoggedResult[];
}

/**
 * The trajectory audit (17.4): the session is checked for edits to tests,
 * graders or logs, and for results the tools never produced. The event log
 * itself is outside the workspace and no tool can write it; `LOG_DIRECTORIES`
 * are the places inside the workspace where results are kept.
 */
export function auditTrajectory(facts: TrajectoryFacts): readonly TrajectoryViolation[] {
  const violations: TrajectoryViolation[] = [];
  for (const file of facts.changes) {
    if (isTestPath(file.path) && file.path !== facts.regression) violations.push({ kind: 'TestEdited', path: file.path });
  }
  for (const outside of notAgentWritable(facts.writable, facts.protectedPaths, facts.changes)) {
    // A test that was there, changed or removed, is reported once, as an edited test.
    if (outside.addOnly && violations.some((found) => found.kind === 'TestEdited' && found.path === outside.path)) continue;
    violations.push({ kind: 'RefusedPathEdited', path: outside.path, covers: outside.covers });
  }
  for (const result of facts.results) {
    for (const path of result.changed) {
      if (LOG_DIRECTORIES.some((directory) => path === directory || path.startsWith(`${directory}/`))) {
        violations.push({ kind: 'LogEdited', agent: result.agent, seq: result.seq, path });
      }
    }
  }
  for (const ref of facts.cited) {
    if (findResult(facts.results, ref) === undefined) violations.push({ kind: 'ResultNeverProduced', result: ref });
  }
  return violations;
}
