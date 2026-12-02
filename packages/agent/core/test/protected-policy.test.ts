// Policy and the read-only zones (18.4, 30.1): a tool's change to a protected
// path is denied, and a program is given the zones it may not change.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { authorize, describeDenial, mayReplaceTree, mayWrite, programAccess, textPayload } from '../src/index.ts';
import type { AgentParameters, CallRef, FilePatch, Hunk, ToolInvocation } from '../src/index.ts';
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
      selfCheckout: { kind: 'Some', value: { root: path('/workspace/proposals'), writable: ['docs/**'], createOnly: ['packages/*/*/test*/**'], denied: ['docs/DESIGN.md'] } },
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
    { kind: 'SelfCheckout', root: '/workspace/proposals', writable: ['docs/**'], createOnly: ['packages/*/*/test*/**'], denied: ['docs/DESIGN.md'] },
  ]);
  assert.deepEqual(programAccess(parameters()).protected, [], 'nothing is protected unless listed');
});

test('18.4: where the agent may only add files, a write that may make one passes policy and is left to the workspace, and an edit, an overwrite, a removal or a move away is denied', () => {
  const test = '/workspace/proposals/p.1/packages/agent/core/test/a.test.ts';
  // Policy cannot see whether the file is there; the request carries the zones, and the workspace refuses one that is.
  assert.equal(authorize(protecting(), write(test, 'x'), ref).ok, true);
  assert.equal(authorize(protecting(), file({ kind: 'Write', path: path(test), content: textPayload('x'), mode: 'Create' }), ref).ok, true);
  assert.deepEqual(authorize(protecting(), file({ kind: 'Move', from: path('/workspace/proposals/p.1/docs/a.test.ts'), to: path(test) }), ref), { ok: true, value: true });
  const refused: readonly ToolInvocation[] = [
    file({ kind: 'Write', path: path(test), content: textPayload('x'), mode: 'Overwrite' }),
    file({ kind: 'Edit', path: path(test), find: 'a', replace: 'b', occurrence: 'ExactlyOne' }),
    file({ kind: 'Remove', path: path(test), recursive: false }),
    file({ kind: 'Move', from: path(test), to: path('/workspace/proposals/p.1/packages/agent/core/test/b.test.ts') }),
  ];
  for (const invocation of refused) {
    const result = authorize(protecting(), invocation, ref);
    assert.ok(!result.ok && result.error.kind === 'ProtectedPath' && result.error.rule.kind === 'CreateOnly', JSON.stringify(invocation));
  }
});

test('18.4, 30.1, PJ4: a patch is checked file by file: where the agent may only add files it may create one or rename one in, and may not change, delete or rename away one that is there', () => {
  const test = '/workspace/proposals/p.1/packages/agent/core/test/a.test.ts';
  const hunk: Hunk = { oldStart: 1, oldCount: 1, newStart: 1, newCount: 1, lines: [{ kind: 'Remove', text: 'a', newline: true }, { kind: 'Add', text: 'b', newline: true }] };
  const patch = (...files: [FilePatch, ...FilePatch[]]): ToolInvocation => file({ kind: 'Patch', files });
  const notes = path('/workspace/proposals/p.1/docs/notes.md');
  // The workspace refuses to create, or rename to, a file that is there, so these may only add one.
  assert.equal(authorize(protecting(), patch({ kind: 'Create', path: path(test), hunks: [] }, { kind: 'Modify', path: notes, hunks: [hunk] }), ref).ok, true);
  assert.equal(authorize(protecting(), patch({ kind: 'Rename', from: path('/workspace/proposals/p.1/docs/a.test.ts'), to: path(test), hunks: [] }), ref).ok, true);
  const refused: readonly ToolInvocation[] = [
    patch({ kind: 'Modify', path: notes, hunks: [hunk] }, { kind: 'Modify', path: path(test), hunks: [hunk] }),
    patch({ kind: 'Delete', path: path(test), hunks: [] }),
    patch({ kind: 'Rename', from: path(test), to: path('/workspace/proposals/p.1/docs/b.test.ts'), hunks: [] }),
  ];
  for (const invocation of refused) {
    const result = authorize(protecting(), invocation, ref);
    assert.ok(!result.ok && result.error.kind === 'ProtectedPath' && result.error.rule.kind === 'CreateOnly', JSON.stringify(invocation));
  }
  // A file nothing lets the agent change, or a read-only file of the project, may not be created by a patch either.
  for (const created of ['/workspace/proposals/p.1/packages/agent/core/src/new.ts', '/workspace/proposals/p.1/docs/DESIGN.md', '/workspace/CODEOWNERS']) {
    const result = authorize(protecting(), patch({ kind: 'Create', path: path(created), hunks: [] }), ref);
    assert.ok(!result.ok && result.error.kind === 'ProtectedPath', created);
  }
});
