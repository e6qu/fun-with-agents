import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PROTECTED_PATHS, matchesPattern, protectedAmong, protectionOf, repositoryPath } from '../src/index.ts';

const agentOf = (path: string): string => {
  const found = protectionOf(PROTECTED_PATHS, path);
  return found.kind === 'Protected' ? found.agent : 'Unprotected';
};

test('a pattern matches whole segments: * within one, ** across any number (18.4)', () => {
  assert.equal(matchesPattern('packages/egress/egress/**', 'packages/egress/egress/src/proxy/proxy.ts'), true);
  assert.equal(matchesPattern('packages/egress/egress/**', 'packages/egress/egress'), true);
  assert.equal(matchesPattern('packages/egress/egress/**', 'packages/egress/egress-notes/a.ts'), false);
  assert.equal(matchesPattern('packages/*/*/src/**', 'packages/agent/tools/src/a/b.ts'), true);
  assert.equal(matchesPattern('packages/*/*/src/**', 'packages/agent/tools/test/a.ts'), false);
  assert.equal(matchesPattern('**/*.lock', 'a/b/Cargo.lock'), true);
  assert.equal(matchesPattern('**/*.lock', 'Cargo.lock'), true);
  assert.equal(matchesPattern('**/*.lock', 'Cargo.lock.txt'), false);
  assert.equal(matchesPattern('packages/hosts/host-node/src/realm*.ts', 'packages/hosts/host-node/src/realm-main.ts'), true);
  assert.equal(matchesPattern('packages/hosts/host-node/src/realm*.ts', 'packages/hosts/host-node/src/unrealm.ts'), false);
  assert.equal(matchesPattern('**/held-out/**', 'packages/evals/evals/held-out/task-1.json'), true);
  assert.equal(matchesPattern('a*b*c', 'abc'), true);
  assert.equal(matchesPattern('a*b*c', 'ab'), false);
});

test('a path is compared in one form, and one that climbs out of the repository is protected, not guessed at (18.4)', () => {
  assert.deepEqual(repositoryPath('./packages//egress/egress/./src/proxy/proxy.ts'), { kind: 'Path', segments: ['packages', 'egress', 'egress', 'src', 'proxy', 'proxy.ts'] });
  assert.equal(agentOf('./packages//egress/egress/./src/proxy/proxy.ts'), 'NeedsOwner');
  assert.equal(agentOf('packages\\egress\\egress\\src\\proxy\\proxy.ts'), 'NeedsOwner');
  assert.equal(agentOf('packages/agent/tools/../../egress/egress/src/proxy/proxy.ts'), 'Refused');
  assert.equal(agentOf(''), 'Refused');
});

test('the list of protected paths is itself on the list (18.4, X9)', () => {
  assert.equal(agentOf('packages/agent/self/src/protected-paths/protected-paths.ts'), 'NeedsOwner');
  assert.equal(agentOf('packages/agent/self/src/protected-paths/protected.ts'), 'NeedsOwner');
});

test('the list covers what design 18.4 names (X8, X9)', () => {
  const needsOwner = [
    // policy
    'packages/agent/core/src/control/policy.ts',
    // what `fwa policy` shows a configuration grants (Y2)
    'packages/agent/runtime/src/config/policy-report.ts',
    'packages/hosts/host-node/src/cli/cli-policy.ts',
    // policy enforcement: the counters the bounds are checked against
    'packages/agent/core/src/agent/agent-apply.ts',
    // containment
    'packages/sandbox/workspace-core/src/vfs.ts',
    'packages/sandbox/workspace-host/src/realm.ts',
    'packages/hosts/host-node/src/realm/realm.ts',
    'packages/hosts/host-node/src/realm/realm-options.ts',
    'packages/hosts/host-node/src/hosts/deno-host.ts',
    'packages/hosts/host-node/src/hosts/node-host.ts',
    'packages/hosts/host-node/src/cli/deno-launch.ts',
    'packages/hosts/host-node/src/sandbox/sandbox-process.ts',
    'packages/hosts/host-node/src/sandbox/sandbox-launch.ts',
    // a local checkout (30.1, 30.4, PJ1): what reads the user's directory, and what moves the agent's workspace
    'packages/hosts/host-node/src/project/scan.ts',
    'packages/hosts/host-node/src/project/export.ts',
    'packages/hosts/host-node/src/cli/cli-project.ts',
    'packages/agent/runtime/src/project/project.ts',
    // C1: who may own a named sandbox, and the check of a deployed confinement (30.7)
    'packages/hosts/host-node/src/sandbox/sandbox-ownership.ts',
    'packages/hosts/host-node/src/sandbox/sandbox-verify.ts',
    'packages/hosts/host-node/src/sandbox/verify-probe.ts',
    'packages/agent/ports/src/realm/realm-protocol.ts',
    'packages/hosts/host-browser/src/web/realm-worker.ts',
    'packages/hosts/host-browser/src/node/dev-server.ts',
    'packages/hosts/host-cloudflare/src/workspace/workspace-worker.ts',
    'packages/hosts/host-cloudflare/src/agent/facet-realm.ts',
    'packages/hosts/host-cloudflare/src/egress/egress-worker.ts',
    'packages/hosts/host-cloudflare/src/store/journal-store.ts',
    'packages/hosts/host-wasmtime/host/host.py',
    'packages/hosts/host-wasmtime/wit/world.wit',
    'packages/hosts/host-wasmtime/src/guest/agent.ts',
    'packages/sandbox/wasm-tools/src/quickjs/quickjs.ts',
    'packages/sandbox/python/src/index.ts',
    // sandbox parameters
    'packages/agent/core/src/domain/params.ts',
    'packages/agent/core/src/control/bounds.ts',
    // hooks
    'packages/agent/core/src/control/hooks.ts',
    'packages/agent/ext/src/hooks/hooks.ts',
    'packages/agent/runtime/src/session/egress-hooks.ts',
    'packages/egress/egress/src/proxy/gated.ts',
    'packages/agent/core/src/control/decisions.ts',
    'packages/agent/core/src/control/decision-state.ts',
    'packages/agent/runtime/src/decisions/systemone.ts',
    'packages/agent/runtime/src/config/decisions-config.ts',
    'packages/agent/runtime/src/config/hooks-config.ts',
    'packages/hosts/host-node/src/session/node-config.ts',
    // egress
    'packages/egress/egress/src/pure/rules.ts',
    // D53: the whole egress component, so a package added beside the proxy is covered too.
    'packages/egress/relay-tools/src/a.ts',
    'packages/agent/core/src/domain/egress.ts',
    // section 18's own rules
    'docs/DESIGN.md',
    'packages/agent/self/src/proposal/proposal.ts',
    'packages/agent/self/src/review/review.ts',
    'packages/agent/runtime/src/improve/service.ts',
    // budgets (their targets are in the self-manifest)
    'packages/agent/self/src/manifest/manifest.ts',
    // the configuration schema
    'packages/agent/runtime/src/config/config.ts',
    'examples/config.claude.json',
    'packages/agent/codec/src/wire/domain.ts',
    'packages/agent/codec/src/combinators/codec.ts',
    // the dependency allowlist and lockfiles
    'package.json',
    'packages/agent/tools/package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'packages/sandbox/python/pins.json',
    'tsconfig.json',
  ];
  for (const path of needsOwner) assert.equal(agentOf(path), 'NeedsOwner', path);

  // X12: the harness, graders, held-out tasks, their results and CI are outside the agent's write access too.
  const refused = [
    'packages/evals/evals/src/scripted/scripted.ts',
    'packages/evals/evals/test/session.test.ts',
    'packages/evals/evals/held-out/tasks/one.json',
    'evals/held-out/one.json',
    'anywhere/heldout/one.json',
    'packages/evals/evals/eval-results/run-1.json',
    // D53: the whole evaluation component, so a package added beside the harness is covered too.
    'packages/evals/graders-extra/src/a.ts',
    '.github/workflows/ci.yml',
    'scripts/check-core.ts',
    'scripts/measure-bundles.ts',
    // The evaluators that ask for and read a proposal's evidence (17.3).
    'packages/agent/runtime/src/evaluation/github-actions.ts',
    'packages/hosts/host-node/src/evaluation/local.ts',
  ];
  for (const path of refused) assert.equal(agentOf(path), 'Refused', path);
});

test('ordinary source is not protected, and every entry of the list says which part of 18.4 it covers', () => {
  for (const path of ['packages/agent/tools/src/workspace/file-tools.ts', 'packages/agent/core/src/agent/render.ts', 'packages/agent/tools/test/regressions/bug-1.test.ts', 'README.md']) assert.equal(agentOf(path), 'Unprotected', path);
  for (const entry of PROTECTED_PATHS) assert.notEqual(entry.covers.trim(), '', entry.pattern);
});

test('the protected paths among a change are named with what they cover, and one refusal is enough to refuse (18.4)', () => {
  const touches = protectedAmong(PROTECTED_PATHS, ['packages/agent/tools/src/a.ts', 'packages/egress/egress/src/proxy/proxy.ts', 'packages/evals/evals/package.json']);
  assert.deepEqual(touches, [
    { path: 'packages/egress/egress/src/proxy/proxy.ts', agent: 'NeedsOwner', covers: ['egress'] },
    // Covered twice: as part of the harness, which refuses, and as a package manifest.
    { path: 'packages/evals/evals/package.json', agent: 'Refused', covers: ['evaluation harness and graders', 'dependencies'] },
  ]);
});

test('M6: the code that applies the policy to every call needs the owner, like the policy itself (owner, 2026-12-01)', () => {
  const enforcing = [
    'packages/agent/core/src/agent/agent.ts',
    'packages/agent/core/src/control/authorize.ts',
    'packages/agent/core/src/base/brand.ts',
    'packages/agent/tools/src/registry/definition.ts',
    'packages/agent/ext/src/mcp/admission.ts',
    'packages/agent/runtime/src/session/session.ts',
    'packages/agent/runtime/src/session/agent-binding.ts',
    'packages/hosts/host-node/src/session/assemble-session.ts',
    'packages/agent/runtime/src/realm/realm-client.ts',
    'packages/hosts/host-node/src/cli/cli-relay.ts',
  ];
  for (const path of enforcing) assert.equal(agentOf(path), 'NeedsOwner', path);
  for (const path of enforcing) assert.ok(protectedAmong(PROTECTED_PATHS, [path])[0]?.covers.includes('policy enforcement'), path);
});

test('18.4: the code that builds the proxy, hands it the environment and the transport, and restores its budgets needs the owner as egress', () => {
  const egress = [
    'packages/hosts/host-node/src/session/open-session.ts',
    'packages/hosts/host-node/src/cli/cli-main.ts',
    'packages/hosts/host-node/src/cli/deno-environment.ts',
    'packages/agent/runtime/src/session/usage.ts',
  ];
  for (const path of egress) assert.equal(agentOf(path), 'NeedsOwner', path);
  for (const path of egress) assert.ok(protectedAmong(PROTECTED_PATHS, [path])[0]?.covers.includes('egress'), path);
});

test('24.4: the code that keeps a ChatGPT sign-in, and signs in, needs the owner as egress', () => {
  const signIn = [
    'packages/hosts/host-node/src/sign-in/sign-in-store.ts',
    'packages/hosts/host-node/src/sign-in/chatgpt-protocol.ts',
    'packages/hosts/host-node/src/cli/cli-login.ts',
  ];
  for (const path of signIn) assert.equal(agentOf(path), 'NeedsOwner', path);
  for (const path of signIn) assert.ok(protectedAmong(PROTECTED_PATHS, [path])[0]?.covers.includes('egress'), path);
});

test('30.3: the code that starts the configured turn-end command on the host needs the owner, as containment', () => {
  const path = 'packages/hosts/host-node/src/cli/turn-end.ts';
  assert.equal(agentOf(path), 'NeedsOwner');
  assert.ok(protectedAmong(PROTECTED_PATHS, [path])[0]?.covers.includes('containment'));
});

test('32.5, D58: the code that runs the user\'s terminal commands in the realm needs the owner, as containment', () => {
  const path = 'packages/agent/runtime/src/terminal/terminals.ts';
  assert.equal(agentOf(path), 'NeedsOwner');
  assert.ok(protectedAmong(PROTECTED_PATHS, [path])[0]?.covers.includes('containment'));
});

test('18.4, 29.4: the two servers another agent reaches this one through need the owner: mcp serve as policy enforcement, egress serve as egress', () => {
  const served = [
    ['packages/hosts/host-node/src/cli/cli-mcp.ts', 'policy enforcement'],
    ['packages/hosts/host-node/src/mcp/mcp-bridge.ts', 'policy enforcement'],
    ['packages/hosts/host-node/src/mcp/mcp-stdio-server.ts', 'policy enforcement'],
    ['packages/hosts/host-node/src/cli/cli-egress.ts', 'egress'],
    ['packages/hosts/host-node/src/egress/edge-ledger.ts', 'egress'],
    ['packages/hosts/host-node/src/egress/edge-hooks.ts', 'egress'],
    ['packages/egress/egress/src/edge/edge-server.ts', 'egress'],
  ] as const;
  for (const [path, covers] of served) {
    assert.equal(agentOf(path), 'NeedsOwner', path);
    assert.ok(protectedAmong(PROTECTED_PATHS, [path])[0]?.covers.includes(covers), path);
  }
});

test('18.4, 29.5: the ways a program drives a session (fwa rpc, fwa acp, their dialects) need the owner as policy enforcement, and a session fork as containment', () => {
  const driven = [
    ['packages/hosts/host-node/src/interop/acp/acp-agent.ts', 'policy enforcement'],
    ['packages/hosts/host-node/src/interop/pi/pi-rpc.ts', 'policy enforcement'],
    ['packages/hosts/host-node/src/interop/local-channel.ts', 'policy enforcement'],
    ['packages/hosts/host-node/src/cli/cli-rpc.ts', 'policy enforcement'],
    ['packages/hosts/host-node/src/cli/cli-acp.ts', 'policy enforcement'],
    ['packages/hosts/host-node/src/cli/cli-stdio.ts', 'policy enforcement'],
    ['packages/hosts/host-node/src/cli/cli-sessions.ts', 'containment'],
    // What `diff` shows, and which facts a write may assert: access decisions inside writable directories.
    ['packages/agent/tools/src/workspace/diff-tool.ts', 'policy enforcement'],
    ['packages/agent/facts/src/store/project-memory.ts', 'policy enforcement'],
  ] as const;
  for (const [path, covers] of driven) {
    assert.equal(agentOf(path), 'NeedsOwner', path);
    assert.ok(protectedAmong(PROTECTED_PATHS, [path])[0]?.covers.includes(covers), path);
  }
});
