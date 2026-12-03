// The workspace ID the demo sends beside a Claude key (24.4): it becomes the
// fixed header of the binding that attaches the key, so the egress proxy sends
// it as it sends whatever a configuration names, and it is checked as every
// configuration's headers are. No browser is needed.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSessionConfig } from '@fwa/host-node/assemble';
import { demoConfig } from '../src/node/static-build.ts';
import { DEMO_KEY_NAMES } from '../src/web/demo/boot.ts';
import { WORKSPACE_ID_HEADER, withWorkspaceId } from '../src/web/demo/workspace-id.ts';

const claude = parseSessionConfig(demoConfig('https://example.test', { kind: 'Vendor', provider: 'anthropic', model: 'claude-haiku-5-5' }).text);
const scripted = parseSessionConfig(demoConfig('https://example.test', { kind: 'Scripted' }).text);

test('24.4: a workspace ID goes beside the Claude key, in the header the key is sent in, and changes nothing else', () => {
  const changed = withWorkspaceId(claude, DEMO_KEY_NAMES.claude, 'wrkspc_01Test');
  const secret = claude.secrets.names.find((name) => name.variable === DEMO_KEY_NAMES.claude);
  assert.ok(secret !== undefined);
  const before = claude.egress.bindings.filter((binding) => binding.secret === secret.id);
  const after = changed.egress.bindings.filter((binding) => binding.secret === secret.id);
  assert.ok(before.length > 0);
  assert.deepEqual(
    after.map((binding) => binding.attach),
    before.map((binding) => (binding.attach.kind === 'Header' ? { kind: 'HeaderAndFixed', header: binding.attach.header, prefix: binding.attach.prefix, fixed: [{ name: WORKSPACE_ID_HEADER, value: 'wrkspc_01Test' }] } : binding.attach)),
  );
  assert.deepEqual({ ...changed, egress: { ...changed.egress, bindings: [] } }, { ...claude, egress: { ...claude.egress, bindings: [] } });
});

test('24.4: a workspace ID that is not one line of a header value, or that has no key to go with, is refused', () => {
  assert.throws(() => withWorkspaceId(claude, DEMO_KEY_NAMES.claude, 'wrkspc\r\nx-other: 1'), /the workspace ID cannot be sent/);
  assert.throws(() => withWorkspaceId(scripted, DEMO_KEY_NAMES.claude, 'wrkspc_01Test'), /holds no key named ANTHROPIC_API_KEY/);
});
