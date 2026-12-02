// The pattern matcher and the read-only zones (18.4, 30.1). This file imports
// nothing but the core and node:test, so it also runs in the sandbox, in a
// proposal's checkout (see the evals' run-tests test).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RoleName, WorkspacePath, agentMayWrite, describeProtectedChange, matchesPattern, patternMatchesBeneath, patternProblem, protectedChange, protectedZones, protectionApplies } from '../src/index.ts';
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
  { kind: 'SelfCheckout', root: path('/proposals'), writable: ['packages/*/*/test/**', 'docs/**'], denied: ['docs/DESIGN.md', '**/package.json'] },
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
  assert.equal(protectedChange(zones, path('/proposals/p.1/packages/agent/tools/test/a.test.ts'), 'File').kind, 'None');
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
  const narrow: readonly ProtectedZone[] = [{ kind: 'SelfCheckout', root: path('/proposals'), writable: ['docs/**'], denied: ['docs/DESIGN.md'] }];
  assert.equal(protectedChange(narrow, path('/proposals/p.1/docs/notes'), 'Subtree').kind, 'None');
  assert.equal(protectedChange(narrow, path('/proposals/p.1/docs'), 'Subtree').kind, 'Some');
});
