// What CI decides about a pull request and the protected paths (18.4, X8).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AGENT_WRITABLE, PROTECTED_PATHS, agentAccountProblem, describeVerdict, ownerVerdict as verdictFor, verdictLabels, verdictPasses } from '../src/index.ts';
import type { OwnerVerdict, PathChange, PullRequestFacts } from '../src/index.ts';

/** The account the agent opens its pull requests as, in these tests. */
const AGENT_ACCOUNT = 'the-agent-bot';

const ownerVerdict = (facts: PullRequestFacts): OwnerVerdict => verdictFor({ protectedPaths: PROTECTED_PATHS, writable: AGENT_WRITABLE }, facts);

/** A path given as text is a file the pull request changes in place. */
function facts(paths: readonly (string | PathChange)[], author: string): PullRequestFacts {
  const changed = paths.map((path): PathChange => (typeof path === 'string' ? { path, change: 'Modified' } : path));
  return { changed, listedFiles: changed.length, expectedFiles: changed.length, author, owner: 'the-owner', agentAccount: { kind: 'Account', login: AGENT_ACCOUNT } };
}

test('18.4: a pull request touching no protected path is clear: it passes and is not labelled', () => {
  const verdict = ownerVerdict(facts(['packages/agent/tools/src/workspace/file-tools.ts', 'README.md'], 'someone'));
  assert.deepEqual(verdict, { kind: 'Clear' });
  assert.equal(verdictPasses(verdict), true);
  assert.equal(verdictLabels(verdict), false);
  assert.equal(describeVerdict(verdict), 'No protected path is touched.');
});

test('18.4, X8: a pull request touching a protected path that the owner did not open is labelled and fails', () => {
  const verdict = ownerVerdict(facts(['packages/agent/tools/src/a.ts', 'packages/egress/egress/src/proxy/proxy.ts', 'packages/evals/evals/src/grade.ts'], 'the-agent'));
  assert.deepEqual(verdict, {
    kind: 'NeedsOwner',
    byOwner: false,
    touched: [
      { path: 'packages/egress/egress/src/proxy/proxy.ts', agent: 'NeedsOwner', covers: ['egress'] },
      { path: 'packages/evals/evals/src/grade.ts', agent: 'Refused', covers: ['evaluation harness and graders'] },
    ],
  });
  assert.equal(verdictPasses(verdict), false);
  assert.equal(verdictLabels(verdict), true);
  assert.equal(
    describeVerdict(verdict),
    'This pull request touches 2 protected path(s) and needs the owner (18.4). This check fails until the owner decides.\n- packages/egress/egress/src/proxy/proxy.ts (egress)\n- packages/evals/evals/src/grade.ts (evaluation harness and graders)',
  );
});

test('18.4: the list of protected paths, this check and its workflow are themselves protected', () => {
  for (const path of ['packages/agent/self/src/protected-paths/protected-paths.ts', 'packages/agent/self/src/protected-paths/protected-check.ts', 'scripts/check-protected-paths.ts', '.github/workflows/protected-paths.yml']) {
    const verdict = ownerVerdict(facts([path], 'the-agent'));
    assert.equal(verdict.kind, 'NeedsOwner', path);
    assert.equal(verdictPasses(verdict), false, path);
  }
});

test('18.4: the owner’s own pull request passes and is still labelled; the same account in another case is the same account', () => {
  for (const author of ['the-owner', 'The-Owner']) {
    const verdict = ownerVerdict(facts(['package.json'], author));
    assert.ok(verdict.kind === 'NeedsOwner' && verdict.byOwner, author);
    assert.equal(verdictPasses(verdict), true);
    assert.equal(verdictLabels(verdict), true);
    assert.match(describeVerdict(verdict), /^This pull request touches 1 protected path\(s\)\. The owner opened it\.\n- package\.json \(dependencies\)$/);
  }
  // No name is nobody: an unknown author or an unknown owner is not the owner.
  for (const [author, owner] of [['', ''], ['', 'the-owner'], ['someone', '']] as const) {
    const verdict = ownerVerdict({ changed: [{ path: 'package.json', change: 'Modified' }], listedFiles: 1, expectedFiles: 1, author, owner, agentAccount: { kind: 'Account', login: AGENT_ACCOUNT } });
    assert.equal(verdictPasses(verdict), false, `${author}/${owner}`);
  }
});

test('18.4: a list of changed files known to be short needs the owner, whoever opened it and whatever it shows', () => {
  for (const author of ['the-agent', 'the-owner', AGENT_ACCOUNT]) {
    const verdict = ownerVerdict({ changed: [{ path: 'README.md', change: 'Modified' }], listedFiles: 3000, expectedFiles: 3001, author, owner: 'the-owner', agentAccount: { kind: 'Account', login: AGENT_ACCOUNT } });
    assert.deepEqual(verdict, { kind: 'Incomplete', listed: 3000, expected: 3001 });
    assert.equal(verdictPasses(verdict), false);
    assert.equal(verdictLabels(verdict), true);
    assert.match(describeVerdict(verdict), /listed 3000 changed file\(s\) of 3001/);
  }
});

test('18.4: a list of changed files longer than the pull request had when the check started needs the owner, and says it changed meanwhile', () => {
  const verdict = ownerVerdict({ changed: [{ path: 'README.md', change: 'Modified' }], listedFiles: 903, expectedFiles: 879, author: 'the-owner', owner: 'the-owner', agentAccount: { kind: 'Account', login: AGENT_ACCOUNT } });
  assert.deepEqual(verdict, { kind: 'Incomplete', listed: 903, expected: 879 });
  assert.equal(verdictPasses(verdict), false);
  assert.match(describeVerdict(verdict), /listed 903 changed file\(s\), more than the 879 the pull request had when this check started: it changed while it was checked/);
});

test('18.4: a path that climbs out of the repository is treated as protected', () => {
  const verdict = ownerVerdict(facts(['../outside.ts'], 'the-agent'));
  assert.equal(verdict.kind, 'NeedsOwner');
  assert.equal(verdictPasses(verdict), false);
});

test('18.4, X12: the agent\u2019s own pull request that changes only agent-writable paths is clear', () => {
  for (const author of [AGENT_ACCOUNT, 'The-Agent-Bot']) {
    const verdict = ownerVerdict(facts(['packages/agent/tools/src/workspace/file-tools.ts', 'packages/ui/design/src/index.ts', 'docs/STATUS.md'], author));
    assert.deepEqual(verdict, { kind: 'Clear' }, author);
    assert.equal(verdictPasses(verdict), true);
    assert.equal(verdictLabels(verdict), false);
  }
});

test('18.4, X12: the agent\u2019s own pull request that changes a path it may not write fails and is labelled, listed or not', () => {
  const verdict = ownerVerdict(facts(['docs/STATUS.md', 'packages/agent/tools/src/registry/registry.ts', 'docs/DESIGN.md', 'Makefile'], AGENT_ACCOUNT));
  assert.equal(verdict.kind, 'AgentOutsideWritable');
  assert.equal(verdictPasses(verdict), false);
  assert.equal(verdictLabels(verdict), true);
  const text = describeVerdict(verdict);
  assert.match(text, /^The agent's account opened this pull request, and it changes 3 path\(s\) the agent may not write \(18\.4, X12\)\./);
  assert.match(text, /\n- docs\/DESIGN\.md \(self-improvement rules\)/);
  assert.match(text, /\n- Makefile \(on no entry of the agent-writable list\)/);
  assert.doesNotMatch(text, /STATUS/);
  // The same paths from a person are only labelled for the owner: Makefile is unlisted, not protected.
  const person = ownerVerdict(facts(['docs/STATUS.md', 'Makefile'], 'someone'));
  assert.deepEqual(person, { kind: 'Clear' });
});

test('18.4, X12: with no agent account, every pull request is a person\u2019s: only protected paths need the owner', () => {
  const none = { kind: 'None' } as const;
  const unlisted = verdictFor({ protectedPaths: PROTECTED_PATHS, writable: AGENT_WRITABLE }, { changed: [{ path: 'Makefile', change: 'Added' }], listedFiles: 1, expectedFiles: 1, author: AGENT_ACCOUNT, owner: 'the-owner', agentAccount: none });
  assert.deepEqual(unlisted, { kind: 'Clear' });
  const touching = verdictFor({ protectedPaths: PROTECTED_PATHS, writable: AGENT_WRITABLE }, { changed: [{ path: 'package.json', change: 'Modified' }], listedFiles: 1, expectedFiles: 1, author: AGENT_ACCOUNT, owner: 'the-owner', agentAccount: none });
  assert.equal(touching.kind, 'NeedsOwner');
  assert.equal(verdictPasses(touching), false);
});

test('18.4: the agent account is a named account other than the owner\u2019s, or none', () => {
  assert.equal(agentAccountProblem({ kind: 'None' }, 'the-owner'), undefined);
  assert.equal(agentAccountProblem({ kind: 'Account', login: AGENT_ACCOUNT }, 'the-owner'), undefined);
  assert.match(agentAccountProblem({ kind: 'Account', login: '' }, 'the-owner') ?? '', /is empty/);
  assert.match(agentAccountProblem({ kind: 'Account', login: 'The-Owner' }, 'the-owner') ?? '', /is the owner's/);
});


test('18.4, X12: the agent\u2019s own pull request may add a test, and fails when it changes, renames or removes one that is there', () => {
  const added = ownerVerdict(facts([{ path: 'packages/agent/core/test/new-case.test.ts', change: 'Added' }, 'docs/STATUS.md'], AGENT_ACCOUNT));
  assert.deepEqual(added, { kind: 'Clear' });
  for (const change of [
    [{ path: 'packages/agent/core/test/turns.test.ts', change: 'Modified' }],
    [{ path: 'packages/agent/core/test/turns.test.ts', change: 'Removed' }],
    [
      { path: 'packages/agent/core/test/renamed.test.ts', change: 'Added' },
      { path: 'packages/agent/core/test/turns.test.ts', change: 'Removed' },
    ],
  ] satisfies PathChange[][]) {
    const verdict = ownerVerdict(facts(change, AGENT_ACCOUNT));
    assert.equal(verdict.kind, 'AgentOutsideWritable', JSON.stringify(change));
    assert.equal(verdictPasses(verdict), false);
    const text = describeVerdict(verdict);
    assert.match(text, /\n- packages\/agent\/core\/test\/turns\.test\.ts \(a file that is there already, where the agent may only add files\)/);
    assert.doesNotMatch(text, /renamed/);
  }
  // From a person, a changed test is no protected path.
  assert.deepEqual(ownerVerdict(facts(['packages/agent/core/test/turns.test.ts'], 'someone')), { kind: 'Clear' });
});
