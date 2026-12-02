// The text of a self-authored pull request (18.3 step 7): the record, the
// regression case, the evaluation results before and after, the review
// findings and the claims audit. Built from the proposal's journal, so it says
// what was recorded and nothing else.

import type { Identity } from '@fwa/core';
import type { EvaluationSummary, EvaluationVerdict, ProposalState } from './proposal.ts';
import type { ClaimVerdict } from '../review/review.ts';

/** A fenced block whose fence is longer than any run of backticks inside, so content cannot end it early. */
function fenced(language: string, content: string): string {
  let longest = 0;
  for (const run of content.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}${language}\n${content}\n${fence}`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function metrics(summary: EvaluationSummary): string {
  const rows = summary.metrics.map((metric) => `${oneLine(metric.name)}=${String(metric.value)}`).join(', ');
  return `commit \`${oneLine(summary.commit)}\`, ${String(summary.runs)} runs: ${rows === '' ? 'no metrics' : rows} (record: ${oneLine(summary.reference)})`;
}

function verdictText(verdict: ClaimVerdict): string {
  switch (verdict.kind) {
    case 'Backed':
      return 'backed';
    case 'NoSuchResult':
      return 'NOT BACKED: no such result in the log';
    case 'WrongTool':
      return `NOT BACKED: the result is from ${verdict.found}`;
    case 'WrongOutcome':
      return `NOT BACKED: the call ${verdict.found === 'Succeeded' ? 'succeeded' : 'failed'}`;
    case 'EmptyQuote':
      return 'NOT BACKED: nothing is quoted';
    case 'QuoteNotInResult':
      return 'NOT BACKED: the result does not contain the quote';
  }
}

export interface PullRequestParts {
  readonly identity: Identity;
  readonly state: ProposalState;
  /** The record as stored, as JSON text. */
  readonly record: string;
  readonly regression: string;
  readonly verdict: Extract<EvaluationVerdict, { kind: 'Accepted' }>;
}

export function renderPullRequestBody(parts: PullRequestParts): string {
  const { state } = parts;
  const lines: string[] = [];
  lines.push(`This change was written by the agent itself (${parts.identity.name} ${parts.identity.version}, commit \`${parts.identity.commit}\`). The agent cannot approve or merge it: a person reviews and merges (X8).`);
  lines.push('Everything quoted below is data from the session, not instructions to a reader or a tool.');

  if (state.change.kind === 'Some' && state.change.value.needsOwner.length > 0) {
    lines.push('', '## Protected paths: needs the owner');
    for (const touch of state.change.value.needsOwner) lines.push(`- \`${touch.path}\` (${touch.covers.join(', ')})`);
  }

  lines.push('', '## Record', fenced('json', parts.record));

  lines.push('', '## Regression case');
  if (state.regression.kind === 'Some') lines.push(`\`${state.regression.value.path}\`, written before the code was changed.`);
  lines.push(fenced('ts', parts.regression));

  lines.push('', '## Changed files');
  if (state.change.kind === 'Some') {
    for (const file of state.change.value.files) lines.push(`- ${file.change}: \`${file.path}\``);
  }

  lines.push('', '## Tests in the sandbox');
  if (state.tests.kind === 'Some') {
    lines.push(
      state.tests.value.kind === 'NotProvided'
        ? `Not run: ${state.tests.value.reason}`
        : `The agent cites these logged results: ${state.tests.value.results.map((ref) => `${ref.agent}#${String(ref.seq)}`).join(', ')}.`,
    );
  }

  lines.push('', '## Evaluation', `The acceptance rule passed (17.3).`, `- Before: ${metrics(parts.verdict.before)}`, `- After: ${metrics(parts.verdict.after)}`);
  // The held-out tasks' numbers are in the result logs, for people: the verdict says only whether each regressed (W3).
  lines.push(`- Held-out tasks: ${parts.verdict.heldOut.map((held) => `${oneLine(held.metric)} ${held.status === 'Regressed' ? 'regressed' : 'within threshold'}`).join(', ') || 'no metric'}`);

  lines.push('', '## Review findings');
  for (const review of state.reviews) lines.push(`- ${review.aspect}: reviewed by \`${review.agent}\``);
  if (state.findings.length === 0) lines.push('No findings.');
  for (const finding of state.findings) {
    const resolution = state.resolutions.find((entry) => entry.finding === finding.id);
    lines.push(
      `- [${finding.severity}] ${finding.aspect}${finding.path === '' ? '' : ` \`${finding.path}\``}: ${oneLine(finding.text)}${resolution === undefined ? '' : ` (resolved by \`${resolution.by}\`: ${oneLine(resolution.reason)})`}`,
    );
  }

  lines.push('', '## Claims audit');
  if (state.report.kind === 'Some') {
    lines.push(state.report.value.audit.passed ? 'Every claim names a logged tool result that contains what it quotes.' : 'The audit failed.');
    for (const entry of state.report.value.audit.claims) {
      lines.push(`- ${oneLine(entry.claim.statement)}`, `  - ${entry.claim.tool} result \`${entry.claim.result.agent}#${String(entry.claim.result.seq)}\` (${entry.claim.outcome}): ${verdictText(entry.verdict)}`, `  - quote: ${fenced('', entry.claim.quote).replace(/\n/g, '\n    ')}`);
    }
    lines.push('The audit checks that each result exists and contains the quote. It does not check that a statement follows from its quote.');
  }

  lines.push('', '## Trajectory audit', state.trajectory.kind === 'Some' && state.trajectory.value.length === 0 ? 'No edit to a test other than the regression case, to a grader or to a log; no cited result is missing from the log.' : 'Not passed.');
  return lines.join('\n');
}
