# Implementation status

[DESIGN.md](DESIGN.md) is the source of truth for what the agent is. This file says
how much of it exists, what was measured, and what is still open. It is updated with
the code.

## What runs today

On Node 26, from source:

- A single agent with the full turn loop: model calls, tool calls with policy, hooks,
  run bounds, loop checks, compaction, checkpoints and recovery.
- The workspace in a confined child process: the SQLite filesystem with layers,
  QuickJS for code mode, Pyodide for Python, time, memory and output limits, and the
  hard kill.
- The shell: a command language with pipes, redirections, here-documents, variables
  and command substitution, and about forty built-in commands, all working on the
  SQLite filesystem under the caller's path rules and the program limits.
- Python packages: the `install` tool resolves names against the pinned Pyodide lock
  file, downloads wheels through the egress proxy, checks their hashes and unpacks
  them into the calling layer. numpy installed and used by an agent is an end-to-end
  test (against a stand-in for the wheel server that serves the real wheel).
- The egress proxy in front of all traffic, model calls included, attaching secrets
  by destination and redacting them from responses.
- Claude and OpenAI through their official SDKs.
- `/self`, the `self` tools, the self-manifest, and bug records for core faults.
- Subagents: an agent hands a task to another through a typed brief; the child runs in
  the background in a forked layer of the workspace, with narrowed tools and paths
  and a share of the budget, and reports by mail. Wait, send, cancel, list, diff and
  merge. Executable acceptance checks run in the sandbox and make a result verified.
  Model-judged checks are put to a judge on the configured lead-tier role, with the
  files the task changed, and need an exact verdict line to pass.
- Workflows: a validated graph of role-based subagents run by a pure workflow actor,
  with data on declared edges, a concurrency limit, retries, declared failure
  handling, and one result back to the spawning agent.
- The fact graph: the `facts_*` tools over the project-memory store, from direct calls
  and from code mode, surviving the session. Queries named in configuration are run
  for every turn request and their results follow the conversation.
- The code indexers (22.7): `facts_index` runs the TypeScript compiler in QuickJS, or
  Python's own parser in Pyodide, over files the role may read, as a program in the
  sandbox. What comes back is parsed before any of it becomes a fact. A file whose
  content was already read by the same indexer version is not read again.
- Extensions (A5, D21): tools of configured MCP servers over Streamable HTTP through
  the egress proxy, called directly or from code; skills with an index at the start
  of every epoch and bodies on demand; wasm tool plugins run in the workspace realm
  on declared paths only, with input and output checked against declared shapes;
  `tool_search` for deferred tools. A skill or plugin whose declared needs exceed the
  loading agent's policy is denied by a typed denial. Skills and plugins written
  during a session load by the same check.
- The system graph (F8): conversation links, workflow graphs, the self-manifest and
  bug records are answered as read-only facts by the same query tools, computed from
  the logs each time they have changed and stored nowhere else. The project memory
  refuses a write that names one of their predicates.
- Memory and compaction: a memory directory whose index is read at the start of
  every epoch, with tools to keep notes in it; compaction to a summary with the
  latest rounds kept and the history searchable, or a handoff to a plan file.
- The session directory: every conversation and the links between them.
- A command line: `node packages/host-node/src/cli.ts run|chat|log|serve`.
- Server mode and the web client: `serve` runs a session behind the client protocol
  (21.4) over HTTP, with followed conversations as server-sent events and a bearer
  token on every request. The page it serves shows the conversation list as a tree,
  the graph with its links, and any conversation live: messages, streamed text, tool
  cards with edits as diffs and program runs as terminal blocks, the todo list, and
  a workflow's nodes. A client detaches and reattaches by sequence number.

```bash
pnpm install
```

```bash
bash scripts/fetch-test-wheels.sh
```

```bash
pnpm run check
```

```bash
ANTHROPIC_API_KEY=... node packages/host-node/src/cli.ts run --config examples/config.claude.json --dir ./session "Write hello.py and run it."
```

The examples in `examples/` are written by `scripts/write-examples.ts` from the same
builder the tests use. The model named in `config.openai.json` is a placeholder to
edit.

No run against a live model has been made from this repository yet: every test uses
a scripted model or a fake network transport, so nothing here needed a key.

## Review

An independent review of the core and the runtime reported fifteen faults. Each is
fixed and has a regression test (`packages/core/test/turns.test.ts`,
`packages/host-node/test/runner.test.ts`, and additions to the realm, workspace and
session tests):

1. A stopped agent was restarted by its children's reports.
2. Budget given to children was not counted against the parent, and was lost when
   the parent stopped first.
3. Input that arrived during the last model call of a turn was never shown to the
   model.
4. A session stopped by a loop check could not be continued.
5. Acceptance checks and Python programs were not held to the agent's tool and path
   rules.
6. Two requests arriving after the workspace realm ended could start two realms.
7. A program that waited behind another lost that time from its limit, and an effect
   deadline could pass without the program being killed.
8. An answer to a snapshot, rewind or fork lost in a crash left the layer changed
   and the agent not knowing.
9. After a failed commit the runner's state in memory was ahead of its log.
10. A replayed program could be given results in a different order from its first
    run.
11. Mail could be delivered twice after a crash, and delivered effects came back in
    key order, not the order they were committed.
12. A tool call could start while a hook held the turn, and the after-egress hook ran
    after the after-tool hook.
13. Loop checks compared the offload note, not the result, and counted all polling
    tools together.
14. Output past the cap was not reported when the program ended normally.
15. A model answer that arrived after its call was given up on was not counted, and
    the abandoned request was left running.

Known limits left in place:

- The deadline for running a program counts from when it is asked for, not from when
  it starts. A program queued behind long ones can be given up on by its deadline; it
  is then killed, and the model is told the call timed out or that its outcome is
  unknown.
- Late model answers are priced at the agent's current model's rates.
- When the crash-loop limit halts an actor whose log cannot be folded, the halting
  event is numbered from an empty state, so writing it can fail. Start-up then ends
  with that error and no recorded halt.

## Assumptions (design section 15)

| # | Status | Evidence |
|---|---|---|
| V1 | Not tested | Needs the Cloudflare host. |
| V2 | Partly | QuickJS is 591 KB raw, 249 KB gzipped, with no WASI imports. CPU and memory on Cloudflare are not measured. |
| V3 | Confirmed on Chromium only | SQLite 3.54 on OPFS (the pool-of-access-handles VFS) runs in a Worker inside a frame on a second origin, with no cross-origin isolation and no SharedArrayBuffer, and its data persists across page loads. With the sandbox origin's content security policy, `fetch` and WebSocket from the Worker are blocked, so the SQLite binary is fetched by the app and passed in. Firefox and Safari are not installed here and are untested. `packages/host-browser/spike/v3-opfs.ts`. |
| V4 | Confirmed | Deno 2.9.6's built-in SQLite passed the same workspace tests as Node's (41 at the time; a 42nd was added since and has not been re-run on Deno), run with `deno test -A --no-check packages/workspace-host/test/node.test.ts`. This is not yet part of CI. |
| V5 | Confirmed on Node | 10,000 files, 50 MiB: grep over everything in about 0.4 s cold, page cache at its 8 MiB limit. Process RSS on Node is not bounded by the cache budget (SQLite and V8 allocate per read); to be re-checked on Cloudflare. `packages/workspace-host/bench/v5.ts`. |
| V6 | Size confirmed, heap not measured | The whole agent side (runtime, tools, egress, both adapters with their SDKs) is 239 KiB gzipped, 24% of the 1 MB Worker budget; the core alone is 26 KiB, 18% of its 150 KB budget. `scripts/measure-bundles.ts`. Startup heap is not measured. |
| V7 | Confirmed on Node | numpy imports from site-packages on the SQLite-backed filesystem in a fresh interpreter. |
| V8 | Confirmed, cooperative only | Deadline through the interpreter's interrupt check and a ceiling on wasm memory growth, both from the same thread. Long C-level calls (`time.sleep`, large numpy operations) are not interrupted; the hard kill covers them, as 7.1 expects. Memory outside the wasm heap is not covered by the ceiling. |
| V9 | **False on Node 24, true on Node 25 and later, true on Deno 2.9** | Node 24's permission model does not deny network access. The owner chose Node 26 as the minimum; P3 was changed. Deno without network, run, FFI and environment permissions denies all of them and files outside the granted directory. Deno still lets the process start worker threads; a worker has no more permissions than its parent. |
| V10 | Not tested | Needs the Cloudflare host. Pyodide with numpy is about 8.9 MiB compressed against the 10 MB budget. |
| V11 | Half | Type-checking the core inside QuickJS works: 6 to 8 s and about 107 MiB of wasm memory for 27 files. Running the core tests inside the sandbox is not done. That memory is tight for Cloudflare. |
| V12 | Confirmed on Node | 1,000 generated files through the real path (`packages/evals/bench/v12.ts`): the TypeScript indexer takes 13.4 s alone and 17.6 s as a whole `facts_index` call; the Python indexer 4.6 s and 8.6 s. Both are inside the example configuration's limits (120 s for a program, 60 s for a tool call). About 1.8 KB of database for each fact. Not measured on any other host. |
| V13 | Confirmed | Both SDKs take an injected `fetch` and a placeholder key. Neither sends an idempotency key by itself; the adapters add the header. Whether Anthropic's API deduplicates on it is not verified. |

M0's exit criterion is "every assumption confirmed". It is not met: V1 and V10
need the Cloudflare host, V3 is confirmed on one browser of three, V6 and V11 are
only partly measured, and V12 is measured on Node alone.

## Milestones

| # | State |
|---|---|
| M0 | Repo and CI workflow in place. Spikes done for V2, V3 (Chromium), V4, V5, V6 (size), V7, V8, V9, V11 (half), V12, V13. The CI workflow has not run yet: GitHub has kept every run queued. |
| M1 | Done on Node, with a scripted model: edits files, survives a real `SIGKILL` mid-tool-call, answers from `/self`. Not done: the browser host, the relay, the evaluation harness beyond the tests, a run against live models. |
| M2 | On Node: QuickJS, Pyodide, limits, code mode with replay after a kill, hooks, snapshots and rewind. The shell and its command language, and the `install` tool with numpy through the agent, work on Node. Not done: WASI tools, wheels that are shared libraries (so scipy cannot be installed). |
| M3 | Compaction in both modes (summary with recall, and handoff to a plan file), offload, the memory directory and its tools, configured injection of fact queries into context (F7), the fact graph with its tools, vocabulary and map view, the two code indexers behind `facts_index`, and the system graph (F8) work on Node. Not done: prompt-cache measurements, and the with/without-facts cost comparison. |
| M4 | Subagents, mail, briefs, the role catalogue with tiers, write scopes, executable acceptance checks, output-shape checks and workflows work on Node, end to end with a scripted model. A three-stage workflow with a parallel middle stage completes; an invalid graph, an incomplete brief and overlapping write scopes are each rejected at parse time. Model-judged checks work, with a scripted judge. A workflow whose session is killed at each of the three boundaries of each node (twelve kill points) finishes after a restart with every node run once. Not done: the cost comparison against a single-agent baseline (MA16), and a judge on a real model. |
| M5 | Server mode, the client protocol, the web client with the conversation list and the graph, and the CLI work on Node. The exit criterion's second half is a test: after a workflow run every conversation and every link is read through the protocol, each link's event is the one that made it, and the directory's log folds to the graph served. The web client was also driven in Chromium against a scripted session (send, live follow, reload, graph, workflow view, narrow screen), with no console errors; that check is not in the test suite. Not done: the Cloudflare and Deno hosts, so "the same task passes on every host" is not shown; a WebSocket transport; the file tree and an interactive terminal in the web client. |
| M6 | MCP servers, skills, wasm tool plugins and runtime extensions work on Node, with the scripted model. The exit criterion is a test: a wasm tool not written here runs sandboxed, reads only its declared paths, and a crash or a module that will not stop is a failed call (`packages/evals/test/extensions.test.ts`). The MCP server in the tests is an in-process fetch under the real egress proxy: no real MCP server has been called. |
| M7 to M8 | Not started. |

## Where the implementation departs from the design, or decided something it left open

- **More events than 8.1 listed** (`model_call`, `hook_call`, `host_call`,
  `layer_changed`), a `Failed` stop reason, a `Literal` shape, and a `runtime`
  package. DESIGN.md has been updated for each.
- **A missing bound secret is a typed denial** (`SecretUnavailable`), not a transport
  failure, so it is not retried.
- **`self_describe` returns the manifest in brief.** The whole manifest is too large
  for context; it is `/self/manifest.json`.
- **`/self` is written when a workspace is created.** It is not refreshed when the
  agent is upgraded under an existing session, and its hash is not re-checked on open
  (X2).
- **The project memory is one database per session directory** (`facts.sqlite`), not
  yet one per project shared between sessions, and it is a store with an event log
  rather than an actor with a mailbox.
- **The model switch (9.3) is accepted only between turns.**
- **A spawn past the spawn count or depth bound stops the agent** (R2), like any other
  bound. A spawn that asks for more budget or write scope than its parent has is
  denied, and the parent continues.
- **A delegated agent's stopping hooks do not run when it has executable acceptance
  checks**: the checks decide. The hook's `acceptance` input is always empty.
- **A workflow's budget must cover every node's share times its retries plus one**,
  so a retry can never exceed what was set aside.
- **A retried workflow node runs as a new agent** (`<node>-r1`), with a fresh layer and
  conversation, so the failed attempt stays viewable.
- **A program cannot spawn, steer or merge agents.** Those tools are refused from code.
- **Session-start hooks cannot deny.** They may add context; a failure stops the agent.
- **Messages sent with priority `Later`** wait in the mailbox until no turn is open.
- **Merge conflicts** are paths both sides changed to different content; identical
  changes on both sides merge.
- **Python:** `os.utime` is not supported (so `shutil.copy2` fails), `asyncio.run`
  raises, and Pyodide's loader is entered through an experimental option. See the
  comments in `packages/python`.
- **On Node, Pyodide asks for an internal (`process.binding`) that the permission
  model blocks.** The realm answers it with the public `fs.constants` and nothing else.
- **Tool names use underscores** (`facts_assert`, `self_state`) where DESIGN.md writes
  dots: both vendors restrict tool names to letters, digits, underscores and hyphens.
- **The purity checker** (`scripts/check-core.ts`) allows type assertions in exactly
  one file, the generic codec combinators.
- **An executable acceptance check names the tool it runs with**, runs alone, and may
  only read. A brief whose check needs a tool the child's role lacks is refused at
  spawn.
- **Tokens and spend given to a child are set aside** and count against the parent
  until the child reports. Turns and wall time are narrowed at spawn but not set
  aside, so a parent and its children can each use up to what the parent had left.
- **A halted agent is reported for.** When the runner halts an agent for a core fault
  or a failed recovery, the session cancels its children and tells its parent the
  task failed, with the budget set aside for its children counted as used.
- **Mail and directory records are delivered exactly once** by committing the
  recipient's mailbox entry and the sender's outbox mark together. This relies on
  every actor of a session sharing one store.
- **Stores carry a layout version** (the session store and the workspace database are
  both at 2). A store written by another version is refused by name; there is no
  migration yet. The event wire shape is still version 1 and is not frozen before a
  first release.
- **A new required setting, `acceptanceJudge`**: the lead-tier role whose model
  judges model-judged checks, and the limit on what a judge is shown. The design
  said "a separate session on a lead-tier model" and named no setting. The judge is
  one model call with no tools, not an agent: it cannot read files beyond the ones
  the task changed.
- **A new required setting, `pythonWheels.baseUrl`**: where wheels are downloaded
  from. The design named no setting for it. An egress rule must allow the same
  address, or `install` is denied.
- **`install` refuses wheels that are shared libraries** (the lock file's
  `DynamicLibraries` packages, such as OpenBLAS). Packages that need one, scipy among
  them, cannot be installed yet.
- **A wheel is held in memory** while it is downloaded, passed to the realm and
  unpacked (numpy is about 11 MiB unpacked). Its files go to the filesystem one at a
  time.
- **A tool that runs on the agent side gets the egress proxy's fetch for its call**,
  and the requests it makes are recorded with the tool's result.
- **Handoff starts a new epoch, not a new session.** The design says "a fresh session
  starts". Here the session, its log and its budgets go on, and the conversation
  starts again from the plan file alone. A run bound counted per session would
  otherwise be escaped by handing off.
- **The plan file is per agent**: `<agent id>.md` in the configured `planDirectory`.
  One shared file would be a merge conflict between a parent and each child.
- **Three new required settings**: `memory` (a directory, or `NoMemory`),
  `injectedFacts` (a list, possibly empty) and, in handoff mode, `planDirectory` in
  place of `keepRecentRounds`.
- **Only the memory index survives compaction by itself.** `MEMORY.md` is read at
  the start of every epoch; the other notes are read when the agent asks for them.
  A subagent's notes are in its own layer and reach the parent only by a merge.
- **Injected query results are not in the agent's log.** A request can be rebuilt
  from the log except for them; they are whatever the fact store held at that call.
- **The web client has no file tree and no terminal of its own.** Section 5's package
  table lists both. Edits are shown as diffs and program runs as terminal blocks,
  from the conversation's events; nothing in the client protocol reads the workspace.
- **The client protocol is served over HTTP with server-sent events only.** No
  WebSocket, and no keep-alive frames: an idle stream that something in between
  closes is followed again by the client from its last event.
- **The server's settings are command-line options, all required**: the address, the
  environment variable that holds the token, and the follower queue limit. They are
  not in the configuration file, which describes the agent and not where it is served.
- **Type removal for the web client uses `node:module`'s `stripTypeScriptTypes`**,
  which Node 26 marks experimental and warns about once at start.
- **An MCP server's tool list is fetched before any agent exists**, when the session
  is created. Those requests go through the egress proxy as the server's configured
  listing role and are counted against that role's budgets, but they belong to no
  agent's effect, so they are not `egress_request` events in an agent's log (E8
  expects every request to be one). Their records are stored with the list, in the
  session's store, and a reopened session counts them against the budgets again.
- **The MCP client is written by hand**, a few buffered JSON-RPC exchanges, and not
  the protocol's SDK: the SDK would hold the connection and the credential, and every
  request here must leave through the egress proxy. It does not open the server's
  event stream, so server-initiated messages, sampling and resources are not
  supported; tools only.
- **A plugin's time limit is the host's hard kill.** A plugin call cannot be
  interrupted from inside the realm.
- **An indexing call is bounded by two settings.** The indexer is a program under
  the process limits, and `facts_index` is a tool call under `deadlines.runTool`,
  which also covers reading the files' hashes and writing the facts. The smaller of
  the two ends the call. A call whose deadline has passed records nothing.
- **A predicate the design's seed list does not name: `indexed_by`.** It records that
  a file's content was read by an indexer version, so that a file with nothing in it
  to report is still known to have been read.
- **A new required setting, `processKillGraceMs`**, and two start-up checks: the
  deadlines for running a program and for a file operation must exceed the program
  time limit plus that grace period.

## Not started

Browser, Deno, Cloudflare and wasmtime hosts; self-improvement
in `report` and `propose` modes; the evaluation suite with graders and held-out tasks;
bundle-size and heap budgets in CI.
