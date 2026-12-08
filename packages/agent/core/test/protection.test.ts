// The pattern matcher and the read-only zones (18.4, 30.1). This file imports
// nothing but the core and node:test, so it also runs in the sandbox, in a
// proposal's checkout (see the evals' run-tests test).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RoleName, WorkspacePath, agentAccess, agentMayWrite, describeProtectedChange, matchesPattern, patternMatchesBeneath, patternProblem, protectedChange, protectedZones, protectionApplies, protectsBeneath, protectsPath } from '../src/index.ts';
import type { ProtectedZone, ProtectionParameters } from '../src/index.ts';

function path(text: string): WorkspacePath {
  const parsed = WorkspacePath.parse(text);
  if (!parsed.ok) throw new Error(`not a path: ${text}`);
  return parsed.value;
}

function role(name: string): RoleName {
  const parsed = RoleName.parse(name);
  if (!parsed.ok) throw new Error(`not a role: ${name}`);
  return parsed.value;
}

test('18.4, 30.1: a pattern matches whole segments: * within one, ** across any number, none included', () => {
  assert.equal(matchesPattern('CODEOWNERS', 'CODEOWNERS'), true);
  assert.equal(matchesPattern('CODEOWNERS', 'docs/CODEOWNERS'), false);
  assert.equal(matchesPattern('**/.env', '.env'), true);
  assert.equal(matchesPattern('**/.env', 'a/b/.env'), true);
  assert.equal(matchesPattern('**/.env.*', 'a/.env.local'), true);
  assert.equal(matchesPattern('**/.env.*', 'a/.env'), false);
  assert.equal(matchesPattern('*.pem', 'a/key.pem'), false);
  assert.equal(matchesPattern('.github/**', '.github/workflows/ci.yml'), true);
  assert.equal(matchesPattern('.github/**', '.githubx/a'), false);
  // What could lie beneath a directory: a directory moved whole takes it along.
  assert.equal(patternMatchesBeneath('.github/**', []), true);
  assert.equal(patternMatchesBeneath('CODEOWNERS', ['docs']), false);
  assert.equal(patternMatchesBeneath('docs/CODEOWNERS', ['docs']), true);
});

test('30.1: a pattern that is not relative, or has an empty, "." or ".." segment, or a "**" inside a name, cannot be used', () => {
  assert.equal(patternProblem('src/**/*.ts'), undefined);
  for (const pattern of ['', '/etc/passwd', 'a//b', './a', 'a/../b', 'a**/b', 'a\\b']) assert.notEqual(patternProblem(pattern), undefined, pattern);
});

test('18.4: the agent may write a path the writable list covers and no denied pattern does; deny beats allow; unlisted is not writable', () => {
  const writable = ['packages/*/*/test/**', 'docs/**'];
  const denied = ['packages/evals/**', 'docs/DESIGN.md'];
  assert.equal(agentMayWrite(writable, denied, ['docs', 'STATUS.md']), true);
  assert.equal(agentMayWrite(writable, denied, ['docs', 'DESIGN.md']), false);
  assert.equal(agentMayWrite(writable, denied, ['packages', 'evals', 'evals', 'test', 'a.test.ts']), false);
  assert.equal(agentMayWrite(writable, denied, ['packages', 'agent', 'tools', 'test', 'a.test.ts']), true);
  assert.equal(agentMayWrite(writable, denied, ['Makefile']), false);
});

const project = (paths: ProtectionParameters['projectPaths'], lineage: readonly string[]): ProtectionParameters => ({
  projectRoot: path('/workspace'),
  projectPaths: paths,
  lineage: lineage.map(role),
  selfCheckout: { kind: 'None' },
});

test('30.1: a ReadOnly entry makes a zone of the working tree for the roles it names, or for a role below one; a Hidden entry makes none', () => {
  const paths: ProtectionParameters['projectPaths'] = [
    { pattern: 'CODEOWNERS', effect: 'ReadOnly', roles: { kind: 'All' } },
    { pattern: '.github/workflows/**', effect: 'ReadOnly', roles: { kind: 'Only', names: [role('coder')] } },
    { pattern: '**/.env', effect: 'Hidden', roles: { kind: 'All' } },
  ];
  assert.deepEqual(protectedZones(project(paths, ['lead'])), [{ kind: 'Project', root: '/workspace', readOnly: ['CODEOWNERS'] }]);
  assert.deepEqual(protectedZones(project(paths, ['coder'])), [{ kind: 'Project', root: '/workspace', readOnly: ['CODEOWNERS', '.github/workflows/**'] }]);
  // A child of a coder is bound by what binds the coder.
  assert.deepEqual(protectedZones(project(paths, ['helper', 'coder'])), protectedZones(project(paths, ['coder'])));
  assert.deepEqual(protectedZones(project([], ['lead'])), [], 'nothing is protected unless listed');
  assert.equal(protectionApplies({ kind: 'Only', names: [role('coder')] }, [role('lead')]), false);
});

const zones: readonly ProtectedZone[] = [
  { kind: 'Project', root: path('/workspace'), readOnly: ['CODEOWNERS', '.github/workflows/**'] },
  { kind: 'SelfCheckout', root: path('/proposals'), writable: ['docs/**'], createOnly: ['packages/*/*/test/**'], denied: ['docs/DESIGN.md', '**/package.json'] },
];

test('30.1: a change to a file in a project zone is found, with the entry that protects it; one outside is not', () => {
  const found = protectedChange(zones, path('/workspace/CODEOWNERS'), 'File');
  assert.deepEqual(found, { kind: 'Some', value: { path: '/workspace/CODEOWNERS', zone: 'Project', rule: { kind: 'Listed', pattern: 'CODEOWNERS' } } });
  assert.equal(protectedChange(zones, path('/workspace/src/CODEOWNERS'), 'File').kind, 'None');
  assert.equal(protectedChange(zones, path('/workspace/.github/workflows/ci.yml'), 'File').kind, 'Some');
  assert.equal(protectedChange(zones, path('/elsewhere/CODEOWNERS'), 'File').kind, 'None');
  // A directory above a zone, replaced whole, reaches into it.
  assert.equal(protectedChange(zones, path('/workspace/.github'), 'Subtree').kind, 'Some');
  assert.equal(protectedChange(zones, path('/workspace/src'), 'Subtree').kind, 'None');
  if (found.kind === 'Some') {
    assert.equal(
      describeProtectedChange(found.value),
      '/workspace/CODEOWNERS is read-only: project.protectedPaths protects it ("CODEOWNERS"), so no tool or program may write, rename, remove or chmod it. Put the change you want in your final answer as a suggested diff instead',
    );
  }
});

test('18.4: in the proposal checkout, a path is protected unless the agent-writable list covers it and no protected entry does; the proposal directories themselves are not files of it', () => {
  assert.equal(protectedChange(zones, path('/proposals/p.1/docs/STATUS.md'), 'File').kind, 'None');
  assert.equal(protectedChange(zones, path('/proposals/p.1/packages/agent/tools/test/a.test.ts'), 'NewFile').kind, 'None');
  const listed = protectedChange(zones, path('/proposals/p.1/docs/DESIGN.md'), 'File');
  assert.deepEqual(listed, { kind: 'Some', value: { path: '/proposals/p.1/docs/DESIGN.md', zone: 'SelfCheckout', rule: { kind: 'Listed', pattern: 'docs/DESIGN.md' } } });
  const unlisted = protectedChange(zones, path('/proposals/p.1/Makefile'), 'File');
  assert.deepEqual(unlisted, { kind: 'Some', value: { path: '/proposals/p.1/Makefile', zone: 'SelfCheckout', rule: { kind: 'Unlisted' } } });
  if (unlisted.kind === 'Some') {
    assert.equal(
      describeProtectedChange(unlisted.value),
      "/proposals/p.1/Makefile is protected: no entry of the agent-writable list covers it, so changing it needs the owner's review (18.4). Record the change you want with record_improvement and its suggestedDiff instead; that makes no branch and no pull request",
    );
  }
  assert.equal(protectedChange(zones, path('/proposals/p.1'), 'File').kind, 'None');
  assert.equal(protectedChange(zones, path('/proposals'), 'File').kind, 'None');
  // Replaced whole, sight unseen, a directory is protected when a protected file could lie beneath it: here a package.json.
  assert.equal(protectedChange(zones, path('/proposals/p.1/packages/agent/tools/test'), 'Subtree').kind, 'Some');
  const narrow: readonly ProtectedZone[] = [{ kind: 'SelfCheckout', root: path('/proposals'), writable: ['docs/**'], createOnly: [], denied: ['docs/DESIGN.md'] }];
  assert.equal(protectedChange(narrow, path('/proposals/p.1/docs/notes'), 'Subtree').kind, 'None');
  assert.equal(protectedChange(narrow, path('/proposals/p.1/docs'), 'Subtree').kind, 'Some');
});

test('18.4: the agent may add a test where only adding is allowed, and may not change, rename or remove a file that is there; a writable entry and a deny entry both beat it', () => {
  const added = protectedChange(zones, path('/proposals/p.1/packages/agent/tools/test/new.test.ts'), 'NewFile');
  assert.equal(added.kind, 'None', 'a new file where none is');
  const changed = protectedChange(zones, path('/proposals/p.1/packages/agent/tools/test/old.test.ts'), 'File');
  assert.deepEqual(changed, {
    kind: 'Some',
    value: { path: '/proposals/p.1/packages/agent/tools/test/old.test.ts', zone: 'SelfCheckout', rule: { kind: 'CreateOnly', pattern: 'packages/*/*/test/**' } },
  });
  if (changed.kind === 'Some') {
    assert.equal(
      describeProtectedChange(changed.value),
      '/proposals/p.1/packages/agent/tools/test/old.test.ts is a file that is there already: the agent-writable entry "packages/*/*/test/**" lets the agent add new files there, never change, rename, remove or chmod one that is there (18.4). Write what you want as a new file, or record the change with record_improvement and its suggestedDiff',
    );
  }
  // Removed or moved whole, a test directory reaches the files that are there.
  const whole = protectedChange(zones, path('/proposals/p.1/packages/agent/tools/test'), 'Subtree');
  assert.equal(whole.kind, 'Some');
  // A deny entry beats adding: no package.json may be added under a test directory.
  assert.deepEqual(protectedChange(zones, path('/proposals/p.1/packages/agent/tools/test/package.json'), 'NewFile'), {
    kind: 'Some',
    value: { path: '/proposals/p.1/packages/agent/tools/test/package.json', zone: 'SelfCheckout', rule: { kind: 'Listed', pattern: '**/package.json' } },
  });
  // Outside every entry, adding is no more allowed than changing.
  assert.equal(protectedChange(zones, path('/proposals/p.1/packages/agent/tools/src/new.ts'), 'NewFile').kind, 'Some');
  // A project zone is read-only whether the file is there or not.
  assert.equal(protectedChange(zones, path('/workspace/CODEOWNERS'), 'NewFile').kind, 'Some');
});

test('18.4, X12: what the agent may do to a path is the strongest entry that covers it, and a deny entry beats every one', () => {
  const writable = ['packages/providers/**'];
  const createOnly = ['packages/*/*/test*/**'];
  const denied = ['**/package.json'];
  assert.equal(agentAccess(writable, createOnly, denied, ['packages', 'providers', 'openai', 'test', 'a.test.ts']), 'Write', 'a package whose whole tree is writable keeps its tests writable');
  assert.equal(agentAccess(writable, createOnly, denied, ['packages', 'agent', 'core', 'test-node', 'a.test.ts']), 'CreateOnly');
  assert.equal(agentAccess(writable, createOnly, denied, ['packages', 'agent', 'core', 'src', 'a.ts']), 'None');
  assert.equal(agentAccess(writable, createOnly, denied, ['packages', 'providers', 'openai', 'package.json']), 'None');
  assert.equal(agentAccess(writable, createOnly, denied, ['packages', 'agent', 'core', 'test', 'package.json']), 'None');
});

test('18.4, 30.1: a pattern that protects matches in any letter case and Unicode composition; one that allows matches exactly', () => {
  // As a case-insensitive file system (macOS, Windows) names one file.
  assert.equal(protectsPath('docs/DESIGN.md', 'DOCS/design.md'), true);
  assert.equal(protectsPath('**/.env', 'src/.ENV'), true);
  assert.equal(protectsPath('docs/**/*review*', 'docs/a/Code-REVIEW.md'), true);
  assert.equal(protectsPath('docs/**/*review*', 'docs/a/notes.md'), false);
  // \u00e9 is \u00e9 as one character, or e and its accent: one name either way. The long s folds to s.
  assert.equal(protectsPath('caf\u00e9/**', 'cafe\u0301/menu.txt'), true);
  assert.equal(protectsPath('secret.txt', '\u017fecret.txt'), true);
  assert.equal(protectsPath('secret.txt', 'SECRET.TXT'), true);
  assert.equal(protectsPath('secret.txt', 'secret.TXT/inside'), false);
  assert.equal(protectsBeneath('docs/notes/SECRET.md', ['DOCS', 'Notes']), true);
  // Allowing is read as written.
  assert.equal(matchesPattern('docs/DESIGN.md', 'DOCS/design.md'), false);
  const writable = ['docs/**'];
  const denied = ['docs/DESIGN.md', '.github/**'];
  assert.equal(agentMayWrite(writable, denied, ['docs', 'design.md']), false);
  assert.equal(agentAccess(writable, [], denied, ['docs', 'Design.MD']), 'None');
  assert.equal(agentAccess(writable, [], denied, ['DOCS', 'STATUS.md']), 'None', 'the writable entry does not cover another spelling');
  assert.equal(agentAccess(writable, [], denied, ['docs', 'STATUS.md']), 'Write');
});

test('18.4, 30.1: a read-only zone holds against a path written in other letters, for a file and for a directory replaced whole', () => {
  const folded: readonly ProtectedZone[] = [
    { kind: 'Project', root: path('/workspace'), readOnly: ['CODEOWNERS', '.github/workflows/**'] },
    { kind: 'SelfCheckout', root: path('/proposals'), writable: ['docs/**'], createOnly: [], denied: ['docs/DESIGN.md', 'docs/notes/SECRET.md'] },
  ];
  assert.deepEqual(protectedChange(folded, path('/workspace/codeowners'), 'NewFile'), {
    kind: 'Some',
    value: { path: '/workspace/codeowners', zone: 'Project', rule: { kind: 'Listed', pattern: 'CODEOWNERS' } },
  });
  assert.equal(protectedChange(folded, path('/workspace/.GitHub/Workflows/ci.yml'), 'File').kind, 'Some');
  assert.equal(protectedChange(folded, path('/workspace/.GITHUB'), 'Subtree').kind, 'Some');
  assert.deepEqual(protectedChange(folded, path('/proposals/p.1/docs/design.md'), 'File'), {
    kind: 'Some',
    value: { path: '/proposals/p.1/docs/design.md', zone: 'SelfCheckout', rule: { kind: 'Listed', pattern: 'docs/DESIGN.md' } },
  });
  assert.equal(protectedChange(folded, path('/proposals/p.1/docs/NOTES'), 'Subtree').kind, 'Some');
  assert.equal(protectedChange(folded, path('/proposals/p.1/docs/status.md'), 'File').kind, 'None');
});
