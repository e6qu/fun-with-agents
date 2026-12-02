import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PROTECTED_PATHS, matchesPattern, protectedAmong, protectionOf, repositoryPath } from '../src/index.ts';

const agentOf = (path: string): string => {
  const found = protectionOf(PROTECTED_PATHS, path);
  return found.kind === 'Protected' ? found.agent : 'Unprotected';
};

test('a pattern matches whole segments: * within one, ** across any number (18.4)', () => {
  assert.equal(matchesPattern('packages/egress/**', 'packages/egress/src/proxy/proxy.ts'), true);
  assert.equal(matchesPattern('packages/egress/**', 'packages/egress'), true);
  assert.equal(matchesPattern('packages/egress/**', 'packages/egress-notes/a.ts'), false);
  assert.equal(matchesPattern('packages/*/src/**', 'packages/tools/src/a/b.ts'), true);
  assert.equal(matchesPattern('packages/*/src/**', 'packages/tools/test/a.ts'), false);
  assert.equal(matchesPattern('**/*.lock', 'a/b/Cargo.lock'), true);
  assert.equal(matchesPattern('**/*.lock', 'Cargo.lock'), true);
  assert.equal(matchesPattern('**/*.lock', 'Cargo.lock.txt'), false);
  assert.equal(matchesPattern('packages/host-node/src/realm*.ts', 'packages/host-node/src/realm-main.ts'), true);
  assert.equal(matchesPattern('packages/host-node/src/realm*.ts', 'packages/host-node/src/unrealm.ts'), false);
  assert.equal(matchesPattern('**/held-out/**', 'packages/evals/held-out/task-1.json'), true);
  assert.equal(matchesPattern('a*b*c', 'abc'), true);
  assert.equal(matchesPattern('a*b*c', 'ab'), false);
});

test('a path is compared in one form, and one that climbs out of the repository is protected, not guessed at (18.4)', () => {
  assert.deepEqual(repositoryPath('./packages//egress/./src/proxy/proxy.ts'), { kind: 'Path', segments: ['packages', 'egress', 'src', 'proxy', 'proxy.ts'] });
  assert.equal(agentOf('./packages//egress/./src/proxy/proxy.ts'), 'NeedsOwner');
  assert.equal(agentOf('packages\\egress\\src\\proxy\\proxy.ts'), 'NeedsOwner');
  assert.equal(agentOf('packages/tools/../egress/src/proxy/proxy.ts'), 'Refused');
  assert.equal(agentOf(''), 'Refused');
});

test('the list of protected paths is itself on the list (18.4, X9)', () => {
  assert.equal(agentOf('packages/self/src/protected-paths/protected-paths.ts'), 'NeedsOwner');
  assert.equal(agentOf('packages/self/src/protected-paths/protected.ts'), 'NeedsOwner');
});

test('the list covers what design 18.4 names (X8, X9)', () => {
  const needsOwner = [
    // policy
    'packages/core/src/control/policy.ts',
    // policy enforcement: the counters the bounds are checked against
    'packages/core/src/agent/agent-apply.ts',
    // containment
    'packages/workspace-core/src/vfs.ts',
    'packages/workspace-host/src/realm.ts',
    'packages/host-node/src/realm/realm.ts',
    'packages/host-node/src/realm/realm-options.ts',
    'packages/host-node/src/hosts/deno-host.ts',
    'packages/host-node/src/hosts/node-host.ts',
    'packages/host-node/src/cli/deno-launch.ts',
    'packages/host-node/src/sandbox/sandbox-process.ts',
    'packages/host-node/src/sandbox/sandbox-launch.ts',
    'packages/host-browser/src/web/realm-worker.ts',
    'packages/host-browser/src/node/dev-server.ts',
    'packages/host-cloudflare/src/workspace/workspace-worker.ts',
    'packages/host-cloudflare/src/agent/facet-realm.ts',
    'packages/host-cloudflare/src/egress/egress-worker.ts',
    'packages/host-cloudflare/src/store/journal-store.ts',
    'packages/host-wasmtime/host/host.py',
    'packages/host-wasmtime/wit/world.wit',
    'packages/host-wasmtime/src/guest/agent.ts',
    'packages/wasm-tools/src/quickjs/quickjs.ts',
    'packages/python/src/index.ts',
    // sandbox parameters
    'packages/core/src/domain/params.ts',
    'packages/core/src/control/bounds.ts',
    // hooks
    'packages/core/src/control/hooks.ts',
    'packages/ext/src/hooks/hooks.ts',
    'packages/runtime/src/session/egress-hooks.ts',
    'packages/egress/src/proxy/gated.ts',
    'packages/core/src/control/decisions.ts',
    'packages/core/src/control/decision-state.ts',
    'packages/runtime/src/decisions/systemone.ts',
    'packages/runtime/src/config/decisions-config.ts',
    // egress
    'packages/egress/src/pure/rules.ts',
    'packages/core/src/domain/egress.ts',
    // section 18's own rules
    'docs/DESIGN.md',
    'packages/self/src/proposal/proposal.ts',
    'packages/self/src/review/review.ts',
    'packages/runtime/src/improve/service.ts',
    // budgets (their targets are in the self-manifest)
    'packages/self/src/manifest/manifest.ts',
    // the configuration schema
    'packages/runtime/src/config/config.ts',
    'examples/config.claude.json',
    'packages/codec/src/wire/domain.ts',
    'packages/codec/src/combinators/codec.ts',
    // the dependency allowlist and lockfiles
    'package.json',
    'packages/tools/package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'packages/python/pins.json',
    'tsconfig.json',
  ];
  for (const path of needsOwner) assert.equal(agentOf(path), 'NeedsOwner', path);

  // X12: the harness, graders, held-out tasks, their results and CI are outside the agent's write access too.
  const refused = [
    'packages/evals/src/scripted/scripted.ts',
    'packages/evals/test/session.test.ts',
    'packages/evals/held-out/tasks/one.json',
    'evals/held-out/one.json',
    'anywhere/heldout/one.json',
    'packages/evals/eval-results/run-1.json',
    '.github/workflows/ci.yml',
    'scripts/check-core.ts',
    'scripts/measure-bundles.ts',
    // The evaluators that ask for and read a proposal's evidence (17.3).
    'packages/runtime/src/evaluation/github-actions.ts',
    'packages/host-node/src/evaluation/local.ts',
  ];
  for (const path of refused) assert.equal(agentOf(path), 'Refused', path);
});

test('ordinary source is not protected, and every entry of the list says which part of 18.4 it covers', () => {
  for (const path of ['packages/tools/src/workspace/file-tools.ts', 'packages/core/src/agent/render.ts', 'packages/tools/test/regressions/bug-1.test.ts', 'README.md']) assert.equal(agentOf(path), 'Unprotected', path);
  for (const entry of PROTECTED_PATHS) assert.notEqual(entry.covers.trim(), '', entry.pattern);
});

test('the protected paths among a change are named with what they cover, and one refusal is enough to refuse (18.4)', () => {
  const touches = protectedAmong(PROTECTED_PATHS, ['packages/tools/src/a.ts', 'packages/egress/src/proxy/proxy.ts', 'packages/evals/package.json']);
  assert.deepEqual(touches, [
    { path: 'packages/egress/src/proxy/proxy.ts', agent: 'NeedsOwner', covers: ['egress'] },
    // Covered twice: as part of the harness, which refuses, and as a package manifest.
    { path: 'packages/evals/package.json', agent: 'Refused', covers: ['evaluation harness and graders', 'dependencies'] },
  ]);
});

test('M6: the code that applies the policy to every call needs the owner, like the policy itself (owner, 2026-12-01)', () => {
  const enforcing = [
    'packages/core/src/agent/agent.ts',
    'packages/core/src/control/authorize.ts',
    'packages/core/src/base/brand.ts',
    'packages/tools/src/registry/definition.ts',
    'packages/ext/src/mcp/admission.ts',
    'packages/runtime/src/session/session.ts',
    'packages/host-node/src/session/assemble-session.ts',
    'packages/runtime/src/realm/realm-client.ts',
    'packages/host-node/src/cli/cli-relay.ts',
  ];
  for (const path of enforcing) assert.equal(agentOf(path), 'NeedsOwner', path);
  for (const path of enforcing) assert.ok(protectedAmong(PROTECTED_PATHS, [path])[0]?.covers.includes('policy enforcement'), path);
});

test('18.4: the code that builds the proxy, hands it the environment and the transport, and restores its budgets needs the owner as egress', () => {
  const egress = [
    'packages/host-node/src/session/open-session.ts',
    'packages/host-node/src/cli/cli-main.ts',
    'packages/host-node/src/cli/deno-environment.ts',
    'packages/runtime/src/session/usage.ts',
  ];
  for (const path of egress) assert.equal(agentOf(path), 'NeedsOwner', path);
  for (const path of egress) assert.ok(protectedAmong(PROTECTED_PATHS, [path])[0]?.covers.includes('egress'), path);
});
