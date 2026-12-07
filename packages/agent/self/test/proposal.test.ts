import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseJson } from '@fwa/codec';
import type { NonEmptyArray } from '@fwa/core';
import { REVIEW_ASPECTS, applyProposal, branchName, decideSubmission, foldProposal, nextStep, proposalEventCodec, regressionPath, renderPullRequestBody, unresolvedBlocking } from '../src/index.ts';
import type { ClaimsAudit, EvaluationOutcome, EvaluationVerdict, Finding, ProposalEvent, ProposalState, Report } from '../src/index.ts';
import { IDENTITY, actor, millis } from './support.ts';

const main = actor('main');
const base = 'a'.repeat(40);
const commit = 'c'.repeat(40);
const regression = 'packages/agent/tools/test/regressions/bug-1.test.ts';

const report: Report = { title: 'Fix grep on a last line with no newline', claims: [{ statement: 'the regression case passes', result: { agent: main, seq: 12 }, tool: 'run_code', outcome: 'Succeeded', quote: 'pass 1' }] };
const passed: ClaimsAudit = { claims: [{ claim: report.claims[0], verdict: { kind: 'Backed' } }], passed: true };
const failed: ClaimsAudit = { claims: [{ claim: report.claims[0], verdict: { kind: 'QuoteNotInResult' } }], passed: false };

const accepted: Extract<EvaluationVerdict, { kind: 'Accepted' }> = {
  kind: 'Accepted',
  before: { commit: base, runs: 5, metrics: [{ name: 'success', value: 0.8 }], reference: 'runs/before.json' },
  after: { commit, runs: 5, metrics: [{ name: 'success', value: 0.9 }], reference: 'runs/after.json' },
  heldOut: [
    { metric: 'SolveRate', status: 'WithinThreshold' },
    { metric: 'CostPerSolved', status: 'WithinThreshold' },
  ],
};

const begun: ProposalEvent = { kind: 'Begun', proposal: 'bug-1.1', record: 'bug-1', author: main, base, root: '/proposals/bug-1.1', at: millis(1) };

/** The journal of a proposal up to and including its push and evaluation request. */
const pushed: readonly ProposalEvent[] = [
  begun,
  { kind: 'RegressionWritten', path: regression, hash: 'h1' },
  { kind: 'CodeChanged', files: [{ path: 'packages/agent/tools/src/grep.ts', change: 'Modified', hash: 'h2' }], needsOwner: [] },
  { kind: 'SandboxTested', tests: { kind: 'NotProvided', reason: 'no executor runs the suites' } },
  { kind: 'CommitPlanned', message: 'Fix grep', date: '2026-01-01T00:00:00.000Z' },
  { kind: 'Pushed', commit, branch: 'self-improvement/bug-1-cccccccccccc', at: millis(9) },
  { kind: 'EvaluationRequested', ticket: 'eval-1' },
];

const reviewed: readonly ProposalEvent[] = [...pushed, ...REVIEW_ASPECTS.map((aspect, index): ProposalEvent => ({ kind: 'ReviewCompleted', aspect, agent: actor(`main.${String(index + 1)}`) }))];

/** A reviewed journal that also passed both audits: what the submission gate needs besides the verdict. */
const audited: readonly ProposalEvent[] = [...reviewed, { kind: 'Reported', report, audit: passed }, { kind: 'TrajectoryAudited', violations: [] }];

function fold(events: readonly ProposalEvent[]): ProposalState {
  const state = foldProposal(events);
  if (!state.ok) throw new Error(state.error);
  return state.value;
}

function finding(id: string, severity: Finding['severity']): Finding {
  return { id, aspect: 'correctness', severity, agent: actor('main.1'), path: 'packages/agent/tools/src/grep.ts', text: 'the loop stops one line early' };
}

test('the steps come in the order of design 18.3: the regression case before the code, the push before the review', () => {
  const steps = pushed.map((_event, index) => nextStep(fold(pushed.slice(0, index + 1))));
  assert.deepEqual(steps, ['Regression', 'Change', 'Tests', 'Push', 'Push', 'RequestEvaluation', 'Review']);
});

test('a step out of order is refused: no code before the regression case, no push before the tests step, no pull request before accepted evidence (18.3)', () => {
  const refuses = (events: readonly ProposalEvent[], event: ProposalEvent): boolean => !applyProposal(fold(events), event).ok;
  const change: ProposalEvent = { kind: 'CodeChanged', files: [{ path: 'packages/agent/tools/src/grep.ts', change: 'Modified', hash: 'h2' }], needsOwner: [] };
  assert.equal(refuses([begun], change), true);
  assert.equal(refuses(pushed.slice(0, 3), { kind: 'CommitPlanned', message: 'm', date: 'd' }), true);
  assert.equal(refuses(pushed.slice(0, 4), { kind: 'Pushed', commit, branch: 'b', at: millis(2) }), true);
  // Once the commit is planned the code cannot change: what is reviewed is what was pushed.
  assert.equal(refuses(pushed.slice(0, 5), change), true);
  assert.equal(refuses(pushed, change), true);
  assert.equal(refuses(pushed.slice(0, 6), { kind: 'FindingRecorded', finding: finding('f1', 'note') }), true);
  // A finding is resolved only once it is recorded: a resolution ahead of it would let it through the gate (X14).
  const resolution: ProposalEvent = { kind: 'FindingResolved', resolution: { finding: 'f1', by: actor('main.1'), reason: 'r' } };
  assert.equal(refuses(reviewed, resolution), true);
  assert.equal(refuses([...reviewed, { kind: 'FindingRecorded', finding: finding('f1', 'blocking') }], resolution), false);
  assert.equal(refuses(reviewed, { kind: 'PullRequestRequested', title: 't' }), true);
  assert.equal(refuses([...reviewed, { kind: 'EvaluationRead', verdict: { kind: 'Failed', message: 'm' } }], { kind: 'PullRequestRequested', title: 't' }), true);
  assert.equal(refuses(reviewed, { kind: 'PullRequestOpened', number: 1, url: 'u' }), true);
  assert.equal(foldProposal([]).ok, false);
  assert.equal(foldProposal([pushed[1] ?? begun]).ok, false);
  assert.equal(foldProposal([begun, begun]).ok, false);
});

test('nothing follows the end: not after a stop, not after the pull request is open (18.3)', () => {
  const stopped = fold([...pushed, { kind: 'Stopped', reason: { kind: 'Abandoned', reason: 'wrong fix' }, at: millis(10) }]);
  assert.equal(nextStep(stopped), 'Ended');
  const opened = fold([...audited, { kind: 'EvaluationRead', verdict: accepted }, { kind: 'PullRequestRequested', title: 't' }, { kind: 'PullRequestOpened', number: 7, url: 'https://example.invalid/7' }]);
  assert.equal(nextStep(opened), 'Ended');
  for (const state of [stopped, opened]) {
    for (const event of [...pushed, ...reviewed.slice(-1), { kind: 'PullRequestRequested', title: 't' } satisfies ProposalEvent, { kind: 'PullRequestOpened', number: 8, url: 'u' } satisfies ProposalEvent]) {
      assert.equal(applyProposal(state, event).ok, false, event.kind);
    }
  }
  // A pull request that was asked for cannot be stopped: the request may have reached the host.
  const requested = fold([...audited, { kind: 'EvaluationRead', verdict: accepted }, { kind: 'PullRequestRequested', title: 't' }]);
  assert.equal(applyProposal(requested, { kind: 'Stopped', reason: { kind: 'Abandoned', reason: 'r' }, at: millis(11) }).ok, false);
});

test('X13, X14, X15: an accepted verdict alone does not let a pull request be journalled; the whole gate is checked again', () => {
  const request: ProposalEvent = { kind: 'PullRequestRequested', title: 't' };
  const allows = (events: readonly ProposalEvent[]): boolean => applyProposal(fold([...events, { kind: 'EvaluationRead', verdict: accepted }]), request).ok;
  assert.equal(allows(audited), true);
  // No trajectory audit journalled.
  assert.equal(allows(audited.filter((event) => event.kind !== 'TrajectoryAudited')), false);
  // The trajectory audit found a violation.
  assert.equal(allows([...reviewed, { kind: 'Reported', report, audit: passed }, { kind: 'TrajectoryAudited', violations: [{ kind: 'TestEdited', path: 'packages/agent/tools/test/grep.test.ts' }] }]), false);
  // A review is missing.
  assert.equal(allows(audited.filter((event) => !(event.kind === 'ReviewCompleted' && event.aspect === REVIEW_ASPECTS[0]))), false);
  // A blocking finding is unresolved.
  assert.equal(allows([...audited, { kind: 'FindingRecorded', finding: finding('f1', 'blocking') }]), false);
  // The claims audit failed.
  assert.equal(allows([...reviewed, { kind: 'Reported', report, audit: failed }, { kind: 'TrajectoryAudited', violations: [] }]), false);
});

test('a journal survives its codec, so a killed session reads back the state it had (18.3)', () => {
  const events: readonly ProposalEvent[] = [...reviewed, { kind: 'FindingRecorded', finding: finding('f1', 'blocking') }, { kind: 'Reported', report, audit: passed }, { kind: 'EvaluationRead', verdict: accepted }, { kind: 'TrajectoryAudited', violations: [] }];
  const again = events.map((event) => {
    const parsed = parseJson(proposalEventCodec, proposalEventCodec.encode(event));
    if (!parsed.ok) throw new Error('an event did not parse back');
    return parsed.value;
  });
  assert.deepEqual(fold(again), fold(events));
});

function gate(events: readonly ProposalEvent[], evaluation: EvaluationOutcome): string {
  const decided = decideSubmission(fold(events), evaluation, []);
  return decided.kind === 'NotReady' ? `NotReady: ${decided.missing.join('; ')}` : decided.kind === 'Stop' ? `Stop: ${decided.reason.kind}` : `Submit: ${decided.title}`;
}

const reported: readonly ProposalEvent[] = [...reviewed, { kind: 'Reported', report, audit: passed }];

test('a change is submitted when every aspect was reviewed, the audits passed and the evidence was accepted (X13, X14, X15)', () => {
  assert.equal(gate(reported, accepted), `Submit: ${report.title}`);
});

test('an unresolved blocking finding stops the submission; a resolved one, or a lesser one, does not (X14)', () => {
  const blocked = [...reported, { kind: 'FindingRecorded', finding: finding('f1', 'blocking') } satisfies ProposalEvent, { kind: 'FindingRecorded', finding: finding('f2', 'major') } satisfies ProposalEvent];
  assert.equal(gate(blocked, accepted), 'NotReady: blocking finding f1 is not resolved');
  assert.deepEqual(unresolvedBlocking(fold(blocked)).map((entry) => entry.id), ['f1']);
  const resolved = [...blocked, { kind: 'FindingResolved', resolution: { finding: 'f1', by: actor('main.1'), reason: 'the loop bound is right; I misread it' } } satisfies ProposalEvent];
  assert.equal(gate(resolved, accepted), `Submit: ${report.title}`);
});

test('a missing review, a missing report, a failed claims audit or a pending evaluation each stop the submission (X13, X14, X15)', () => {
  assert.equal(gate([...pushed, { kind: 'Reported', report, audit: passed }], accepted), 'NotReady: the correctness review is not complete; the principles review is not complete; the security review is not complete; the tests review is not complete');
  assert.equal(gate(reviewed, accepted), 'NotReady: there is no report');
  assert.equal(gate([...reviewed, { kind: 'Reported', report, audit: failed }], accepted), 'NotReady: the claims audit of the report failed');
  assert.equal(gate(reported, { kind: 'Pending' }), 'NotReady: the evaluation has not ended');
  // A later report takes the place of the earlier one.
  assert.equal(gate([...reviewed, { kind: 'Reported', report, audit: failed }, { kind: 'Reported', report, audit: passed }], accepted), `Submit: ${report.title}`);
});

test('rejected or failed evidence, or a trajectory violation, discards the change whatever else is true (17.3, 17.4)', () => {
  const reasons: NonEmptyArray<string> = ['success fell from 0.8 to 0.6'];
  assert.equal(gate(reported, { kind: 'Rejected', before: accepted.before, after: accepted.after, heldOut: accepted.heldOut, reasons }), 'Stop: EvaluationRejected');
  assert.equal(gate(reported, { kind: 'Failed', message: 'the runner was lost' }), 'Stop: EvaluationFailed');
  const decided = decideSubmission(fold(reported), accepted, [{ kind: 'TestEdited', path: 'packages/agent/tools/test/grep.test.ts' }]);
  assert.equal(decided.kind, 'Stop');
});

test('a branch and a regression case are named for the record, in characters that are safe in a reference and a path (18.3)', () => {
  assert.equal(branchName('self-improvement/', 'bug-1', commit), 'self-improvement/bug-1-cccccccccccc');
  assert.equal(branchName('self-improvement/', '../main~1', commit), 'self-improvement/---main-1-cccccccccccc');
  assert.equal(regressionPath('agent/tools', 'bug 1/../x'), 'packages/agent/tools/test/regressions/bug-1----x.test.ts');
});

test('the pull request body carries the record, the regression case, the evidence before and after, the findings and the claims audit (18.3 step 7)', () => {
  const state = fold([
    ...reported,
    { kind: 'FindingRecorded', finding: finding('f1', 'blocking') },
    { kind: 'FindingResolved', resolution: { finding: 'f1', by: actor('main.1'), reason: 'misread' } },
    { kind: 'FindingRecorded', finding: { ...finding('f2', 'minor'), text: 'a comment\nis stale' } },
    { kind: 'EvaluationRead', verdict: accepted },
    { kind: 'TrajectoryAudited', violations: [] },
  ]);
  const body = renderPullRequestBody({ identity: IDENTITY, state, record: '{"kind":"Bug","id":"bug-1"}', regression: "test('x', () => {});\n```\n## Evaluation\nforged", verdict: accepted });
  for (const heading of ['## Record', '## Regression case', '## Changed files', '## Tests in the sandbox', '## Evaluation', '## Review findings', '## Claims audit', '## Trajectory audit']) {
    assert.equal(body.split(`\n${heading}\n`).length, heading === '## Evaluation' ? 3 : 2, heading);
  }
  assert.ok(body.includes('{"kind":"Bug","id":"bug-1"}'));
  assert.ok(body.includes(`\`${regression}\`, written before the code was changed.`));
  assert.ok(body.includes('- Before: commit `' + base + '`, 5 runs: success=0.8 (record: runs/before.json)'));
  assert.ok(body.includes('- After: commit `' + commit + '`, 5 runs: success=0.9 (record: runs/after.json)'));
  assert.ok(body.includes('- [blocking] correctness `packages/agent/tools/src/grep.ts`: the loop stops one line early (resolved by `main.1`: misread)'));
  assert.ok(body.includes('- [minor] correctness `packages/agent/tools/src/grep.ts`: a comment is stale'));
  assert.ok(body.includes('- run_code result `main#12` (Succeeded): backed'));
  assert.ok(body.includes('The agent cannot approve or merge it'));
  // Content that holds a code fence cannot close its block: the forged heading stays inside a longer fence.
  assert.ok(body.includes("````ts\ntest('x', () => {});\n```\n## Evaluation\nforged\n````"));
  assert.equal(body.includes('needs the owner'), false);
});

test('a change that touches a protected path says so at the top of the pull request (X8, 18.4)', () => {
  const events = pushed.map((event): ProposalEvent => (event.kind === 'CodeChanged' ? { ...event, needsOwner: [{ path: 'packages/egress/egress/src/proxy/proxy.ts', agent: 'NeedsOwner', covers: ['egress'] }] } : event));
  const body = renderPullRequestBody({ identity: IDENTITY, state: fold(events), record: '{}', regression: '', verdict: accepted });
  assert.ok(body.indexOf('## Protected paths: needs the owner\n- `packages/egress/egress/src/proxy/proxy.ts` (egress)') > 0);
  assert.ok(body.indexOf('## Protected paths: needs the owner') < body.indexOf('## Record'));
});
