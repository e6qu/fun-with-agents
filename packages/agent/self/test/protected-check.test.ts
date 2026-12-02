// What CI decides about a pull request and the protected paths (18.4, X8).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AGENT_WRITABLE, PROTECTED_PATHS, describeVerdict, ownerVerdict as verdictFor, verdictLabels, verdictPasses } from '../src/index.ts';
import type { OwnerVerdict, PullRequestFacts } from '../src/index.ts';

/** The account the agent opens its pull requests as, in these tests. */
const AGENT_ACCOUNT = 'the-agent-bot';

const ownerVerdict = (facts: PullRequestFacts): OwnerVerdict => verdictFor({ protectedPaths: PROTECTED_PATHS, writable: AGENT_WRITABLE }, facts);

function facts(changed: readonly string[], author: string): PullRequestFacts {
  return { changed, listedFiles: changed.length, expectedFiles: changed.length, author, owner: 'the-owner', agentAccount: AGENT_ACCOUNT };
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
    const verdict = ownerVerdict({ changed: ['package.json'], listedFiles: 1, expectedFiles: 1, author, owner, agentAccount: AGENT_ACCOUNT });
    assert.equal(verdictPasses(verdict), false, `${author}/${owner}`);
  }
});

test('18.4: a list of changed files known to be short needs the owner, whoever opened it and whatever it shows', () => {
  for (const author of ['the-agent', 'the-owner', AGENT_ACCOUNT]) {
    const verdict = ownerVerdict({ changed: ['README.md'], listedFiles: 3000, expectedFiles: 3001, author, owner: 'the-owner', agentAccount: AGENT_ACCOUNT });
    assert.deepEqual(verdict, { kind: 'Incomplete', listed: 3000, expected: 3001 });
    assert.equal(verdictPasses(verdict), false);
    assert.equal(verdictLabels(verdict), true);
    assert.match(describeVerdict(verdict), /listed 3000 changed file\(s\) of 3001/);
  }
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

test('18.4, X12: an empty agent account matches nobody, so it cannot make a person\u2019s pull request the agent\u2019s', () => {
  const verdict = verdictFor({ protectedPaths: PROTECTED_PATHS, writable: AGENT_WRITABLE }, { changed: ['Makefile'], listedFiles: 1, expectedFiles: 1, author: '', owner: 'the-owner', agentAccount: '' });
  assert.deepEqual(verdict, { kind: 'Clear' });
});
