// The protected paths (18.4, X8, X9, X12). This file is the list: data only.
// It is itself protected (the `packages/self/**` entry), so changing what is
// protected needs the owner.
//
// A pattern is a repository path. `*` stands for any run of characters within
// one segment; a segment that is exactly `**` stands for any number of
// segments, none included.
//
// `NeedsOwner`: a pull request touching the path is marked and needs the owner.
// `Refused`: also outside the agent's write access (X12), so the proposal flow
// refuses a change that touches it; a person's pull request is still marked.

export interface ProtectedEntry {
  readonly pattern: string;
  /** Which part of design 18.4 the path belongs to. */
  readonly covers: string;
  readonly agent: 'NeedsOwner' | 'Refused';
}

export const PROTECTED_PATHS: readonly ProtectedEntry[] = [
  // Policy enforcement (owner's decision, 2026-12-01, after M6 of docs/SECURITY-REVIEW.md):
  // the code that applies the policy to every call, not only the policy itself. These are
  // existing files the agent's proposals could change unlabelled before; a change to any of
  // them now needs the owner, like a change to the policy.
  { pattern: 'packages/core/src/agent/agent.ts', covers: 'policy enforcement', agent: 'NeedsOwner' },
  // The counters every bound is checked against: tokens, spend, reservations, model turns and spawns.
  { pattern: 'packages/core/src/agent/agent-apply.ts', covers: 'policy enforcement', agent: 'NeedsOwner' },
  { pattern: 'packages/core/src/control/**', covers: 'policy enforcement', agent: 'NeedsOwner' },
  { pattern: 'packages/core/src/base/brand.ts', covers: 'policy enforcement', agent: 'NeedsOwner' },
  { pattern: 'packages/tools/src/registry/**', covers: 'policy enforcement', agent: 'NeedsOwner' },
  { pattern: 'packages/ext/**', covers: 'policy enforcement', agent: 'NeedsOwner' },
  { pattern: 'packages/runtime/src/session/session.ts', covers: 'policy enforcement', agent: 'NeedsOwner' },
  { pattern: 'packages/host-node/src/session/assemble-session.ts', covers: 'policy enforcement', agent: 'NeedsOwner' },
  { pattern: 'packages/runtime/src/realm/**', covers: 'policy enforcement', agent: 'NeedsOwner' },
  { pattern: 'packages/host-node/src/cli/cli-relay.ts', covers: 'policy enforcement', agent: 'NeedsOwner' },
  // Policy.
  { pattern: 'packages/core/src/control/policy.ts', covers: 'policy', agent: 'NeedsOwner' },
  { pattern: 'packages/core/src/control/policy-types.ts', covers: 'policy', agent: 'NeedsOwner' },
  { pattern: 'packages/core/src/domain/extensions.ts', covers: 'policy', agent: 'NeedsOwner' },
  // Containment: the sandbox and everything that runs untrusted code.
  { pattern: 'packages/workspace-core/**', covers: 'containment', agent: 'NeedsOwner' },
  { pattern: 'packages/workspace-host/**', covers: 'containment', agent: 'NeedsOwner' },
  { pattern: 'packages/wasm-tools/**', covers: 'containment', agent: 'NeedsOwner' },
  { pattern: 'packages/codemode/**', covers: 'containment', agent: 'NeedsOwner' },
  { pattern: 'packages/python/**', covers: 'containment', agent: 'NeedsOwner' },
  { pattern: 'packages/host-node/src/realm/**', covers: 'containment', agent: 'NeedsOwner' },
  { pattern: 'packages/host-node/src/hosts/**', covers: 'containment', agent: 'NeedsOwner' },
  { pattern: 'packages/host-node/src/cli/deno-launch.ts', covers: 'containment', agent: 'NeedsOwner' },
  // A named sandbox's process starts the shared realm confined, and its socket is the boundary between sessions (section 28).
  { pattern: 'packages/host-node/src/sandbox/**', covers: 'containment', agent: 'NeedsOwner' },
  { pattern: 'packages/host-browser/**', covers: 'containment', agent: 'NeedsOwner' },
  // The Cloudflare host: the facet's containment and its check (S6), the journal behind S4, the egress Worker.
  { pattern: 'packages/host-cloudflare/**', covers: 'containment', agent: 'NeedsOwner' },
  // The wasmtime host: which databases and which WASI interfaces each component is given, and the agent's one way out.
  { pattern: 'packages/host-wasmtime/**', covers: 'containment', agent: 'NeedsOwner' },
  { pattern: 'packages/runtime/src/realm/realm-protocol.ts', covers: 'containment', agent: 'NeedsOwner' },
  // Sandbox parameters and bounds.
  { pattern: 'packages/core/src/domain/params.ts', covers: 'sandbox parameters', agent: 'NeedsOwner' },
  { pattern: 'packages/core/src/control/bounds.ts', covers: 'sandbox parameters', agent: 'NeedsOwner' },
  // Hooks.
  { pattern: 'packages/core/src/control/hooks.ts', covers: 'hooks', agent: 'NeedsOwner' },
  { pattern: 'packages/ext/src/hooks/hooks.ts', covers: 'hooks', agent: 'NeedsOwner' },
  // The egress hooks on the requests a tool, a model call or a judge makes inside one effect (26.3, M7).
  { pattern: 'packages/runtime/src/session/egress-hooks.ts', covers: 'hooks', agent: 'NeedsOwner' },
  // Decision hooks are hooks (27.4): what an answer may do, when it is acted on, and what the service is shown.
  { pattern: 'packages/core/src/control/decisions.ts', covers: 'hooks', agent: 'NeedsOwner' },
  { pattern: 'packages/core/src/control/decision-state.ts', covers: 'hooks', agent: 'NeedsOwner' },
  { pattern: 'packages/runtime/src/decisions/**', covers: 'hooks', agent: 'NeedsOwner' },
  // Egress.
  { pattern: 'packages/egress/**', covers: 'egress', agent: 'NeedsOwner' },
  { pattern: 'packages/core/src/domain/egress.ts', covers: 'egress', agent: 'NeedsOwner' },
  // Where the session's proxy is built and what it is given: the secrets' source and the transport.
  { pattern: 'packages/host-node/src/session/open-session.ts', covers: 'egress', agent: 'NeedsOwner' },
  { pattern: 'packages/host-node/src/cli/cli-main.ts', covers: 'egress', agent: 'NeedsOwner' },
  // Which environment variables the vendors' SDKs can read on Deno: the secrets live in the environment.
  { pattern: 'packages/host-node/src/cli/deno-environment.ts', covers: 'egress', agent: 'NeedsOwner' },
  // The egress usage a reopened session continues its budgets from (E9).
  { pattern: 'packages/runtime/src/session/usage.ts', covers: 'egress', agent: 'NeedsOwner' },
  // Section 18's own rules: records, modes, the proposal flow, self-review, and this list.
  { pattern: 'packages/self/**', covers: 'self-improvement rules', agent: 'NeedsOwner' },
  { pattern: 'packages/runtime/src/improve/**', covers: 'self-improvement rules', agent: 'NeedsOwner' },
  { pattern: 'docs/DESIGN.md', covers: 'self-improvement rules', agent: 'NeedsOwner' },
  // The evaluation harness, graders, result logs and held-out tasks (X12).
  { pattern: 'packages/evals/**', covers: 'evaluation harness and graders', agent: 'Refused' },
  { pattern: 'evals/**', covers: 'evaluation harness and graders', agent: 'Refused' },
  { pattern: '**/held-out/**', covers: 'held-out tasks', agent: 'Refused' },
  { pattern: '**/heldout/**', covers: 'held-out tasks', agent: 'Refused' },
  { pattern: '**/eval-results/**', covers: 'evaluation results', agent: 'Refused' },
  // How a proposal's evidence is asked for and read (17.3): the evaluators the command line builds. An agent that
  // could change these could change what its next change is judged by.
  { pattern: 'packages/runtime/src/evaluation/**', covers: 'evaluation harness and graders', agent: 'Refused' },
  { pattern: 'packages/host-node/src/evaluation/**', covers: 'evaluation harness and graders', agent: 'Refused' },
  // CI configuration and the scripts CI runs.
  { pattern: '.github/**', covers: 'CI configuration', agent: 'Refused' },
  { pattern: 'scripts/**', covers: 'CI configuration', agent: 'Refused' },
  { pattern: 'tsconfig.json', covers: 'CI configuration', agent: 'NeedsOwner' },
  { pattern: '**/tsconfig.json', covers: 'CI configuration', agent: 'NeedsOwner' },
  // Budgets: the targets are in packages/self (above); the measuring script is in scripts (above).
  // The configuration schema and the examples generated from it.
  { pattern: 'packages/runtime/src/config/config.ts', covers: 'configuration schema', agent: 'NeedsOwner' },
  { pattern: 'packages/runtime/src/config/decisions-config.ts', covers: 'configuration schema', agent: 'NeedsOwner' },
  // The codecs and combinators the configuration is parsed with: changing one changes what the configuration accepts.
  { pattern: 'packages/codec/src/wire/**', covers: 'configuration schema', agent: 'NeedsOwner' },
  { pattern: 'packages/codec/src/combinators/**', covers: 'configuration schema', agent: 'NeedsOwner' },
  { pattern: 'examples/**', covers: 'configuration schema', agent: 'NeedsOwner' },
  // The dependency allowlist and lockfiles.
  { pattern: 'package.json', covers: 'dependencies', agent: 'NeedsOwner' },
  { pattern: '**/package.json', covers: 'dependencies', agent: 'NeedsOwner' },
  { pattern: 'pnpm-lock.yaml', covers: 'dependencies', agent: 'NeedsOwner' },
  { pattern: 'pnpm-workspace.yaml', covers: 'dependencies', agent: 'NeedsOwner' },
  { pattern: '.npmrc', covers: 'dependencies', agent: 'NeedsOwner' },
  { pattern: '**/pins.json', covers: 'dependencies', agent: 'NeedsOwner' },
  { pattern: '**/*.lock', covers: 'dependencies', agent: 'NeedsOwner' },
  { pattern: '**/*.sha256', covers: 'dependencies', agent: 'NeedsOwner' },
];
