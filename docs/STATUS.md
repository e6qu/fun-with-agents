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
- WASI tools (D5): a WASI 0.1 host over the same filesystem view, and two tools built
  from source in this repository, `awk` and `sqlite3`. The shell finds them by name
  after its built-in commands, and the `run_command` tool runs one without the shell.
  Each binary is pinned like QuickJS: source, patch, flags, imports and output hash in
  `packages/wasm-tools/pins.json`, rebuilt bit for bit by
  `packages/wasm-tools/build/wasi/build.sh`, and checked against its hash in CI and
  when the realm starts.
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
- The budgets of design 3.8 as a check: `pnpm run budgets` measures what can be
  measured today, fails when one is over its limit, and names the rest as not
  measured with the reason. CI runs it on every push.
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
| V1 | Confirmed in local workerd, with a finding that needs the owner | The workspace conformance suite passes (38 of 38) against a block store on `ctx.storage.sql` inside a Durable Object, every call made with no `await`, in workerd 1.20261129.1. There is no commit call: statements become durable whenever the object waits. After a kill, a write followed by a wait was kept and a write after which the object never yielded was lost. The block store's rule, "a crash before `commit` loses everything since the last one", therefore holds only for code that does not wait between its first statement and `commit`, and the process runner waits. See "Questions for the owner". Replication, latency and size limits cannot be seen locally. `packages/host-cloudflare/spike/v1-do-sqlite.ts`. |
| V2 | Size confirmed; CPU and memory measured locally only | QuickJS programs read and write files through synchronous host calls on a Durable Object's SQLite, as an ordinary object and as a facet loaded with `globalOutbound: null`, which was refused `fetch` and sockets. The workspace Worker and `quickjs.wasm` together are 274 KB gzipped, 2.6% of 10 MB. 200 files of 64 KiB took 0.6 to 0.9 s; the engine's wasm memory stayed under 7 MiB. Local workerd enforces no CPU, memory or size limit, so the platform's accounting is not tested. `packages/host-cloudflare/spike/v2-quickjs-fs.ts`. |
| V3 | Confirmed on Chromium only | SQLite 3.54 on OPFS (the pool-of-access-handles VFS) runs in a Worker inside a frame on a second origin, with no cross-origin isolation and no SharedArrayBuffer, and its data persists across page loads. With the sandbox origin's content security policy, `fetch` and WebSocket from the Worker are blocked, so the SQLite binary is fetched by the app and passed in. Firefox and Safari are not installed here and are untested. `packages/host-browser/spike/v3-opfs.ts`. |
| V4 | Confirmed | Deno 2.9.6's built-in SQLite passes the same 42 workspace tests as Node's. They run in the `deno` CI job. |
| V5 | Confirmed on Node | 10,000 files, 50 MiB: grep over everything in about 0.4 s cold, page cache at its 8 MiB limit. Process RSS on Node is not bounded by the cache budget (SQLite and V8 allocate per read); to be re-checked on Cloudflare. `packages/workspace-host/bench/v5.ts`. |
| V6 | Size confirmed, heap not measured | The whole agent side (runtime, tools, egress, both adapters with their SDKs) is 239 KiB gzipped, 24% of the 1 MB Worker budget; the core alone is 26 KiB, 18% of its 150 KB budget. `scripts/measure-bundles.ts`. Startup heap is not measured. |
| V7 | Confirmed on Node | numpy imports from site-packages on the SQLite-backed filesystem in a fresh interpreter. |
| V8 | Confirmed, cooperative only | Deadline through the interpreter's interrupt check and a ceiling on wasm memory growth, both from the same thread. Long C-level calls (`time.sleep`, large numpy operations) are not interrupted; the hard kill covers them, as 7.1 expects. Memory outside the wasm heap is not covered by the ceiling. |
| V9 | **False on Node 24, true on Node 25 and later, true on Deno 2.9 with stated denials** | Node 24's permission model does not deny network access. The owner chose Node 26 as the minimum; P3 was changed. On Deno, withholding a permission is not enough: imports from Deno's default hosts work without network permission, a bare `--deny-import` has no effect, and `localStorage` and the Cache API need no permission. The realm is started with each denial stated and the import hosts named, and checks itself at start (S6). Deno still lets the process start worker threads; a worker has no more permissions than its parent. |
| V10 | Holds in local workerd only under conditions this repository does not meet | The interpreter starts from a precompiled module in a Durable Object and in a facet with no outbound network, and runs programs through this repository's `runPython`, but only with the Worker loaded without Node compatibility, a stand-in global `location`, and a way to build the interpreter's assets from an already compiled module, which `loadPythonAssets` does not have. numpy imports only when its 13 libraries are modules of the Worker, registered before the program runs and linked against the interpreter alone; the process runner has no such step. Gzipped: 6.66 MB for the interpreter, standard library and QuickJS, 8.23 MB with numpy's libraries, against 10 MB. The 128 MB and startup limits are not enforced locally and are untested. See "Questions for the owner". `packages/host-cloudflare/spike/v10-*.ts`. |
| V11 | Half | Type-checking the core inside QuickJS works: 6 to 8 s and about 107 MiB of wasm memory for 27 files. Running the core tests inside the sandbox is not done. That memory is tight for Cloudflare. |
| V12 | Confirmed on Node | 1,000 generated files through the real path (`packages/evals/bench/v12.ts`): the TypeScript indexer takes 13.4 s alone and 17.6 s as a whole `facts_index` call; the Python indexer 4.6 s and 8.6 s. Both are inside the example configuration's limits (120 s for a program, 60 s for a tool call). About 1.8 KB of database for each fact. Not measured on any other host. |
| V13 | Confirmed | Both SDKs take an injected `fetch` and a placeholder key. Neither sends an idempotency key by itself; the adapters add the header. Whether Anthropic's API deduplicates on it is not verified. |

M0's exit criterion is "every assumption confirmed". It is not met: V1, V2 and V10
are tested in local workerd only, which enforces none of the platform's limits, and
V1 and V10 each came with a finding the owner has to decide on; V3 is confirmed on
one browser of three; V6 and V11 are only partly measured; V12 is measured on Node
alone.

## Milestones

| # | State |
|---|---|
| M0 | Repo and CI workflow in place. Spikes done for V1, V2 and V10 (local workerd), V3 (Chromium), V4, V5, V6 (size), V7, V8, V9, V11 (half), V12, V13. The CI workflow runs both jobs on every push. |
| M1 | Done on Node, with a scripted model: edits files, survives a real `SIGKILL` mid-tool-call, answers from `/self`. Not done: the browser host, the relay, the evaluation harness beyond the tests, a run against live models. |
| M2 | On Node: QuickJS, Pyodide, limits, code mode with replay after a kill, hooks, snapshots and rewind. The shell and its command language, and the `install` tool with numpy through the agent, work on Node. WASI tools work on Node and Deno: the host, `awk` and `sqlite3`, from the shell and through `run_command`, under the path rules and the limits of 7.1, with the hard kill as their only time limit. Not done: wheels that are shared libraries (so scipy cannot be installed). |
| M3 | Compaction in both modes (summary with recall, and handoff to a plan file), offload, the memory directory and its tools, configured injection of fact queries into context (F7), the fact graph with its tools, vocabulary and map view, the two code indexers behind `facts_index`, and the system graph (F8) work on Node. Not done: prompt-cache measurements, and the with/without-facts cost comparison. |
| M4 | Subagents, mail, briefs, the role catalogue with tiers, write scopes, executable acceptance checks, output-shape checks and workflows work on Node, end to end with a scripted model. A three-stage workflow with a parallel middle stage completes; an invalid graph, an incomplete brief and overlapping write scopes are each rejected at parse time. Model-judged checks work, with a scripted judge. A workflow whose session is killed at each of the three boundaries of each node (twelve kill points) finishes after a restart with every node run once. Not done: the cost comparison against a single-agent baseline (MA16), and a judge on a real model. |
| M5 | Server mode, the client protocol, the web client with the conversation list and the graph, and the CLI work on Node. The exit criterion's second half is a test: after a workflow run every conversation and every link is read through the protocol, each link's event is the one that made it, and the directory's log folds to the graph served. The web client was also driven in Chromium against a scripted session (send, live follow, reload, graph, workflow view, narrow screen), with no console errors; that check is not in the test suite. The Deno host works: the agent and its confined realm run on Deno 2.9.6, started by a launcher that works out the narrowest permissions from the configuration, and the end-to-end tests with the scripted model pass there (`pnpm run test:deno`). Not done: the Cloudflare host, so "the same task passes on every host" is shown for Node and Deno only; `serve` on Deno; a WebSocket transport; the file tree and an interactive terminal in the web client. |
| M6 | MCP servers, skills, wasm tool plugins and runtime extensions work on Node, with the scripted model. The exit criterion is a test: a wasm tool not written here runs sandboxed, reads only its declared paths, and a crash or a module that will not stop is a failed call (`packages/evals/test/extensions.test.ts`). The MCP server in the tests is an in-process fetch under the real egress proxy: no real MCP server has been called. |
| M7 | "More WASI tools": the recipe builds any number of tools from one table in `pins.json`, and two are shipped (`awk`, `sqlite3`); see the departures below for what was left out and why. Not done: the wasmtime build, the security review. |
| M8 | Not started. |

## Where the implementation departs from the design, or decided something it left open

- **More events than 8.1 listed** (`model_call`, `hook_call`, `host_call`,
  `layer_changed`), a `Failed` stop reason, a `Literal` shape, and a `runtime`
  package. DESIGN.md has been updated for each.
- **A missing bound secret is a typed denial** (`SecretUnavailable`), not a transport
  failure, so it is not retried.
- **`self_describe` returns the manifest in brief.** The whole manifest is too large
  for context; it is `/self/manifest.json`.
- **`/self` and `/tools` are checked every time a session is opened (X2).** Both are
  written into the workspace's base layer. On every open, before any agent runs, the
  host lists them there and compares each entry, by content hash, with what the running
  build would write. No file is read for this.
  - The manifest is the running build's and everything matches: nothing is done.
  - The manifest is the running build's and anything else differs, or a layer above the
    base holds an entry under either mount: the open fails and names up to five paths.
    Nothing is repaired.
  - The manifest is another build's: both mounts are replaced in the base layer in one
    workspace transaction, and then a `self_installed` event (the build, and the build
    it replaced) is appended to a log named `self` in the session store. Killed before
    the transaction commits, the session holds the old mounts and the next open replaces
    them. Killed after it and before the event, it holds the new mounts and the next
    open writes the event. Both kills are tests with a real `SIGKILL`
    (`packages/evals/test/self-upgrade.test.ts`, `packages/workspace-host/test/mounts.test.ts`).
  - No manifest is there (a new workspace, or a creation that was killed): the mounts
    are installed and recorded the same way.

  What this decided, and its limits:
  - "The same build" means the same manifest. The manifest now holds the hash of
    each document as well as of each source file, so it covers all of `/self`. It also
    holds the tool list, so a configuration change that changes the tools makes a
    different manifest and is recorded as a replacement. A changed working tree at the
    same commit is a different build as well: its source hash differs.
  - A `/self/manifest.json` that was altered cannot be told from another build's, so it
    is replaced and recorded, not refused. The record then names whatever build the
    altered file claims, or says the manifest could not be read.
  - `/self/manifest.json` is 6.7 MB, because it is indented; as its codec writes it the
    manifest is 1.0 MB. Making and hashing the indented text took about 140 ms of every
    open. So a `self_installed` event keeps two hashes:
    of the manifest as its codec writes it, which names the build, and the one the
    workspace gives the file. An open whose build is the last one recorded compares the
    file with the second and does not make the text. The check then takes about 30 ms
    of an open on the machine the budgets were recorded on. If the file differs and the
    recorded hash turns out not to be that of the build's manifest, the open fails:
    replacing would not help, and would happen again on every open.
  - The workspace and the session store are two databases, so the replacement and its
    record cannot be one transaction. The order is apply, then record: the log never
    says something happened that did not.
  - When the mounts hold the running build and the log has no record at all, the event
    written says that what was replaced is `Unknown`. This is the state after a kill
    between the two steps on a new workspace.
  - The base layer is rewritten even when a snapshot has sealed it. A snapshot keeps
    the agent's work, not the build's files, so `rewind` does not bring an earlier
    build's `/self` back.
  - The `self` log belongs to no agent. `fwa log` and the system graphs do not show it.
    A replacement writes two lines to the diagnostics stream, which the CLI sends to
    standard error.
  - When the mounts are installed or replaced, their whole content, about 8.4 MB of
    which the manifest is 6.7 MB, goes to the realm in one message, as a wheel does.
    That is more than "never held in memory" allows for file data, and it was already
    so for the manifest before this change. A replacement took about 1.5 s on the
    machine the budgets were recorded on; it happens once for each change of build.
  - `/self/src` is still read from the checkout the agent runs from, not from a
    content-addressed archive as section 16 says.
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
- **One package, two runtimes, chosen by the entry point.** `host-node` has a
  `RuntimeHost` for Node and one for Deno. `cli.ts` and `cli-deno.ts` each pass theirs
  in, and nothing below an entry point asks which runtime it is on. Tests are the
  exception: `testing.ts` asks, and only tests import it.
- **The Deno agent process is not the boundary.** It is given `--allow-run` for Deno
  itself and `git`, so its own permissions guard against mistakes, not against a
  hostile agent process. The realm is the boundary, as on Node.
- **`serve` is a Node command.** The Deno launcher grants no permission to listen.
- **Three tests outside the Deno job fail on Deno** for reasons in the tests, not the
  code: two wheel tests expect a decompression stream to hand data over in pieces,
  and one QuickJS test bounds memory that Deno collects later than Node.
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
- **Loading the TypeScript compiler into the indexer's engine cannot be interrupted.**
  It is one parse of about 9 MB of JavaScript, one to two seconds on a laptop and
  longer on a slow machine. A time limit that falls inside it takes effect when the
  load ends; if `processKillGraceMs` is shorter than what is left of the load, the
  hard kill ends the run first, and the result is `Killed`, not `LimitExceeded`.
- **A new required setting, `processKillGraceMs`**, and two start-up checks: the
  deadlines for running a program and for a file operation must exceed the program
  time limit plus that grace period.
- **Which WASI tools, and why these.** The shell's built-in commands already cover
  reading, searching and rewriting text by line. Two things a coding agent does often
  were missing and are not small to write again: a field and record language, and a
  database.
  - `awk`: the One True Awk, second edition, version 20251225 (Lucent's permissive
    notice). Columns, sums, joins and reports over text in one line, which the
    built-in `cut`, `sed` and `sort` do not do. Chosen over gawk and mawk, which are
    GPL.
  - `sqlite3`: the SQLite shell, 3.54.1 (public domain), with FTS5 and the math
    functions. Opening, querying and building SQLite databases, CSV import and
    export, and SQL over data too large to handle a line at a time.
  - Not shipped: `diff`. The candidate with the smallest port was OpenBSD's, and its
    `diffreg.c` carries the four-clause BSD licence with the advertising clause, which
    the task's "permissive licences only" was read to exclude. `git diff` is not in a
    WASI tool's reach at all (it starts processes). A diff tool is still missing.
  - No other tool was tried.
- **`awk`'s source is pinned from Debian's snapshot archive**, the upstream tarball
  Debian keeps for its `original-awk` package, by URL and hash. The project's own
  release archives are on a host this build environment could not reach. The content
  is the upstream release; the pin names the origin.
- **Rebuilding the WASI tools needs two host programs besides the pinned wasi-sdk**:
  `bison` (awk's grammar; the recipe refuses any version but the pinned 3.8.2, because
  its output is compiled into the binary) and a C compiler for the build machine
  (awk's `maketab`, which writes a table and is not part of the binary). CI does not
  rebuild; it checks the committed binaries against their hashes, as for QuickJS.
- **What the tools cannot do, said by the tool and not passed over.** WASI 0.1 has no
  processes and no signals. In `awk`, `system()`, `cmd | getline` and `print | cmd`
  fail with a message that names the reason, and no signal handler is installed. In
  `sqlite3`, `.shell` and `.system` and everything else that starts a program are
  compiled out (SQLite's own `SQLITE_NOHAVE_SYSTEM` and `SQLITE_OMIT_POPEN`), so they
  are unknown commands; extensions cannot be loaded; there is no interrupt handler,
  no process id and no host name; `.timer` reports wall time only. The source changes
  are patch files with pinned hashes, and the flags are pinned with the build.
- **`sqlite3` runs without file locks and without WAL.** The realm runs one program at
  a time, so there is nobody to lock against, and the lock files of the default
  locking would be left behind by a hard kill. Journal mode is the rollback journal;
  a killed run leaves a journal that the next open rolls back. Temporary tables are
  in memory.
- **A WASI tool's clock and random numbers are the run's seed.** The clock advances by
  one tick for each reading, so a tool sees time move but a run is replayable.
  Neither shipped tool asks the host for random numbers: `sqlite3` seeds its own from
  the clock and `awk`'s `srand()` uses the clock, so both are the seed's too.
- **A tool that runs out of memory says so itself.** The ceiling is the maximum of the
  module's memory, so growth past it fails inside the tool (`awk: out of memory`, exit
  status 2). The run is reported as exceeding the memory limit only when the module
  cannot start under the ceiling. DESIGN 7.1 says which is which.
- **A WASI tool has no cooperative time limit**, as 7.1 has it. A tool that never ends
  holds the realm until the hard kill, `processKillGraceMs` after the time limit, and
  the run is `Killed`. Nothing committed is lost, and a `sqlite3` database it was
  writing is whole on the next open (a test does this). The shell's own time limit
  does not reach inside a tool. The `shell` and `run_command` tool descriptions say
  so.
- **A new agent tool, `run_command`**, and a `Program` kind `Wasi`. The design names
  the shell as the way to a WASI tool and leaves a direct way open. It is in the
  example roles that have `shell`. It does not depend on the `shell` setting.
- **Command names resolve to built-in commands, then to the host's tool table, and to
  nothing else** (7.4). A file in the workspace is never run by name, and the agent
  cannot add a tool: the table is part of the build, and the realm refuses to start
  with a binary whose hash is not the pinned one.
- **A shell run whose working directory does not exist** works for built-in commands
  that take absolute paths, but a WASI tool exits with status 126: it cannot enter the
  directory.
- **WASI tools are not on Cloudflare** (7.1, 7.3), and no browser host exists yet, so
  they run on Node and Deno only.
- **Not WASI 0.2.** The host is preview 1 only, as D5 says for v1.
- **What the budget check measures, and what it found** (`scripts/budgets.ts`, on Node
  26.13.1, on a shared 4-core machine):

  | Budget | Measured | Limit |
  |---|---|---|
  | Core bundle, browser | 41.5 KB gzipped | 150 KB |
  | Agent Worker script | 268.7 KB gzipped | 1 MB |
  | Filesystem page cache | 8 MiB, the setting in both shipped configurations | 8 MiB |
  | Recovery, from start to ready, 10,000 events | 0.69 to 0.79 s over repeated runs | 1 s |
  | Startup heap before first request | 18.48 MiB | baseline 18.48 MiB + 5% |
  | Workspace code on Cloudflare | not measured: no Cloudflare host | 10 MB |
  | Agent Durable Object steady heap | not measured: no Cloudflare host, and local workerd reports no isolate heap | 64 MB |
  | Workspace isolate heap | not measured: the same | 112 MB |

  Heap and recovery on Deno, and everything in a browser, are not measured either:
  the measurements run on Node, and there is no browser host. No budget is exceeded.
  Recovery is the closest to its limit.
- **How the budget check reads 3.8 where 3.8 does not say.**
  - Sizes that travel are decimal (150 KB is 150,000 bytes) and compressed means
    gzip at its highest level. Memory is binary (8 MB is 8 MiB), as V5 measured it.
  - The two bundles are stand-ins: no browser or Cloudflare host exists, so each is
    what such a host would carry of the code that exists. The core bundle is the core
    with its codecs. The agent bundle is everything on the agent side but a host
    package; Node's SQLite module, which the fact store's wrapper names, is left
    out, as a host would bring its own store. The sizes in the V6 row above are the
    spike's, from before the code added since.
  - The page cache budget is checked as the setting in the shipped configurations.
    That the cache holds no more than its setting is a test of the workspace suite.
    SQLite's own page cache for the workspace database is at SQLite's default (about
    2 MiB) and is not part of the setting or of this check.
  - "Start" in the recovery budget is the start of the agent's process, and "ready"
    is the session open with every actor's state folded from its log. The session is
    written by the scripted model through the real agent (10,642 events, 5,000 small
    files) with the shipped configuration, two run bounds lifted, and the shipped
    checkpoint interval. About a third of the measured time is Node loading the
    agent's source, which is not bundled; the call that opens the session takes about
    0.5 s, most of it waiting for the realm process to start.
  - Startup heap is the heap in use in the agent's Node process with a new session
    open and nothing asked of it, after a forced collection, the median of three
    processes. The realm is another process and is not counted.
- **Recovery time is scaled to a reference machine.** A budget in seconds means
  seconds on some machine, and 3.8 names none. `scripts/budgets-baseline.json` names
  one by how long a fixed piece of work takes on it (JSON, hashing and starting Node
  processes, none of it this repository's code). Each run times that work where it
  runs and scales its measurement by the ratio, and takes the best of nine for both,
  since other load can only add time. So a slow or busy CI runner does not fail the
  check, and a real regression is not hidden by a fast one. The reference machine is
  the one this was written on (four cores of a 2.3 GHz Xeon, shared with other work);
  the owner may want to name another. The cost is that the
  check is as exact as the calibration: repeated runs on a machine shared with other
  work differed by about a tenth. If the limit is ever approached, that spread is
  what to look at first.
- **The startup heap baseline is a committed file.** 3.8 gives no limit, only "regression
  fails the build". The check fails when the heap is more than 5% above the baseline,
  or when Node's major version is not the baseline's. A new baseline is recorded with
  `node scripts/budgets.ts --record-heap-baseline` and is a reviewed change to
  `scripts/budgets-baseline.json`; `--record-reference-machine` does the same for the
  reference machine.

## Questions for the owner

The design says work on an assumption stops when it does not hold as written. These
came out of the Cloudflare spikes. No Cloudflare host is built until they are decided.

1. **Durable Object storage has no commit (V1).** Section 6.2 says a commit happens at every
   tool return, at process exit and before any host call leaves the sandbox, and S4
   that a kill loses no committed data. On a Durable Object a statement is durable
   as soon as the object waits, so a kill in the middle of a program can keep part
   of what it wrote since the last commit. Either the Cloudflare block store writes
   through its own journal so that a restart can discard what was not committed, or
   the commit rule is weakened for that host to "nothing committed is lost".
2. **Compiled Python packages on Cloudflare need a second loading path (V10).** The
   libraries must be modules of the Worker, fixed at deploy time, registered with
   the interpreter before a program runs and linked against the interpreter alone.
   That is a new step in the process runner and a second way to build the
   interpreter's assets, used on one host only. A library that takes the address of
   a function implemented in JavaScript would not load at all; numpy's do not.
3. **The interpreter on Cloudflare needs the Worker loaded without Node
   compatibility and a global `location`.** The second is a stand-in the loader
   never reads through. Whether the agent side can also run without Node
   compatibility is not checked.
4. **The 128 MB and startup limits cannot be tested without the platform.** The
   interpreter alone holds 30 MiB at start and 43 MiB after importing numpy.

## Not started

Browser, Cloudflare and wasmtime hosts; self-improvement
in `report` and `propose` modes; the evaluation suite with graders and held-out tasks.
