// The agent-writable list (18.4, X12). This file is the list: data only. It is
// itself protected (the `packages/agent/self/**` entry), so what the agent may
// write is the owner's to decide.
//
// In `propose` mode the agent may change a path of its own repository only when
// an entry here covers it and no entry of the protected-path list does: deny
// beats allow. A path on neither list is not writable. A `CreateOnly` entry lets
// the agent add files and change none that is there. A new file is therefore
// protected until someone classifies it, by adding an entry here (or to the
// protected-path list, to say so for certain).
//
// The patterns are those of the protected-path list: `*` is any run of
// characters within one segment, and a segment that is exactly `**` is any
// number of segments, none included. Unlike that list's, they match letter
// case exactly: what is allowed is read narrowly, what is protected broadly.

export interface WritableEntry {
  readonly pattern: string;
  /**
   * `Write`: the agent may add, change, rename or remove a file the pattern
   * covers. `CreateOnly`: it may add a file where none is, and may not change,
   * rename, remove or chmod one that is there. Where a `Write` entry and a
   * `CreateOnly` entry both cover a path, `Write` holds.
   */
  readonly effect: 'Write' | 'CreateOnly';
  /** Why the agent may change it without the owner: what it is, and why it has no bearing on what 18.4 protects. */
  readonly why: string;
}

// Nothing that grants authority, checks access, or verifies protected code is
// on this list. That leaves out the delegation tools (what a child is asked to
// do and as which role), the test helpers and conformance suites (they check
// protected code), and, by entries of the protected-path list, the files of a
// listed directory that make an access decision.
export const AGENT_WRITABLE: readonly WritableEntry[] = [
  // Tools. The registry, the git tools, the facts index, the installer, the exec and fetch tools, the memory tools and
  // `diff` are protected entries, so they stay with the owner; the delegation tools are on neither list.
  { pattern: 'packages/agent/tools/src/facts/**', effect: 'Write', why: 'the facts query tools: they read through the workspace as the agent (facts-index.ts, which filters what an indexer reads, is protected)' },
  {
    pattern: 'packages/agent/tools/src/workspace/**',
    effect: 'Write',
    why: 'the file tools: each turns a call into a file operation that policy then checks, path and access by the operation itself (the exec and fetch tools, the memory tools, diff and the installer are protected)',
  },
  // Providers.
  { pattern: 'packages/providers/**', effect: 'Write', why: 'the model vendors\' adapters: they shape requests and parse answers; the egress proxy attaches keys and decides where requests go' },
  // The user interface and the design system. The web client's token, its connection and its requests are protected entries.
  { pattern: 'packages/ui/design/**', effect: 'Write', why: 'the design system: components and styles, holding no token and sending nothing' },
  { pattern: 'packages/ui/ui-web/src/**', effect: 'Write', why: 'the web client\'s views of the session, shown to the person (main.ts, api.ts, channel-api.ts and sse.ts, which hold the token and talk to the server, are protected)' },
  { pattern: 'packages/ui/ui-web/static/**', effect: 'Write', why: 'the web client\'s styles (index.html, which says what code the page loads, is protected)' },
  // Facts and indexers.
  { pattern: 'packages/agent/facts/**', effect: 'Write', why: 'the fact store, queries and the code indexers: indexers run as programs inside the realm, under its limits (project-memory.ts, which decides which predicates a write may assert, is protected)' },
  // Pure helpers of the core with no say in what is allowed.
  { pattern: 'packages/agent/core/src/agent/render.ts', effect: 'Write', why: 'how tool results and calls are rendered as text for the model' },
  { pattern: 'packages/agent/core/src/agent/provider-failure.ts', effect: 'Write', why: 'how a provider\'s failure is classified for retrying; the retry bound is in the protected parameters' },
  { pattern: 'packages/agent/core/src/base/bytes.ts', effect: 'Write', why: 'byte and text helpers' },
  { pattern: 'packages/agent/core/src/base/payload.ts', effect: 'Write', why: 'the payload type and its helpers' },
  { pattern: 'packages/agent/core/src/base/result.ts', effect: 'Write', why: 'Result and Option and their helpers' },
  { pattern: 'packages/agent/core/src/base/shape.ts', effect: 'Write', why: 'the shapes of tool inputs, used to describe and check them' },
  // The command line's words.
  { pattern: 'packages/hosts/host-node/src/cli/usage.ts', effect: 'Write', why: 'the usage text the command line prints' },
  { pattern: 'packages/hosts/host-node/src/cli/cost-line.ts', effect: 'Write', why: 'the line chat prints after a turn, saying what the log records was spent; the budgets are counted and checked in protected code' },
  // Tests: a new one may be added anywhere a package keeps its tests, and none that is there may be changed or removed,
  // so no check on protected code can be weakened. A package whose whole tree is writable keeps its tests writable.
  // Those of a protected package, and the containment tests, are protected entries.
  { pattern: 'packages/*/*/test*/**/*', effect: 'CreateOnly', why: 'a new test adds a check and weakens none; the tests that are there stay as they are' },
  // Documents. DESIGN.md and the review records are protected entries.
  { pattern: 'docs/**', effect: 'Write', why: 'the documents besides the design and the review records: status and notes, read by people' },
  { pattern: 'README.md', effect: 'Write', why: 'the readme' },
];
