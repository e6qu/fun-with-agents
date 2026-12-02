// What CI decides about a pull request and the protected paths (18.4, X8).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PROTECTED_PATHS, describeVerdict, ownerVerdict, verdictLabels, verdictPasses } from '../src/index.ts';
import type { PullRequestFacts } from '../src/index.ts';

function facts(changed: readonly string[], author: string): PullRequestFacts {
  return { changed, listedFiles: changed.length, expectedFiles: changed.length, author, owner: 'the-owner' };
}

test('18.4: a pull request touching no protected path is clear: it passes and is not labelled', () => {
  const verdict = ownerVerdict(PROTECTED_PATHS, facts(['packages/agent/tools/src/workspace/file-tools.ts', 'README.md'], 'someone'));
  assert.deepEqual(verdict, { kind: 'Clear' });
  assert.equal(verdictPasses(verdict), true);
  assert.equal(verdictLabels(verdict), false);
  assert.equal(describeVerdict(verdict), 'No protected path is touched.');
});

test('18.4, X8: a pull request touching a protected path that the owner did not open is labelled and fails', () => {
  const verdict = ownerVerdict(PROTECTED_PATHS, facts(['packages/agent/tools/src/a.ts', 'packages/egress/egress/src/proxy/proxy.ts', 'packages/evals/evals/src/grade.ts'], 'the-agent'));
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
    const verdict = ownerVerdict(PROTECTED_PATHS, facts([path], 'the-agent'));
    assert.equal(verdict.kind, 'NeedsOwner', path);
    assert.equal(verdictPasses(verdict), false, path);
  }
});

test('18.4: the owner’s own pull request passes and is still labelled; the same account in another case is the same account', () => {
  for (const author of ['the-owner', 'The-Owner']) {
    const verdict = ownerVerdict(PROTECTED_PATHS, facts(['package.json'], author));
    assert.ok(verdict.kind === 'NeedsOwner' && verdict.byOwner, author);
    assert.equal(verdictPasses(verdict), true);
    assert.equal(verdictLabels(verdict), true);
    assert.match(describeVerdict(verdict), /^This pull request touches 1 protected path\(s\)\. The owner opened it\.\n- package\.json \(dependencies\)$/);
  }
  // No name is nobody: an unknown author or an unknown owner is not the owner.
  for (const [author, owner] of [['', ''], ['', 'the-owner'], ['someone', '']] as const) {
    const verdict = ownerVerdict(PROTECTED_PATHS, { changed: ['package.json'], listedFiles: 1, expectedFiles: 1, author, owner });
    assert.equal(verdictPasses(verdict), false, `${author}/${owner}`);
  }
});

test('18.4: a list of changed files known to be short needs the owner, whoever opened it and whatever it shows', () => {
  for (const author of ['the-agent', 'the-owner']) {
    const verdict = ownerVerdict(PROTECTED_PATHS, { changed: ['README.md'], listedFiles: 3000, expectedFiles: 3001, author, owner: 'the-owner' });
    assert.deepEqual(verdict, { kind: 'Incomplete', listed: 3000, expected: 3001 });
    assert.equal(verdictPasses(verdict), false);
    assert.equal(verdictLabels(verdict), true);
    assert.match(describeVerdict(verdict), /listed 3000 changed file\(s\) of 3001/);
  }
});

test('18.4: a path that climbs out of the repository is treated as protected', () => {
  const verdict = ownerVerdict(PROTECTED_PATHS, facts(['../outside.ts'], 'the-agent'));
  assert.equal(verdict.kind, 'NeedsOwner');
  assert.equal(verdictPasses(verdict), false);
});
