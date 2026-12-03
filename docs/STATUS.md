# Implementation status

How much of [DESIGN.md](DESIGN.md) exists, what was measured, and what is still open.
It is updated with the code.

## What runs

On Node 26, from source. "On Deno" or "in Chromium" is said where it also runs there.

### The agent

- **The turn loop**, for a single agent: model calls, tool calls with policy, hooks, run
  bounds, loop checks, compaction, checkpoints and recovery.
- **Subagents.** An agent hands a task to another through a typed brief. The child runs
  in the background in a forked layer of the workspace, with narrowed tools and paths
  and a share of the budget, and reports by mail. Wait, send, cancel, list, diff and
  merge. Executable acceptance checks run in the sandbox and make a result verified.
  Model-judged checks go to a judge on the configured lead-tier role, with the files
  the task changed, and need an exact verdict line to pass.
- **Workflows**: a validated graph of role-based subagents run by a pure workflow
  actor, with data on declared edges, a concurrency limit, retries, declared failure
  handling, and one result back to the spawning agent.
- **Memory and compaction**: a memory directory whose index is read at the start of
  every epoch, with tools to keep notes in it; compaction to a summary with the latest
  rounds kept and the history searchable, or a handoff to a plan file.
- **The session directory**: every conversation and the links between them.
- **The fact graph**: the `facts_*` tools over the project-memory store, from direct
  calls and from code mode, surviving the session. Queries named in the configuration
  run for every turn request, and their results follow the conversation.
- **The code indexers (22.7).** `facts_index` runs the TypeScript compiler in QuickJS,
  or Python's own parser in Pyodide, as a program in the sandbox, over files the role
  may read. What comes back is parsed before any of it becomes a fact. A file whose
  content the same indexer version already read is not read again.
- **The system graph (F8)**: conversation links, workflow graphs, the self-manifest and
  bug records, answered as read-only facts by the same query tools, computed from the
  logs when they change and stored nowhere else. The project memory refuses a write
  that names one of their predicates.
- **Extensions (A5, D21).**
  - Tools of configured MCP servers over Streamable HTTP through the egress proxy,
    called directly or from code.
  - Skills, with an index at the start of every epoch and bodies on demand.
  - Wasm tool plugins, run in the workspace realm on declared paths only, with input
    and output checked against declared shapes.
  - `tool_search` for deferred tools.
  - A skill or plugin whose declared needs exceed the loading agent's policy is denied
    by a typed denial. Skills and plugins written during a session load by the same
    check.
- **Working on a project (30.2, PJ2)**, tested end to end with the scripted model in
  `packages/evals/evals/test/project.test.ts`:
  - instruction files such as AGENTS.md, found by walking up from the working directory
    (`instructionFiles`), read as labelled data at the start of every epoch;
  - skills that are only a `SKILL.md`, with `allowed-tools` narrowing the tools for the
    rest of the turn;
  - prompt templates (`promptTemplates`), run as `/name args` in `chat`, the web UI and
    the client protocol.
- **The hooks of 26.4 (D51, D52)**, with a scripted model
  (`packages/evals/evals/test/hook-points.test.ts`,
  `packages/evals/evals/test/hook-config.test.ts`,
  `packages/agent/core/test/hook-points.test.ts`):
  - the points `UserPromptSubmit`, `SubagentStop`, `AfterCompaction`, `SessionEnd` and
    `Notification`;
  - matchers by tool name or glob, role and host;
  - a program hook that rewrites a call before it runs, the rewrite checked against the
    tool's parser and the policy, and the same rewritten call after a kill;
  - command hooks run in the realm as the agent, in its layer and under its program
    limits: exit 0, 2 and other statuses, a limit exceeded, a file written;
  - the hooks file, read at start from a realistic file
    (`packages/evals/evals/src/fixtures/hooks-file.json`), with every refused field
    named.

  `examples/config.decisions.json` has one hook of each new kind.
- **Decision models (section 27)**, against a stand-in decision service behind the real
  egress proxy (`packages/evals/evals/test/decisions.test.ts`,
  `packages/agent/core/test/decisions.test.ts`):
  - decision hooks before a tool call, after a tool call and before a stop, in shadow
    and act modes;
  - the acceptance judge asking the decision model first, which settles a check without
    a judge call when the answer is decided;
  - refusal of an answer from another model, out of range or missing, and of an error
    status; one repeat after a 429; both settings of `whenUnavailable`; a state over
    the limit not sent;
  - the configuration checks of DM1 and DM3;
  - decision tokens and cost counted against the agent's bounds;
  - `fwa decisions`, the report that thresholds are fitted from.
- **Goals (30.4).** A root session given a goal keeps its turn going while an
  acceptance check fails, telling the model the failures, until every check passes or a
  bound stops it. `fwa run --goal <file>` reads the checks (`evals/test/goal.test.ts`).
- **`fwa run --json-schema <file>` (30.5).** The final answer must be one JSON value
  that conforms to the schema, or the run exits 11. Each stop reason exits with a code
  of its own, listed in the usage (`host-node/test-node/cli-run.test.ts`).
- **The model-facing tools of 30.3**, on Node and Deno, with the scripted model
  (`packages/evals/evals/test/project-tools.test.ts`,
  `packages/hosts/host-node/test-node/cli-images.test.ts`):
  - Images (PJ3), with a user message (`run` and `chat --image`, a client `send`) and
    from `read_file` of an image file. They are logged by hash, their bytes stored once,
    and sent as each SDK's own content blocks through the egress proxy; the adapter
    tests check both vendors' request bodies. The configuration's `images` section
    limits type, size and count.
  - `apply_patch` (PJ4): a multi-file unified diff applied in one transaction or not at
    all, naming the file and hunk that failed.
  - `typecheck`: the TypeScript compiler run in the realm over named files or a
    tsconfig, with structured diagnostics. A check of one small file took about 4
    seconds and 56 MB here, most of it loading the compiler.
  - `diff`: what the calling agent changed in its own layer, against its base (the
    import, the empty workspace, or a subagent's parent at the fork), a turn, or a
    snapshot it took; as a patch or a stat, narrowed by `paths` and bounded by the
    `diff` section (`packages/evals/evals/test/diff-tool.test.ts`,
    `packages/agent/tools/test/diff-tool.test.ts`). In the scripted session the agent
    reverses its own patch and `apply_patch` puts the files back.
  - Read before write (PJ5), decided in core from the log, for `write_file`,
    `edit_file` and `apply_patch`.
  - The notice at the end of a `chat` turn: none, the bell, or a command of the user's.
- **`chat` parity with the coding agents' prompts (30.6).**
  - A line typed during a turn steers it; `/interrupt`, `/later` and `/stop` act on the
    turn.
  - `/model` switches the main agent's model to another the configuration names
    (`Session.changeModel`); after the first turn the conversation is summarized for
    the new model.
  - A cost line follows each turn, and `/usage` gives one at any time.
  - `--session <name>` names a session in a directory of sessions; `fwa sessions list`
    and `fwa sessions fork` list and copy them.
  - `run` reads its prompt from standard input when given none.
  - Tested in `test-node/cli-interop.test.ts` (steering at a terminal through `script`)
    and `packages/evals/evals/test/model-change.test.ts` (on Node and Deno).
  - `rpc`, `acp` and `sessions` run on Node only. Like `mcp serve`, the interfaces for
    other programs start from the Node entry point, and the Deno launcher works out no
    permissions for them; `acp` and `sessions` would need a whole directory of sessions
    granted, where the launcher grants one session's. On Deno each says so and exits
    2. The rest, `--session` included, works through the launcher.

### The sandbox and the project

- **The workspace in a confined child process**: the SQLite filesystem with layers,
  QuickJS for code mode, Pyodide for Python, time, memory and output limits, and the
  hard kill.
- **The shell**: a command language with pipes, redirections, here-documents, variables
  and command substitution, and about forty built-in commands, all working on the
  SQLite filesystem under the caller's path rules and the program limits.
- **WASI tools (D5)**: a WASI 0.1 host over the same filesystem view, and two tools
  built from source here, `awk` and `sqlite3`. The shell finds them by name after its
  built-in commands; the `run_command` tool runs one without the shell. Each binary is
  pinned like QuickJS (source, patch, flags, imports and output hash in
  `packages/sandbox/wasm-tools/pins.json`), rebuilt bit for bit by
  `packages/sandbox/wasm-tools/build/wasi/build.sh`, and checked against its hash in CI
  and when the realm starts.
- **Python packages.** The `install` tool resolves names against the pinned Pyodide lock
  file, downloads wheels through the egress proxy, checks their hashes and unpacks them
  into the calling layer. End-to-end tests with the real wheels (served by a stand-in
  for the wheel server), on Node, on Deno and in Chromium:
  - numpy installed and used by an agent;
  - scipy installed and `scipy.linalg.solve` run, its compiled modules loading the
    OpenBLAS its wheel carries;
  - a wheel the lock file marks as a shared library (libopenblas) installed and called
    through `ctypes`.

  Every library loaded counts against the run's memory limit (see
  [the departures](#python-and-wheels)).
- **Git over HTTPS (design 7.5).** `git_fetch` writes the files of one branch, tag or
  commit of a remote into a new directory; `git_push` sends what that directory holds
  now as one commit to a branch of the same remote. Both go through the egress proxy,
  which holds the credential.
  - No git binary and no git library: the protocol, the pack format, SHA-1 and inflate
    are written here.
  - The tests build repositories with the system's `git`, serve them with
    `git upload-pack` and `git receive-pack` behind an in-process fetch under the real
    egress proxy, and read what was pushed with `git fsck`, `git log` and `git show`.
  - `git_push` refuses to move a branch that no push from the same fetched directory
    created (L1 of the security review): fetching `main` and pushing to it is refused
    with `BranchNotCreatedHere` (`evals/test/git.test.ts`).
  - No real hosting service has been contacted.
- **Named sandboxes (section 28, D49)**, on Node and Deno.
  - `fwa sandbox create`, `start`, `stop`, `status`, `list` and `verify`, and
    `--sandbox <name> --sandboxes <directory>` on every command that opens a session.
    Without `--sandbox` a session has a sandbox of its own.
  - A sandbox is a long-lived process that owns one confined realm and one database,
    reached over a Unix-domain socket in a directory only its user can enter. That
    directory is checked to be its user's alone before it is joined, asked or served
    (C1 of the security review; `host-node/test-node/sandbox-socket.test.ts`).
  - The sessions in it share one working tree: what one writes, the others read at
    once. A snapshot of the tree keeps its layer id; a rewind restores it for every
    session, is never refused for a fork another session made, and is announced in the
    other sessions' logs with who did it and what changed. Programs of several sessions
    are given the realm in turn.
  - Tested on both runtimes with the scripted model, each scenario in a process of its
    own (`packages/evals/evals/test/sandbox-shared.test.ts`): two sessions sharing the
    tree, opened at the same moment; a rewind announced; a hard kill while two
    sessions' programs are queued; the sandbox's process killed with SIGKILL and
    started again, its sessions going on with their files; the refusals of a session in
    the wrong sandbox or with other realm settings.
  - The command line is tested on Node (`test-node/cli-sandbox.test.ts`) and through the
    Deno launcher (`test-deno/sandbox-cli.test.ts`); the socket refusing another user,
    as root, on Node (`test-node/sandbox-socket.test.ts`).
- **`fwa sandbox verify --sandboxes <directory> --config <file>` (30.7).** A realm
  started from the configuration's realm settings tries, from inside, the network, a
  process, the configuration, the repository, the filesystem, the environment and code
  from text. Each check passes only when the permission model refused it; the realm
  must also start ready when confined and refuse when not. It passes every check on
  Node and, through the launcher, on Deno (`host-node/test-node/sandbox-verify.test.ts`,
  `host-node/test-deno/sandbox-cli.test.ts`). With the confinement weakened in a test,
  the checks it no longer holds fail.
- **A local checkout and rewind (30.1, 30.4, PJ1, PJ6)**, on Node and Deno.
  - `fwa import <dir>` copies a host directory into a new layer: nested `.gitignore`
    files honoured, regular files only, a symbolic link out of the tree refused,
    `project.import` limits. It is recorded as a `workspace_moved` event with its source
    and the sha256 of its list of files.
  - `fwa diff` and `diff --stat` against the import; `fwa export --patch <file>`
    (`git apply` takes it, binary files as git's binary patch) and `export --to <dir>`,
    refused when that directory changed since the import, by file.
  - With `project.turnSnapshots`, each root turn opens with a snapshot. `fwa turns`
    lists the turns with what each changed, `fwa turns <n>` shows its diff, and
    `fwa rewind <n>` puts the files and the conversation back to the start of turn `n`.
  - A session in a named sandbox imports into and rewinds the shared tree. The client
    protocol has `Turns`, `TurnDiff` and `Rewind` channel calls.
  - Tested with real components and the scripted model
    (`packages/evals/evals/test/checkout.test.ts`): an import compared with
    `git ls-files`; real `git apply` of an exported patch with a binary file; the
    refusals; a rewind refused under a running turn and a running subagent; SIGKILL at
    each step of a rewind and of an import, finished or dropped on the next start. Also
    the command line end to end (`test-node/cli-project.test.ts`) and a named sandbox
    (`sandbox-shared.test.ts`, scenario `project`).
- **Turn snapshot modes, content-defined chunks and retention (6.2, 6.3, 30.4)**, on
  every host.
  - `project.turnSnapshots` is `Off`, `EachTurn` or `Interval` with `minIntervalMs`,
    decided from the logged times of the turn's opening message and of the last
    snapshot, so a replay decides the same (`core/test/turn-snapshots.test.ts`).
  - `fwa turns` lists every turn with its snapshot's size, `no snapshot` or
    `compacted`, and the total. `fwa rewind` to a turn without a snapshot is refused,
    naming the nearest turns that have one, and to a compacted one with that reason.
  - Files are cut into chunks by a gear hash, as FastCDC does (`filesystem.chunking`:
    min, average and max, required). The workspace layout is at 4; a layout 3 store is
    chunked again in one transaction when it is opened.
  - A one-line edit in the middle of a file costs its snapshot, in new chunks:

    | File | Chunks cut by content | Old fixed 256 KiB chunks |
    |---|---|---|
    | 1 MiB | 58,993 bytes | 524,272 bytes |
    | 4 MiB | 198,974 bytes | 2,097,134 bytes |

  - `project.retention` (`keepRecent`, `olderEveryMs`, `maxBytes`, required) compacts
    older snapshots after each turn snapshot, in one keyed transaction done once,
    freeing chunks by refcount. Kills at each of its steps are tested
    (`workspace-host/test/node.test.ts`), and the workspace conformance suite covers
    thinning, the size bound, forks, the description of each snapshot and the upgrade.
- **`project.protectedPaths` (30.1)**: `ReadOnly` paths no tool or program may change,
  and `Hidden` paths `fwa import` and `fwa export` leave out, shown by `fwa policy`.

### Egress, policy and providers

- **The egress proxy** in front of all traffic, model calls included, attaching secrets
  by destination and redacting them from responses.
- **Claude and OpenAI** through their official SDKs.
- **What replaces approval, made visible (30.7, Y2).** `fwa policy --config <file>`
  prints each role's tools, path rules, what a child it starts is given, egress
  destinations, which secret goes where by id, and bounds, as a pure function of the
  configuration (`runtime/src/config/policy-report.ts`). `chat` and `serve` print its
  summary first. The command line and the web view name the rule or the missing grant
  for every denial (`host-node/test-node/cli-policy.test.ts`).

### Interfaces

- **A command line**, `node packages/hosts/host-node/src/cli/cli.ts` (`fwa help` lists
  every command): `run`, `chat`, `log`, `record`, `records`, `decisions`, `serve`,
  `relay`, `sandbox`, `import`, `diff`, `export`, `turns`, `rewind`, `policy`, `logs`,
  `traces`, `metrics`, `sessions`, `rpc`, `acp`, `mcp serve` and `egress serve`.
- **Server mode and the web client**, on Node and Deno.
  - `serve` runs a session behind the client protocol (21.4, version 3) over HTTP, with
    followed conversations as server-sent events and a bearer token on every request.
  - It also serves a WebSocket at `/v3/channel`, with the token as the first message.
    At most sixteen channels may wait for their token at once; one more is closed with
    1013.
  - The page it serves uses the WebSocket. It shows the conversation list as a tree,
    the graph with its links, and any conversation live: messages, streamed text, tool
    cards with edits as diffs and program runs as terminal blocks, the todo list, and a
    workflow's nodes. A Terminal tab shows the conversation's program runs in order; a
    Files tab shows the workspace of the open conversation's agent as a tree, whose
    files open read-only.
  - A client detaches and reattaches by sequence number.
- **The design system, themes and accessibility (32.1, 32.2, UI1 to UI3, D57).**
  - `packages/ui/design` holds the tokens in a light and a dark theme, with every colour
    pair's contrast checked in both, and the components in plain TypeScript and DOM,
    each with a Storybook story (`pnpm run storybook:build`).
  - The web client and the browser host's pages are built on them, with a light, dark
    or system toggle kept in `localStorage` and applied before the first paint.
  - The fifteen accessibility findings of the third review (A1 to A15) are fixed.
  - `pnpm run test:a11y` runs axe-core on every story and every view of the web client
    in both schemes, and keyboard tests of each pattern, in Chromium; CI runs it in the
    `a11y` job. No screen reader was used: what is checked is what axe and the keyboard
    tests check.
- **The project's site (32.4).** `pnpm run storybook:build` then `pnpm run site:build`
  write `build/site`: the presentation page, every document of
  `packages/ui/site/src/pure/documents.ts` rendered with its diagrams, and Storybook,
  all with relative links and nothing fetched from elsewhere.
  - `packages/ui/site/test/site.test.ts` checks every page's links and anchors, and
    every relative link in the repository's Markdown.
  - `test-a11y/site.test.ts` runs axe on the pages in both themes at two widths, and
    crosses them with the keyboard.
  - The CI `a11y` job builds the site; `pages.yml` builds it from `main` and deploys it
    to GitHub Pages.
- The demo in the browser (32.4), at `/demo` on the site: `pnpm run demo:build`
  writes the browser host as static files into `build/demo`
  (`packages/hosts/host-browser/src/node/static-build.ts`), and `site:build` copies
  them to `build/site/demo/`. One page offers a scripted demo agent, with no key and
  no network, which writes `hello.py`, runs it with Python and the shell, edits it
  and shows the diff, labelled as not a real model; or Claude or OpenAI with the
  visitor's own key, held as `local-key` holds it: in the agent's memory, or in the
  origin's private files when "remember on this device" is ticked. An optional
  "Workspace ID" for Claude is sent as `anthropic-workspace-id` beside the key: it
  turns the key's binding into `HeaderAndFixed` (`src/web/demo/workspace-id.ts`),
  and is remembered and forgotten with the key. A reload continues the session
  (below). "Clear stored data", at the top right, asks in the design system's dialog
  and then removes what the demo stored, by name. The home page and the site's
  navigation link it. `test-browser/demo.test.ts` builds it, serves it under
  `/fun-with-agents/demo/` with no header, and runs scripted and keyed turns against
  a stand-in for `api.anthropic.com`, a reload and a second turn, the workspace ID's
  header, and a clear that leaves other sites' data alone; `test-a11y/demo.test.ts`
  runs axe on the chooser, the button and the dialog, and crosses them with the
  keyboard.
- **Another agent's loop with this harness's parts (29.3, 29.4, I3, I5)**, on Node.
  - `fwa mcp serve --config --role --dir` serves one role's tools over MCP on stdio:
    revision 2026-07-28, and the `initialize` handshake of the three before it. Each
    call runs as a turn of that role's agent, so its policy, hooks and bounds apply and
    the log records it. It works in a named sandbox.
  - `fwa mcp serve --project <dir>` imports the directory into the session it serves
    before the first call, once; a session imported from another directory, and one
    `fwa import` made, are refused (`test-node/cli-mcp.test.ts`).
  - `fwa egress serve` is a loopback HTTP proxy with a token for
    `POST /anthropic/v1/messages` and `/openai/v1/responses`, streamed or not, through
    the role's egress proxy (rules, scan, egress hooks, budgets, key, redaction). It
    charges spend from the usage it reads at the edge to a ledger that a restart
    continues from.
  - A call with no `max_tokens` or `max_output_tokens` is refused or given the number
    `egressServe.missingOutputLimit` sets for the role and route, checked against the
    role's rules, keys and the models' output limits when the configuration is read;
    the ledger records `OutputLimitInserted` (`egress/test/output-limit.test.ts`,
    `edge.test.ts`, `test-node/cli-egress.test.ts`).
  - The MCP client speaks 2026-07-28 too, and falls back to `initialize` for older
    servers.
  - Tested with a scripted MCP client over stdio (`test-node/cli-mcp.test.ts`, with a
    containment test, and `test/mcp-stdio-server.test.ts` on Node and Deno), a fake MCP
    server of either revision (`packages/agent/ext/test/mcp.test.ts`), and fake vendors
    behind the proxy (`packages/egress/egress/test/edge.test.ts`,
    `test-node/cli-egress.test.ts`).
  - `examples/interop/` configures pi and Claude Code for both. Its `try.sh` ran them
    against the fake vendors on 2026-12-02 (pi 1.7.0, Claude Code 2.1.334): each called
    the model through the proxy and wrote a file through `fwa mcp serve`. No real vendor
    and no real MCP server other than those two clients was involved.
  - On 2026-12-03 `try.sh` passed with Claude Code 2.1.335, pi 1.7.0 (both routes),
    opencode 1.19.6, Qwen Code 0.29.3 and Codex CLI 0.173.0, each with its project
    imported through `--project` and exported back. Codex went through the OpenAI route with no
    shim: the proxy inserted `max_output_tokens` for its 2 calls. Fake vendors only.
- **The interfaces for other programs (29.5)**, on Node, with the scripted model. Each
  drives the session through the client protocol's service, as `serve` does.
  - `fwa rpc --dialect fwa`: the client protocol on standard input and output.
  - `fwa rpc --dialect pi`: pi's RPC mode (prompt, steer, follow-up, abort, the state
    and message queries, model changes, and pi's events).
  - `fwa acp`: an Agent Client Protocol agent with several sessions, loading and
    cancelling.
  - `run --events jsonl` writes the turn's frames; `fwa export --pi-session` writes a pi
    session file.
  - `Models` and `ChangeModel` were added to the client protocol within version 3.
  - Tested by driving each as a child process (`test-node/cli-rpc.test.ts`,
    `cli-acp.test.ts`, `cli-interop.test.ts`). The pi export and the pi dialect's records
    are checked against the shapes in pi's documentation, written down in
    `test-node/fixtures/pi-session-format.json` and `pi-rpc-exchange.json`; no pi read
    them.
- **Parts that work without the rest (section 29, I1, I6).**
  - The port interfaces and the workspace channel's protocol are in `@fwa/ports`
    (`packages/agent/ports`), and the pure git code they need in `@fwa/git`
    (`packages/agent/git`). The two providers and `workspace-host` do not depend on
    `@fwa/runtime`; the providers need `core`, `codec` and `ports` only.
    `packages/evals/evals/test/parts-alone.test.ts` follows each part's declared
    dependencies and reads its sources, and fails if a provider or `workspace-host`
    reaches the session again.
  - The configuration is parsed in sections, and the session's parser is their
    composition. `fwa sandbox create` takes a file of the realm's settings only
    (`examples/sandbox.json`), and `fwa relay` a file of the egress and browser settings
    only (`examples/relay.json`). In both, every key is required, and a key of another
    section is refused with the list of keys the file takes.
  - `examples/foreign-loop` drives `makeAgent` with a loop of its own, a scripted model
    and a workspace in memory, and depends on `@fwa/core` alone. Its README states the
    effect performer's contract. `packages/evals/evals/test/foreign-loop.test.ts` runs a
    turn through it and restarts it twice in the middle of one.
- **Parts that still cannot be used alone, and why:**

  | Part | Brings or needs | Why |
  |---|---|---|
  | `workspace-host` | Pyodide | The realm runs Python and has no build without it |
  | `runtime` | `tools`, `egress`, `facts`, `self` and `python` (so Pyodide) | The session renders tool results with the tools' code, runs egress hooks, holds the self-improvement service and its tools, and its GitHub Actions evaluator unpacks zip files with the reader in `@fwa/python/install` |
  | `tools` | `egress` and `facts` | The proxy type and URL parsing, for `web_fetch` and git; the fact tools. Usable as an MCP server only through the Node host's `fwa mcp serve` |
  | `ext` (hooks, MCP, extensions) | `runtime` | |
  | `@fwa/ports` | The realm protocol's codecs, not only types | Both ends of the channel must decode the same way |
  | The policy, run, context, improvement and extension sections | Parsed as one session file | They are checked against each other; only the realm's and the relay's settings have parsers of their own |

### Self-improvement and evaluation

- **`/self`**, the `self` tools, the self-manifest, and bug records for core faults.
- **The evaluation suite (17.1 to 17.3, 22.9).** See
  `packages/evals/evals/protected/README.md`.
  - Thirteen tasks (nine development, four held-out) and one regression case, each run
    in a fresh session in a process of its own, and graded by file checks, programs run
    in the finished workspace, predicates over the event log and a judged criterion.
  - Arms as changes to the configuration, with cost per solved task reported with and
    without the fact graph, and for a single agent, delegation and a workflow.
  - An append-only result log; a spending budget that ends the evaluation when it is
    exhausted; the acceptance rule as a pure function.
  - With scripted reference runs every run of the starter suite is solved (19 of 19 on
    Node 26, about a minute), in a CI job on every push. The tokens and costs of those
    runs are the scripts' numbers, not measurements of a model.
- **Records about the agent itself (18.1)**: bugs and improvement candidates, each field
  with its origin, stored in the session. The agent makes them with tools; a user with
  `POST /v3/records` or `fwa record`; the session from `error` and `process_killed`
  events and from evaluation failures handed to it. `GET /v3/records` and `fwa records`
  list them.
- **Self-improvement modes (18.2)**: `off`, `report` and `propose`, as one setting. In
  `report` a record is filed to the configured destination through the egress proxy,
  redacted. `examples/config.self-improvement.json` is the `propose` example.
- **The proposal flow (18.3)**, with the scripted model and a stand-in for the
  repository host under the real egress proxy. A kill at any of fourteen points resumes
  without a second branch or pull request.

  ```mermaid
  flowchart LR
    accTitle: The proposal flow as built
    accDescr {
      A proposal checks out /self/src, writes the regression case first, then the change, and pushes it through the git data endpoints.
      It asks for an evaluation through a port. Four separate agents review it, then the claims audit and the trajectory audit run.
      Only then is the pull request opened.
    }
    checkout["Checkout from /self/src"] --> regression["Regression case first"]
    regression --> change["The change"]
    change --> push["Push through the git data endpoints"]
    push --> evaluate["Evaluation requested through a port"]
    evaluate --> review["Review by four separate agents"]
    review --> audits["Claims audit, then trajectory audit"]
    audits --> pr["Pull request"]
  ```

- **Self-review (17.4)**: findings with a severity, the claims audit and the trajectory
  audit as pure functions, and a retrospective at the configured cadence.
- **Protected paths (18.4)**: an agent-writable list beside the protected-path list
  (deny beats allow, unlisted means protected; tests may be added, not changed).
  - Enforced in the proposal checkout on every tool and program, with
    `record_improvement`'s `suggestedDiff` for a change elsewhere.
  - A CI workflow (`.github/workflows/protected-paths.yml`) fails the agent's pull
    request when it touches a path that is not agent-writable. It labels a person's pull
    request that touches a protected path, and fails it unless the owner opened it.

### Checks and observability

- **The budgets of design 3.8**, as a check: `pnpm run budgets` measures what can be
  measured, fails when one is over its limit, and names the rest as not measured, with
  the reason. CI runs it on every push. See [the figures](#budgets).
- **Conformance (13, 17.1: "every port and storage backend on every host").**
  - A host-neutral suite for each of these ports, in `@fwa/runtime/conformance`: the
    Store, the fact graph's SQL store, Secrets, Timers, Telemetry, Hooks, Decisions,
    ModelProvider and the Workspace realm. Beside them, the workspace filesystem's
    suite over the BlockStore (`@fwa/workspace-host`).
  - Each runs against every implementation of its port on Node and Deno
    (`packages/evals/evals/test/conformance.test.ts`, 64 cases on each; the BlockStore
    suite's 38 in `packages/sandbox/workspace-host/test/node.test.ts`).
  - And in Chromium (`packages/hosts/host-browser/test-browser/conformance.test.ts`,
    100 cases): the Store and the fact store on OPFS, the timers, telemetry, the secrets
    in the app origin's storage, the hook runner, the decision adapter and both vendors'
    adapters in the agent's Worker on the app origin; the Workspace suite against the
    session's realm through the frame, its hard kill included; the BlockStore suite in
    the realm's Worker on the sandbox origin, under that origin's policy.
  - The Egress port, Transport and the PackageInstaller have no suite of their own (see
    [the departures](#conformance-suites)).
- **Observability (31, OB1 to OB6).**
  - Every process writes logs, spans and metrics in the OpenTelemetry data model as
    OTLP/JSON lines files, by an encoder of our own (`@fwa/codec` `otlp`), one set per
    process, in the configured directory (`host-node/src/observability`). The required
    `observability` section sets the directory, each component's log level, and which
    kinds are written.
  - Each signal carries the session, agent, turn, tool call, egress request and realm
    run it belongs to.
  - A turn is a trace, with spans for model calls, tool effects, program runs and egress
    requests. W3C trace context crosses the client protocol (v3, a body field or a
    `traceparent` header), the workspace channel, the named-sandbox socket (protocol 2),
    the relay (protocol 3), and spawns of children and workflow nodes.
  - The metrics: tokens, cost, latency, tool calls by outcome, realm runs, egress
    requests and denials, budget use, mailbox depth and memory.
  - Every signal passes the egress redaction.
  - Readers: `fwa logs`, `fwa traces` and `fwa metrics` read the files with filters;
    `POST /v3/signals` and the channel's `Signals` call are the web UI's read side;
    `self_traces` and `self_metrics` read the same data.
  - The browser and Cloudflare hosts and the wasmtime guest write each signal to the
    console as a line of JSON with the same fields.
  - The entry points of section 29 write theirs too. `fwa mcp serve`: a server span per
    MCP request, continuing a `traceparent` in `_meta`, with the call's turn inside it.
    `fwa egress serve`: its own redacted files under `--dir`, a span per call with its
    hops, hooks, tokens and cost, and each refusal a denial.
  - A prompt template command carries a trace as a message does, and a command hook's
    run is a span with its realm run.
  - Tests:

    | Test | What it checks |
    |---|---|
    | `packages/evals/evals/test/observability.test.ts` | A session's files and trace, a workflow's trace, a client's trace context over HTTP and the channel, no secret in any component's signals, a relay's signals in files and on a Worker's console |
    | `packages/hosts/host-node/test/signal-files.test.ts` | File modes, the reader's filters, a torn last line, no network request, no network module imported |
    | `packages/hosts/host-node/test-node/cli-signals.test.ts` | The three commands after `fwa run` |
    | `packages/agent/codec/test/otlp.test.ts` | The OTLP JSON encoding and traceparent |
    | `packages/evals/evals/test/sandbox-shared.test.ts`, scenario `signals` | A named sandbox's run span in the session's trace |
    | `host-node/test/mcp-stdio-server.test.ts`, `host-node/test-node/cli-mcp.test.ts` | `fwa mcp serve`'s spans |
    | `egress/test/edge.test.ts`, `host-node/test-node/cli-egress.test.ts` | `fwa egress serve`'s files, and no key or token in them |

### Other hosts

- **Cloudflare (7.3)**, in local workerd only, deployed nowhere.
  - An agent Durable Object per session, running the same session as every host.
  - The workspace realm as its facet, loaded with no outbound network.
  - The egress Worker holding the secrets; alarms behind the timers; the client protocol
    over WebSockets the object accepts for hibernation.
  - QuickJS, Python with numpy built in, the shell and the typed file tools run there;
    WASI tools and the TypeScript indexer do not.
  - Built by `packages/hosts/host-cloudflare/src/bundle/build.ts`; tested by
    `pnpm run test:cloudflare`.
- **wasmtime (P5, stretch).** The agent and the workspace realm are built from the same
  TypeScript into two WebAssembly components (ComponentizeJS 0.24, which embeds
  SpiderMonkey), run by a Python host on wasmtime 51 (`packages/hosts/host-wasmtime`).
  - The WIT world gives the agent its event log and project memory (`sql`), the realm
    through the host (`realm`), named secrets and wasi:http. It gives the realm its
    workspace database and WASI without wasi:http.
  - A scripted session edits a file, and a second process reopens it and reads the file
    back. The workspace conformance suite passes inside a component on the host's
    SQLite (38 of 38).
  - Programs do not run there (see [the departures](#wasmtime-host)).
    `pnpm run test:wasmtime`, in its own CI job.

### In a browser (Chromium), served from Node

- **The same agent in a Worker on the app origin, with the workspace realm in a Worker
  on a second origin (7.3).** The session, the tools, the shell, QuickJS and Pyodide are
  the code that runs on Node. The browser host opens the databases (SQLite on OPFS, one
  per origin), the message transport and the egress proxy. `install` works: numpy from
  the real wheel, fetched through the relay, is an end-to-end test, and so are scipy
  and libopenblas.
- **Both ways of model access (24.4).** With `relay`, `fwa relay` is the egress proxy
  and holds the keys, and the browser holds the relay's token. With `local-key`, the
  proxy runs in the agent's Worker and the keys are files of the app origin.
- **The web client's own views**, fed by the client protocol over messages to the
  agent's Worker instead of HTTP.
- **Recovery.** The hard kill of the realm's Worker, a page reload, and a failure of the
  agent's Worker, each in the middle of a tool call, are tests. So is a second tab,
  which is refused and takes nothing from the first.

[USAGE.md](USAGE.md#other-hosts) has the commands that serve it. Both were started with
the example and answered as expected; a session with the example against the real
model was not run. The browser tests are `pnpm run test:browser`, which needs the
Chromium the pinned Playwright runs
(`pnpm --filter @fwa/host-browser exec playwright install --only-shell chromium`).

### Examples and keys

- The examples in `examples/` are written by `scripts/write-examples.ts` from the same
  builder the tests use. The model named in `config.openai.json` is a placeholder to
  edit.
- Every test uses a scripted model or a fake network transport, so nothing in the
  suites needs a key. One live spot check was made by hand (2026-12-01, below). It is
  not part of CI, and its key is for occasional spot checks only.

### Live spot check, 2026-12-01 (Claude Haiku 5.5)

The evaluation suite, run once against the real API with `examples/config.haiku.json`:
every role on `claude-haiku-5-5`, capped at $3 in all and $0.50 per session, with the
harness's own command (`run --provider live --set all --layer all --arm all --runs 1`),
on commit 7ccfcb6. The key was organization-scoped, so the model key's binding sent
`anthropic-workspace-id` with it (the `HeaderAndFixed` attachment).

- **Result: 18 of 19 runs solved**, for 34,096 micro-dollars (about $0.034) by the agent
  and 294 by the graders; 1,659,921 tokens; 2 min 37 s of wall time. A smoke run of the
  six dev tasks before it solved 6 of 6 for 19,441 micro-dollars.
- **The one failure** is `cost-one-word`: the answer was right, but the run used 73,240
  tokens against the task's limit of 60,000.
- **Comparisons, one task each, one run each** (they show the mechanism works, and
  measure nothing): with facts 1,240 micro-dollars and 98,855 tokens, against 2,216 and
  49,715 without; single agent 3,407, delegated 3,945, workflow 4,045.
- **Faults it found, both fixed:**
  - the JSON Schema writer produced invalid JSON for a described field of unknown shape
    (`plugin_call`'s input), which the scripted model never shows because it does not
    read tool schemas (377bbf7, two regression tests);
  - an organization-scoped key needs the workspace header (`HeaderAndFixed`, 7ccfcb6).
- **The key was in none of the 385 files the run left**, the session logs included.
- **Not verified by this run:** OpenAI; any model but Claude Haiku 5.5; more than one run
  per task, so no rate; the self-improvement flow against a live model; the browser,
  Deno, Cloudflare and wasmtime hosts with a live model.

## Review

An independent review of the core and the runtime reported fifteen faults. Each has a
regression test (`packages/agent/core/test/turns.test.ts`,
`packages/hosts/host-node/test/runner.test.ts`, and the realm, workspace and session
tests), which holds that:

1. A stopped agent stays stopped when its children report.
2. Budget given to children counts against the parent, and is kept when the parent
   stops first.
3. Input that arrives during the last model call of a turn reaches the model.
4. A session stopped by a loop check can be continued.
5. Acceptance checks and Python programs are held to the agent's tool and path rules.
6. Two requests after the workspace realm ended start one realm.
7. A program that waits behind another keeps its whole limit, and a passed effect
   deadline kills the program.
8. An answer to a snapshot, rewind or fork lost in a crash is recovered.
9. A failed commit leaves the runner's state in memory at its log.
10. A replayed program gets its results in the order of its first run.
11. Mail is delivered once after a crash, and delivered effects come back in commit
    order.
12. No tool call starts while a hook holds the turn, and the after-egress hook runs
    before the after-tool hook.
13. Loop checks compare the result, not the offload note, and count each polling tool
    on its own.
14. Output past the cap is reported when the program ends normally.
15. A model answer that arrives after its call was given up on is counted, and the
    abandoned request is cancelled.

Known limits:

- The deadline for running a program counts from when it is asked for, not from when it
  starts. A program queued behind long ones can be given up on by its deadline; it is
  then killed, and the model is told the call timed out or that its outcome is unknown.
- Late model answers are priced at the agent's current model's rates.

The security review (M7) is in `docs/SECURITY-REVIEW.md`. Fixed, each with a regression
test that failed before the fix:

- A call from code for a tool the prelude does not list is refused, so a Python program
  that leaves Pyodide cannot call, on the realm's channel, a tool its `tools` object
  does not offer (such as `git_fetch` with its credential).
- The Node realm reads its own packages, the installed modules, its binaries and its
  database directory, not the whole repository (graders, held-out tasks and `.git`).
- The proxy refuses a relay call's URL that is not in normal form, so dot segments
  cannot carry a request past a path rule with the secret attached.
- The configuration refuses binding the repository's credential or the decision
  service's key a second time to another host.
- The configuration refuses a role that a spawning role can start with tools and that
  may send what the spawner may not, so a spawned role's egress rules and secrets are
  never wider than its parent's.

Decided by the owner (details in the review):

- **H1** is closed in part and the rest accepted. The Node realm allows no code
  generation from text, so a program cannot leave code behind; values a Python program
  writes onto the realm's shared objects can still persist. Agents sharing a sandbox
  share one trust domain, tool grants included (D15).
- **M6** (2026-12-01): the code that applies the policy to every call is protected as
  "policy enforcement": the agent loop, the core's control code, the tool registry,
  extension and MCP admission, the session, the realm client and the relay. A proposal
  touching any of it is labelled and needs the owner.
- **M7**: the egress hooks judge every request an agent's work sends (git, `install`,
  MCP tools, model calls and the judge's calls, as well as `web_fetch`). Each verdict is
  in the log before the request goes on, and a model call asked again after a kill
  takes the recorded verdict (26.3). The requests the session makes as its own roles
  are exempt; see [the departures](#egress-and-the-proxy).
- **W3**: the verdict gives each held-out metric as within threshold or regressed, and
  no number (17.3); people read the numbers in the result logs. Tokens and money are
  counted by the harness: at the live relay from the vendor's answers, and in a scripted
  run by the harness, which plays the script itself. Wall time is the harness's clock
  (17.2). A candidate that writes crafted counts in its own log gets the same records
  and verdict as an honest one; a test shows it. Verdicts without `heldOut` do not
  parse.

Other hardening:

- On Cloudflare the agent's Worker names a Durable Object only for a request that
  carries the session's ticket, an HMAC of its name keyed with the client token (21.4).
  Without one it answers 401, 426 or 403 and the namespace is not touched; a workerd
  test counts what the Worker asks of the namespace. A client of a deployed host must
  make the ticket; no client in the repository connects to Cloudflare yet.
- A named sandbox stops itself once no session has been joined for
  `sandboxIdleStopMs`, a required realm setting (28.4). The tests that make a sandbox
  from the command line make it inside their `try`, and their `finally` stops it and
  removes the directory. `scripts/with-temp.ts` runs the command in a process group of
  its own and kills what is left of the group when it ends.
- The server tests build the web client's files once. Rebuilding them per import held
  the event loop shared with the server long enough, on a loaded machine, for the
  server's keep-alive timer to close a connection a fetch had already sent on
  (ECONNRESET). That race belongs to HTTP keep-alive and is not tested on its own.

## Assumptions (design section 15)

| # | Status | Evidence |
|---|---|---|
| V1 | Decided, built and tested in local workerd | Durable Object SQLite is synchronous and runs the filesystem unchanged. It has no commit; the owner decided (2026-12-01) that S4 holds as written: the store on it keeps a journal, and a restart undoes what was not committed (DESIGN 6.2). The workspace conformance suite passes on that store inside Durable Objects. An object aborted at each of 40 steps of a program keeps exactly its last commit; the same kills on a store without the journal keep uncommitted writes, so the kills reach them. The runtime killed under four running programs at three moments leaves each at some commit (`packages/hosts/host-cloudflare/test-workerd/journal.test.ts`). Replication, latency and size limits cannot be seen locally. |
| V2 | Size measured; CPU and memory not | QuickJS programs run in the workspace facet of the built host, through the realm's process runner, with files on the facet's SQLite. Size: within the 10 MB of workspace code with the interpreter and numpy (see the budget table). Local workerd enforces no CPU, memory or size limit, so the platform's accounting is not tested; that waits for a deployment to an account the owner provides. In local workerd the facet runs on its agent object's thread (see [the departures](#cloudflare-host)). |
| V3 | Confirmed on Chromium only | SQLite 3.54 on OPFS (the pool-of-access-handles VFS) runs in a Worker inside a frame on a second origin, with no cross-origin isolation and no SharedArrayBuffer, and its data persists across page loads. Under the sandbox origin's content security policy, `fetch` and WebSocket from the Worker are blocked, so the app fetches the SQLite binary and passes it in. The browser host runs whole sessions this way, on both origins (`pnpm run test:browser`: in CI on Chrome Headless Shell 153, the one the pinned Playwright runs, and on this machine on 158). Learned: the pool deletes its own files when opening them fails, unless told to keep them, and opening fails whenever another Worker still holds them, so the host tells it to keep them; a terminated Worker or a reloaded page lets go of the files a moment later, so the next open is retried for a bounded time; one tab holds a session at a time. The first open of a session took 10 to 12 s on this machine, most of it loading Pyodide; recovery after a reload took about 1.5 s. Firefox and Safari are not installed here and are untested. `packages/hosts/host-browser/spike/v3-opfs.ts`. |
| V4 | Confirmed | Deno 2.9.6's built-in SQLite passes the same 42 workspace tests as Node's, in the `deno` CI job. |
| V5 | Confirmed on Node | 10,000 files, 50 MiB: grep over everything in about 0.4 s cold, page cache at its 8 MiB limit. Process RSS on Node is not bounded by the cache budget (SQLite and V8 allocate per read); to be re-checked on Cloudflare. `packages/sandbox/workspace-host/bench/v5.ts`. |
| V6 | Size confirmed, heap not measured | The whole agent side (runtime, tools, egress, both adapters with their SDKs) is 239 KiB gzipped, 24% of the 1 MB Worker budget; the core alone is 26 KiB, 18% of its 150 KB budget. `scripts/measure-bundles.ts`. Startup heap is not measured. |
| V7 | Confirmed on Node | numpy imports from site-packages on the SQLite-backed filesystem in a fresh interpreter. |
| V8 | Confirmed, cooperative only | Deadline through the interpreter's interrupt check, and a ceiling on wasm memory growth, both from the same thread. Long C-level calls (`time.sleep`, large numpy operations) are not interrupted; the hard kill covers them, as 7.1 expects. Memory outside the wasm heap is not covered by the ceiling. |
| V9 | **False on Node 24, true on Node 25 and later, true on Deno 2.9 with stated denials** | Node 24's permission model does not deny network access; the owner chose Node 26 as the minimum, and P3 was changed. On Deno, withholding a permission is not enough: imports from Deno's default hosts work without network permission, a bare `--deny-import` has no effect, and `localStorage` and the Cache API need no permission. The realm is started with each denial stated and the import hosts named, and checks itself at start (S6). Deno still lets the process start worker threads; a worker has no more permissions than its parent. |
| V10 | Decided; built and tested in local workerd; limits unverified | The owner decided (2026-12-01): the workspace Worker runs without Node compatibility, with a stand-in global `location`; compiled packages load by a second path, as modules of the Worker fixed at deploy time, registered before a program runs and linked against the interpreter alone; the 128 MB and startup limits wait for a deployment. Built that way: `adoptCompiledPythonAssets` makes the interpreter's assets from the module the platform compiled, `runPython` registers the built-in libraries of installed wheels, and an agent installs numpy through the egress Worker and uses it, end to end with the scripted model. Workspace code with numpy: 9.29 MB of 10 MB gzipped. The 128 MB and startup limits are not enforced locally and are untested. |
| V11 | Half | Type-checking the core inside QuickJS works: 6 to 8 s and about 107 MiB of wasm memory for 27 files. The core's tests run inside QuickJS with the sandbox's test runner: 87 of 87 in about 11 s and 62 MiB of wasm memory, compiler loading included (`packages/sandbox/wasm-tools/bench/tests-in-quickjs.ts`, on Node, on a busy machine). The agent cannot yet run them on its own checkout: `/self` holds no tests. That memory is tight for Cloudflare. |
| V12 | Confirmed on Node | 1,000 generated files through the real path (`packages/evals/evals/bench/v12.ts`): the TypeScript indexer takes 13.4 s alone and 17.6 s as a whole `facts_index` call; the Python indexer 4.6 s and 8.6 s. Both are inside the example configuration's limits (120 s for a program, 60 s for a tool call). About 1.8 KB of database per fact. Not measured on any other host. |
| V13 | Confirmed | Both SDKs take an injected `fetch` and a placeholder key. Neither sends an idempotency key by itself; the adapters add the header. Whether Anthropic's API deduplicates on it is not verified. Both also run in a browser's Worker; OpenAI's refuses to start there unless told to (see [the departures](#browser-host)). |

M0's exit criterion, "every assumption confirmed", is not met:

- V1, V2 and V10 are tested in local workerd only, which enforces none of the platform's
  limits (the owner decided the findings of V1 and V10 on 2026-12-01);
- V3 is confirmed on one browser of three;
- V6 and V11 are only partly measured;
- V12 is measured on Node alone.

P5 (the wasmtime build) is a stretch, not one of these assumptions. What was found:

- The session loop, the tools, the egress proxy, the realm and the workspace filesystem
  run as components under wasmtime, with the workspace provided through the host.
- The engine the components are built on has no WebAssembly API, so no executor runs
  inside them (QuickJS, Pyodide, the WASI tools, wasm plugins, program hooks).
- It has no `Intl`, no `String.prototype.normalize` and no Unicode property escapes, so
  the fact graph cannot index or search the words of a label.
- Measured on this machine (four cores shared with other work, so the larger numbers
  are under load):

  | Measure | Value |
  |---|---|
  | Agent component, as shipped | 35.9 MB (2.9 MB of bundled JavaScript) |
  | Realm component | 17.3 MB (0.6 MB of JavaScript) |
  | Compiling each with Cranelift | 5 s alone, up to 24 s under load; the compiled form is cached beside the component |
  | Loading, then instantiating, once compiled | Under 0.05 s, then under 0.03 s |
  | Opening a new session | 43 s (84 s under load), most of it writing and hashing `/self` in an interpreter without a JIT |
  | Reopening a session | 8 to 10 s |
  | A turn of three scripted model calls and three file tools | 0.1 to 0.3 s |

  Details under [the departures](#wasmtime-host).

## Milestones

| # | State |
|---|---|
| M0 | Repo and CI workflow in place. Spikes done for V1, V2 and V10 (local workerd), V3 (Chromium), V4, V5, V6 (size), V7, V8, V9, V11 (half), V12, V13. The CI workflow runs its seven jobs (check, deno, cloudflare, evaluation, browser, a11y, wasmtime) on every push and pull request. |
| M1 | **Node**, with a scripted model: edits files, survives a real `SIGKILL` mid-tool-call, answers from `/self`. **Browser (Chromium)**, with a scripted model: edits files, answers from `/self`, and resumes after the realm's Worker is terminated, after a page reload and after the agent's Worker fails, each in the middle of a tool call. The relay exists, and both vendors' SDKs call a stand-in for their service through it from the agent's Worker. The evaluation harness exists (see below). Not done: a run against live models; Firefox and Safari. |
| M2 | **Node**: QuickJS, Pyodide, limits, code mode with replay after a kill, hooks, snapshots and rewind; the shell and its command language; the `install` tool with numpy through the agent. **Browser (Chromium)**: the same executors in the realm's Worker. The agent writes, runs and tests JavaScript (TypeScript included) and Python, installs numpy from the real wheel through the relay and uses it; a program running when the page was reloaded resumes by replay without repeating its effects; the containment tests pass. **WASI tools**, on Node, Deno and in Chromium: the host, `awk` and `sqlite3`, from the shell and through `run_command`, under the path rules and the limits of 7.1, with the hard kill as their only time limit. **Wheels with shared libraries**, on Node, Deno and in Chromium: the agent installs scipy and solves a linear system with `scipy.linalg`, and installs the release's libopenblas and calls it through `ctypes`; each library loaded counts against the run's memory limit. **Cloudflare (local workerd)**: compiled packages are bundled at build time as design 7.2 has it, and an agent installs numpy through the egress Worker and uses it (V10); the platform's limits are untested. |
| M3 | On Node: compaction in both modes (summary with recall, and handoff to a plan file), offload, the memory directory and its tools, configured injection of fact queries into context (F7), the fact graph with its tools, vocabulary and map view, the two code indexers behind `facts_index`, and the system graph (F8). Not done: prompt-cache measurements. The with/without-facts cost comparison exists as two arms of the evaluation suite and a report; run with scripted replies only, it has measured nothing on a real model. |
| M4 | On Node, end to end with a scripted model: subagents, mail, briefs, the role catalogue with tiers, write scopes, executable acceptance checks, output-shape checks and workflows. A three-stage workflow with a parallel middle stage completes; an invalid graph, an incomplete brief and overlapping write scopes are each rejected at parse time. Model-judged checks work, with a scripted judge. A workflow whose session is killed at each of the three boundaries of each node (twelve kill points) finishes after a restart with every node run once. Not done: a judge on a real model. The cost comparison against a single-agent baseline (MA16) exists as three arms of the evaluation suite (single agent, delegation, workflow) and a report; run with scripted replies only, it has measured nothing on a real model. |
| M5 | **Node**: server mode, the client protocol, the web client with the conversation list and the graph, and the CLI. The exit criterion's second half is a test: after a workflow run every conversation and every link is read through the protocol, each link's event is the one that made it, and the directory's log folds to the graph served. The web client was also driven in Chromium against a scripted session (send, live follow, reload, graph, workflow view, narrow screen), with no console errors; that check is not in the suite. Its terminal and file tree are: a Playwright test drives the served page in Chromium against a real server and a scripted session, every call over the WebSocket, no console errors (`packages/evals/evals/test-browser/web-client.test.ts`, in `pnpm run test:browser`). The client protocol over a WebSocket, with the same follow semantics, is tested against a real server (`packages/evals/evals/test/server-channel.test.ts`). **Deno**: the agent and its confined realm run on Deno 2.9.6, started by a launcher that works out the narrowest permissions from the configuration; the end-to-end tests with the scripted model pass there (`pnpm run test:deno`); `serve` runs through the launcher, and the server's tests run on both runtimes. **Cloudflare** (outside this pull request's tested scope, see below), in local workerd: its end-to-end tests with the scripted model pass (`pnpm run test:cloudflare`: files, code mode, the shell, Python and its tests, numpy installed and used, a compiled package refused, an egress denial, containment, a live follow over the WebSocket, the runtime killed while a program waits on a tool call, and the shipped entry's SDK call through the egress Worker), and its size budgets are measured. It is deployed nowhere, so the platform's memory, CPU and startup limits are unverified, and the agent object's heap is not measured. Not done: a deployment, so "the same task passes on every host" is shown for Node, Deno and local workerd only; a way for a user to run a command (the design has none: the terminal is a view). |
| M6 | On Node, with the scripted model: MCP servers, skills, wasm tool plugins and runtime extensions. The exit criterion is a test: a wasm tool not written here runs sandboxed, reads only its declared paths, and a crash or a module that will not stop is a failed call (`packages/evals/evals/test/extensions.test.ts`). The MCP server in the tests is an in-process fetch under the real egress proxy: no real MCP server has been called. |
| M7 | **More WASI tools**: the recipe builds any number of tools from one table in `pins.json`; two are shipped (`awk`, `sqlite3`). See [the departures](#wasi-tools) for what was left out and why. **Conformance**: every port but the Egress port, Transport and the PackageInstaller has a host-neutral suite, and each suite passes against every implementation on Node, Deno and in Chromium. **wasmtime** (P5) exists as a spike that holds: the agent and the realm run as components, a scripted session edits a file and is reopened, and the workspace conformance suite passes there (38 of 38); programs and the fact graph's word index do not run there. **The security review** is done (`docs/SECURITY-REVIEW.md`). First pass: five findings fixed with regression tests; three left for the owner, since resolved (protected paths missing the code that applies the policy, and egress hooks seeing only `web_fetch`, both fixed; a realm reused after Python escaped it, closed in part and the rest accepted as by design, see [Review](#review)). Second pass, over what was merged after it: six fixed with regression tests (a WebSocket client stalling the server before its token, programs writing into `site-packages`, the zip reader inflating past an entry's size, the evaluation workflow installing the candidate before closing the protected checkout, the Cloudflare host serving clients with no token, wasmtime components attaching other databases); one fixed in part (a Local evaluation's candidate no longer inherits the session's secrets, but under `SameUser` can still read them); three left for the owner (a candidate's metrics as a channel for held-out prompts, since fixed by the owner's decision; a branch's workflow posting the protected-path check; a CI verdict matched by its commits only). Since then, a limit of sixteen WebSocket channels waiting for their token closed part of W1's open rest. Named sandboxes (section 28), the Deno launcher's environment guard and that limit came after the second pass and have had no security pass of their own. **The exit criterion** "conformance suite passes on every target" holds for Node, Deno and Chromium; on wasmtime for the workspace suite only; on Cloudflare in local workerd only through its own end-to-end tests and the BlockStore suite (V1), not the port suites. Firefox and Safari were not run. |
| M8 | On Node, and the flow's tests also on Deno, with the scripted model and a stand-in for the repository host under the real egress proxy: records, the three modes, the proposal flow, self-review and the protected-path check. The exit criterion is a test with those stand-ins: given a seeded fault, the session records it with the sequence from its log and opens a pull request that four separate reviewers reviewed; a seeded change to the evaluator ends the proposal. The command line builds the evaluation port from the required setting `selfImprovement.evaluator`, so a `propose` configuration opens there. `GitHubActions` starts `evaluate.yml`, which compares the candidate with its base and uploads the verdict; it is tested against a stand-in for the Actions API under the real egress proxy. `Local` runs this checkout's harness on the pushed commit in a process of its own, tested end to end with the scripted model and the repository host's stand-in. `run_tests` runs test files written for `node:test` in the sandbox's JavaScript engine; a proposal's regression case and the checked-out core run there, and the pure packages' own suites pass there (219 of 220 tests, measured with the bench script). Not done: a run with a live model, so no model has found a fault, written a fix or reviewed one; a call to a real repository host or to GitHub Actions, so `evaluate.yml` has never run; the repository's suites are not in `/self`, so the agent cannot run them on its checkout. |

## Where the implementation departs from the design, or decided something it left open

### The command line

- **One process per session directory.** A process that opens a session holds an
  SQLite exclusive lock on `session.lock` in its directory until it ends, as a
  sandbox's process holds `process.lock` (28.2). A second process is refused with "open
  in another process". The system releases the lock however the process ends, so a
  killed process blocks nothing (crash-only).
- **Reading without opening.** `log`, `records` and `decisions` open only
  `session.sqlite`, read-only. They run no recovery (K2): they ask no model, replay no
  program, start no realm and join no sandbox, and they work while another process has
  the session open. A directory with no `session.sqlite` is refused, and nothing is
  made.
- **Ctrl-C** stops the running turn as a client's stop does (`UserStopped`). A second
  press while it stops ends the process with code 130, and the session resumes when it
  is next opened. At the `chat` prompt, Ctrl-C ends the chat. Two interrupts within
  500 ms count as one press, because under the Deno launcher a terminal's Ctrl-C reaches
  the command line twice.
- **A session that cannot be resumed.** `run` and `chat` on a session that stopped for
  good (a whole-session bound, `Cancelled`, `HookFailed`, `CoreFault`,
  `RecoveryFailed`) say so and exit 1. A turn that was running when the session was
  last open is finished before the new message is sent.
- `host-node/test-node/cli-session.test.ts` runs each case above as a real process
  against a scripted model at the network's far end. Not verified by a test: the second
  Ctrl-C while a turn stops (a stop ends the turn within milliseconds, so the window is
  not reached), and Ctrl-C read by readline on a terminal (the tests send the signal;
  the handler is the same).
- **Exit codes.** `run` gives each stop reason its own exit code (3 to 10), 11 for an
  answer that does not conform to its schema, and 1 for a refusal or a session that
  could not open. A script should test for non-zero.
- **Goals.** A goal lasts one turn, and only the root has one. Its executable checks
  run read-only, as a task's do. The events `goal_set` and `goal_unmet` and the message
  `UserGoal` came without a change of the event schema's version: an older log has none
  of them and reads unchanged.
- **The policy report** is in `@fwa/runtime` (`config/policy-report.ts`), beside the
  configuration it reads, so the command line and the web view use one function. It
  and `cli-policy.ts` are added to the protected paths (policy), with a test.
- **`fwa sandbox verify` takes `--sandboxes`** as well as `--config`, which 30.7 does not
  name: on Deno the launcher must grant the scratch directory the realm is made in, and
  it grants the directory of sandboxes already. On Deno its uncontained check starts
  the realm with `deno run -A`, which the realm refuses at once.
  `sandbox-ownership.ts`, `sandbox-verify.ts` and `verify-probe.ts` are covered by the
  `host-node/src/sandbox/**` entry of the protected paths; the test names them.

### Deno

- **One package, two runtimes, chosen by the entry point.** `host-node` has a
  `RuntimeHost` for Node and one for Deno. `cli.ts` and `cli-deno.ts` each pass theirs
  in, and nothing below an entry point asks which runtime it is on. Tests are the
  exception: `testing.ts` asks, and only tests import it.
- **The Deno agent process is not the boundary.** It is given `--allow-run` for Deno
  itself and `git`, so its own permissions guard against mistakes, not against a
  hostile agent process. The realm is the boundary, as on Node.
- **`serve` on Deno has two more permissions than the other commands**: the one address
  it was told to listen on (`--allow-net=<host>:<port>`, which on Deno also covers
  connecting to it) and the variable named by `--token-env`. The launcher passes SIGINT
  and SIGTERM on to the command line it started, so stopping the launcher stops the
  server.
- **The Deno test job may use the loopback interface** (`--allow-net=127.0.0.1` in place
  of `--deny-net`), so that the server's tests run there; the realm's own denials are
  unchanged and still tested.
- **Every Deno process that uses a named sandbox is granted `--allow-sys=uid`**, to read
  its own user id for the ownership check (C1); nothing else is granted it.
- **An environment variable the launcher did not grant reads as unset in the agent's
  process** (`host-node/src/cli/deno-environment.ts`). Both vendors' SDKs read a few
  dozen variables of their own when a client is made, and on Deno an ungranted read
  throws, which the scripted model never shows. The SDKs see only what the launcher
  grants (the configuration's secrets and the serving token), as in an environment that
  holds nothing else. On Node the agent's process has the whole environment, so
  variables such as `ANTHROPIC_LOG` reach the SDK there.
  `host-node/test-deno/sdk-environment.test.ts` makes an SDK model call under the
  launcher's permission.
- **Three tests outside the Deno job fail on Deno**, for reasons in the tests, not the
  code: two wheel tests expect a decompression stream to hand data over in pieces, and
  one QuickJS test bounds memory that Deno collects later than Node.

### Interfaces for other programs

- **`fwa mcp serve` runs each call as a turn of the role's agent, with a stand-in model**
  that answers with the client's call and then ends the turn.
  - That puts the call through the same policy, hooks, bounds and log as the agent's
    own. The cost: two model turns per call against `modelTurnsPerSession` (and two in
    each user turn against `modelTurnsPerUserTurn`), and log entries (`model_call`,
    `assistant_message`) that stand for the MCP client's choice, not a model's.
  - Calls run one at a time. A role holding `spawn` or `spawn_workflow` is refused,
    since a spawned agent would have no model.
  - It takes `--dir` (the session directory), which the design's command line did not
    name; the directory keeps its role in `mcp-serve-role`.
  - `--project <dir>` imports a project into the session it makes, in place of
    accepting a session `fwa import` made: that session's agent has the configuration's
    root role. It imports once, by the realpath of the directory; a later serve of the
    same session with the same project keeps the session's work.
- **`fwa egress serve` takes more required options than the design named**: `--role`
  (whose rules, keys and budgets apply), `--dir` (its ledger), `--listen`,
  `--token-env`, `--max-request-bytes` and `--max-concurrent`, as for `serve`.
  - A call must name a model the configuration prices, and set `max_tokens` or
    `max_output_tokens`, so that its cost has an upper bound; when usage cannot be read,
    the bound is charged.
  - A call that sets neither is refused or given a limit, by the required setting
    `egressServe.missingOutputLimit`: one entry per role, `Refuse` or `Insert` with a
    number for each of the two routes. The design asked only for the number to be
    within what the proxy allows; that is read as a rule and a key binding for the role
    on that route, a priced model of that vendor, and no more than the smallest output
    limit among those models. The field is added to the bytes as sent, nothing else
    rewritten. The shipped examples insert 16000 for the agent roles on their vendor's
    route and refuse elsewhere.
  - Spend is checked before a call, as in a session, so the call that crosses a budget
    completes and the next is refused.
  - A request with an `Origin` header is refused. Routes other than the two
    (`count_tokens`, `models`) answer 404.
  - The egress hooks see the agent `edge`. A failing `AfterEgress` hook stops the proxy
    for good on that ledger, as it stops a session.
- **The two servers are on Node only.** The Deno launcher has no `mcp` or `egress`
  command.
- **`rpc`, `acp` and `sessions` run on Node only** (see [What runs](#the-agent) for
  why). The design's table did not say which hosts; `mcp serve` and `egress serve` set
  the precedent.
- **`/model` and the protocol's `ChangeModel` are refused while a turn runs.**
  `Session.changeModel` checks, because the core would answer a `ModelChanged`
  delivered mid-turn with an error event. A switch after the first turn makes a summary
  call with its own `stopped`, so it costs one model call and shows in the cost line as
  a turn of its own. No event or schema version changed: `epoch_start` with reason
  `ModelChanged` existed.
- **`Session.changeModel` offers only models the configuration's roles name**, for the
  provider of the main agent's model. A model a role names with two different settings
  is refused as unclear. 9.3 lets the user change the provider as well; that is not
  built, and a model of the other provider is not offered.
- **pi's dialect.** pi's `Model` is given no `baseUrl`, `contextWindow` or `reasoning`,
  since the configuration does not hold them. `get_state` reports
  `autoCompactionEnabled: true` (the session compacts by its configured bounds) and
  leaves out `sessionFile`; `get_session_stats` leaves out `contextUsage`. The effort
  `max` is reported as pi's `xhigh`.
- **The pi export** leaves out images, reasoning blocks, the tool calls the agent makes
  for itself, and the summaries of compaction and of a model switch. Its `cwd` is the
  directory the command runs in: a session's working directory is inside its sandbox,
  and means nothing to pi.
- **The ACP agent** never sends `session/request_permission`, `fs/*` or `terminal/*`,
  takes no MCP servers or extra directories from the editor, gives tool calls no
  `locations`, and offers no prompt templates as commands. `session/set_model` is
  refused; the model is switched from `chat` or `fwa rpc`.
- **The `sessions` commands write no signals**, as `log` and `policy` write none: they
  open no session.
- **`run` with a prompt reads standard input only when it is a pipe from a shell or a
  file**, to refuse the two together. A parent that leaves a socket open as standard
  input (Node's `spawn` with `'pipe'` does) is not read, so `run` with a prompt is not
  held up waiting for it to close.
- **The new files are not classified.** `host-node/src/interop/**`, `cli-rpc.ts`,
  `cli-acp.ts`, `cli-sessions.ts`, `cli-stdio.ts` and `cost-line.ts` are on neither the
  protected-path list nor the agent-writable list, so they are protected until the
  owner classifies them. None applies policy, containment or egress, and each reaches
  the session through the client protocol's service only, so they could be
  agent-writable; `cli-sessions.ts` copies session directories whole and is the one to
  look at first.

### Server, client protocol and web client

- **The terminal is a view; a user cannot run a command.** The brief asked for a way to
  run a shell command from the client under the agent's policy, but the design gives
  none: the core's messages (8.2) are closed and have no user-issued tool call, and A2
  gives a user messages only. A user who wants a command run asks the agent.
- **A run's output appears when the run ends.** The realm reports a program's output
  once, with its exit, and the log holds it once, in the tool result. Nothing streams
  program output, so the terminal shows a run as running until then. The log records
  whether a run exited with 0; any other ending (another code, a limit, a kill) is the
  first line of the output as the model was shown it, and the terminal shows it as
  recorded rather than parse it.
- **The file tree is read, not followed.** It lists the layer the agent works in when
  asked (when the tab is opened, and with Refresh), a directory at a time; nothing
  announces a change. A read waits behind a program the realm is running, since the
  realm answers one request at a time. Reads are not policy-checked and not logged:
  policy governs what the agent may do, and the holder of the session's token is the
  session's user, who can already message and stop the agent. `/self`, `/tools` and
  `/memory` are listed with the workspace, as the agent sees them.
- **The client protocol is version 3, and its HTTP routes are under `/v3/`.** A client
  of an earlier version is answered 404 rather than given shapes it does not know.
- **The WebSocket is written here** (RFC 6455, server side, in
  `packages/hosts/host-node/src/websocket`; the framing rules are pure and checked by
  `check-core.ts`), with no dependency.
  - The tests' clients are the runtime's own `WebSocket`, and a hand-written socket
    client for what a browser never sends.
  - No extension (compression) and no subprotocol is agreed; the protocol has text
    messages only, of at most 1 MiB.
  - The server sends no pings and has no idle timeout: a test leaves a channel idle for
    six seconds, longer than node:http keeps an idle connection, and it stays open and
    silent. TCP keep-alive is on, so a peer that vanished is found by the operating
    system.
- **The page a server sends uses the WebSocket only.** The HTTP client (`Api` in
  `packages/ui/ui-web/src/dom/api.ts`) stays, with the new requests, for clients that
  cannot open a WebSocket; the page does not fall back to it.
- **The server's settings are command-line options, all required**: the address, the
  environment variable that holds the token, and the follower queue limit. The
  configuration file describes the agent, not where it is served.
- **Type removal for the web client uses `node:module`'s `stripTypeScriptTypes`**,
  which Node 26 marks experimental and warns about once at start.

### Agents, delegation and workflows

- **More events than 8.1 first listed** (`model_call`, `hook_call`, `host_call`,
  `layer_changed`), a `Failed` stop reason, a `Literal` shape, and a `runtime` package;
  DESIGN.md describes each.
- **The model switch (9.3) is accepted only between turns.**
- **A spawn past the spawn count or depth bound stops the agent** (R2), like any other
  bound. A spawn that asks for more budget or write scope than its parent has is denied,
  and the parent continues.
- **A delegated agent's stopping hooks do not run.** Every brief has at least one
  acceptance check (executable or model-judged), and the checks decide how the task
  ends. The hook's `acceptance` input is always empty.
- **An executable acceptance check names the tool it runs with**, runs alone, and may
  only read. A brief whose check needs a tool the child's role lacks is refused at
  spawn.
- **A new required setting, `acceptanceJudge`**: the lead-tier role whose model judges
  model-judged checks, and the limit on what a judge is shown. The design said "a
  separate session on a lead-tier model" and named no setting. The judge is one model
  call with no tools, not an agent: it cannot read files beyond those the task changed.
- **A workflow's budget must cover every node's share times its retries plus one**, so
  a retry can never exceed what was set aside.
- **A retried workflow node runs as a new agent** (`<node>-r1`), with a fresh layer and
  conversation, so the failed attempt stays viewable.
- **A program cannot spawn, steer or merge agents.** Those tools are refused from code.
- **Messages sent with priority `Later`** wait in the mailbox until no turn is open.
- **Merge conflicts** are paths both sides changed to different content; identical
  changes on both sides merge.
- **Tokens and spend given to a child are set aside** and count against the parent until
  the child reports. Turns and wall time are narrowed at spawn but not set aside, so a
  parent and its children can each use up to what the parent had left.
- **A halted agent is reported for.** When the runner halts an agent for a core fault or
  a failed recovery, the session cancels its children and tells its parent the task
  failed, with the budget set aside for its children counted as used.
- **Mail and directory records are delivered exactly once**, by committing the
  recipient's mailbox entry and the sender's outbox mark together. This relies on every
  actor of a session sharing one store.

### Tools

- **Tool names use underscores** (`facts_assert`, `self_state`) where DESIGN.md writes
  dots: both vendors restrict tool names to letters, digits, underscores and hyphens.
- **No tool may be named `search` or `describe`**: in code mode those names are the
  discovery functions on `tools` (T4). A session with such a tool is not opened.
- **A third-party object schema with no properties** is read as `unknown` below the top
  level, so the model is offered any value there rather than a closed empty object. At
  the top level it stays an empty structure, because a tool's input must be one: a tool
  whose whole input is a free-form object is offered with no arguments.
- **`self_describe` returns the manifest in brief.** The whole manifest is too large for
  context; it is `/self/manifest.json`.
- **A tool that runs on the agent side gets the egress proxy's fetch for its call**, and
  the requests it makes are recorded with the tool's result.
- **Read before write (30.3).**
  - A partial read counts as a read, and so does a read the system made for the agent.
  - A file a command made is unread.
  - A rewind clears the agent's records, whether the agent's own `rewind` or the
    user's (`fwa rewind`), and so does an import.
  - Removing and moving a file are not guarded.
  - A write guarded by what the agent read goes through if the file was deleted since.
- **`apply_patch`** makes the directories a new file needs.
- **`typecheck` (30.3).**
  - It runs on the Node, Deno and browser hosts. On Cloudflare and Wasmtime the tool's
    description and every call say why it does not run there.
  - The compiler reads its library files under a name that is no workspace path,
    `/__fwa_typescript_lib__`.
  - With `files`, the compiler options are fixed (strict, ES2022, bundler resolution,
    no ambient types). Only `project` takes options from the workspace.
  - It is marked `ReadOnly`.
  - It runs in its tool call's span. A checker that ends without its answer is also
    logged there as a warning, for an operator.
  - Its time must fit under `deadlines.runTool`. The examples give it 50 seconds and
    512 MiB.
- **`diff` (30.3).**
  - It is an agent tool run by the session, like `typecheck`. The event schema is
    unchanged, so there is no wire upgrade.
  - `Snapshot` takes the id `snapshot` returned, or its label; snapshots are found in
    the agent's own log. A comparison with one that a rewind dropped is expected to be
    refused with the workspace's reason; no test covers it.
  - Hidden files, and files the role may not read, are counted in the notes and never
    named. Binary files are named in the notes, so that a patch stays one `apply_patch`
    parses; their bytes are never shown.
  - An offloaded answer is kept in `/.agent/offload`, as any tool's is, outside the
    working directory, so a later `diff` does not see it.
  - The examples allow 200 files and 100 kB in one answer.
- **The notice at the end of a turn (30.3).**
  - Only `chat` gives it.
  - The Deno launcher grants running the command's program.
  - A command that cannot start, or ends with an error, is a warning in the `cli`
    component's log, which standard error shows. Its exit is not waited for.
  - `host-node/src/cli/turn-end.ts`, which starts the command, is a protected path
    (containment).

### Context and memory

- **Handoff starts a new epoch, not a new session.** The design says "a fresh session
  starts". Here the session, its log and its budgets go on, and the conversation starts
  again from the plan file alone. A run bound counted per session would otherwise be
  escaped by handing off.
- **The plan file is per agent**: `<agent id>.md` in the configured `planDirectory`. One
  shared file would be a merge conflict between a parent and each child.
- **Three new required settings**: `memory` (a directory, or `NoMemory`),
  `injectedFacts` (a list, possibly empty) and, in handoff mode, `planDirectory` in
  place of `keepRecentRounds`.
- **Only the memory index survives compaction by itself.** `MEMORY.md` is read at the
  start of every epoch; the other notes are read when the agent asks for them. A
  subagent's notes are in its own layer and reach the parent only by a merge.
- **Injected query results are not in the agent's log.** A request can be rebuilt from
  the log except for them; they are whatever the fact store held at that call.
- **The project memory is one database per session directory** (`facts.sqlite`), not yet
  one per project shared between sessions, and it is a store with an event log rather
  than an actor with a mailbox.

### Stores and versions

- **Stores carry a layout version**: the session store is at 2, the workspace database
  at 4 (chunks cut by content, 6.2). A workspace database of layout 3 is chunked again
  when it is opened; a store written by any other version is refused by name. The event
  schema is at version 7 and is not frozen before a first release.
- **Outbox upgrades.** An effect waiting in the outbox goes through a chain of upgrades
  of its own, one step per wire version, as events and messages do (8.5, X16). The
  outbox records no version, so every step runs. A write or edit stored before version 5
  is read as `Unguarded`. A test stores a program and a write as version 4 stored them,
  and opens the session.
- **A judge's request gained its objective at version 1** with no new version. A judge
  left waiting by a build older than that cannot be upgraded and does not parse.
- **The evaluation harness reads a session's log through the upgrades** (17.2). A test
  grades a version 4 log.

### `/self` and `/tools`

**Both are checked every time a session is opened (X2).** Both are written into the
workspace's base layer. On every open, before any agent runs, the host lists them there
and compares each entry, by content hash, with what the running build would write. No
file is read for this.

```mermaid
flowchart TB
  accTitle: The check of /self and /tools when a session opens
  accDescr {
    If the manifest is the running build's and everything matches, nothing is done.
    If the manifest is the running build's but anything else differs, or a layer above the base holds an entry under either mount, the open fails and names up to five paths; nothing is repaired.
    If the manifest is another build's, or there is none, the new content is staged a bounded piece at a time where no layer shows it,
    one workspace transaction swaps it into the base layer, and then a self_installed event is appended to the log named self.
  }
  open["Session opens: list /self and /tools in the base layer"] --> manifest{"Whose manifest is there?"}
  manifest -- "the running build's" --> same{"Everything else matches, and no upper layer holds an entry under either mount?"}
  same -- yes --> nothing["Nothing is done"]
  same -- no --> fail["The open fails, naming up to five paths; nothing is repaired"]
  manifest -- "another build's, or none" --> stage["Stage the new content in bounded pieces, where no layer shows it"]
  stage --> swap["One workspace transaction puts it in place of the old in the base layer"]
  swap --> record["Append self_installed (the build, and the build it replaced) to the log named self"]
```

- **Kills.** Killed before the swap commits, the session holds the old mounts; the next
  open drops what was staged and starts again. Killed after the swap and before the
  event, it holds the new mounts, and the next open writes the event. Both are tests
  with a real `SIGKILL` (`packages/evals/evals/test/self-upgrade.test.ts`,
  `packages/sandbox/workspace-host/test/mounts.test.ts`). "None" is a new workspace, or a
  creation that was killed.
- **"The same build" means the same manifest.** The manifest holds the hash of each
  document as well as of each source file, so it covers all of `/self`. It also holds
  the tool list, so a configuration change that changes the tools makes a different
  manifest and is recorded as a replacement. A changed working tree at the same commit
  is a different build as well: its source hash differs.
- **An altered `/self/manifest.json`** cannot be told from another build's, so it is
  replaced and recorded, not refused. The record then names whatever build the altered
  file claims, or says the manifest could not be read.
- **Two hashes per record.** `/self/manifest.json` is 6.7 MB, because it is indented; as
  its codec writes it, the manifest is 1.0 MB. Making and hashing the indented text took
  about 140 ms of every open. So a `self_installed` event keeps two hashes: of the
  manifest as its codec writes it, which names the build, and the one the workspace
  gives the file. An open whose build is the last one recorded compares the file with
  the second, and does not make the text; the check then takes about 30 ms of an open on
  the machine the budgets were recorded on. If the file differs and the recorded hash
  turns out not to be that of the build's manifest, the open fails: replacing would not
  help, and would happen again on every open.
- **Apply, then record.** The workspace and the session store are two databases, so the
  replacement and its record cannot be one transaction. The log never says something
  happened that did not. When the mounts hold the running build and the log has no
  record at all, the event written says the replaced build is `Unknown`: the state
  after a kill between the two steps on a new workspace.
- **The base layer is rewritten even when a snapshot has sealed it.** A snapshot keeps
  the agent's work, not the build's files, so `rewind` does not bring an earlier build's
  `/self` back.
- **The `self` log belongs to no agent.** `fwa log` and the system graphs do not show
  it. A replacement writes two lines to the diagnostics stream, which the CLI sends to
  standard error.
- **Bounded pieces.** The content of the mounts is about 8.4 MB, of which the manifest is
  6.7 MB. It goes to the realm in requests of at most 1 MiB of content each (four
  chunks): small files are gathered into one request, and a larger file is sent in runs
  of whole chunks. The realm refuses a request that brings more, so a replacement that
  succeeded was brought in bounded pieces. Each request is one workspace transaction
  that writes rows under a layer number no layer has (0), so no layer's view holds them;
  the commit removes the old mounts from the base layer and gives the staged rows to it.
  A step that fails ends the replacement, and nothing of it can then be committed.
  Staged rows left by a kill are deleted, with their content, when the workspace is next
  opened. The stored manifest is read back in ranges of the same size.
- **Limits.** The agent's process makes the 6.7 MB text of the manifest in memory to
  hash and send it. The kill between two staged pieces is tested on the filesystem
  (`mounts.test.ts`), not through a whole session.
- **Chunks and digests.** A `/self` build record without chunking makes the build
  mounted again on the next start. A record also keeps one digest of both mounts as
  installed: an open of the same build compares it with a listing and hashes no file,
  where chunks cut by content would otherwise have every source file over a few
  kilobytes hashed again on each open.
- **`/self/src` is read from the checkout the agent runs from**, not from a
  content-addressed archive as section 16 says.

### Programs and the realm

- **A new required setting, `processKillGraceMs`**, and two start-up checks: the
  deadlines for running a program and for a file operation must exceed the program time
  limit plus that grace period.
- **On Node, Pyodide asks for an internal (`process.binding`) that the permission model
  blocks.** The realm answers it with the public `fs.constants` and nothing else.
- **Python:** `os.utime` is not supported (so `shutil.copy2` fails), `asyncio.run`
  raises, and Pyodide's loader is entered through an experimental option. See the
  comments in `packages/sandbox/python`.

### Python and wheels

- **A new required setting, `pythonWheels.baseUrl`**: where wheels are downloaded from.
  The design named no setting for it. An egress rule must allow the same address, or
  `install` is denied.
- **A wheel is held in memory** while it is downloaded, passed to the realm and
  unpacked (numpy is about 11 MiB unpacked, scipy's wheel is 14 MB). Its files go to the
  filesystem one at a time. The download is bounded by `egress.maxResponseBytes`.
- **Shared libraries (7.2).** What was found, and what was decided:
  - In the pinned release (314.0.8) scipy does not depend on the lock file's
    `libopenblas`: its wheel carries its own OpenBLAS (`scipy.libs/libopenblas.so`),
    which its compiled modules name as needed and the linker finds through their run
    path. Its wheel is 14,029,750 bytes, so the example builder sets
    `egress.maxResponseBytes` to 32,000,000. Of the lock file's packages only
    `inspice`, `libgdal` and `libsuitesparse` depend on a shared-library wheel.
  - A wheel the lock file marks as a shared library (`install_dir: "dynlib"`, a `.zip`)
    is unpacked into `/.agent/site-packages/.shared-libraries`, with the same records as
    any wheel. Once that directory exists, the interpreter sees it at `/usr/lib`.
    `/usr/lib` is where the release puts such libraries and the first entry of the
    `LD_LIBRARY_PATH` it sets, so the linker finds them by bare name.
  - Pyodide's own loader also loads every such library when its package is loaded; here
    none is loaded until something opens it or names it as needed. A library that needs
    another without naming it would fail here.
  - The linker searches `LD_LIBRARY_PATH` before a library's run path: once
    `libopenblas` is installed, scipy's modules load it rather than scipy's own copy
    (Pyodide behaves the same way).
  - **What is held, and for how long.** A library the program opens itself (an import of
    a compiled module, `ctypes.CDLL`) is read by C's `dlopen` into the interpreter's
    WebAssembly memory, through the mounts in 256 KiB reads, then copied out whole into
    one JavaScript array and compiled. A library named as needed is read with
    `FS.readFile`, also in 256 KiB reads, into one array. The array is dropped when the
    library has been compiled and instantiated, inside the call that loads it; the
    compiled module keeps its own copy of the bytes until the interpreter is dropped at
    the end of the run.
  - So each library's size is counted from the moment it is read to the end of the run,
    and the interpreter's memory plus the libraries loaded must stay within
    `processLimits.memoryBytes`. A library with no room is not read: the linker reports
    a failed load to Python and the run ends as the memory limit
    (`packages/sandbox/python/src/runtime/libraries.ts`). A single library is bounded by
    `filesystem.maxFileBytes`.
  - Not counted: the engine's compiled code beyond the bytes (functions are compiled
    lazily; compiling libopenblas's 6.5 MB without running it raised Node's resident
    memory by 7.5 MB), and, for the one library being loaded, the moment when the array
    and the module's copy exist together.
  - The scipy test loads 25 libraries, 14.2 MB, for `import scipy.linalg`, and the
    interpreter's memory reaches about 54 MB.
  - The two places counted are the imports `_dlopen_js` and `_emscripten_dlopen_js`,
    and `FS.readFile`, which only the linker calls while a program runs. The first reads
    the size from Emscripten's record of the library at the offsets the pinned glue
    itself uses (28 and 32); the tests compare the counts with the sizes of the files.

### Egress and the proxy

- **Egress rules can name one exact path** (`pathExact` in place of `pathPrefix`).
  Requirement E2 describes prefixes only; sections 18.3 and 24.2 describe both. A
  prefix rule that lets a pull request be opened also lets it be merged and approved,
  since those paths lie beneath it, so X7 cannot be met with prefixes. A rule has
  exactly one of the two.
- **The egress proxy gives out its redactor**: a function from text to the text with
  bound secret values replaced by markers. It returns no secret. Records and the pull
  request body are redacted with it before they are sent (X6).
- **A missing bound secret is a typed denial** (`SecretUnavailable`), not a transport
  failure, so it is not retried.
- **Egress hooks on requests made inside an effect (26.3, M7)**, also written into
  26.3:
  - The hooks judge each logical request as its caller made it. A redirect re-enters
    the egress rules and not the hooks, as for `web_fetch`; in `relay` mode the relay
    follows redirects and the agent never sees the later hops.
  - Exempt: requests made as the session's own roles (filing a record, the repository
    role for a proposal and its evaluation, the decision service), and the MCP tool
    lists fetched when a session opens. No agent runs as those roles, the configuration
    fixes where they go, and a decision is asked while a hook runs. Model calls and
    judge calls are not exempt: a deployer whose egress hook should not judge them
    filters it by host.
  - A request a hook refused is recorded as an `egress_request` not sent, with
    `HookDenied` and no rule. Its host and path are recorded as the caller gave them, as
    the core's `hook_call` events already record those of `web_fetch`: the proxy's
    redaction of secret values in a path applies only to requests that reach it.
  - Not verified: an effect with several hooks at a point, killed between two of their
    verdicts (the recorded one is taken and the next asked, by the same code path as the
    tested case); the Cloudflare host and the browser's `relay` mode (they share the
    session code that does this, and the browser suite ran, but no test there
    configures an egress hook).

### Hooks

- **Session-start hooks cannot deny.** They may add context; a failure stops the agent.
- **The hooks of 26.4** (each is also written in 26.4):
  - `Notification` runs when the main agent stops, which is when 30.6's notice would be
    sent. The notice itself is not built, so there is no other event to attach it to.
  - The hooks of the new points run beside the main line, as asides kept in the agent's
    state; a checkpoint from before asides (event schema 1) loads with none. A stopped
    agent can have asides still out, so `fwa run` and `fwa chat` wait for them before
    they end or read the next line, and the tests wait for them too.
  - A message refused by a `UserPromptSubmit` hook at rest stops the agent as failed;
    one refused during a turn is dropped. A broken hook beside the main line, at a point
    that cannot deny, stops a running agent with `HookFailed`, and is only an error for
    an agent that has stopped.
  - A command hook is given its event in `$FWA_HOOK_EVENT`, as JSON, because a program
    the agent runs has empty standard input. Commands written for another harness that
    read the event on standard input have to be changed for that.
  - A command hook has a `timeout` of its own (`RoleLimit` or `Seconds`), which can only
    lower the role's wall-clock limit.
  - Only the Node host reads a hooks file. The browser, Workers and Wasmtime hosts, and
    every caller of `parseConfig` (the Deno launcher, the replay driver and the
    evaluation harness's options), refuse a configuration whose `hooksFile` is a file.
  - Decision hooks are unchanged: their `onYes` is `Deny` or `AddContext`, so none can
    rewrite a call.
  - `packages/agent/runtime/src/config/hooks-config.ts` and
    `packages/hosts/host-node/src/session/node-config.ts` are on the protected paths
    (hooks).

### Decision models

Decision models are a design revision made at the owner's request (3.16, D48, section
27). Not verified:

- No request has been made to the hosted service or to an open server, so the wire
  format is the vendor's documentation as read on 2026-11-30, and the stand-in was
  written from it.
- No threshold has been fitted on real runs. The example's thresholds (0.9 and 0.1) are
  placeholders, with every point in shadow mode.
- No saving of tokens has been measured. Published figures for coding agents are modest
  (a 14% cost cut from letting a decision model answer only when sure, arXiv
  2610.21412), and the larger ones are the vendor's own.
- Not tested: a decision hook or `decideFirst` in the browser through the relay (the
  configuration allows it; no test runs it), and a real kill between a decision and the
  answer it belongs to. The design makes the second safe by construction: the decision
  is recorded in the same transaction as that answer (27.3), and the existing kill tests
  show unanswered effects are run again.
- Choice questions have types and a tested pure part, and no decision point uses them.

### Extensions, MCP and indexing

- **An MCP server's tool list is fetched before any agent exists**, when the session is
  created. Those requests go through the egress proxy as the server's configured
  listing role and count against that role's budgets. They belong to no agent's effect,
  so they are not `egress_request` events in an agent's log (E8 expects every request
  to be one). Their records are stored with the list, in the session's store, and a
  reopened session counts them against the budgets again. The records of a fetch that
  failed part way are stored too, with no list, so the next opening counts them and
  fetches again.
- **The MCP client is written by hand**, a few buffered JSON-RPC exchanges, not the
  protocol's SDK: the SDK would hold the connection and the credential, and every
  request here must leave through the egress proxy.
  - It does not open the server's event stream, so server-initiated messages, sampling
    and resources are not supported; tools only.
  - It probes each server with `server/discover` of revision 2026-07-28 and speaks to
    one that answers statelessly; an older server is set up with `initialize`, asking
    for 2025-11-25 first.
  - A result that asks the client for input is a fault of the call, since the client
    has no one to ask.
  - Tested against a fake server of either revision; no real server of revision
    2026-07-28 was called.
- **A plugin's time limit is the host's hard kill.** A plugin call cannot be
  interrupted from inside the realm.
- **An indexing call is bounded by two settings.** The indexer is a program under the
  process limits, and `facts_index` is a tool call under `deadlines.runTool`, which also
  covers reading the files' hashes and writing the facts. The smaller of the two ends
  the call. A call whose deadline has passed records nothing.
- **A predicate the design's seed list does not name: `indexed_by`.** It records that a
  file's content was read by an indexer version, so a file with nothing in it to report
  is still known to have been read.
- **Loading the TypeScript compiler into the indexer's engine cannot be interrupted.**
  It is one parse of about 9 MB of JavaScript: one to two seconds on a laptop, longer on
  a slow machine. A time limit that falls inside it takes effect when the load ends. If
  `processKillGraceMs` is shorter than what is left of the load, the hard kill ends the
  run first, and the result is `Killed`, not `LimitExceeded`.

### Instructions, skills and templates (30.2)

- The walk is its own required setting, `instructionFiles`, beside
  `projectInstructions`; walked files come after the listed ones, outermost first.
  Files below the working directory are not read. Like the listed files they are data
  items, not the system prompt. The shipped examples walk for AGENTS.md from
  `/workspace` and read `/memory/MEMORY.md` first.
- A skill's `allowed-tools` lasts until the turn ends, recorded by a `skill_loaded`
  event; child agents do not inherit it. Front-matter keys outside the Agent Skills
  format, and entries such as `Bash(git:*)`, are refused.
- A checkpoint from before skill scopes is read as unscoped.
- The `commands` calls are part of client protocol version 3 (`/v3/commands`).
- A manifest problem in the skill index escapes control characters, so a value with a
  line break cannot add a line to the index.
- Not verified: no test types a command at the `chat` prompt or in the web UI's
  composer; the calls they make are tested over HTTP, the channel and the browser host's
  messages.

### Self-improvement

- **Records are filed to a collector, not as issues.** The destination is one URL that
  takes a `POST` of JSON. Filing to the repository host's issues would need a write rule
  on that host, and the rules there are held to the proposal flow's.
- **A role the session sends as holds no tools.** The destination role and the
  repository role are in the catalogue so that egress rules and secret bindings can name
  them. The configuration is refused if either holds a tool.
- **X7 is checked when the configuration is parsed.** In `propose`, a rule on the
  repository host that allows anything but reading must be for the repository role
  alone, name one exact path, and be one of the requests the flow makes. The credential
  may be bound to that role alone.
- **A proposal changes `packages/*/*/src` and adds one regression case.** The checkout
  is what `/self/src` holds, so documentation, scripts, CI and package manifests are not
  in it and cannot be proposed. The commit is built on the running commit's tree, so
  those files are in the branch unchanged.
- **The code cannot change after its commit is planned.** So a blocking finding is
  withdrawn by a reviewer of that aspect, or the proposal is abandoned and another
  begun. The design does not say how a finding is resolved.
- **Step 5's tests run in the sandbox through `run_tests`, and only the pure ones.**
  - A new program kind, `Tests`, loads the TypeScript compiler into the JavaScript
    engine, as the TypeScript indexer does, and runs a fixed test runner there.
  - It reads each module a test imports through one synchronous host call with the
    caller's path rules, and turns it into CommonJS with `transpileModule`. It provides
    `node:test` (`test`, `describe`, `skip`, `todo`; no hooks and no subtests),
    `node:assert`, and UTF-8 `TextEncoder` and `TextDecoder`. A test may import relative
    paths, `@fwa/<name>` (the main entry only, from the checkout it names) and those
    modules.
  - Measured with the bench script over this checkout: core 87 of 87, codec 11 of 11,
    workspace-core 59 of 60 (one test uses `Buffer`), codemode 3 of 3, self 55 of 55,
    ui-web 4 of 4. The egress and facts suites reach for `Request`, `AbortController`,
    `Buffer`, `node:fs` and `node:sqlite`, and do not run.
  - The design says the step runs the core tests. The session does not run them by
    itself: the agent runs `run_tests` and cites the result, or cites nothing and the
    step records that.
- **The repository's suites are not in `/self`.** 17.2 builds `/self` from the packages'
  `src` directories only, and a test checks it, so a proposal's checkout holds no test
  but its regression case. Running the pure packages' suites against a change needs
  their `test` directories in `/self` and in the manifest: about 470 KB and 46 files.
  That is left to the owner.
- **The retrospective is mechanical.** It finds errors, stops at a bound, loop warnings
  and repeated identical calls in the logs, and records the last three as improvement
  candidates. The design says "the agent reviews"; a tool gives the agent the same
  findings so it can record what needs judgement.
- **Flood control for automatic records**: a repeat is counted, and at most
  `selfImprovement.records.maxAutomatic` distinct automatic records are stored. Records
  of core faults are outside the limit and are made in every mode.
- **An automatic record can be lost to a kill.** It is written after the event is
  committed, in a separate write. The event is still in the log.
- **An interrupted proposal step is not re-run by the session.** As with every tool
  call, the model is told the outcome is unknown and calls the step again; each step
  continues from its journal.
- **The protected-path check fails; it does not wait for an approval.** The owner
  merges over the failed check.
  - It tells the agent from the owner by the account that opened the pull request, so
    the agent's credential must belong to another account. In a repository owned by an
    organisation no account is the owner, and every pull request touching a protected
    path fails the check.
  - The workflow says whether the agent has an account, in the step itself:
    `--no-agent-account` here, since the agent opens no pull requests, or
    `--agent-account <login>`. Exactly one is required, and no repository variable or
    secret is read.
- **Read-only zones (18.4, 30.1).** A program's refused write fails with `EROFS` and a
  line on its standard error. The realm reports a push that would change a read-only
  file with the filesystem's `ProtectedPath` failure rather than a new kind. A directory
  is checked whole only for `git_fetch`; a move or removal is checked file by file.
  Event schema version 7 gives the zones to requests to write, move or remove and to the
  accesses programs get (version 6 is the snapshots'); what an earlier version logged
  loads with none. `run_tests` and `typecheck` run in the sandbox; no build does.
- **New required settings**: `selfImprovement` is a union by `mode`, with
  `records.maxAutomatic`, `destination`, `retrospective.everyTurns` and, in `propose`,
  `repository`, `reviewers` and `evaluator`. Embedding code passes `evaluation` when it
  opens a session: a port, or none. A `propose` session does not start without one. The
  command line passes the port `selfImprovement.evaluator` names; a test passes a
  scripted one.
- **Not verified for self-improvement.** No real repository host was called: the
  stand-in answers as the GitHub REST documentation describes, and what the real host
  does with `base_tree`, a repeated reference (422) or the listing of pull requests by
  head was not observed. No real model reviewed anything, found a fault or wrote a
  change: the seeded fault and the reviews are scripts. The CI workflow for protected
  paths was run only as its script against a local stand-in, never on the host. The kill
  test places kills between steps and inside the push and the submission, not inside
  the reply that starts the four reviewers.

### Evaluation

- **A new required setting, `evaluation`** (run count, spending budget, and the
  acceptance thresholds per metric, 17.3). Section 12 listed these under
  self-improvement. They are a key of their own because the evaluation commands need
  them with or without self-improvement, and a proposal's evaluation reads them there
  too.
- **The evaluation suite's protected location is `packages/evals/evals/protected`**, and
  the agent's part of a run is a separate process started from the candidate's
  `packages/evals/evals/src`. The design did not say where either lives.
- **The acceptance rule's details were left open and are decided** (17.3): the four
  metrics; the target measured on development tasks and every metric checked on
  held-out tasks; thresholds relative to the unchanged agent, strict, in exact
  arithmetic; rejection when the two sides differ in tasks, model, configuration or
  budget.
- **A regression case is replayed by the revision under evaluation**, in its own
  process, and the harness decides from the events it reports. The one case in the
  suite was recorded from a scripted session after the fix. It was not replayed against
  the core as it was before the fix, so it is not shown to fail there.
- **Two evaluators, `GitHubActions` and `Local` (17.3, X12).**
  - `GitHubActions` dispatches `evaluate.yml` on the default branch, never on the
    candidate's branch: a dispatch there would run the candidate's copy of the workflow
    and the harness, and the job refuses any branch but the default one.
  - It finds the run by its title (`run-name`, which names both commits), so asking
    again after a kill starts nothing new once the run is listed. A kill in the moment
    between the dispatch and the listing can start a second run. Only the first hundred
    runs are looked at.
  - A failure to reach the host leaves the evidence pending; a refusal as configured, or
    a verdict about other commits, fails it.
  - `Local` runs the harness of a configured checkout on the session's machine with the
    new harness command `proposal`. It keeps each evaluation in a directory of its own
    under the configured work directory, and restarts a harness that stopped without a
    verdict (its heartbeat older than a minute) three times at most.
  - `Local` refuses a candidate that changes more than `packages/*/*/src` and one
    regression case, so the candidate's lockfile and package settings are the base's
    when it is installed. Its evaluation configuration may be an absolute path.
  - The Deno command line, `serve` included, cannot start the harness, a Node program,
    and says so.
- **`evaluate.yml` changed (a protected path).** It takes two new required inputs,
  `base` (a commit, or `none`) and `target` (a metric, or `none`). It runs the unchanged
  agent at `base` before the candidate, applies the acceptance rule with the new harness
  command `verdict`, uploads `verdict.json` and both logs, and titles each run with both
  commits. Without it a proposal could not be compared with its base in CI. A test holds
  the workflow and the evaluator to the same names and inputs.
- **The verdict's reasons name no held-out task.** A reason about too few runs of a
  held-out task, or about the two sides running different tasks, keeps its numbers and
  drops the names (X12). Each summary gives the four metrics on each set.
- **The evaluators' code is refused to the agent.**
  `packages/agent/runtime/src/evaluation` and `packages/hosts/host-node/src/evaluation`
  are new `Refused` entries of the protected paths list (18.4), with a test.
- **A paid evaluation per pushed proposal.** With `GitHubActions` each pushed proposal
  starts one live evaluation of two agents. The workflow runs one at a time; nothing
  limits how many the agent asks for but its own bounds and the key's spending limit.
- **Not verified for the evaluators.** GitHub Actions was never called: the stand-in
  answers as the REST documentation describes. Not observed: how soon a dispatched run
  is listed, whether its `display_title` is the `run-name`, and which host an artifact
  download is redirected to. The example's artifact host,
  `productionresultssa0.blob.core.windows.net`, is an assumption to be checked against
  one real download, and its `runListedWithinMs` of thirty minutes is a guess at how
  long a dispatched run can take to be listed. `Local` with `OtherUser` isolation and
  with a live provider was not run; it was run with `SameUser` and the scripted
  reference runs.
- **Evaluation, what is not verified.**
  - One live spot check has been made, on Claude Haiku 5.5, once per task (see
    [Live spot check](#live-spot-check-2026-12-01-claude-haiku-55)); no live evaluation
    at the configured run count has.
  - The live path was also run end to end against a stand-in for the vendor (the real
    adapter, a separate agent process, the relay and the egress proxy), and the key was
    in no file the run left.
  - Running the agent's process as another user was tried by hand as root with the user
    `nobody` and scripted runs; it is not in the test suite.
  - The live workflow (`.github/workflows/evaluate.yml`) has never run: its network
    block, its closed checkout and its environment secret are as designed and untested.
  - The tokens, money and log predicates of a run come from the log the candidate's own
    code wrote. The Cost layer measures tokens, money and time, not size or memory.
  - Resumption quality after compaction is not measured.

### WASI tools

- **Which WASI tools, and why these.** The shell's built-in commands already cover
  reading, searching and rewriting text by line. Two things a coding agent does often
  were missing and are not small to write again: a field and record language, and a
  database.
  - `awk`: the One True Awk, second edition, version 20251225 (Lucent's permissive
    notice). Columns, sums, joins and reports over text in one line, which the built-in
    `cut`, `sed` and `sort` do not do. Chosen over gawk and mawk, which are GPL.
  - `sqlite3`: the SQLite shell, 3.54.1 (public domain), with FTS5 and the math
    functions. Opening, querying and building SQLite databases, CSV import and export,
    and SQL over data too large to handle a line at a time.
  - Not shipped: `diff`. The candidate with the smallest port was OpenBSD's, and its
    `diffreg.c` carries the four-clause BSD licence with the advertising clause, which
    the task's "permissive licences only" was read to exclude. `git diff` is not in a
    WASI tool's reach at all (it starts processes). A diff tool is still missing.
  - No other tool was tried.
- **`awk`'s source is pinned from Debian's snapshot archive**, by URL and hash: the
  upstream tarball Debian keeps for its `original-awk` package. The project's own
  release archives are on a host this build environment could not reach. The content is
  the upstream release; the pin names the origin.
- **Rebuilding the WASI tools needs two host programs besides the pinned wasi-sdk**:
  `bison` (awk's grammar; the recipe refuses any version but the pinned 3.8.2, because
  its output is compiled into the binary) and a C compiler for the build machine (awk's
  `maketab`, which writes a table and is not part of the binary). CI does not rebuild;
  it checks the committed binaries against their hashes, as for QuickJS.
- **What the tools cannot do, said by the tool and not passed over.** WASI 0.1 has no
  processes and no signals.
  - In `awk`, `system()`, `cmd | getline` and `print | cmd` fail with a message that
    names the reason, and no signal handler is installed.
  - In `sqlite3`, `.shell`, `.system` and everything else that starts a program are
    compiled out (SQLite's own `SQLITE_NOHAVE_SYSTEM` and `SQLITE_OMIT_POPEN`), so they
    are unknown commands. Extensions cannot be loaded; there is no interrupt handler, no
    process id and no host name; `.timer` reports wall time only.
  - The source changes are patch files with pinned hashes, and the flags are pinned with
    the build.
- **`sqlite3` runs without file locks and without WAL.** The realm runs one program at a
  time, so there is nobody to lock against, and a hard kill would leave the lock files of
  the default locking behind. Journal mode is the rollback journal; a killed run leaves
  a journal that the next open rolls back. Temporary tables are in memory.
- **A WASI tool's clock and random numbers are the run's seed.** The clock advances by
  one tick for each reading, so a tool sees time move but a run is replayable. Neither
  shipped tool asks the host for random numbers: `sqlite3` seeds its own from the clock
  and `awk`'s `srand()` uses the clock, so both are the seed's too.
- **A tool that runs out of memory says so itself.** The ceiling is the maximum of the
  module's memory, so growth past it fails inside the tool (`awk: out of memory`, exit
  status 2). The run is reported as exceeding the memory limit only when the module
  cannot start under the ceiling. DESIGN 7.1 says which is which.
- **A WASI tool has no cooperative time limit**, as 7.1 has it. A tool that never ends
  holds the realm until the hard kill, `processKillGraceMs` after the time limit, and
  the run is `Killed`. Nothing committed is lost, and a `sqlite3` database it was
  writing is whole on the next open (a test does this). The shell's own time limit does
  not reach inside a tool. The `shell` and `run_command` tool descriptions say so.
- **A new agent tool, `run_command`**, and a `Program` kind `Wasi`. The design names the
  shell as the way to a WASI tool and leaves a direct way open. It is in the example
  roles that have `shell`. It does not depend on the `shell` setting.
- **Command names resolve to built-in commands, then to the host's tool table, and to
  nothing else** (7.4). A file in the workspace is never run by name, and the agent
  cannot add a tool: the table is part of the build, and the realm refuses to start with
  a binary whose hash is not the pinned one.
- **A shell run whose working directory does not exist** works for built-in commands
  that take absolute paths, but a WASI tool exits with status 126: it cannot enter the
  directory.
- **WASI tools are not on Cloudflare** (7.1, 7.3). They run on Node, on Deno and in the
  browser host.
- **How the browser host gets the tools.** Its server serves each pinned binary at
  `/host/tools/<name>.wasm` on the app origin, after checking it against its pin at
  start. The agent's Worker fetches them and gives them to the realm's Worker in the
  message that starts it, since the sandbox origin's policy lets the realm fetch
  nothing. The realm's Worker hashes each one and stops if a tool is not in the pin
  table, is given twice, is missing or differs. So the browser host's manifest lists
  the two tools, and `run_command` is offered there, because the host can run them
  (P7).
- **Not WASI 0.2.** The host is preview 1 only, as D5 says for v1.

### Budgets

**What the budget check measures, and what it found** (`scripts/budgets.ts`, on Node
26.13.1, Deno 2.9.6 and Chrome Headless Shell 158, on a shared 4-core machine):

| Budget | Measured | Limit |
|---|---|---|
| Core bundle, browser | 46.6 KB gzipped | 150 KB |
| Agent Worker script, browser host | 667.6 KB gzipped, not minified | 1 MB |
| Agent Worker script, Cloudflare host | 330.4 KB gzipped, minified, with both SDKs | 1 MB |
| Filesystem page cache | 8 MiB, the setting in every shipped configuration | 8 MiB |
| Recovery, from start to ready, 10,000 events, Node host | 0.79 s scaled (1.03 s on this machine); earlier 0.69 to 0.96 s | 1 s |
| Recovery, the same, Deno host | 0.42 s scaled; earlier 0.28 to 0.44 s | 1 s |
| Recovery, the same, browser host (Chromium) | 0.76 s scaled; earlier 0.55 to 0.67 s | 1 s |
| Startup heap before first request, Node host | 19.63 MiB, 90% of the limit | baseline 19.72 MiB + 5% |
| Startup heap, Deno host | 13.26 MiB, 88% of the limit | baseline 13.78 MiB + 5% |
| Startup heap, browser host, the agent's Worker | 3.79 MiB, 96% of the limit | baseline 3.62 MiB + 5% |
| Workspace code on Cloudflare | 9.29 MB gzipped, with numpy built in | 10 MB |
| Agent Durable Object steady heap | not measured: local workerd reports no isolate heap, and nothing is deployed | 64 MB |
| Workspace isolate heap | not measured: the same | 112 MB |

- No budget is exceeded.
- The size and recovery rows are from a run with every branch merged, on a machine with
  nothing else running (calibration 0.45 s against 0.35 s on the reference machine, so
  times were scaled by 0.77). "Earlier" gives runs made while other jobs loaded the
  machine, where the scaling is least trustworthy.
- The startup heap rows are from the latest run (after protection, snapshots and chunks
  cut by content); a heap does not move with load.
- **The browser Worker's startup heap is at 96% of its limit**, and the next change
  that adds to what it loads at open is likely to fail the check. The baselines were
  recorded before several merges and have not been recorded again; doing so is a
  reviewed change (see the startup heap baseline below).

**What keeps the startup heap down.** Heap snapshots (dominator trees) of the Node
probe and of the browser's agent Worker showed what an opened session held without
needing it. Each is now made or decoded at first use:

- The self-manifest's JSON text (3.09 MiB, 1.62 million characters, nearly all of it
  the schemas of messages, events and effects; one character outside Latin-1 makes V8
  store it at two bytes a character). The opened session does not carry it; what needs
  it reads `/self/manifest.json`.
- The `self` graph's facts (built at its first query) and the code-mode prelude (made
  for the first program).
- The parsed Pyodide lock file. It is parsed when the session opens, so one that does
  not parse still stops the open, and read again for each installation.
- Codecs for later steps, through the combinator `deferred` (320 bytes each until
  used): the typecheck tool, the OTLP export requests, a proposal's journal events, a
  fact indexing run, the facts tools' outputs, the retrospective, and the code host's
  requests and answers.

The sources and the design read for `/self` are not retained. What is left in the
browser Worker is mostly the codecs a session uses at open (0.46 MiB in module scope),
the bundle's top-level bytecode (0.25 MiB), baseline code and V8's maps.

**Where the recovery time goes.** Profiles of reopening the 10,000-event session show:

- Node loading the agent's source (about a third);
- the agent's side of the session (tools, self-manifest, the hashing for the `/self`
  and `/tools` check, the hook runner, the project memory, the lock file);
- the realm's start (about 130 modules, 2.6 MB of TypeScript, most of it spent
  stripping types, then compiling QuickJS and the Python interpreter);
- the check of the mounts and the fold of the log.

What shortens it:

- `assembleSession` starts the realm first and makes the agent's side meanwhile. The
  hashing for the mounts is outside the check (`expectedMounts` in `self-mount.ts`),
  and a record of the same build with the digest of its mounts spares it unless the
  listing differs. A failure on the agent's side ends the realm once it has started
  (`open-failure.test.ts`).
- The realm hashes the Python assets with Web Crypto on Node, Deno and in a browser
  Worker; the synchronous Cloudflare path keeps the core's hash.
- In the browser, the first realm's files are fetched when the agent starts. The realm
  starts at 0.43 to 0.52 s from the Worker's start rather than 0.66 to 0.76 s, and the
  session is ready at 0.86 to 1.09 s rather than 1.15 to 1.19 s.

The check under a load rising from under 3 to 5 or 7 gave recovery at Node 728 ms
(73%), Deno 368 ms (37%) and the browser 752 ms (75%). Not verified:

- The check on a quiet machine. The scaled figures on this machine vary between runs by
  as much as these changes saved (80 to 82% against an earlier 95 and 99% at the same
  commit).
- One of eight timed browser reopens took 3.2 s, 2.2 s of it in the check of the
  mounts, after the realm was ready. It did not recur, and the cause was not found.

**How the budget check reads 3.8 where 3.8 does not say.**

- **Units.** Sizes that travel are decimal (150 KB is 150,000 bytes), and compressed
  means gzip at its highest level. Memory is binary (8 MB is 8 MiB), as V5 measured it.
- **"Agent Worker script"** is read as a budget of every host whose agent runs in a
  Worker. For the browser host it is measured on the script its server builds and
  serves, which is not minified; compressed means gzip, which that server does not
  apply itself. The realm Worker's script has no budget in 3.8 outside Cloudflare; its
  size is printed with the agent's.
- **Two bundles are stand-ins.** The browser host carries the core inside its agent
  script and serves no file of the core alone, so the core bundle is the core with its
  codecs bundled by itself. The sizes in the V6 row of
  [Assumptions](#assumptions-design-section-15) are the spike's, from before the code
  added since.
- **The Cloudflare host is measured as its build makes it**
  (`host-cloudflare/src/bundle/measure.ts`): the agent's script with both SDKs,
  minified, and the workspace code as the workspace Worker's script and every binary it
  carries, numpy's libraries included, each gzipped on its own and summed. The agent's
  Worker also carries `/self`'s sources and the workspace; that whole upload is printed
  and not checked against anything (see [Questions for the
  owner](#questions-for-the-owner)).
- **The page cache budget** is checked as the setting in every configuration in
  `examples/`. That the cache holds no more than its setting is a test of the workspace
  suite. SQLite's own page cache for the workspace database is at SQLite's default
  (about 2 MiB) and is not part of the setting or of this check.
- **"Start" and "ready" in the recovery budget.** Start is the start of the agent's
  process; ready is the session open with every actor's state folded from its log. The
  session is written by the scripted model through the real agent (10,642 events, 5,000
  small files) with the shipped configuration, two run bounds lifted, and the shipped
  checkpoint interval. About a third of the measured time is Node loading the agent's
  source, which is not bundled; the call that opens the session takes about 0.5 s, most
  of it the realm process starting while the agent's side of the session is made.
- **Startup heap** is the heap in use in the agent's process with a new session open
  and nothing asked of it, after a forced collection, the median of three processes.
  The realm is another process and is not counted.
  - On Node and on Deno it is `process.memoryUsage().heapUsed` after `gc()` (on Deno
    with `--v8-flags=--expose-gc`), the Deno probe running with the permissions the
    launcher gives the agent.
  - In the browser it is the V8 heap of the agent's Worker, read with the DevTools
    protocol that Chromium gives Playwright: `HeapProfiler.collectGarbage` twice with a
    pause between, then `Runtime.getHeapUsage`, whose `usedSize` is the isolate's heap
    in use, what `heapUsed` is on Node. The Worker's `ArrayBuffer` memory (2.1 MiB: the
    binaries it fetched, database pages) and the browser's own objects for it
    (0.04 MiB) are reported beside it and not counted, as Node's external memory is
    not. `performance.measureUserAgentSpecificMemory` was not used: it needs
    cross-origin isolation, which the host does not ask for (V3).
  - On all three hosts the model is the scripted one, so neither vendor's SDK is
    loaded; the shipped agent Worker, with both SDKs, measured once at 5.20 MiB. The
    heap of the agent's Worker before its session is opened is not read.
- **Each host's heap has a baseline of its own** in `scripts/budgets-baseline.json`,
  with its runtime's version: the heaps of three runtimes are not comparable. The Deno
  and browser baselines were recorded with `--record-heap-baseline` on this machine. A
  new major version of Deno, or of the Chromium that the pinned Playwright runs, fails
  the check until a new baseline is reviewed, as a new Node does. The browser has one
  baseline for each major version it is measured on: CI runs the pinned Playwright's
  Chromium (153), and this machine has another (158), so both are recorded. The one for
  153 is the figure CI printed on the merged head (3.67 MiB, to two decimals), since
  that Chromium cannot be installed here.
- **Recovery on Deno and in the browser.** On Deno it is measured as on Node: a session
  written by the probe on Deno, reopened by a new Deno process nine times. In the
  browser the session is written by the browser host itself, through the agent's
  Worker with the scripted model and the realm's Worker, into a Chromium profile on
  disk. Each of the nine timed runs is a new Chromium on that profile, with the same two
  origins, and the time is from the start of the agent's Worker (`performance.now()` in
  it) to its `opened` callback, which is after the session is assembled, the realm's
  Worker included. The three sessions are written side by side, since only the
  reopening is timed. Writing the browser's session took about 8 minutes on the loaded
  machine, against under 2 for Node and Deno, which makes `pnpm run budgets` take 12 to
  15 minutes here. The calibration is Node's, and its ratio scales the three hosts
  alike.
- `pnpm run budgets` needs `deno` on PATH and the Chromium that the pinned Playwright
  runs; without either it fails and says which. The CI job that runs it installs both.

**Recovery time is scaled to a reference machine.** A budget in seconds means seconds
on some machine, and 3.8 names none.

- `scripts/budgets-baseline.json` names one by how long a fixed piece of work takes on
  it (JSON, hashing and starting Node processes, none of it this repository's code).
- Each run times that work where it runs, scales its measurement by the ratio, and takes
  the best of nine for both, since other load can only add time. So a slow or busy CI
  runner does not fail the check, and a fast one does not hide a real regression.
- The reference machine is the one this was written on (four cores of a 2.3 GHz Xeon,
  shared with other work); the owner may want to name another.
- The cost: the check is as exact as the calibration. Repeated runs on a machine shared
  with other work differed by about a tenth. If the limit is ever approached, that
  spread is what to look at first.

**The startup heap baseline is a committed file.** 3.8 gives no limit, only
"regression fails the build".

- The check fails when the heap is more than 5% above the baseline, or when Node's major
  version is not the baseline's.
- A new baseline is recorded with `node scripts/budgets.ts --record-heap-baseline` and
  is a reviewed change to `scripts/budgets-baseline.json`; `--record-reference-machine`
  does the same for the reference machine.
- The baseline was recorded at 18.48 MiB before the browser host, self-improvement and
  WASI tools were merged, and recorded again at 19.72 MiB after them (7% more). The
  check catches growth from here on, and says nothing about whether that 7% was needed.

### Git

- **A new required section, `git`**: `maxPackBytes` (the most of one answer from a
  remote and of one pack sent; it may not exceed `egress.maxResponseBytes`),
  `fetchDepth`, `maxDeltaDepth`, `maxUnpackedBytes` and `identity` (name and email of a
  pushed commit). The design named none. `maxUnpackedBytes` exists because the workspace
  has a limit on one file and none on its total size; one object is bounded by
  `filesystem.maxFileBytes`. The identity is never read from the machine.
- **SHA-1 and inflate are written here.** No SHA-1 was in the repository, and the
  platform's digest is asynchronous while the realm is not. The inflate used for wheels
  is the platform's stream, which is asynchronous too and cannot say where one
  compressed object ends inside a pack. Both are pure code under the purity checker,
  tested against the system's `git` and `zlib`. SHA-1 is used because git names objects
  by it, not for security: the tool's description tells the model that a commit id is
  not proof against a remote that prepared a collision. Repositories that name objects
  by SHA-256 are not supported.
- **Fetch speaks protocol version 2 only**, and a remote that answers in an older one is
  refused; there is no second code path. Push uses the original protocol, which is the
  only one `git-receive-pack` has.
- **A push is stricter than fast-forward.** A fetch is shallow, so the agent cannot tell
  whether its commit descends from a branch's tip unless that tip is the commit it
  fetched or last pushed.
  - A push creates a branch that is absent. It updates an existing branch only when a
    push from the same directory created it and it is still at the commit last pushed
    there (SECURITY-REVIEW L1). Any other existing branch is refused
    (`BranchNotCreatedHere`).
  - The update carries the expected id, so the remote refuses if the branch moved in
    between.
  - There is no option to force, and a branch name that starts with `+` or `refs/` is
    refused.
- **One commit per push, of the whole directory.** There is no index, no history and no
  merge. The pack sent holds only the objects the base commit did not have, each stored
  whole, with no deltas.
- **Symbolic links and submodules.** The workspace filesystem has no links. A link is
  written as a file that holds its target, and is pushed back as a link only while that
  file is unchanged; a changed one becomes an ordinary file. A submodule is an empty
  directory, pushed back as the same submodule entry; files put under it fail the push.
- **The record of where a directory came from is under `/.agent/git`** in the same
  layer, named by a hash of the directory's path. A moved directory cannot be pushed.
  The example roles cannot write there, but path rules are configuration, so the record
  is parsed like any other input, and the remote in it passes the egress rules like one
  the model gave. A record without the list of branches `git_push` created is refused as
  unreadable rather than read as empty.
- **A retried push finds its commit by a record, not by a repeated time.** The design's
  rule that the commit time comes from the tool call makes a replay of the same call
  produce the same commit id, and a test shows it. A model's second call after a lost
  answer is a new call with a new time. So before a pack is sent the commit is recorded
  in the layer; the next push of the same directory, branch and content finds the
  remote branch at that commit and reports success.
- **The tools cannot be called from programs**, like `install`: an unpack holds the
  realm while the calling program's time limit runs.
- **The pack is held in memory**, on the agent side while it is downloaded and in the
  realm while it is unpacked, bounded by `git.maxPackBytes`. Objects stored whole are
  inflated a piece at a time and files are written one at a time. A delta is rebuilt
  with its base in memory: two objects of at most `filesystem.maxFileBytes` each.
- **What egress rules can and cannot express.** A rule sees the method and the path, so
  rules can allow `POST /owner/repo.git/git-upload-pack` and leave out
  `git-receive-pack`: fetch without push, for one repository. A test does this. The
  branch a push names is in the request body, which no rule sees, so rules cannot
  protect one branch; the hosting service or the token's scope has to. The first
  request of a push, `GET .../info/refs`, has the same path as a fetch's, so a
  fetch-only role can still read the list of refs as a push would.
- **Response redaction applies to packs.** The proxy replaces any bound secret's bytes
  in a response (E7). A pack that held them would be changed and would then fail its
  checksum, which is a typed failure of the fetch.
- **Not verified.** No real hosting service was contacted, so nothing is known about
  their redirects, their answers to a wrong credential, their size limits, or servers
  other than git 2.43's own `upload-pack` and `receive-pack`. The kill of a whole agent
  process in the middle of a push or a fetch is tested on Node only; on Deno the kill
  tests are of the realm's part. Packs of more than a few megabytes, and the time a
  large unpack takes against `deadlines.runTool`, are not measured.

### Browser host

- **A new required setting, `browser`**: `NoBrowser`, or the app origin, the sandbox
  origin and the way to the model (`relay` with the relay's origin, or `local-key`). The
  Node and Deno hosts refuse a configuration with `browser` set, and the browser host
  one without it. `secrets.store` has a value for each way.
- **The browser host is served by a command of its own**, `fwa-browser serve`, in
  `host-browser`, not by `fwa`. It builds four bundles with esbuild in memory at start.
  Its options are all required: the configuration, the session's name, the two listen
  addresses and the follower queue limit.
- **The demo has one origin, so its sandbox is an opaque frame** (departs from S3 and
  section 11). GitHub Pages serves one origin and sends no header of the site's
  choosing, so there is no second origin, no COOP or COEP, and no `frame-ancestors`.
  `browser.sandboxOrigin` may be `"null"`: the sandbox is a frame with
  `sandbox="allow-scripts"` and a `<meta>` policy with `connect-src 'none'`, which
  starts the realm as a Worker from a `blob:` address (the design has
  `worker-src 'none'` there). An opaque origin has no private files, so the realm's
  workspace is SQLite in memory. The agent's Worker has no policy of its own on
  Pages; the page's `<meta>` policy limits it to the site and the two vendors' API
  hosts. `fwa-browser serve` refuses `"null"`, and keeps nothing for a realm.
- **The demo keeps the realm's workspace in IndexedDB.** After each commit the realm
  exports its database and sends it to the page (one new message pair, `Save` and
  `Saved`, on a port of its own), and holds its next answer to the agent until the
  page says it is stored. So the stored workspace is never behind the agent's log; it
  can be ahead by the one request whose answer the log had not recorded, which the
  agent recovers from as after any crash of a realm (K1). The page hands the stored
  database to a new realm at start. A session is continued only when its record in
  `localStorage`, a workspace carrying the record's mark and the log are all there;
  otherwise all of it is deleted and the page says why, so two sessions are never
  mixed. The limit is `--stored-workspace-bytes` of `demo-cli`, required (64 MiB for
  the site). Past it, or when the browser will not store it, the stored copy is
  deleted, the header says so, and the session goes on in memory; a reload then
  starts anew. A hard kill of the realm still ends the session in that tab.
- **"Clear stored data" removes only the demo's own entries**, since the origin is
  shared with the account's other Pages sites: the `fwa-demo` database, the
  `fwa-demo.*` keys of `localStorage`, `fwa-agent/`, the two key files and
  `fwa-secrets/` when it is then empty. The theme choice, `fwa.theme`, stays: the
  site's other pages share it, and the dialog says so. After a clear the page shows
  the chooser, since the visitor picks how the new session gets its model.
- **The demo's key is held as `local-key` holds it.** The `Secrets` message now says
  how the key is kept: `Memory`, held by the agent's Worker until the page closes, or
  `Device`, written where `local-key` writes it. The served host always says `Device`,
  as before.
- **The demo's realm is not a secure context**, since it runs from a blob in an opaque
  origin, so the browser gives it no Web Crypto digest. The Python interpreter's
  files are then checked against their pins with the core's own SHA-256, a little
  slower; everywhere else the platform's digest is used as before.
- **The terminal view keyed each run by the event that showed it**, so of two runs
  one reply asked for, only one was shown. It keys them by their call now; the
  demo's test is the one that found it.
- **The demo's scripted agent bundles `scriptedProvider` from `@fwa/evals`**, with a
  six-step script of its own (`src/web/demo/script.ts`). It is a separate bundle from
  the agent's Worker, so the startup heap of that Worker does not carry it.
- **The browser host's startup heap rose by about 5.5 KB with the demo**, from
  4,028,416 to 4,033,900 bytes (the median of three runs each, base and branch
  alternately, Chromium 158), 98% of its limit. It is the demo's source files, which
  `/self` serves to the agent like every file under a package's `src`: the base commit
  with those files added and nothing else changed measures 4,034,040 bytes. The
  changes to the agent's own code add nothing measurable.
- **One served app is one session.** The session's name is an option of the server, as
  `--dir` is on Node. The databases have fixed names in the origin's private files, so
  a second session needs another browser profile or another pair of origins.
- **The relay keeps no account of usage.** Each call states what the session has used,
  and the relay holds its budgets against that. A holder of the relay's token that
  misstates its usage is bounded by the rules, the per-request limits, the size of a
  call and the number of calls open at once, and not by the budgets, as design 24.4
  says. An account kept by the relay per token would close this, and is not built.
- **The relay authenticates by origin and by token.** The design did not say how. The
  token is a setting of the relay, read from an environment variable; the browser is
  given it once and keeps it in the app origin's private files.
- **Secrets are given to the browser in a form or in the address fragment**
  (`#secret.<name>=<value>`), which the page removes from the address at once. The
  fragment exists so that a test, or a link a person makes for themselves, can open a
  session without typing.
- **With `local-key`, all script on the app origin can read the keys**, and a redirect
  cannot be checked against the rules, so a redirected request fails. Both are in design
  24.4. Neither applies to `relay`.
- **The realm's script has a stricter policy than the frame that starts it**, and
  `'unsafe-eval'` is granted nowhere. Chromium governs a Worker by the policy of its own
  script, which a test relies on: served without that header, the realm refuses to
  start.
- **`fetch` is replaced inside the browser realm** by a function that answers the two
  reads Pyodide's loader makes by itself with nothing and refuses the rest. The policy
  is the containment; this keeps the loader from failing on it.
- **The browser realm removes types with `amaro` 1.1.11**, the parser Node has built in,
  as a dependency, with three of its imports of Node modules answered by small functions
  at build time.
- **SQLite's WebAssembly build is `@sqlite.org/sqlite-wasm` 3.54.1-build1**, pinned by
  the hash of its binary, which the server checks at start and each Worker checks before
  use.
- **The OpenAI adapter sets the SDK's `dangerouslyAllowBrowser`.** The SDK refuses to
  start in a browser's Worker without it, to keep keys out of pages. The adapter's
  client holds a placeholder and no key on any host.
- **The page restarts the agent's Worker at most three times in a row**, counting every
  failure before the Worker has run for a minute with the session open. The design has
  a crash-loop limit for actors and none for a host's own process; on Node the process
  is restarted by whoever runs it.
- **An interrupted program is replayed after a reload; an interrupted request is not.**
  This is the Node behaviour, seen again in the browser: `run_code` and `run_python`
  start again and applied host calls are not repeated, while a `web_fetch` that was on
  its way is recorded as outcome unknown and not sent again.
- **`typecheck` runs on the browser host (30.3).** The compiler's library files are
  served as one file, fetched at start beside the compiler, handed to the realm's Worker
  unread, and decoded at the first check. A browser test checks a file with an error and
  one without. On Cloudflare and Wasmtime the tool stays, and its description and every
  call give the reason it does not run there; the M5 test on Cloudflare and the P5 test
  on Wasmtime check the answer.
- **Playwright 1.63.0 is a development dependency of `host-browser`**, for the browser
  tests only. The CI job `browser` installs the Chromium headless shell that version is
  built for, so the lockfile pins the browser.

### Images

- **Event schema.** Images came with event schema 5 (2 to 4 added skill scopes, asides
  and the last sealed turn; 6 and 7 came later). Logs and agent messages at an earlier
  version are upgraded when read, through one chain of steps in
  `codec/src/wire/domain.ts` and `codec/src/wire/upgrades.ts`. A user message held for
  its hooks in a checkpoint is upgraded to one with no images. Outbox effects and graded
  logs go through upgrades too (see [Stores and versions](#stores-and-versions)).
- The store's layout version stays at 2: the two blob tables are made with
  `IF NOT EXISTS` when a store opens.
- **Size.** A client's request body and a channel message are limited to 1 MiB, so an
  image sent through the client protocol is limited below `images.maxBytes`. The web
  client measures the message as it will be sent and refuses an image that would take it
  past that, with the reason. The browser host's page, which reaches the agent by
  messages, has only the configured limits.
- `live.ts`, a protected file of the evaluation harness, has an `image` that throws.
- Each image kept is counted in the metrics `fwa.images.kept` and `fwa.images.bytes`.
  An image a request names whose bytes the store lacks is logged as an error before the
  effect fails.
- **Command line.** `chat` sends `--image` files with its first message only. `run`
  refuses `--image` with `--goal`, since a goal carries no images. The Deno launcher
  grants read access to each `--image` file, as it does to `run`'s goal and schema
  files.
- **The web client attaches images** (PJ3, 21.4): an "Attach images" button opens a file
  picker, and images pasted into the message are attached too. In client protocol
  version 3, `images` is a field of a send beside `trace`, and `SessionInfo` carries
  the session's `images` limits.
- A file of another type, too large, past the count, or that would take the message
  past the 1 MiB a connection carries is refused by name with the reason, in an alert.
  Images waiting are listed with a thumbnail and a remove button; removing one moves
  the focus to the next. The pages' CSP allows `blob:` images for the thumbnails.
- A browser test attaches a PNG by the picker and a JPEG by paste, is refused a text
  file, sends, and finds both in the log and the model's request. An a11y test checks
  the composer with images and a refusal under axe in both themes, and by keyboard.
- A Cloudflare test sends a message with an image of the largest size the host takes,
  over the agent object's socket (PJ3). The host keeps images in the object's SQLite and
  moves none elsewhere. The test checks the log's reference against the image's own
  hash and size. The scripted model of the tests reads the bytes of every image a
  request names, as an adapter does, and fails the call when they are not the ones the
  log names.
- **Cloudflare's row limit.** On Cloudflare an image is kept whole as one row of the
  agent object's SQLite, and the platform documents 2 MB as the most a string, BLOB or
  row there may hold. So when the session opens, the host refuses an `images.maxBytes`
  above 1,998,976 bytes (2,000,000, less room for the row's key), naming the limit
  (`stored-values.ts`). The Cloudflare test sends an image of exactly that size. Local
  workerd does not enforce the platform's limit, so that the refusal's number matches a
  deployment is unverified. Splitting a blob over rows was not done.

### Conformance suites

**Where they are, and what they cover** (13, 17.1). The design names the ports of 5.2
and asks for one suite per port. The build has more ports than that table, and some of
its names have one implementation shared by every host.

- **Where.** The suites are in `packages/agent/runtime/src/conformance/`, behind a
  separate entry (`@fwa/runtime/conformance`) so that no host ships them, except the
  workspace filesystem's, which stays in `@fwa/workspace-host`. Each takes a way to make
  the implementation and returns named cases that throw. It imports nothing of a
  runtime, so any host's test runner can run it (the wasmtime build can import it as it
  is).
- **A suite per port, with an implementation per host** (Node; browser):

  | Port | Node | Browser |
  |---|---|---|
  | Store | `openSqliteStore` | `sqlStore` over SQLite on OPFS |
  | The fact graph's `SqlStore` | `openNodeSqlStore` | `factStore` on OPFS |
  | BlockStore | Node's built-in SQLite | OPFS |
  | Secrets | `environmentSecrets` | `appOriginSecrets` |
  | Timers and Telemetry | Node's | the browser's |
  | Workspace realm | a confined process of Node or Deno | the realm's Worker behind the frame |

- **A suite per port whose one implementation runs on every host**, run on each: Hooks
  (`createHookRunner`), Decisions (`systemOneDecisions`) and ModelProvider (both
  vendors' adapters, replaying each vendor's recorded stream, as section 13 asks).
- **Not in a suite of their own:**
  - the Egress port: one implementation, whose own tests run on Node; the relay and
    `local-key` in Chromium are covered by the browser tests;
  - Transport: server-sent events on Node, messages in the browser; each tested where
    it runs, not by one suite;
  - the PackageInstaller: one implementation over the Workspace port, whose
    `installWheel` is in the Workspace suite; the install over the network is tested on
    Node and in Chromium with numpy;
  - the Workspace port's `git` request: it needs a remote.
- **On Deno** the implementations are the Node host's modules, run by Deno: that is
  what the Deno host is.
- **In the browser** the Store and fact-store suites open their databases in a pool of
  their own in the agent's Worker, and the BlockStore suite in a pool of its own in the
  realm's Worker. "A second connection" there is a second database handle in the same
  Worker; a restart across Workers is what the M1 browser tests show. The Workspace
  suite runs against the test session's own realm, on its main agent's layer, each case
  in a directory of its own: the agent's Worker tells the entry's `opened` the workspace
  as well as the session. The decision adapter is given an egress proxy over a stand-in
  network on every host, as the Node tests do: what the browser run shows is that it
  works in the Worker.

### Cloudflare host

- **The project memory is in the agent object's database** (22.8 says it is a Durable
  Object of its own). Its store is synchronous and another object is reached only by an
  asynchronous call, so its tables are in the agent object's SQLite under the prefix
  `pm_`; the connection rewrites its statements' table names
  (`host-cloudflare/src/store/object-sql.ts`).
- **The event store's connection carries its transactions and layout version.** A
  Durable Object refuses `BEGIN`, `SAVEPOINT` and `PRAGMA user_version`, so
  `SqlConnection` gained `transaction`, `layoutVersion` and `setLayoutVersion`. Node and
  the browser keep the same statements through `sqliteTransactions`.
- **What the host runs is a profile given to `assembleSession`** (`HostProfile`): no
  WASI tools, so `run_command` is not one of its tools and a configuration that names it
  does not parse there (P7); compiled Python packages are the deployment's
  (`CompiledPackages`). `assembleSession` takes QuickJS compiled, since this platform
  compiles nothing at run time.
- **The set of compiled packages is given to the build, not the configuration** (DESIGN
  12 named a "Python package manifest (Cloudflare)" setting). The shipped build has
  numpy. A compiled wheel is told by its platform tag (not `any`).
- **No TypeScript indexer.** The compiler's source would not fit in the 10 MB of
  workspace code beside the interpreter; `facts_index` for TypeScript fails there by
  name. The Python indexer runs. For the same reason `typecheck` does not run there; its
  description and every call say so.
- **The type remover is amaro's WebAssembly, taken out of its source by the build** and
  made a module of the Worker. Two lines of its source are changed in the bundle, and
  any other difference stops the build.
- **The egress Worker is the relay's handler** with a fixed caller origin and a token of
  its own, reached by service binding. The relay client asks for `redirect: 'error'`,
  which this platform does not have; the agent object sends `manual` and refuses a
  redirect from the egress Worker.
- **In local workerd the facet runs on its agent object's thread.** While a program
  computes, the agent object answers nothing: client calls wait, and the hard kill,
  which is the agent object's timer, cannot fire until the program yields. On the
  platform the hard kill is its CPU limit (7.1), which local workerd does not enforce,
  so here a program that never yields is stopped only cooperatively. Whether a deployed
  facet shares the thread is not known.
- **A socket's follows end when the instance that served them is gone.** They are
  written in the socket's attachment, and a new instance tells the client each has
  ended; the client follows again from the last event it has (A4).

### wasmtime host

**The wasmtime host (P5) is two components, not one, and runs no programs.**

- **Name.** The package is `host-wasmtime`, not `host-wasi` as the table in 5.1 names
  it.
- **Two components.** The agent and the realm are separate components, each in a
  wasmtime store of its own, so the realm keeps what section 5 gives it: no network, no
  secrets, its own database only.
  - The realm's component is built without the engine's HTTP support and imports no
    wasi:http. The host links WASI for it without wasi:http, and gives neither
    component a directory, an environment variable or a socket.
  - The host carries the realm protocol's lines between them. "The workspace provided
    by the host through a WIT import" is that channel, backed by the realm component on
    the workspace database.
  - The databases are opened by name, and each component may open only its own (the
    agent `session.sqlite` and `facts.sqlite`, the realm `workspace.sqlite`).
- **Fetch, timers and secrets.** The engine's own `fetch`, over wasi:http, is taken by
  the egress proxy's transport when the agent component loads, and the global is
  replaced by one that refuses. Timers are the engine's, on wasi:clocks. Secrets come
  from a `secrets` import that answers only for variables named on the host's command
  line.
- **The host is Python, not Rust,** on wasmtime's bindings (51.0.0, one package, six
  platform wheels pinned by hash in `host/requirements.txt`). SQLite is in Python's
  standard library, and the host needs no long compile. A Rust host would give typed
  bindings; nothing found here needs one.
- **No programs.** The engine (SpiderMonkey compiled to WebAssembly, interpreted) has no
  WebAssembly API.
  - So the realm is opened with no QuickJS, no Python, no WASI tools and no TypeScript
    indexer, and says so per program (`this host has no JavaScript executor`). The agent
    has no QuickJS for program hooks, and a configuration with one does not open.
  - Running them would take the host running the executors' modules itself, with the
    filesystem calls coming back through the component, which is not built.
  - The shell's built-in commands, git, the typed file tools and the mounts work.
  - Pyodide's loader throws while it loads on an engine it does not recognise, so the
    build replaces it with a module that says there is no Python interpreter; nothing
    reaches it.
- **No text search in the fact graph.** The engine has no `Intl`,
  `String.prototype.normalize` or Unicode property escapes, and the fact graph's word
  index needs all three: asserting a fact about a concept or a literal, or searching by
  text, fails on this host. The pattern is made when called, so the rest of the code
  loads. Making it work needs an engine built with ICU, or the fact index classifying
  letters itself.
- **Interpreted, so slow to open.** The ahead-of-time compiler ComponentizeJS ships
  (NightMonkey) was tried and was killed for lack of memory on this machine after two
  minutes; weval downloads its binary from GitHub releases, which are not reachable
  here. So the components are interpreted, which is why a new session takes about 40 s
  to open.
- **The toolchain.** ComponentizeJS and its engine are some hundreds of megabytes. They
  are installed on their own in `packages/hosts/host-wasmtime/toolchain` from an npm
  lock file, not as a dependency of the workspace. The esbuild bundle is taken as for a
  browser.
- **Not verified:** an answered request through wasi:http (direct connections are
  refused here, so a request the proxy sent ended as a transport failure); a kill of the
  host in the middle of a tool call (a second process reopening a finished session is
  tested); a model through the vendors' SDKs in the component (the shipped build opens a
  session; no model was called); memory use; the Store, egress and other ports'
  conformance suites (not in this branch).

### Named sandboxes

Section 28. These were decided where the owner did not answer, and each is easy to
change (the owner's decision of 2026-12-01 settled the rest):

- **One working tree.** Sessions in one sandbox share one working tree, the realm's main
  layer, which every session's main agent writes directly; last writer wins. A rewind of
  it is never refused; a layer above the target that another session's subagent forked
  from stays in the database for that fork.
- **Where sandboxes live** is the command-line option `--sandboxes <directory>`, needed
  with `--sandbox` and by every `fwa sandbox` command. It is not a setting of the
  configuration, so no configuration changed or gained a key.
- **Realm settings.** A sandbox's realm settings (working directory, largest file, layer
  depth, page cache, kill grace) are those of the configuration it was made with. A
  session whose configuration has other values is refused, each difference named. Every
  other limit travels with the session's own requests.
- **The sandbox's process.** On Node it runs without the permission model: Node grants
  a Unix-domain socket only with `--allow-net`, which is every network. It holds no
  secret, runs no program and starts its realm confined. On Deno it runs under the
  permission model with its socket as its only network.
- **Who connects.** The socket's file modes are the only check (directory 0700, socket
  0600); peer credentials are not read, since Node has no call for them.
- **Notices.** A notice reaches the agent as a new message, `SandboxNotice`, recorded as
  a new event, `sandbox_notice`, which opens no turn and is a note in the next model
  request. A session is told it joined the first time only. Notices are delivered at
  least once (sent again after a crash before the acknowledgement).
- **Protocols.**
  - The client protocol's `SessionInfo` has `sandbox`, and the web client shows it
    beside the build.
  - `RealmLink` has `leave`: a session ending leaves a named sandbox's realm running and
    only ends its own link; on every other host it is the kill.
  - `RealmClient` tries to start its realm again at the next request after a start
    failed, rather than failing every later request the same way, since the user can
    start a named sandbox's process again. This holds for a session's own realm too.
  - The realm protocol has `SharedTree` and `SharedTreeDone`, sent only by the sandbox's
    process; a session's `Fs` request for a snapshot or rewind of the tree is turned
    into one.
- **Tests on Deno.** A Deno process can be granted a Unix-domain socket by its exact
  path only, so `pnpm run test:deno` cannot grant the sockets its tests make. Each
  sandbox scenario runs in a process of its own, with the permissions an agent in a
  sandbox is given plus the sandbox's socket (`sandboxDriverProcess`).
- **Loading.** Named sandboxes have a package entry of their own,
  `@fwa/host-node/sandbox`, and the sandbox client and the `fwa sandbox` commands are
  loaded only when used, so a session with a sandbox of its own loads none of them.
- **Protected paths.** `packages/hosts/host-node/src/sandbox/**` is on the protected
  paths (containment), as are the realm client's hosts that implement `leave`
  (`host-node/src/realm`, `host-node/src/hosts`, `deno-launch.ts`, the Cloudflare facet
  realm and the wasmtime agent).

### Local checkout and rewind

Decided for 30.1 and 30.4:

- A rewind or an import is refused while the root agent is in a turn, waits on a hook,
  or has subagents or workflows running or being cancelled, which it names. Nothing is
  cancelled for it.
- A rewind goes back as far as the workspace keeps layers: a turn whose snapshot was
  merged past `filesystem.maxLayerDepth` is listed with its changes not known, and
  refused.
- Executable bits are not carried by an import, and a patch gives every file mode
  100644.
- An import into a named sandbox's shared tree tells only the importing session; a
  rewind tells every session in it.
- Required settings: `project.turnSnapshots` and `project.import.maxFiles`,
  `maxFileBytes` and `maxTotalBytes`. The Node-host examples take a turn snapshot at
  most every five minutes (`Interval`); the browser examples and the test fixtures have
  them off.
- The protected regression case `stopped-by-turn-bound-takes-next-message` replays a
  recorded log and expects a message that opens a turn to be followed by a model call.
  So the case sets `project.turnSnapshots` to `Off` itself (decided 2026-12-02, under
  the owner's go-ahead); without that setting it fails under the examples.
- The channel calls `Turns`, `TurnDiff` and `Rewind` are part of client protocol
  version 3; they have no HTTP routes.
- `packages/hosts/host-node/src/project/**`, `host-node/src/cli/cli-project.ts` and
  `packages/agent/runtime/src/project/**` are on the protected paths (containment), as
  are `deno-launch.ts` and `hosts/deno-host.ts`, which grant a project command the host
  paths it names.

### Turn snapshots and retention

Turn snapshot modes, chunks cut by content and retention (6.2, 6.3, 30.4):

- `project.turnSnapshots` is `{"kind": "Off"}`, `{"kind": "EachTurn"}` or
  `{"kind": "Interval", "minIntervalMs": n}`; the strings `"On"` and `"Off"` do not
  parse. `project.retention` and `filesystem.chunking` are required settings.
- `filesystem.chunking` is parsed as three whole numbers. That they are powers of two
  with min < average < max, within 64 B and 16 MiB, is checked when the workspace is
  opened, which refuses the session with its reason.
- Turns are numbered as the agent counts its user turns, whether or not they have a
  snapshot. A log written when only snapshotted turns were numbered, where a bound
  stopped a turn before its snapshot, numbers its later turns one higher than it did
  then.
- A snapshot's size is the bytes of the distinct chunks its layer refers to that no
  layer below it does; rows and the database's own overhead are not counted. The first
  snapshot of a chain is its base and is never compacted.
- A turn in `Turns` has `snapshot` and `through`, within client protocol version 3. The
  sandbox protocol is at 3, and a sandbox of an earlier version is refused by name, to
  be made again.
- Since event schema 6 a checkpoint carries `turnSnapshotAt`, the logged time of the
  last turn snapshot; an older checkpoint is upgraded with none.

### Observability

The decisions are in section 31 of the design; these are how it meets the rest of the
code.

- **Observers, not callbacks.** The hosts' options (`NodeSessionOptions`, the server's,
  `RelayStart`, the realm client's, the browser and Cloudflare hosts' parts) take an
  observer, not ad hoc `diagnostics` callbacks, and what they report is a log of the
  component it is about. A core fault is logged once, as an error; the hosts' `notify`
  only publishes it.
- **Command output is not signals.** The command line's own output (including what
  `policy`, `sandbox verify`, `import`, `diff`, `export`, `turns` and `rewind` print) is
  command output.
- The `Telemetry` port is `emit` and `read` of signals, with a conformance suite.
- **Protocols.** In client protocol version 3 a message carries `trace`, and
  `POST /v3/signals` and the channel's `Signals` call read signals. A realm request
  carries `trace`. The sandbox protocol (3) refuses a session of an earlier version.
  Relay protocol 3 allows the `traceparent` header across origins. `CommandRequest`
  carries `trace`.
- **The realm writes no signals of its own.** It passes a request's trace context on,
  and a named sandbox's process writes the program run as a `Server` span in the
  session's trace. A sandbox process and the Cloudflare agent object hold no secret, so
  their signals pass through no redaction of their own; the egress Worker and the
  wasmtime guest redact by the secrets they hold.
- **In a browser**, the page's message protocol has no `Signals` call: the web UI's read
  side is the client protocol over HTTP and the WebSocket, which the browser host does
  not serve. Signals are on the agent Worker's console and in its memory, which
  `self_traces` and `self_metrics` read.
- **On Deno**, the launcher grants read and write of the signal directory to a session
  and a sandbox, and read of it to `logs`, `traces` and `metrics`.
- **Servers.** `fwa mcp serve` and `fwa egress serve` take observers; the MCP server
  logs as `server` (with `fwa.server.protocol` set to `mcp`) and egress serve as
  `egress`.
- An import and a rewind are each a span of the session (`import`, `rewind`), an error
  with its reason when refused.
- The protected evaluation harness (`grade-session.ts`, `run.ts`) and the evaluation's
  project driver pass no `diagnostics` options; nothing they check changed.
- **Signal files are rotated** (31). `observability.maxFileBytes` and
  `observability.maxFiles` are required settings; the examples rotate past 16 MiB and
  keep eight numbered files of each kind. A file is rotated after the append that takes
  it past the limit, so a rotated file may pass it by one line. A named sandbox without
  rotation settings is refused by name, to be made again.
- The signal code, the OTLP codec and the larger client protocol added about 0.2 MiB to
  the browser Worker's startup heap; see [Budgets](#budgets).

### Code layout

- **Each package's `src/` is divided into directories by concern** (the table under
  [Layout](../CONTRIBUTING.md#layout) in `CONTRIBUTING.md`). The protected-path list (18.4) covers them with
  `packages/hosts/host-node/src/realm/**` and `packages/hosts/host-node/src/hosts/**`
  (the agent's side of the realm channel and the Node host's confinement flags), and
  `packages/hosts/host-browser/**` (the browser's containment: the second origin, the
  frame, the content security policy).
- **The purity checker** (`scripts/check-core.ts`) allows type assertions in exactly one
  file, the generic codec combinators.

## Not verified for the interfaces of 29.5

- No real pi and no real ACP client (Zed or another editor) was run against them. The
  pi shapes come from pi's documentation (`docs/rpc.md`, `docs/session.md`), and the ACP
  messages from the protocol's schema; both were written into the tests by hand.
- No live model: every turn in their tests is scripted, so the switch summary's text,
  real token counts and prices were not seen.
- Steering at a terminal is tested through `script` with a scripted model whose replies
  wait, not with a person typing; Ctrl-C during a turn is not in a test.
- Many ACP sessions in one process, and long sessions over `fwa rpc`, were not measured
  for memory.
- These interfaces have had no security pass of their own.

## Not verified for observability

- An OpenTelemetry Collector reading the files. The encoding follows the OTLP JSON rules
  and a test checks the fields a Collector reads, but no Collector was run.
- The console lines on the platforms: Workers Logs and `wrangler tail` were not used,
  and a browser's console was read only through the test harness.
- Volume: a long session's files were not measured. A debug level writes a line for
  every step. Files are rotated and the oldest deleted (`maxFileBytes`, `maxFiles`), but
  a Collector following a file across its rename was not run.
- The cost of a synchronous append per signal on a slow disk.

## Not verified for `fwa mcp serve` and `fwa egress serve`

- A real vendor behind `fwa egress serve`: every test and the runs of
  `examples/interop/try.sh` used fake vendors that follow the APIs' documented shapes.
- Claude Code's interactive mode, which MCP revision it chose, and what it does with a
  404 for a route the proxy does not serve; pi's codemode exposure of MCP tools; any MCP
  client library (none is a dependency here), and any client but pi and Claude Code.
- The proxy under load, or with many clients at once beyond `--max-concurrent`.
- How a real vendor answers a call whose output limit the proxy inserted, and Codex's
  interactive mode with an inserted limit.
- The two servers have had no security pass of their own.

## Not verified for named sandboxes

- The ownership check against a directory made by another user is tested only when the
  tests run as root (it changes the directory's owner); as another user it is skipped.
  The check and the connection are two steps, so a directory swapped between them in a
  shared directory that is not sticky is not caught (C1.1 of the security review).
- `fwa sandbox verify` on macOS. Its test with a weakened confinement keeps the network
  denied, so a realm that could reach the network was not seen to fail the network
  checks. A refusal is matched by the permission model's own words, which a new runtime
  version could change.
- macOS and Windows. The socket path limit is Linux's (107 bytes); macOS allows 103,
  and Windows was not considered.
- More than two sessions in one sandbox at once, and fairness under load: the turn order
  is a unit test of a pure function, and the queued-programs test has two.
- `serve --sandbox`: the client service passes the sandbox to the page, and Chromium
  shows "its own sandbox" for a session that has one; a served session in a named
  sandbox was not opened in a browser.
- Two builds in one sandbox. Each replaces `/self` and `/tools` as it opens; no test
  runs two builds.
- A notice delivered twice after a crash between the log and the acknowledgement: the
  code says at least once, and no test kills a session at that point.
- The heap of the sandbox's own process: no budget of 3.8 covers it.

## Not verified on the Cloudflare host

**Out of this pull request's tested scope (owner's decision, 2026-12-01).** The
Cloudflare host stays in the repository, built and tested as far as local workerd
allows, and its CI job keeps running. It is not claimed as finished, because nothing
about the platform can be tested without an account. Finishing it (a deployment, the
platform's limits, the upload size below) is later work.

- Everything about the platform itself: nothing was deployed. The 128 MB isolate limit,
  the CPU limit as the hard kill, the startup limit, the Worker size limit, facets and
  the Worker loader on the platform, the heap budgets of 3.8.
- Hibernation: local workerd was not seen to evict an idle object, so no test exercises
  a socket that outlives its instance. An object whose realm channel is open probably
  cannot hibernate at all.
- Alarms: the object sets its alarm to its earliest timer, and starting is recovery, but
  no test lets an alarm wake an evicted object.
- The hard kill of the facet (`facets.abort`): no test reaches it, for the reason under
  [Cloudflare host](#cloudflare-host). Killing the whole runtime is tested.
- A model call that succeeds through a vendor's SDK on this host: the stand-in vendor
  refuses every key.

## Not verified on the browser host

- Firefox and Safari. Neither is installed here. Everything was run on Chrome Headless
  Shell only: 153, the one the pinned Playwright runs, in CI, and 158 on this machine.
- The vendors' real services. The relay and `local-key` tests answer for
  `api.anthropic.com` and `api.openai.com` themselves. In particular, that Anthropic's
  API accepts a direct call from a page with the header the transport adds, and that
  OpenAI's accepts one at all, was not tried.
- A relay on another machine, behind TLS. The tests run the relay and both origins on
  this machine over HTTP.
- A redirected request with `local-key`: the code fails it, and no test follows one.
- Storage limits and eviction. A browser may evict an origin's private files; the host
  does not ask for persistent storage, and nothing was measured.
- Serving a different session name to a browser that already holds a session. The
  databases are found by fixed names, and what the host does with a log that belongs to
  another session was not tried.
- Two tabs beyond what the test covers: a second tab is refused and the first goes on.
  Closing the first tab and then opening the session in the second was not tried.
- Of the host's scripts only the agent Worker's is held to a budget (see
  [Budgets](#budgets)). The realm's is 6.5 MB as served, without the binaries, and no
  budget covers it. Heap and recovery are measured in Chromium only, for the agent's
  Worker.
- A WASI tool that never ends. On Node and Deno a test shows that the hard kill ends it
  and that a `sqlite3` database it was writing is whole afterwards; in the browser the
  hard kill is tested with a JavaScript program only.
- A replacement of `/self` by another build. The check on open is the shared code that
  every host runs, and every browser test opens a session through it; a session that one
  build made and another build opens was not run in a browser.

## Not verified for the site

- The deployment: `pages.yml` has never run, and needs the repository's Pages source set
  to "GitHub Actions". The site was built and checked on this machine and its pages were
  served from a local directory, not under the `/<repository>/` path GitHub Pages uses
  (every link is relative, which the tests check).
- The workflows' action versions were raised (checkout 7.0.1, pnpm/action-setup 6.1.1,
  setup-node 7.2.0, upload-artifact 7.0.2, setup-python 7.1.0; upload-pages-artifact
  5.0.0 and deploy-pages 5.0.1 are new), each pinned by commit, and no workflow has run
  with them yet.
- upload-pages-artifact leaves hidden files out of the artifact; the site's only one is
  the build's marker file, `.fwa-site`, which Pages does not need.
- Browsers other than Chromium.
- The demo on GitHub Pages itself. It was built and served under
  `/fun-with-agents/demo/` on this machine, by a server that sends no header, which
  is how Pages serves it; Pages' own caching and content types were not tried.
- The demo against the vendors' real services: that `api.anthropic.com` and
  `api.openai.com` accept a call from the page's origin with the key in it was not
  tried, and the OpenAI mode has no test of its own.
- The demo's private files are per origin, and on `e6qu.github.io` that origin is
  shared by every Pages site of the account. A remembered key, the session's log and
  the stored workspace can be read by any of those sites' scripts; the page says so.
  Nothing about that was tested beyond the page's text.
- The demo's workspace limit was not reached in a test, nor was a browser that
  refuses IndexedDB tried; the code that says so in the header is untested. Whether
  `anthropic-workspace-id` is the header Anthropic's service reads was taken from the
  brief, not tried against the service.

## Questions for the owner

1. **The Cloudflare host does not fit one Worker of 10 MB** (deferred with the rest of
   the Cloudflare host, see [Not verified on the Cloudflare
   host](#not-verified-on-the-cloudflare-host)). The agent's Worker carries the
   workspace Worker it loads as its facet, so the upload is the agent's script, what the
   build is made of for `/self`, and the workspace code: 10.29 MB gzipped in all, each
   module compressed on its own. Each part is within its budget of 3.8, but the
   platform's own limit on a Worker (10 MB compressed on the paid plan, as last
   published) is not. A facet's class comes from a Worker the object loads, so the parts
   cannot be split across Workers as built. Leaving the sources out of `/self` (661 KB)
   would bring it under, with little margin. Nothing was deployed to see how the
   platform counts it.

## Not started

- A deployment of the Cloudflare host to an account (out of this pull request's scope).
- Programs on the wasmtime host.
- An evaluation run on a real model at the configured run count (one spot check was made
  once per task).

The agents, workflows, navigation and observability views (32.3) were built on
2026-12-02; DESIGN 32.3 "As built" says what they are. Not checked by a test:

- a message sent from an agent's details reaching a running delegated agent: the
  scripted sessions the tests use have stopped by the time the page reads them;
- a cancel confirmed in the dialog, for the same reason; the tests check that it is
  refused with the reason, and that the dialog returns the focus;
- a rewind confirmed in the dialog; the tests check only that it can be escaped. The
  route itself is tested by `fwa rewind` and the HTTP route tests;
- the views on the browser host's pages, beyond typechecking and building. They are the
  same module, and the browser host's own tests open the conversation view.
