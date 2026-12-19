// The protected paths (18.4, X8, X9, X12). This file is the list: data only.
// It is itself protected (the `packages/agent/self/**` entry), so changing what is
// protected needs the owner. An entry may be added or widened, never narrowed or
// removed.
//
// What the agent may write is decided by the agent-writable list
// (agent-writable.ts) with this one: a path both cover is protected, since deny
// beats allow, and a path neither covers is protected too.
//
// A pattern is a repository path. `*` stands for any run of characters within
// one segment; a segment that is exactly `**` stands for any number of
// segments, none included. An entry matches a path in any letter case and
// Unicode composition (`protectsSegments` in the core), so one pattern covers
// `docs/Review.md` and `docs/REVIEW.md` alike.
//
// To the agent every entry is read-only in its checkout, whatever the effect:
// it suggests a change there as a diff. A person's pull request touching any
// entry is marked and needs the owner.
// `NeedsOwner`: the owner reviews each change to it.
// `Refused`: never the agent's to write (X12): the evaluation harness, graders,
// held-out tasks, results, CI and the scripts CI runs.

export interface ProtectedEntry {
  readonly pattern: string;
  /** Which part of design 18.4 the path belongs to. */
  readonly covers: string;
  readonly agent: 'NeedsOwner' | 'Refused';
}

export const PROTECTED_PATHS: readonly ProtectedEntry[] = [
  // Policy enforcement (owner's decision after M6 of docs/SECURITY-REVIEW.md): the code that
  // applies the policy to every call, not only the policy itself. A change to any of it needs
  // the owner, like a change to the policy.
  { pattern: 'packages/agent/core/src/agent/agent.ts', covers: 'policy enforcement', agent: 'NeedsOwner' },
  // The counters every bound is checked against: tokens, spend, reservations, model turns and spawns.
  { pattern: 'packages/agent/core/src/agent/agent-apply.ts', covers: 'policy enforcement', agent: 'NeedsOwner' },
  { pattern: 'packages/agent/core/src/control/**', covers: 'policy enforcement', agent: 'NeedsOwner' },
  { pattern: 'packages/agent/core/src/base/brand.ts', covers: 'policy enforcement', agent: 'NeedsOwner' },
  { pattern: 'packages/agent/tools/src/registry/**', covers: 'policy enforcement', agent: 'NeedsOwner' },
  { pattern: 'packages/agent/ext/**', covers: 'policy enforcement', agent: 'NeedsOwner' },
  { pattern: 'packages/agent/runtime/src/session/session.ts', covers: 'policy enforcement', agent: 'NeedsOwner' },
  { pattern: 'packages/agent/runtime/src/session/agent-binding.ts', covers: 'policy enforcement', agent: 'NeedsOwner' },
  { pattern: 'packages/hosts/host-node/src/session/assemble-session.ts', covers: 'policy enforcement', agent: 'NeedsOwner' },
  { pattern: 'packages/agent/runtime/src/realm/**', covers: 'policy enforcement', agent: 'NeedsOwner' },
  { pattern: 'packages/hosts/host-node/src/cli/cli-relay.ts', covers: 'policy enforcement', agent: 'NeedsOwner' },
  // `fwa mcp serve` (29.4): which role's tools another agent is given, and the bridge that puts each of its calls through that role's policy.
  { pattern: 'packages/hosts/host-node/src/cli/cli-mcp.ts', covers: 'policy enforcement', agent: 'NeedsOwner' },
  { pattern: 'packages/hosts/host-node/src/mcp/**', covers: 'policy enforcement', agent: 'NeedsOwner' },
  // `fwa rpc` and `fwa acp` (29.5): the other ways a program drives a session. They open it with no token, since the
  // client started the process, and each dialect decides what a client's message may become. What ACP refuses (an
  // editor's permission answers, its MCP servers, its files and terminals) and what pi's dialect refuses (a shell of the
  // user's) are refused here; a change that took one would add to what the agent may do.
  { pattern: 'packages/hosts/host-node/src/interop/**', covers: 'policy enforcement', agent: 'NeedsOwner' },
  { pattern: 'packages/hosts/host-node/src/cli/cli-rpc.ts', covers: 'policy enforcement', agent: 'NeedsOwner' },
  { pattern: 'packages/hosts/host-node/src/cli/cli-acp.ts', covers: 'policy enforcement', agent: 'NeedsOwner' },
  { pattern: 'packages/hosts/host-node/src/cli/cli-stdio.ts', covers: 'policy enforcement', agent: 'NeedsOwner' },
  // What the code indexers are given to read: the files the agent's programs could read, no more.
  { pattern: 'packages/agent/tools/src/facts/facts-index.ts', covers: 'policy enforcement', agent: 'NeedsOwner' },
  // What `diff` shows the agent (30.3): the files its role may read, less the project's Hidden entries.
  { pattern: 'packages/agent/tools/src/workspace/diff-tool.ts', covers: 'policy enforcement', agent: 'NeedsOwner' },
  // Which facts a write may assert: the project's own predicates, never those of the system graphs, which are read-only.
  { pattern: 'packages/agent/facts/src/store/project-memory.ts', covers: 'policy enforcement', agent: 'NeedsOwner' },
  // Which paths an `apply_patch` changes, and which of them it must find present (PJ4, PJ5): policy checks each with its reach,
  // and the read-before-write guard covers the ones present. A patch that named fewer paths than it changes would pass both.
  { pattern: 'packages/agent/core/src/domain/patch.ts', covers: 'policy enforcement', agent: 'NeedsOwner' },
  // The tests that check containment and what `fwa policy` shows: a change that weakened one would hide a broken boundary.
  { pattern: 'packages/hosts/host-node/test*/containment.test.ts', covers: 'containment', agent: 'NeedsOwner' },
  { pattern: 'packages/hosts/host-node/test*/realm-python-escape.test.ts', covers: 'containment', agent: 'NeedsOwner' },
  { pattern: 'packages/hosts/host-node/test*/sandbox-*.test.ts', covers: 'containment', agent: 'NeedsOwner' },
  { pattern: 'packages/hosts/host-node/test*/cli-policy.test.ts', covers: 'policy', agent: 'NeedsOwner' },
  // Policy.
  { pattern: 'packages/agent/core/src/control/policy.ts', covers: 'policy', agent: 'NeedsOwner' },
  { pattern: 'packages/agent/core/src/control/policy-types.ts', covers: 'policy', agent: 'NeedsOwner' },
  { pattern: 'packages/agent/core/src/domain/extensions.ts', covers: 'policy', agent: 'NeedsOwner' },
  // What `fwa policy` shows the owner a configuration grants (Y2, 30.7): a change that hid a grant would hide it from the one person who decides.
  { pattern: 'packages/agent/runtime/src/config/policy-report.ts', covers: 'policy', agent: 'NeedsOwner' },
  { pattern: 'packages/hosts/host-node/src/cli/cli-policy.ts', covers: 'policy', agent: 'NeedsOwner' },
  // Containment: the sandbox and everything that runs untrusted code.
  { pattern: 'packages/sandbox/workspace-core/**', covers: 'containment', agent: 'NeedsOwner' },
  { pattern: 'packages/sandbox/workspace-host/**', covers: 'containment', agent: 'NeedsOwner' },
  { pattern: 'packages/sandbox/wasm-tools/**', covers: 'containment', agent: 'NeedsOwner' },
  { pattern: 'packages/agent/codemode/**', covers: 'containment', agent: 'NeedsOwner' },
  { pattern: 'packages/sandbox/python/**', covers: 'containment', agent: 'NeedsOwner' },
  { pattern: 'packages/hosts/host-node/src/realm/**', covers: 'containment', agent: 'NeedsOwner' },
  { pattern: 'packages/hosts/host-node/src/hosts/**', covers: 'containment', agent: 'NeedsOwner' },
  { pattern: 'packages/hosts/host-node/src/cli/deno-launch.ts', covers: 'containment', agent: 'NeedsOwner' },
  // The turn-end notice starts a program of the host's, outside every sandbox (30.3).
  { pattern: 'packages/hosts/host-node/src/cli/turn-end.ts', covers: 'containment', agent: 'NeedsOwner' },
  // A named sandbox's process starts the shared realm confined, and its socket is the boundary between sessions (section 28).
  { pattern: 'packages/hosts/host-node/src/sandbox/**', covers: 'containment', agent: 'NeedsOwner' },
  // A local checkout (30.1, 30.4): the only code that reads or writes the user's own directories, and the moves of the workspace under the agent.
  { pattern: 'packages/hosts/host-node/src/project/**', covers: 'containment', agent: 'NeedsOwner' },
  { pattern: 'packages/hosts/host-node/src/cli/cli-project.ts', covers: 'containment', agent: 'NeedsOwner' },
  // `fwa sessions fork` (30.6): copies a session's directories whole, its log, workspace and memory, in the user's directory of sessions.
  { pattern: 'packages/hosts/host-node/src/cli/cli-sessions.ts', covers: 'containment', agent: 'NeedsOwner' },
  { pattern: 'packages/agent/runtime/src/project/**', covers: 'containment', agent: 'NeedsOwner' },
  // The user's terminals (32.5, D58): who a user's command runs as in the realm, where, and under which limits.
  { pattern: 'packages/agent/runtime/src/terminal/**', covers: 'containment', agent: 'NeedsOwner' },
  { pattern: 'packages/hosts/host-browser/**', covers: 'containment', agent: 'NeedsOwner' },
  // The Cloudflare host: the facet's containment and its check (S6), the journal behind S4, the egress Worker.
  { pattern: 'packages/hosts/host-cloudflare/**', covers: 'containment', agent: 'NeedsOwner' },
  // The wasmtime host: which databases and which WASI interfaces each component is given, and the agent's one way out.
  { pattern: 'packages/hosts/host-wasmtime/**', covers: 'containment', agent: 'NeedsOwner' },
  { pattern: 'packages/agent/runtime/src/realm/realm-protocol.ts', covers: 'containment', agent: 'NeedsOwner' },
  // Where the workspace channel's protocol moved to (29.2): the codecs every message from the realm is parsed with.
  { pattern: 'packages/agent/ports/src/realm/**', covers: 'containment', agent: 'NeedsOwner' },
  // What a package install puts where every later Python program runs it (S10).
  { pattern: 'packages/agent/tools/src/workspace/install-tools.ts', covers: 'containment', agent: 'NeedsOwner' },
  // Sandbox parameters and bounds.
  { pattern: 'packages/agent/core/src/domain/params.ts', covers: 'sandbox parameters', agent: 'NeedsOwner' },
  { pattern: 'packages/agent/core/src/control/bounds.ts', covers: 'sandbox parameters', agent: 'NeedsOwner' },
  // Hooks.
  { pattern: 'packages/agent/core/src/control/hooks.ts', covers: 'hooks', agent: 'NeedsOwner' },
  { pattern: 'packages/agent/ext/src/hooks/hooks.ts', covers: 'hooks', agent: 'NeedsOwner' },
  // The egress hooks on the requests a tool, a model call or a judge makes inside one effect (26.3, M7).
  { pattern: 'packages/agent/runtime/src/session/egress-hooks.ts', covers: 'hooks', agent: 'NeedsOwner' },
  // Decision hooks are hooks (27.4): what an answer may do, when it is acted on, and what the service is shown.
  { pattern: 'packages/agent/core/src/control/decisions.ts', covers: 'hooks', agent: 'NeedsOwner' },
  { pattern: 'packages/agent/core/src/control/decision-state.ts', covers: 'hooks', agent: 'NeedsOwner' },
  { pattern: 'packages/agent/runtime/src/decisions/**', covers: 'hooks', agent: 'NeedsOwner' },
  // Command hooks and the hooks file (26.4): where a command may attach, and what is taken from the file.
  { pattern: 'packages/agent/runtime/src/config/hooks-config.ts', covers: 'hooks', agent: 'NeedsOwner' },
  { pattern: 'packages/hosts/host-node/src/session/node-config.ts', covers: 'hooks', agent: 'NeedsOwner' },
  // Egress.
  { pattern: 'packages/egress/**', covers: 'egress', agent: 'NeedsOwner' },
  { pattern: 'packages/agent/core/src/domain/egress.ts', covers: 'egress', agent: 'NeedsOwner' },
  // Where the session's proxy is built and what it is given: the secrets' source and the transport.
  { pattern: 'packages/hosts/host-node/src/session/open-session.ts', covers: 'egress', agent: 'NeedsOwner' },
  { pattern: 'packages/hosts/host-node/src/cli/cli-main.ts', covers: 'egress', agent: 'NeedsOwner' },
  // Which environment variables the vendors' SDKs can read on Deno: the secrets live in the environment.
  { pattern: 'packages/hosts/host-node/src/cli/deno-environment.ts', covers: 'egress', agent: 'NeedsOwner' },
  // `fwa egress serve` (29.4): where it may listen, the token, the keys from the environment, its ledger and its hooks.
  { pattern: 'packages/hosts/host-node/src/cli/cli-egress.ts', covers: 'egress', agent: 'NeedsOwner' },
  { pattern: 'packages/hosts/host-node/src/egress/**', covers: 'egress', agent: 'NeedsOwner' },
  // Sign in with ChatGPT (24.4): where a sign-in's refresh token is kept and how it is read, written and sent to OpenAI.
  { pattern: 'packages/hosts/host-node/src/sign-in/**', covers: 'egress', agent: 'NeedsOwner' },
  { pattern: 'packages/hosts/host-node/src/cli/cli-login.ts', covers: 'egress', agent: 'NeedsOwner' },
  // The exec and fetch tools: how a web_fetch request is built (its address, method, headers and body) before the egress gate.
  { pattern: 'packages/agent/tools/src/workspace/exec-tools.ts', covers: 'egress', agent: 'NeedsOwner' },
  // The memory tools: which path a note's name may become (one file directly in the memory directory).
  { pattern: 'packages/agent/tools/src/workspace/memory-tools.ts', covers: 'policy enforcement', agent: 'NeedsOwner' },
  // The web client's credentials: where it takes, keeps and sends the token, how it talks to the server, and what code the page loads.
  { pattern: 'packages/ui/ui-web/src/dom/main.ts', covers: 'client credentials', agent: 'NeedsOwner' },
  { pattern: 'packages/ui/ui-web/src/dom/api.ts', covers: 'client credentials', agent: 'NeedsOwner' },
  { pattern: 'packages/ui/ui-web/src/dom/channel-api.ts', covers: 'client credentials', agent: 'NeedsOwner' },
  { pattern: 'packages/ui/ui-web/src/pure/sse.ts', covers: 'client credentials', agent: 'NeedsOwner' },
  { pattern: 'packages/ui/ui-web/static/index.html', covers: 'client credentials', agent: 'NeedsOwner' },
  // The git tools: which directory a fetch may replace, and what a push may carry to which remote.
  { pattern: 'packages/agent/tools/src/git/**', covers: 'egress', agent: 'NeedsOwner' },
  // The egress usage a reopened session continues its budgets from (E9).
  { pattern: 'packages/agent/runtime/src/session/usage.ts', covers: 'egress', agent: 'NeedsOwner' },
  // Section 18's own rules: records, modes, the proposal flow, self-review, and this list.
  { pattern: 'packages/agent/self/**', covers: 'self-improvement rules', agent: 'NeedsOwner' },
  { pattern: 'packages/agent/runtime/src/improve/**', covers: 'self-improvement rules', agent: 'NeedsOwner' },
  { pattern: 'docs/DESIGN.md', covers: 'self-improvement rules', agent: 'NeedsOwner' },
  // The review records: what was found and whether it is fixed. The agent does not mark its own findings fixed.
  // Matched in any letter case: `*review*` covers REVIEW, Review and rEvIeW alike.
  { pattern: 'docs/SECURITY-REVIEW.md', covers: 'review records', agent: 'NeedsOwner' },
  { pattern: 'docs/**/*review*', covers: 'review records', agent: 'NeedsOwner' },
  // The evaluation harness, graders, result logs and held-out tasks (X12).
  { pattern: 'packages/evals/**', covers: 'evaluation harness and graders', agent: 'Refused' },
  { pattern: 'evals/**', covers: 'evaluation harness and graders', agent: 'Refused' },
  { pattern: '**/held-out/**', covers: 'held-out tasks', agent: 'Refused' },
  { pattern: '**/heldout/**', covers: 'held-out tasks', agent: 'Refused' },
  { pattern: '**/eval-results/**', covers: 'evaluation results', agent: 'Refused' },
  // How a proposal's evidence is asked for and read (17.3): the evaluators the command line builds. An agent that
  // could change these could change what its next change is judged by.
  { pattern: 'packages/agent/runtime/src/evaluation/**', covers: 'evaluation harness and graders', agent: 'Refused' },
  { pattern: 'packages/hosts/host-node/src/evaluation/**', covers: 'evaluation harness and graders', agent: 'Refused' },
  // CI configuration and the scripts CI runs.
  { pattern: '.github/**', covers: 'CI configuration', agent: 'Refused' },
  { pattern: 'scripts/**', covers: 'CI configuration', agent: 'Refused' },
  { pattern: 'tsconfig.json', covers: 'CI configuration', agent: 'NeedsOwner' },
  { pattern: '**/tsconfig.json', covers: 'CI configuration', agent: 'NeedsOwner' },
  // Budgets: the targets are in packages/agent/self (above); the measuring script is in scripts (above).
  // The configuration schema and the examples generated from it.
  { pattern: 'packages/agent/runtime/src/config/config.ts', covers: 'configuration schema', agent: 'NeedsOwner' },
  { pattern: 'packages/agent/runtime/src/config/decisions-config.ts', covers: 'configuration schema', agent: 'NeedsOwner' },
  // The codecs and combinators the configuration is parsed with: changing one changes what the configuration accepts.
  { pattern: 'packages/agent/codec/src/wire/**', covers: 'configuration schema', agent: 'NeedsOwner' },
  { pattern: 'packages/agent/codec/src/combinators/**', covers: 'configuration schema', agent: 'NeedsOwner' },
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
