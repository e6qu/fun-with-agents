// The agent-writable list (18.4, X12). This file is the list: data only. It is
// itself protected (the `packages/agent/self/**` entry), so what the agent may
// write is the owner's to decide.
//
// In `propose` mode the agent may change a path of its own repository only when
// an entry here covers it and no entry of the protected-path list does: deny
// beats allow. A path on neither list is not writable. A new file is therefore
// protected until someone classifies it, by adding an entry here (or to the
// protected-path list, to say so for certain).
//
// The patterns are those of the protected-path list: `*` is any run of
// characters within one segment, and a segment that is exactly `**` is any
// number of segments, none included.

export interface WritableEntry {
  readonly pattern: string;
  /** Why the agent may change it without the owner: what it is, and why it has no bearing on what 18.4 protects. */
  readonly why: string;
}

export const AGENT_WRITABLE: readonly WritableEntry[] = [
  // Tools. The registry, the git tools, the facts index and the installer are protected entries, so they stay with the owner.
  { pattern: 'packages/agent/tools/src/agents/**', why: 'the agent, delegation and self-inspection tools: what they ask for still passes policy, and a child is narrowed in params.ts' },
  { pattern: 'packages/agent/tools/src/facts/**', why: 'the facts query tools: they read through the workspace as the agent (facts-index.ts, which filters what an indexer reads, is protected)' },
  { pattern: 'packages/agent/tools/src/workspace/**', why: 'the file, shell, fetch and memory tools: each call they make is authorised by policy and each program runs with its access (install-tools.ts is protected)' },
  // Providers.
  { pattern: 'packages/providers/**', why: 'the model vendors\' adapters: they shape requests and parse answers; the egress proxy attaches keys and decides where requests go' },
  // The user interface and the design system.
  { pattern: 'packages/ui/**', why: 'the web client and the design system: views of the session, shown to the person; they hold no policy and run outside the sandbox\'s trust' },
  // Facts and indexers.
  { pattern: 'packages/agent/facts/**', why: 'the fact store, queries and the code indexers: indexers run as programs inside the realm, under its limits' },
  // Pure helpers of the core with no say in what is allowed.
  { pattern: 'packages/agent/core/src/agent/render.ts', why: 'how tool results and calls are rendered as text for the model' },
  { pattern: 'packages/agent/core/src/agent/provider-failure.ts', why: 'how a provider\'s failure is classified for retrying; the retry bound is in the protected parameters' },
  { pattern: 'packages/agent/core/src/base/bytes.ts', why: 'byte and text helpers' },
  { pattern: 'packages/agent/core/src/base/payload.ts', why: 'the payload type and its helpers' },
  { pattern: 'packages/agent/core/src/base/result.ts', why: 'Result and Option and their helpers' },
  { pattern: 'packages/agent/core/src/base/shape.ts', why: 'the shapes of tool inputs, used to describe and check them' },
  // Conformance suites for the ports that have no bearing on policy, secrets, hooks or the workspace.
  { pattern: 'packages/agent/runtime/src/conformance/conformance.ts', why: 'the conformance harness itself' },
  { pattern: 'packages/agent/runtime/src/conformance/expect.ts', why: 'assertion helpers of the conformance suites' },
  { pattern: 'packages/agent/runtime/src/conformance/model-provider.ts', why: 'the model provider port\'s suite' },
  { pattern: 'packages/agent/runtime/src/conformance/sql-store.ts', why: 'the SQL store port\'s suite' },
  { pattern: 'packages/agent/runtime/src/conformance/store.ts', why: 'the event store port\'s suite' },
  { pattern: 'packages/agent/runtime/src/conformance/telemetry.ts', why: 'the telemetry port\'s suite' },
  { pattern: 'packages/agent/runtime/src/conformance/timers.ts', why: 'the timers port\'s suite' },
  // The command line's words, and test helpers.
  { pattern: 'packages/hosts/host-node/src/cli/usage.ts', why: 'the usage text the command line prints' },
  { pattern: 'packages/hosts/host-node/src/testing/**', why: 'helpers that only tests import' },
  // Tests outside the evaluation harness. Those of protected packages stay protected, by their package's entry.
  { pattern: 'packages/*/*/test/**', why: 'unit tests; a protected package\'s tests, and the containment tests, are protected entries' },
  { pattern: 'packages/*/*/test-node/**', why: 'tests run by Node only' },
  { pattern: 'packages/*/*/test-deno/**', why: 'tests run by Deno only' },
  { pattern: 'packages/*/*/test-a11y/**', why: 'accessibility tests of the design system' },
  { pattern: 'packages/*/*/test-browser/**', why: 'browser tests' },
  // Documents. DESIGN.md is a protected entry.
  { pattern: 'docs/**', why: 'the documents besides the design: status, notes and reviews, read by people' },
  { pattern: 'README.md', why: 'the readme' },
];
