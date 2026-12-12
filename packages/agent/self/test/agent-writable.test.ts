// The agent-writable list (18.4, X12): what the agent may change in its own
// repository without the owner. Read together with the protected-path list:
// deny beats allow, and a path neither covers is not writable.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AGENT_WRITABLE, PROTECTED_PATHS, SUITES_IN_SELF, agentAccessOf, isAgentWritable, notAgentWritable, protectionOf } from '../src/index.ts';

const writable = (path: string): boolean => isAgentWritable(AGENT_WRITABLE, PROTECTED_PATHS, path);
const access = (path: string): string => agentAccessOf(AGENT_WRITABLE, PROTECTED_PATHS, path);

/**
 * Every entry of the protected-path list as it stood when the agent-writable
 * list was introduced (2026-12-02), with what it said of the agent. An entry
 * may be added or widened, never narrowed or removed.
 */
const PROTECTED_BEFORE: readonly (readonly [string, 'NeedsOwner' | 'Refused'])[] = [
  ['packages/agent/core/src/agent/agent.ts', 'NeedsOwner'],
  ['packages/agent/core/src/agent/agent-apply.ts', 'NeedsOwner'],
  ['packages/agent/core/src/control/**', 'NeedsOwner'],
  ['packages/agent/core/src/base/brand.ts', 'NeedsOwner'],
  ['packages/agent/tools/src/registry/**', 'NeedsOwner'],
  ['packages/agent/ext/**', 'NeedsOwner'],
  ['packages/agent/runtime/src/session/session.ts', 'NeedsOwner'],
  ['packages/hosts/host-node/src/session/assemble-session.ts', 'NeedsOwner'],
  ['packages/agent/runtime/src/realm/**', 'NeedsOwner'],
  ['packages/hosts/host-node/src/cli/cli-relay.ts', 'NeedsOwner'],
  ['packages/hosts/host-node/src/cli/cli-mcp.ts', 'NeedsOwner'],
  ['packages/hosts/host-node/src/mcp/**', 'NeedsOwner'],
  ['packages/agent/core/src/control/policy.ts', 'NeedsOwner'],
  ['packages/agent/core/src/control/policy-types.ts', 'NeedsOwner'],
  ['packages/agent/core/src/domain/extensions.ts', 'NeedsOwner'],
  ['packages/agent/runtime/src/config/policy-report.ts', 'NeedsOwner'],
  ['packages/hosts/host-node/src/cli/cli-policy.ts', 'NeedsOwner'],
  ['packages/sandbox/workspace-core/**', 'NeedsOwner'],
  ['packages/sandbox/workspace-host/**', 'NeedsOwner'],
  ['packages/sandbox/wasm-tools/**', 'NeedsOwner'],
  ['packages/agent/codemode/**', 'NeedsOwner'],
  ['packages/sandbox/python/**', 'NeedsOwner'],
  ['packages/hosts/host-node/src/realm/**', 'NeedsOwner'],
  ['packages/hosts/host-node/src/hosts/**', 'NeedsOwner'],
  ['packages/hosts/host-node/src/cli/deno-launch.ts', 'NeedsOwner'],
  ['packages/hosts/host-node/src/sandbox/**', 'NeedsOwner'],
  ['packages/hosts/host-node/src/project/**', 'NeedsOwner'],
  ['packages/hosts/host-node/src/cli/cli-project.ts', 'NeedsOwner'],
  ['packages/agent/runtime/src/project/**', 'NeedsOwner'],
  ['packages/hosts/host-browser/**', 'NeedsOwner'],
  ['packages/hosts/host-cloudflare/**', 'NeedsOwner'],
  ['packages/hosts/host-wasmtime/**', 'NeedsOwner'],
  ['packages/agent/runtime/src/realm/realm-protocol.ts', 'NeedsOwner'],
  ['packages/agent/ports/src/realm/**', 'NeedsOwner'],
  ['packages/agent/core/src/domain/params.ts', 'NeedsOwner'],
  ['packages/agent/core/src/control/bounds.ts', 'NeedsOwner'],
  ['packages/agent/core/src/control/hooks.ts', 'NeedsOwner'],
  ['packages/agent/ext/src/hooks/hooks.ts', 'NeedsOwner'],
  ['packages/agent/runtime/src/session/egress-hooks.ts', 'NeedsOwner'],
  ['packages/agent/core/src/control/decisions.ts', 'NeedsOwner'],
  ['packages/agent/core/src/control/decision-state.ts', 'NeedsOwner'],
  ['packages/agent/runtime/src/decisions/**', 'NeedsOwner'],
  ['packages/agent/runtime/src/config/hooks-config.ts', 'NeedsOwner'],
  ['packages/hosts/host-node/src/session/node-config.ts', 'NeedsOwner'],
  ['packages/egress/**', 'NeedsOwner'],
  ['packages/agent/core/src/domain/egress.ts', 'NeedsOwner'],
  ['packages/hosts/host-node/src/session/open-session.ts', 'NeedsOwner'],
  ['packages/hosts/host-node/src/cli/cli-main.ts', 'NeedsOwner'],
  ['packages/hosts/host-node/src/cli/deno-environment.ts', 'NeedsOwner'],
  ['packages/hosts/host-node/src/cli/cli-egress.ts', 'NeedsOwner'],
  ['packages/hosts/host-node/src/egress/**', 'NeedsOwner'],
  ['packages/agent/runtime/src/session/usage.ts', 'NeedsOwner'],
  ['packages/agent/self/**', 'NeedsOwner'],
  ['packages/agent/runtime/src/improve/**', 'NeedsOwner'],
  ['docs/DESIGN.md', 'NeedsOwner'],
  ['packages/evals/**', 'Refused'],
  ['evals/**', 'Refused'],
  ['**/held-out/**', 'Refused'],
  ['**/heldout/**', 'Refused'],
  ['**/eval-results/**', 'Refused'],
  ['packages/agent/runtime/src/evaluation/**', 'Refused'],
  ['packages/hosts/host-node/src/evaluation/**', 'Refused'],
  ['.github/**', 'Refused'],
  ['scripts/**', 'Refused'],
  ['tsconfig.json', 'NeedsOwner'],
  ['**/tsconfig.json', 'NeedsOwner'],
  ['packages/agent/runtime/src/config/config.ts', 'NeedsOwner'],
  ['packages/agent/runtime/src/config/decisions-config.ts', 'NeedsOwner'],
  ['packages/agent/codec/src/wire/**', 'NeedsOwner'],
  ['packages/agent/codec/src/combinators/**', 'NeedsOwner'],
  ['examples/**', 'NeedsOwner'],
  ['package.json', 'NeedsOwner'],
  ['**/package.json', 'NeedsOwner'],
  ['pnpm-lock.yaml', 'NeedsOwner'],
  ['pnpm-workspace.yaml', 'NeedsOwner'],
  ['.npmrc', 'NeedsOwner'],
  ['**/pins.json', 'NeedsOwner'],
  ['**/*.lock', 'NeedsOwner'],
  ['**/*.sha256', 'NeedsOwner'],
];

/**
 * The entries added when the agent-writable list was narrowed so that nothing
 * which grants authority, checks access, or verifies protected code is on it
 * (2026-12-02), each with a path it protects.
 */
const PROTECTED_SINCE: readonly (readonly [string, string])[] = [
  ['packages/agent/tools/src/workspace/exec-tools.ts', 'packages/agent/tools/src/workspace/exec-tools.ts'],
  ['packages/agent/tools/src/workspace/memory-tools.ts', 'packages/agent/tools/src/workspace/memory-tools.ts'],
  ['packages/agent/core/src/domain/patch.ts', 'packages/agent/core/src/domain/patch.ts'],
  ['packages/ui/ui-web/src/dom/main.ts', 'packages/ui/ui-web/src/dom/main.ts'],
  ['packages/ui/ui-web/src/dom/api.ts', 'packages/ui/ui-web/src/dom/api.ts'],
  ['packages/ui/ui-web/src/dom/channel-api.ts', 'packages/ui/ui-web/src/dom/channel-api.ts'],
  ['packages/ui/ui-web/src/pure/sse.ts', 'packages/ui/ui-web/src/pure/sse.ts'],
  ['packages/ui/ui-web/static/index.html', 'packages/ui/ui-web/static/index.html'],
  ['docs/SECURITY-REVIEW.md', 'docs/SECURITY-REVIEW.md'],
  // One pattern for every spelling: the list's entries match in any letter case.
  ['docs/**/*review*', 'docs/notes/review-of-the-sandbox.md'],
  ['docs/**/*review*', 'docs/reviews/2027-CODE-REVIEW.md'],
  ['docs/**/*review*', 'docs/Review-notes.md'],
  ['docs/**/*review*', 'docs/notes/the-rEvIeW.md'],
  // Classified on 2026-12-07: the access decisions left in writable directories, and the ways into a session for a
  // program that drives it (which were on neither list).
  ['packages/agent/tools/src/workspace/diff-tool.ts', 'packages/agent/tools/src/workspace/diff-tool.ts'],
  ['packages/agent/facts/src/store/project-memory.ts', 'packages/agent/facts/src/store/project-memory.ts'],
  ['packages/hosts/host-node/src/interop/**', 'packages/hosts/host-node/src/interop/acp/acp-agent.ts'],
  ['packages/hosts/host-node/src/cli/cli-rpc.ts', 'packages/hosts/host-node/src/cli/cli-rpc.ts'],
  ['packages/hosts/host-node/src/cli/cli-acp.ts', 'packages/hosts/host-node/src/cli/cli-acp.ts'],
  ['packages/hosts/host-node/src/cli/cli-stdio.ts', 'packages/hosts/host-node/src/cli/cli-stdio.ts'],
  ['packages/hosts/host-node/src/cli/cli-sessions.ts', 'packages/hosts/host-node/src/cli/cli-sessions.ts'],
];

/** One concrete path a pattern matches: each `*` and `**` stands for a made-up name. */
function instance(pattern: string): string {
  return pattern
    .split('/')
    .map((segment) => (segment === '**' ? 'any/depth' : segment.replaceAll('*', 'made-up')))
    .join('/');
}

test('18.4, X12: a path no entry of the agent-writable list covers is not writable: a new file needs the owner until it is classified', () => {
  for (const path of ['packages/new-area/new-package/src/a.ts', 'packages/agent/core/src/agent/new-file.ts', 'packages/agent/core/src/agent/state.ts', 'packages/agent/tools/src/index.ts', 'Makefile', 'LICENSE', '.gitignore', 'packages/agent/git/src/pack/pack.ts']) {
    assert.equal(writable(path), false, path);
    assert.equal(access(path), 'None', path);
    assert.equal(protectionOf(PROTECTED_PATHS, path).kind, 'Unprotected', `${path} is on neither list`);
  }
  assert.deepEqual(notAgentWritable(AGENT_WRITABLE, PROTECTED_PATHS, [{ path: 'packages/new-area/a.ts', change: 'Added' }]), [{ path: 'packages/new-area/a.ts', covers: [], addOnly: false }]);
});

test('18.4, X12: nothing that grants authority, checks access, or verifies protected code is on the agent-writable list', () => {
  for (const path of [
    // Read before write (PJ5): the guard each write carries, and the workspace that checks it.
    'packages/agent/core/src/control/read-before-write.ts',
    'packages/sandbox/workspace-host/src/fs/workspace-fs.ts',
    // Which paths a patch changes, and which it must find present.
    'packages/agent/core/src/domain/patch.ts',
    // The type checker and the turn-end notice run programs; a session ticket admits a client.
    'packages/sandbox/workspace-host/src/realm/typecheck.ts',
    'packages/hosts/host-node/src/realm/typescript-files.ts',
    'packages/hosts/host-node/src/cli/turn-end.ts',
    'packages/hosts/host-cloudflare/src/agent/session-ticket.ts',
    // The delegation tools: what a child is asked to do, and as which role.
    'packages/agent/tools/src/agents/agent-tools.ts',
    'packages/agent/tools/src/agents/new-tool.ts',
    // The test helpers and the conformance suites check protected code.
    'packages/hosts/host-node/src/testing/fake-model.ts',
    'packages/agent/runtime/src/conformance/workspace.ts',
    'packages/agent/runtime/src/conformance/new-suite.ts',
  ]) {
    assert.equal(access(path), 'None', path);
  }
});

test('18.4, X12: the paths the agent-writable list covers, and no protected entry does, are writable', () => {
  for (const path of [
    'packages/agent/tools/src/workspace/file-tools.ts',
    'packages/agent/tools/src/workspace/new-tool.ts',
    'packages/providers/provider-anthropic/src/index.ts',
    'packages/providers/provider-anthropic/test/request.test.ts',
    'packages/ui/design/src/components/button.ts',
    'packages/ui/design/test/button.test.ts',
    'packages/ui/ui-web/src/dom/page.ts',
    'packages/ui/ui-web/src/pure/view.ts',
    'packages/ui/ui-web/static/style.css',
    'packages/agent/facts/src/pure/query.ts',
    'packages/agent/facts/test/query.test.ts',
    'packages/agent/core/src/agent/render.ts',
    'packages/hosts/host-node/src/cli/cost-line.ts',
    'docs/STATUS.md',
    'docs/notes/new.md',
    'README.md',
  ]) {
    assert.equal(writable(path), true, path);
    assert.equal(access(path), 'Write', path);
  }
});

test('18.4, X12: a test may be added under any package\'s test directories, and one that is there may not be changed, renamed or removed', () => {
  const tests = [
    'packages/agent/tools/test/regressions/bug-1.test.ts',
    'packages/hosts/host-node/test/shell.test.ts',
    'packages/agent/core/test-node/new.test.ts',
    'packages/ui/ui-web/test-browser/new.test.ts',
    'packages/hosts/host-node/test-deno/new.test.ts',
    'packages/ui/ui-web/test-a11y/new.test.ts',
  ];
  for (const path of tests) {
    assert.equal(access(path), 'CreateOnly', path);
    assert.equal(writable(path), false, `${path} may not be changed`);
    assert.deepEqual(notAgentWritable(AGENT_WRITABLE, PROTECTED_PATHS, [{ path, change: 'Added' }]), [], `${path} may be added`);
    for (const change of ['Modified', 'Removed'] as const) {
      assert.deepEqual(notAgentWritable(AGENT_WRITABLE, PROTECTED_PATHS, [{ path, change }]), [{ path, covers: [], addOnly: true }], `${path} ${change}`);
    }
  }
  // Not a test directory: `src`, or a file directly in the package.
  for (const path of ['packages/agent/core/src/test/a.ts', 'packages/agent/core/testing.ts']) assert.equal(access(path), 'None', path);
  // A protected package's tests may not even be added to.
  for (const path of ['packages/egress/egress/test/new.test.ts', 'packages/hosts/host-node/test-node/containment.test.ts']) {
    assert.equal(access(path), 'None', path);
    assert.equal(notAgentWritable(AGENT_WRITABLE, PROTECTED_PATHS, [{ path, change: 'Added' }]).length, 1, path);
  }
});

test('17.2, V11, 18.4: the suites /self holds are not agent-writable: no test in them may be changed or removed', () => {
  assert.ok(SUITES_IN_SELF.length > 0);
  for (const suite of SUITES_IN_SELF) {
    for (const path of [`packages/${suite}/test/a.test.ts`, `packages/${suite}/test/support.ts`]) {
      assert.equal(writable(path), false, path);
      for (const change of ['Modified', 'Removed'] as const) assert.equal(notAgentWritable(AGENT_WRITABLE, PROTECTED_PATHS, [{ path, change }]).length, 1, `${path} ${change}`);
    }
  }
});

test('18.4, X12: deny beats allow: a path both lists cover is not writable', () => {
  const both = [
    // tools/src/workspace/** and the installer's own entry
    'packages/agent/tools/src/workspace/install-tools.ts',
    // tools/src/facts/** and the facts index's own entry
    'packages/agent/tools/src/facts/facts-index.ts',
    // docs/** and docs/DESIGN.md
    'docs/DESIGN.md',
    // packages/*/*/test*/** and the package's own entry
    'packages/egress/egress/test/rules.test.ts',
    'packages/agent/self/test/protected.test.ts',
    'packages/sandbox/workspace-host/test/fs.test.ts',
    'packages/evals/evals/test/session.test.ts',
    'packages/evals/evals/test/crafted-driver.ts',
    'packages/evals/evals/test/project-tools.test.ts',
    // the tests of containment
    'packages/hosts/host-node/test-node/containment.test.ts',
    'packages/hosts/host-node/test/realm-python-escape.test.ts',
    // packages/ui/design/** or packages/providers/** and **/package.json, **/tsconfig.json
    'packages/ui/design/package.json',
    'packages/ui/design/tsconfig.json',
    'packages/providers/provider-openai/package.json',
    // tools/src/workspace/** and the entries for the files that build a fetch or confine a note
    'packages/agent/tools/src/workspace/exec-tools.ts',
    'packages/agent/tools/src/workspace/memory-tools.ts',
    // packages/ui/ui-web/src/** or static/** and the client's credentials
    'packages/ui/ui-web/src/dom/main.ts',
    'packages/ui/ui-web/src/dom/api.ts',
    'packages/ui/ui-web/src/dom/channel-api.ts',
    'packages/ui/ui-web/src/pure/sse.ts',
    'packages/ui/ui-web/static/index.html',
    // docs/** and the review records
    'docs/SECURITY-REVIEW.md',
    'docs/reviews/2027-CODE-REVIEW.md',
  ];
  for (const path of both) {
    assert.ok(AGENT_WRITABLE.some((entry) => agentAccessOf([entry], [], path) !== 'None'), `${path} is on the writable list`);
    assert.equal(protectionOf(PROTECTED_PATHS, path).kind, 'Protected', path);
    assert.equal(writable(path), false, path);
  }
  // The evaluation harness is refused outright, its newest files with the rest.
  for (const path of ['packages/evals/evals/protected/harness/measured.ts', 'packages/evals/evals/protected/harness/scripted-relay.ts', 'packages/evals/evals/test/crafted-driver.ts']) {
    const protection = protectionOf(PROTECTED_PATHS, path);
    assert.ok(protection.kind === 'Protected' && protection.agent === 'Refused', path);
    assert.equal(access(path), 'None', path);
  }
  const named = notAgentWritable(AGENT_WRITABLE, PROTECTED_PATHS, [{ path: 'docs/DESIGN.md', change: 'Modified' }]);
  assert.deepEqual(named, [{ path: 'docs/DESIGN.md', covers: ['self-improvement rules'], addOnly: false }]);
});

test('18.4: every path protected before the agent-writable list is protected still, and none is writable', () => {
  for (const [pattern, agent] of PROTECTED_BEFORE) {
    const entry = PROTECTED_PATHS.find((candidate) => candidate.pattern === pattern);
    assert.ok(entry !== undefined, `the entry "${pattern}" is still on the list`);
    // Refused stays refused; NeedsOwner may only have become Refused.
    if (agent === 'Refused') assert.equal(entry.agent, 'Refused', pattern);
    const path = instance(pattern);
    assert.equal(protectionOf(PROTECTED_PATHS, path).kind, 'Protected', path);
    assert.equal(writable(path), false, path);
  }
  assert.ok(PROTECTED_PATHS.length >= PROTECTED_BEFORE.length);
});

test('18.4: the files that grant or check access in a writable directory, and the review records, are protected and not writable', () => {
  for (const [pattern, path] of PROTECTED_SINCE) {
    const entry = PROTECTED_PATHS.find((candidate) => candidate.pattern === pattern);
    assert.ok(entry !== undefined, `the entry "${pattern}" is on the list`);
    assert.equal(entry.agent, 'NeedsOwner', pattern);
    assert.equal(protectionOf(PROTECTED_PATHS, path).kind, 'Protected', path);
    assert.equal(access(path), 'None', path);
    assert.equal(access(instance(pattern)), 'None', instance(pattern));
  }
});

test('18.4, X9: both lists are protected themselves, and so is the matcher they are read with', () => {
  for (const path of [
    'packages/agent/self/src/protected-paths/agent-writable.ts',
    'packages/agent/self/src/protected-paths/protected-paths.ts',
    'packages/agent/self/src/protected-paths/protected.ts',
    'packages/agent/core/src/control/protection.ts',
    'packages/agent/core/src/control/protected-zones.ts',
  ]) {
    assert.equal(protectionOf(PROTECTED_PATHS, path).kind, 'Protected', path);
    assert.equal(writable(path), false, path);
  }
});

test('18.4: every writable entry says why the agent may change it, and none is written twice', () => {
  const seen = new Set<string>();
  for (const entry of AGENT_WRITABLE) {
    assert.ok(entry.effect === 'Write' || entry.effect === 'CreateOnly', entry.pattern);
    assert.notEqual(entry.why.trim(), '', entry.pattern);
    assert.equal(seen.has(entry.pattern), false, entry.pattern);
    seen.add(entry.pattern);
  }
});

test('18.4: a protected entry covers a path in any letter case and composition; a writable entry only in its own', () => {
  // On a case-insensitive file system these name the protected files; the CI check and the checkout read them so too.
  for (const path of ['DOCS/DESIGN.md', 'docs/design.md', 'Packages/Agent/Core/src/agent/agent.ts', 'docs/notes/SECURITY-ReViEw.md', '.GITHUB/workflows/ci.yml']) {
    assert.equal(protectionOf(PROTECTED_PATHS, path).kind, 'Protected', path);
    assert.equal(access(path), 'None', path);
  }
  // A name composed another way (é as one character or as e and its accent) is the same name.
  assert.equal(protectionOf(PROTECTED_PATHS, 'docs/notes/résumé-review.md').kind, 'Protected');
  assert.equal(protectionOf(PROTECTED_PATHS, 'docs/notes/résumé-REVIEW.md').kind, 'Protected');
  // Allowing is read narrowly: the writable entry for the providers covers its own spelling only.
  assert.equal(access('packages/providers/provider-anthropic/src/index.ts'), 'Write');
  assert.equal(access('Packages/providers/provider-anthropic/src/index.ts'), 'None');
});
