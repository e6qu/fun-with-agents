// Policy and the read-only zones (18.4, 30.1): a tool's change to a protected
// path is denied, and a program is given the zones it may not change.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { authorize, describeDenial, mayReplaceTree, mayWrite, programAccess } from '../src/index.ts';
import type { AgentParameters, CallRef, ToolInvocation } from '../src/index.ts';
import { callId, parameters, path, roleName, tool, write } from './support.ts';

const ref: CallRef = { kind: 'Model', call: callId('c1') };

const protecting = (overrides: Partial<AgentParameters['protection']> = {}): AgentParameters =>
  parameters({
    protection: {
      projectRoot: path('/workspace'),
      projectPaths: [
        { pattern: 'CODEOWNERS', effect: 'ReadOnly', roles: { kind: 'All' } },
        { pattern: '.github/workflows/**', effect: 'ReadOnly', roles: { kind: 'Only', names: [roleName('lead')] } },
        { pattern: '**/.env', effect: 'Hidden', roles: { kind: 'All' } },
      ],
      lineage: [roleName('lead')],
      selfCheckout: { kind: 'Some', value: { root: path('/workspace/proposals'), writable: ['docs/**'], denied: ['docs/DESIGN.md'] } },
      ...overrides,
    },
  });

function file(op: Extract<ToolInvocation, { readonly kind: 'File' }>['op'], name = 'write_file'): ToolInvocation {
  return { kind: 'File', tool: tool(name), op };
}

test('30.1: a write, an edit, a removal or a move of a read-only file is denied, naming the path and the setting', () => {
  const denied = authorize(protecting(), write('/workspace/CODEOWNERS', 'x'), ref);
  assert.ok(!denied.ok);
  assert.deepEqual(denied.error, { kind: 'ProtectedPath', path: '/workspace/CODEOWNERS', zone: 'Project', rule: { kind: 'Listed', pattern: 'CODEOWNERS' } });
  assert.equal(
    describeDenial(denied.error),
    'denied: /workspace/CODEOWNERS is read-only: project.protectedPaths protects it ("CODEOWNERS"), so no tool or program may write, rename, remove or chmod it. Put the change you want in your final answer as a suggested diff instead',
  );
  const others: readonly ToolInvocation[] = [
    file({ kind: 'Edit', path: path('/workspace/.github/workflows/ci.yml'), find: 'a', replace: 'b', occurrence: 'ExactlyOne' }),
    file({ kind: 'Remove', path: path('/workspace/CODEOWNERS'), recursive: false }),
    file({ kind: 'Move', from: path('/workspace/CODEOWNERS'), to: path('/workspace/OWNERS') }),
    file({ kind: 'Move', from: path('/workspace/notes'), to: path('/workspace/CODEOWNERS') }),
  ];
  for (const invocation of others) {
    const result = authorize(protecting(), invocation, ref);
    assert.ok(!result.ok && result.error.kind === 'ProtectedPath', JSON.stringify(invocation));
  }
  // Reading it is allowed, and so is writing beside it.
  assert.equal(authorize(protecting(), file({ kind: 'Read', path: path('/workspace/CODEOWNERS'), range: { kind: 'Whole' } }, 'read_file'), ref).ok, true);
  assert.equal(authorize(protecting(), write('/workspace/src/CODEOWNERS.md', 'x'), ref).ok, true);
});

test('30.1: an entry for some roles binds those roles and the agents below them, and no other', () => {
  const pipeline = write('/workspace/.github/workflows/ci.yml', 'x');
  assert.equal(authorize(protecting(), pipeline, ref).ok, false);
  assert.equal(authorize(protecting({ lineage: [roleName('helper'), roleName('lead')] }), pipeline, ref).ok, false);
  assert.equal(authorize(protecting({ lineage: [roleName('release')] }), pipeline, ref).ok, true);
});

test('18.4: in the self checkout a path the agent-writable list does not cover is denied, with what to do instead', () => {
  const denied = mayWrite(protecting(), path('/workspace/proposals/p.1/Makefile'));
  assert.ok(!denied.ok);
  assert.match(describeDenial(denied.error), /^denied: \/workspace\/proposals\/p\.1\/Makefile is protected: no entry of the agent-writable list covers it, so changing it needs the owner's review \(18\.4\)\. Record the change you want with record_improvement and its suggestedDiff instead/);
  assert.equal(mayWrite(protecting(), path('/workspace/proposals/p.1/docs/STATUS.md')).ok, true);
  // A tree replaced whole (as git_fetch does) is denied when a protected file could lie in it.
  assert.equal(mayReplaceTree(protecting(), path('/workspace/proposals/p.1/docs')).ok, false);
});

test('18.4, 30.1: a program is given the zones of its agent, whatever paths it may write', () => {
  const access = programAccess(protecting());
  assert.deepEqual(access.protected, [
    { kind: 'Project', root: '/workspace', readOnly: ['CODEOWNERS', '.github/workflows/**'] },
    { kind: 'SelfCheckout', root: '/workspace/proposals', writable: ['docs/**'], denied: ['docs/DESIGN.md'] },
  ]);
  assert.deepEqual(programAccess(parameters()).protected, [], 'nothing is protected unless listed');
});
