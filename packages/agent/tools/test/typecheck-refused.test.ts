import assert from 'node:assert/strict';
import { test } from 'node:test';
import { typecheckRefused, typecheckTool } from '../src/index.ts';

test('P7, 30.3: on a host that cannot check types, typecheck keeps its name and input, and its description says why it does not run', () => {
  const refused = typecheckRefused('the sandbox has no room for the compiler');
  assert.equal(refused.descriptor.name, typecheckTool.descriptor.name);
  assert.deepEqual(refused.descriptor.input, typecheckTool.descriptor.input, 'the same input, so a call that would run elsewhere parses here');
  assert.equal(refused.descriptor.access, 'ReadOnly');
  assert.match(refused.descriptor.description, /^typecheck does not run on this host: the sandbox has no room for the compiler\. Every call fails with this reason\./);
  assert.doesNotMatch(typecheckTool.descriptor.description, /does not run/);
});
