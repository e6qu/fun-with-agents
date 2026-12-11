# Implementation status

What works, how it was checked, where the build departs from [DESIGN.md](DESIGN.md), what is not
verified, and what remains. Numbers such as 30.3 are DESIGN's sections; DESIGN says how each part
works; [ARCHITECTURE.md](ARCHITECTURE.md) follows the loop and recovery through the code. Test
paths are under `packages/`, often shortened to the package.

## What runs

On Node 26, from source, with a scripted model. "Deno" and "Chromium" mark where a part also runs
there.

### The agent

| Part | Notes and tests |
|---|---|
| The turn loop: model and tool calls under policy, hooks, run bounds, loop checks, compaction, checkpoints, recovery | Works |
| Subagents (20.7): briefs, forked layers, narrowed tools, paths and budget, mail; wait, send, cancel, list, diff, merge | Executable acceptance checks run in the sandbox; model-judged ones go to a lead-tier judge that sees the files the task changed and must give an exact verdict line |
| Workflows (20) | Works |
| Plans (20.8, D61): the lead's own and delegated tasks as a workflow that grows as the plan is rewritten; a running task can be cancelled and handed on | Works; drawn by stage in Review. A task's role is the lead's choice; nothing routes by difficulty |
| Memory, compaction and handoff (22) | Works |
| The fact graph (22.7, F7, F8); `facts_index` with the TypeScript compiler in QuickJS or Python's parser in Pyodide | The system graph is answered read-only from the logs |
| Extensions (A5, D21): MCP over Streamable HTTP through the proxy, skills, Wasm tool plugins, `tool_search` | A skill or plugin needing more than the loading agent's policy is denied, also when written during the session |
| Project files (30.2, PJ2): `AGENTS.md`, skills that are only a `SKILL.md`, prompt templates as `/name args` | `evals/test/project.test.ts` |
| The hooks of 26.4 (D51, D52), matchers, program and command hooks, the hooks file | `evals/test/hook-points.test.ts`, `hook-config.test.ts`, `core/test/hook-points.test.ts`; `examples/config.decisions.json` has one hook of each kind |
| Decision models (27) and `fwa decisions` | Against a stand-in service behind the real proxy, both `whenUnavailable` settings, DM1, DM3, two services with their own keys, a process killed with a question at the service and after its answer is recorded (27.3): `evals/test/decisions.test.ts`, `core/test/decisions.test.ts` |
| Decision services of every kind (27.2): System One, OpenAI's Decisions API, a Hugging Face zero-shot classifier, a language model answering in a JSON schema over Messages, Responses or Chat Completions | Each format's request, key, answer, refusal and bad answers through the real proxy: `evals/test/decision-apis.test.ts`. Every kind in `examples/config.decision-models.json` |
| Decision hooks of several questions, with filters and a budget per user turn (27.4); one request per hook point; the state as named parts; `retry-after`, cache keys, aliases refused (27.2, 27.3) | `evals/test/decision-probes.test.ts`, `decision-asking.test.ts`, `core/test/decisions.test.ts`; `retry-after` in the Decisions conformance cases |
| A session's decisions changed by the user (27.7): `/decisions` in `chat`, the Decisions view, `/v3/decisions`, the channel | `evals/test/decision-settings.test.ts`, `agents-api.test.ts`, `host-node/test/decisions-command.test.ts`; in Chromium `evals/test-browser/web-client-decisions.test.ts`, axe in `test-a11y/web-client-decisions.test.ts` |
| Decision arms in the evaluation harness (27.6): `decisions-off`, `-shadow`, `-act`, priced at the relay, thresholds fitted per arm | `evals/test/eval-runner.test.ts`, `test-node/eval-live.test.ts`, `eval-report.test.ts` |
| Goals (30.4): `fwa run --goal <file>` | `evals/test/goal.test.ts` |
| A `blocked` end (Y4, 25.4) and the bound on denied tool calls (26.1) | `core/test/blocked.test.ts`, `evals/test/blocked.test.ts`, `core/test/agent.test.ts`; exit 12 in `test-node/cli-run.test.ts`. Whether live models call `blocked` well, too early or not at all is not measured |
| `fwa run --json-schema <file>` (30.5) | Exit 11 on a non-conforming answer (`test-node/cli-run.test.ts`) |
| The tools of 30.3: images (PJ3), `apply_patch` (PJ4), `typecheck`, `diff`, read before write (PJ5), the end-of-turn notice. Node and Deno | `evals/test/project-tools.test.ts`, `diff-tool.test.ts`, `test-node/cli-images.test.ts`. `typecheck` of one small file: about 4 s and 56 MB, mostly loading the compiler |
| `chat` (30.6): steering, `/interrupt`, `/later`, `/stop`, `/model`, `/usage`, a cost line, `--session`, `fwa sessions list` and `fork`. Node and Deno | `test-node/cli-interop.test.ts`, `evals/test/model-change.test.ts` |

### The sandbox and the project

| Part | Notes and tests |
|---|---|
| The workspace realm in a confined child process: SQLite filesystem with layers, QuickJS, Pyodide, limits, hard kill | Works |
| The shell: pipes, redirections, here-documents, variables, command substitution, about forty built-ins | Works |
| WASI tools (D5): `awk`, `diff`, `sqlite3`. Node, Deno, Chromium | Pinned in `sandbox/wasm-tools/pins.json`, rebuilt bit for bit by `build/wasi/build.sh`, hashes checked in CI and at realm start ([details](#wasi-tools)) |
| Python packages: `install` from the pinned Pyodide lock file, pure-Python wheels from a configured package index, and `install -e` for a checkout. Node, Deno, Chromium | End to end with numpy, scipy's `scipy.linalg.solve`, and libopenblas through `ctypes`; index and editable installs against a stand-in index behind the real proxy in `evals/test/install-index.test.ts` and the browser's `m2.test.ts`, and one opt-in run against PyPI (`FWA_PYPI_LIVE=1`) ([details](#python-and-wheels)) |
| Git over HTTPS (7.5): `git_fetch`, `git_push` | Against the system's `git upload-pack` and `receive-pack` under the real proxy, checked with `git fsck`; `BranchNotCreatedHere` (L1) in `evals/test/git.test.ts`; the agent process killed once the remote has served a push or a fetch, on Node and Deno, in `evals/test/git-kill.test.ts` |
| npm packages (7.6): `npm_install` from `package.json` and `package-lock.json`. Node, Deno, Chromium | A stand-in registry behind the real proxy in `evals/test/npm-install.test.ts` (Node and Deno) and `host-browser/test-browser/npm.test.ts`; semver against node-semver and the layout rules in `npm/test`; placing, undoing and records in `workspace-host/test/npm.test.ts`; registry.npmjs.org in `pnpm run test:npm-live` ([details](#npm-packages)) |
| Named sandboxes (28, D49): `fwa sandbox create`, `start`, `stop`, `status`, `list`, `verify`; `--sandbox --sandboxes` on every session command. Node and Deno | `evals/test/sandbox-shared.test.ts` (two and four sessions at once, a rewind announced, hard kills, a SIGKILLed sandbox restarted, the refusals), `test-node/sandbox-socket.test.ts` (C1), `test-node/cli-sandbox.test.ts`, `test-deno/sandbox-cli.test.ts` |
| `fwa sandbox verify` (30.7). Node and Deno | Each check passes only on the permission model's refusal; with the confinement weakened, the checks it no longer holds fail (`test-node/sandbox-verify.test.ts`) |
| Local checkout and rewind (30.1, 30.4, PJ1, PJ6): `fwa import`, `diff`, `export`, `turns`, `rewind`, also in a named sandbox and over the channel. Node and Deno | `evals/test/checkout.test.ts`, `test-node/cli-project.test.ts`: an import against `git ls-files`, `git apply` of an exported patch with a binary file, SIGKILL at each step of a rewind and an import |
| Turn snapshots, content-defined chunks, retention (6.2, 6.3, 30.4). Every host | `core/test/turn-snapshots.test.ts`; kills at each retention step in `workspace-host/test/node.test.ts` |
| `project.protectedPaths` (30.1): `ReadOnly`, `Hidden` | Shown by `fwa policy` |

New chunks written for a one-line edit in mid-file:

| File | Chunks cut by content | Fixed 256 KiB chunks |
|---|---|---|
| 1 MiB | 58,993 bytes | 524,272 bytes |
| 4 MiB | 198,974 bytes | 2,097,134 bytes |

### Egress, policy and providers

- **The egress proxy** carries all traffic, model calls included, attaches secrets and redacts them.
- **Scoped bindings and minted credentials (24.3)**: a binding covers some methods and paths of its
  hosts; GitHub App installation tokens and OAuth client-credentials tokens are minted, renewed,
  recorded as `Exchange` requests and, where configured, handed out with `credential_token`
  (`egress/test/credentials.test.ts`). A session opened again still keeps the tokens it handed out
  from other destinations and redacts them (`evals/test/handed-out.test.ts`).
- **Claude and OpenAI** through their official SDKs.
- **`fwa policy --config <file>` (30.7, Y2)**, a pure function (`runtime/src/config/policy-report.ts`);
  `chat` and `serve` print its summary. Every denial names its rule or missing grant
  (`test-node/cli-policy.test.ts`).

### Interfaces

| Part | Notes and tests |
|---|---|
| The command line `fwa` (`host-node/src/cli/cli.ts`; `fwa help`) | `run`, `chat`, `log`, `record`, `records`, `decisions`, `serve`, `relay`, `sandbox`, `import`, `diff`, `export`, `turns`, `rewind`, `policy`, `logs`, `traces`, `metrics`, `sessions`, `rpc`, `acp`, `mcp serve`, `egress serve` |
| Server mode and the web client (21.4, 32): client protocol v3 over HTTP and a WebSocket at `/v3/channel`. Node and Deno | The HTTP routes hold at most `server.maxConnections` connections at once; one more is answered 503, logged and counted, for `serve`, `serve --sessions`, `relay`, `egress serve` and the browser host's servers (C1.2; `host-node/test/server-connections.test.ts`, Node and Deno). At most sixteen connections wait for their token; one more is closed with 1013. The views are as DESIGN 32.3's "As built" says |
| A directory of sessions (32.6): `fwa serve --sessions [--sandboxes]`, the home at `/`, pins, the Sessions side bar, shared workspaces. Node only | `evals/test/server-home.test.ts`; in Chromium `evals/test-browser/sessions-home.test.ts`, axe in `test-a11y/sessions-home.test.ts`. A real shared workspace was made, joined by two sessions and reopened after a restart by hand only. The demo's sessions: `host-browser/test-browser/demo-sessions.test.ts` |
| The user's shells (32.5, D58, D59): a tab group of the bottom panel running the sandbox's shell. Node, Deno and Chromium | `evals/test/server-terminal.test.ts` (Node and Deno), `host-node/test/realm-kill.test.ts`, `ui-web/test/terminals.test.ts`; in Chromium `evals/test-browser/web-client-terminals.test.ts`, `host-browser/test-browser/demo-terminals.test.ts`, `serve-terminals.test.ts`; axe and keyboard in the `test-a11y` files of the same names |
| The design system and the workbench (32.1, 32.2, UI1 to UI3, D57, D59) | Every component and the token scales have a story. `pnpm run test:a11y` runs axe on every story and view in both schemes at 1280 and 320 pixels with each overlay open, keyboard tests, and checks of target size, focus contrast, text spacing and 200% text, in Chromium. No screen reader or real phone was used |
| The site (32.4): `pnpm run storybook:build`, `demo:build`, `site:build` write `build/site` | `site/test/site.test.ts` checks every link and anchor, and every relative link in the repository's Markdown; `test-a11y/site.test.ts` runs axe at two widths and the keyboard. `pages.yml` builds and deploys from `main` on every push, and has since 2026-12-02 (30 runs by 2026-12-11) |
| The demo (32.4) at `/demo`: the browser host as static files, a scripted demo agent working through a plan with two subagents, or Claude or OpenAI with the visitor's key | `test/demo-script.test.ts`; `test-browser/demo.test.ts` serves it under `/fun-with-agents/demo/` with no header: scripted and keyed turns against a stand-in vendor, a reload, a clear, a turn at 390 pixels; axe in `test-a11y/demo.test.ts` ([details](#browser-host)) |
| `fwa mcp serve` (29.3, I3): one role's tools over MCP on stdio. Node | `test-node/cli-mcp.test.ts` (with containment), `test/mcp-stdio-server.test.ts` (Node and Deno), `ext/test/mcp.test.ts`. Works in a named sandbox |
| `fwa egress serve` (29.4, I5): a loopback proxy for Messages and Responses under one role's rules, hooks, budgets and key, with a ledger. Node | `egress/test/edge.test.ts`, `output-limit.test.ts`, `test-node/cli-egress.test.ts` |
| `examples/interop/` for pi, Claude Code, opencode, Qwen Code and Codex CLI ([INTEROP.md](INTEROP.md)) | On 2026-12-03 `try.sh` passed with each, against fake vendors only |
| The interfaces for other programs (29.5): `fwa rpc --dialect fwa` and `pi`, `fwa acp`, `run --events jsonl`, `export --pi-session`; `Models` and `ChangeModel`. Node | Driven as child processes (`test-node/cli-rpc.test.ts`, `cli-acp.test.ts`, `cli-interop.test.ts`). pi 1.9.1's own `RpcClient` drives `rpc --dialect pi`, and pi's library and program open an export (`pi-rpc-client.test.ts`); the ACP library 2.14.0's client drives `acp` (`acp-sdk-client.test.ts`) |
| Parts that work alone (29, I1, I6): `@fwa/ports`, `@fwa/git`, the providers and `workspace-host` without `@fwa/runtime`; `examples/foreign-loop` on `@fwa/core` alone | `evals/test/parts-alone.test.ts`; `evals/test/foreign-loop.test.ts` restarts the loop twice mid-turn. `fwa sandbox create` takes realm settings only, `fwa relay` egress and browser settings only |

Parts that cannot yet be used alone:

| Part | Brings or needs | Why |
|---|---|---|
| `workspace-host` | Pyodide | The realm runs Python and has no build without it |
| `runtime` | `tools`, `egress`, `facts`, `self`, `python` (so Pyodide) | The session renders tool results with the tools' code, runs egress hooks, holds the self-improvement service, and its GitHub Actions evaluator unpacks zips with `@fwa/python/install` |
| `tools` | `egress`, `facts` | The proxy type and URL parsing for `web_fetch` and git; the fact tools. Usable over MCP only through `fwa mcp serve` |
| `ext` (hooks, MCP, extensions) | `runtime` | |
| `@fwa/ports` | The realm protocol's codecs, not only types | Both ends of the channel must decode alike |
| Policy, run, context, improvement and extension sections | One session file | They are checked against each other |

### Self-improvement and evaluation

| Part | Notes and tests |
|---|---|
| `/self`, the `self` tools, the self-manifest, bug records for core faults | Works |
| The evaluation suite (17.1 to 17.3, 22.9; `evals/protected/README.md`): thirteen tasks (nine development, four held-out) and one regression case | The scripted reference runs solve 19 of 19 in CI; their tokens and costs are the scripts' numbers |
| Records (18.1): `POST /v3/records`, `fwa record`, `GET /v3/records`, `fwa records` | Works |
| Modes (18.2) `off`, `report`, `propose` | `examples/config.self-improvement.json` is `propose` |
| The proposal flow (18.3) | With a stand-in repository host under the real proxy, a kill at any of eighteen points, four of them inside the reply that starts the reviewers, resumes without a second branch, pull request or reviewer |
| Self-review (17.4) | Works |
| Protected paths (18.4) | Enforced in the proposal checkout; `protected-paths.yml` fails a pull request touching a path the agent may not write, and one a person opens unless the owner did. **It has not run since 2026-12-02** ([questions](#questions-for-the-owner)). Protected entries, and a project's `ReadOnly` and `Hidden` entries, match in any letter case and Unicode composition |

### Checks and observability

- **Budgets (3.8)**: `pnpm run budgets`, on every push ([figures](#budgets)).
- **Fuzzing**: `pnpm run fuzz`, by hand, and a few hundred inputs per target in `pnpm run test`
  ([targets, runs and findings](#fuzzing)).
- **Conformance (13, 17.1)**: the suites in `@fwa/runtime/conformance`, and the BlockStore suite in
  `@fwa/workspace-host`, run against every implementation on Node, Deno
  (`evals/test/conformance.test.ts`, `workspace-host/test/node.test.ts`), Chromium, Firefox and
  WebKit (`host-browser/test-browser/conformance.test.ts`; WebKit without the BlockStore suite on
  OPFS), and in local workerd the Store and actor-runner suites on a Durable Object's SQL storage, the
  Egress suite in a Durable Object, and the workspace suite on its journaled store (`host-cloudflare/test-workerd/runner.test.ts`,
  `journal.test.ts`), and on wasmtime the workspace, Store and fact graph suites in a component over
  the host's SQLite, and the Egress suite on the agent component's egress proxy, in the same
  component (`host-wasmtime/test-wasmtime/wasmtime.test.ts`). Which ports have none:
  [conformance suites](#conformance-suites).
- **Observability (31, OB1 to OB6)**: OTLP/JSON lines by our own encoder; read by `fwa logs`,
  `traces`, `metrics`, `POST /v3/signals`, the channel's `Signals`, `self_traces`, `self_metrics`.
  The browser, Cloudflare and wasmtime hosts write to the console. Tests:
  `evals/test/observability.test.ts`, `host-node/test/signal-files.test.ts`,
  `test-node/cli-signals.test.ts`, `codec/test/otlp.test.ts`.
- **A real OpenTelemetry Collector reads the files** (`pnpm run test:otel`, job `otel`):
  `host-node/test-otel/collector.test.ts` runs Collector 0.166.0 (contrib, pinned with its hashes
  in `scripts/otelcol.json`) with the `otlp_json_file` receiver on `*.jsonl` of a session's signal
  directory while `fwa run` writes it (a file written, a program run, three refused requests), and
  the `file` exporter. Every log, span and metric written arrives exactly once, with every field
  equal to what was written once the fields OTLP/JSON may leave out as defaults are set aside, and
  the Collector logs no warning or error. The same holds with `maxFileBytes` at 1500, where every
  kind is rotated while the Collector follows it, except for one error the test allows: the
  Collector lists the files, then opens each, and a file rotated in between is not there to open
  (it reads the renamed file on its next poll). That error came in 2 of 20 runs; nothing was lost
  or doubled in any of them.

### Other hosts

- **Cloudflare (7.3)**, in local workerd, with a deployment written and taken by Wrangler's dry run
  but not deployed ([details](#cloudflare-host)). QuickJS, Python with numpy, the
  shell and file tools run; WASI tools and the TypeScript indexer do not. The web client's page is
  served at `/sessions/<name>/`, its files as static assets; in Chromium a wrong token is asked for
  again and the right one opens the session and shows the scripted model's answer, also after a
  reload, and a shell opened with Ctrl+` runs a command (`test-workerd/web-client.test.ts`). The
  user's terminals run in the facet under the program limits (`terminal.test.ts`); a model call
  through Anthropic's SDK returns a tool call that runs, then a reply (`sdk.test.ts`); egress hooks
  judge `web_fetch` at its gate and a package's download at the egress point
  (`egress-hooks.test.ts`). Firefox and WebKit have not run it. `pnpm run
  test:cloudflare`.
- **wasmtime (P5, stretch)**: the agent and the realm as two components (ComponentizeJS 0.24,
  SpiderMonkey) under a Python host on wasmtime 51. A scripted session edits a file and a second
  process reads it back; the workspace, Store, fact graph and Egress conformance suites pass in a
  component; a host killed while a program runs reopens the session from its log, the program recorded as
  killed and started again (8.6). No programs inside the component ([details](#wasmtime-host)). `pnpm run test:wasmtime`.
- **Chromium (7.3, 24.4)**: the agent and the realm in Workers on two origins, SQLite on OPFS;
  `install` of numpy, scipy and libopenblas through the relay; model access by `relay` or
  `local-key`. Tests kill the realm's Worker (in Python and in a WASI tool), reload the page, fail
  the agent's Worker mid-tool-call, refuse a second tab, refuse a server restarted under another
  session name (`test-browser/session-name.test.ts`), and check that a write refused for want of
  space and a redirect under `local-key` fail saying why. `pnpm run test:browser`. The serving
  commands ([USAGE.md](USAGE.md#other-hosts)) answered as expected; no session against a real model
  was run.
- **Firefox and WebKit**: the same tests (`FWA_BROWSER=firefox` or `webkit`), CI job
  `browser-engines`. Firefox runs every test. WebKit skips, saying why, the tests that need more of
  the sandbox origin's storage than its quota allows: the BlockStore suite on OPFS, scipy, the
  shared-library wheel and T6's replay ([open items](#the-browser-host),
  [engine differences](#browser-engines)).

### Examples and keys

- `examples/` is written by `scripts/write-examples.ts` from the tests' builder. The model in
  `config.openai.json` is a placeholder.
- No suite needs a key: tests use a scripted model or a fake network.

### Live spot check, 2026-12-01 (Claude Haiku 5.5)

The evaluation suite once against the real API with `examples/config.haiku.json` (`run --provider
live --set all --layer all --arm all --runs 1`, commit 7ccfcb6), every role on `claude-haiku-5-5`,
capped at $3 in all and $0.50 per session.

- **18 of 19 solved**, for 34,096 micro-dollars by the agent and 294 by the graders; 1,659,921
  tokens; 2 min 37 s. The failure, `cost-one-word`, had the right answer in 73,240 tokens against a
  limit of 60,000.
- One run per task, so the arm comparisons measure nothing: with facts 1,240 micro-dollars and
  98,855 tokens, without 2,216 and 49,715; single agent 3,407, delegated 3,945, workflow 4,045.
- The key was in none of the 385 files the run left.
- Not covered: OpenAI, other models, more than one run per task, the self-improvement flow, and the
  browser, Deno, Cloudflare and wasmtime hosts.

### Real repositories, 2026-12-11

[How much real code the sandbox can work on](../reports/How%20much%20real%20code%20the%20sandbox%20can%20work%20on.md):
50 popular repositories, pinned in `packages/evals/evals/reach/repositories.json`, were fetched with
`git_fetch` and their tests run with the agent's own tools on the Node host, with no model
(`pnpm run reach`; it needs the network, so it is not run in CI).

- 8 ran their whole suite clean (itsdangerous, attrs, tomli, packaging, arrow, simplejson,
  msgpack-python, uuid), 28 partly, 14 were blocked (the first run: 3, 18, 29).
- Python, rerun after `install` took pure wheels from a package index and `install -e` a
  checkout: 105,308 tests passed (99.7% of those that ran to a result), up from 42,590. No
  repository is now blocked by a missing distribution.
- JavaScript: 14 of 18 repositories ran at least partly, with 4,479 tests passing, after
  `run_tests` was given Node's resolution, built-ins and the other runners' interfaces, and with
  `npm_install` before the tests (in the first run, 2 ran). `npm_install` succeeded in 17 of the
  18; node-semver's stopped at a dependency that tap bundles, which it seems to place twice.
- The most common blockers now: subprocesses (14 repositories), threads (11), JavaScript tests of
  build output (5), pytest plugins the test requirements do not name or that cannot be installed
  (5), Node built-ins (4) and extensions to compile (4); trio's `unsupported platform` stops jinja
  and httpx, and sockets werkzeug.
- The clean runs are listed as benchmark candidates in `packages/evals/evals/reach/candidates.json`.
- One run per repository, on the Node host only.

### The coding benchmark, ready for its first live run, 2026-12-11

Thirteen coding tasks (nine development, four held-out) on pinned commits of more-itertools,
simplejson and tomli. There are eight upstream bug fixes and two upstream features reverted, two
functions to write from their docstrings with their tests hidden, and one refactor. Each is graded in the sandbox by its hidden tests, the
repository's whole suite, and a check that the tests were not edited. `docs/USAGE.md` ("The coding
benchmark") has the one command to run with a key, and the protected README has the task list.

- **Verified:** `bench verify` ran every task in the sandbox with the scripted model. Every reference
  passed every check, and every starting state failed its hidden tests (or, for the refactor, its
  structural check). That took 9 minutes on four shared cores.
- **The dry run** (`bench:live ... --dry-run`) runs the owner's command with the scripted model, gate
  included. The model applies the reference to every other task, and the run fails unless each is
  graded so. `test-node/coding-bench.test.ts` runs it on two tasks in CI.
- **Another agent on the same tasks** (`bench baseline`, an example definition for Claude Code): the
  runner, the egress proxy's charges, the grading and the shared report are tested with a stand-in
  agent and a stand-in vendor. Claude Code itself has not been run on the tasks.
- **The estimate before a live run:** three runs of each task are $0.94 on Claude Haiku 5.5 and $32.52
  on Claude Opus 5.5. The Opus run is over the example's $20 budget and is refused. The expected
  usage per task is a guess. The caps hold: $3.00, 3,000,000 tokens and 20 minutes a run, and
  `evaluation.spendBudget` in all.
- **What it needs:** an `ANTHROPIC_API_KEY`, and the owner's approval of the new files under
  `packages/evals/` (all protected).

## Review

Faults fixed from the independent review of the core and runtime, and from [the security
review](SECURITY-REVIEW.md), have regression tests. Open:

- Security findings still open: H1's remainder (accepted under D15), L2, the rest of W4 (a Local
  candidate under `SameUser` can read the session's secrets) and W7. The fifth pass (2026-12-08)
  covered the reports a halted workflow sends (K6, K7) and the demo's sessions in one document
  (32.6); what it did not try is listed in [its section](SECURITY-REVIEW.md#not-tried-3). The sixth
  (2026-12-11) fuzzed the parsers of untrusted input ([fuzzing](#fuzzing)); what it did not try is
  listed in [its section](SECURITY-REVIEW.md#not-tried-4).

## Assumptions (design section 15)

| # | Status | Evidence |
|---|---|---|
| V1 | Decided; tested in local workerd | The store on Durable Object SQLite keeps a journal, so a restart undoes what was not committed. An object aborted at each of 40 steps keeps its last commit; the runtime killed under four programs at three moments leaves each at a commit (`host-cloudflare/test-workerd/journal.test.ts`). Replication, latency and size limits cannot be seen locally |
| V2 | Size measured; CPU and memory not | QuickJS runs in the built host's workspace facet on its SQLite; within 10 MB with numpy ([budgets](#budgets)). Local workerd enforces no limit, and the facet shares its object's thread ([details](#cloudflare-host)) |
| V3 | Chromium and Firefox (Playwright's builds); not WebKit; Safari not run | SQLite 3.54 on OPFS (pool of access handles) in a Worker on a second origin, no cross-origin isolation, persists across loads. The host keeps the pool's files and retries an open for a bounded time; one tab per session. First open 10 to 12 s (mostly Pyodide), reload recovery about 1.5 s. `host-browser/spike/v3-opfs.ts`. WebKit refuses the sandbox origin's writes beyond a small quota |
| V4 | Confirmed | Deno 2.9.6's SQLite passes the workspace tests in the `deno` CI job |
| V5 | Node and Deno; the realm's memory levels off, well above the cache budget | 10,000 files (50 MiB) and 50,000 files (443 MiB), cache at 8 MiB: grep over all of it in about 0.5 s and 4 s cold. Over 16 session-like turns the realm's RSS stops growing, at 409 MiB at most for 10,000 files and 491 MiB for 50,000 on Node. Above the cache, the growth is garbage not yet collected and memory the C allocator keeps after it is freed. The realm holds no more data turn after turn ([details](#the-realms-memory-on-a-large-workspace-v5)). Not measured on Cloudflare or in the browser. `workspace-host/bench/v5.ts` |
| V6 | Size confirmed; Cloudflare heap not measured | Core 85.4 KB of 150 KB; agent Worker 799.8 KB (browser) and 418.6 KB (Cloudflare) of 1 MB |
| V7 | Node | numpy imports from site-packages on the SQLite filesystem in a fresh interpreter |
| V8 | Cooperative only | A deadline, and on Node a kill, through the interpreter's interrupt check, and a ceiling on wasm memory growth. Long C calls are not interrupted; the hard kill covers them (7.1). Memory outside the wasm heap is not capped |
| V9 | **False on Node 24**; true on Node 25+ and Deno 2.9 with stated denials | Node 24 does not deny network, so Node 26 is required (P3). On Deno, imports from default hosts work without network permission, a bare `--deny-import` does nothing, and `localStorage` and the Cache API need no permission: the realm states each denial, names import hosts and checks itself at start (S6) |
| V10 | Decided; tested in local workerd; limits unverified | Compiled packages are Worker modules fixed at deploy (`adoptCompiledPythonAssets`, `runPython`); an agent installs numpy through the egress Worker and uses it. Workspace code with numpy 9.29 of 10 MB. The 128 MB and startup limits untested |
| V11 | Half | Type-checking the core in QuickJS: 6 to 8 s, about 107 MiB of wasm memory for 27 files. The core's tests in QuickJS: 87 of 87 in about 11 s and 62 MiB (`wasm-tools/bench/tests-in-quickjs.ts`). `/self` holds no tests, so the agent cannot run them on its checkout. Tight for Cloudflare |
| V12 | Node | 1,000 files (`evals/bench/v12.ts`): TypeScript indexer 13.4 s alone, 17.6 s as `facts_index`; Python 4.6 s and 8.6 s; inside the example's limits. About 1.8 KB per fact |
| V13 | Confirmed | Both SDKs take an injected `fetch` and a placeholder key, also in a browser Worker. Whether Anthropic deduplicates on the idempotency key is not verified |

## Milestones

Each milestone's exit criterion is in DESIGN 14.

| # | State |
|---|---|
| M0 | Repo and CI in place (twelve jobs on every push and pull request: check, deno, cloudflare, evaluation, browser, browser-engines, a11y, otel, git-live, npm-live, git-server, wasmtime). Exit not met: V1, V2 and V10 hold in local workerd only, V3 not in WebKit or Safari, V6 and V11 in part, V12 on Node alone |
| M1 | Met with a scripted model on Node and in Chromium, Firefox and WebKit. **Not done:** live models on both providers; Safari itself |
| M2 | Met on Node and Chromium; WASI tools and shared-library wheels also on Deno. Cloudflare (local): compiled packages bundled at build, numpy used; platform limits untested |
| M3 | Built on Node. **Not done:** prompt-cache measurements; the with/without-facts comparison run beyond scripted replies and one live run per task |
| M4 | Met on Node with scripted models, including a workflow killed at each of twelve points. **Not done:** a judge on a real model; MA16's comparison beyond scripted replies |
| M5 | Node and Deno: server, client protocol, web client, CLI; the exit criterion's graph check is a test. Cloudflare passes its end-to-end tests in local workerd, and a deployment is written that Wrangler's dry run takes. **Not done:** deployed to an account |
| M6 | Met: a wasm tool not written here runs sandboxed on its declared paths (`evals/test/extensions.test.ts`). The agent calls the MCP reference server (`server-everything` 2.4.1 at 2026-07-28, 2026.1.26 at 2025-11-25) on loopback through the egress proxy (`evals/test-node/mcp-real-server.test.ts`). No server across a real network |
| M7 | Conformance holds on Node, Deno and Chromium (Firefox and WebKit run the browser's suites); wasmtime for the workspace filesystem, Store, fact graph and Egress suites; Cloudflare (local workerd) through its own tests, the Store, actor-runner and Egress suites, and the workspace suite on its journaled store. Security review done |
| M8 | Met on Node with a scripted model and a stand-in repository host: a seeded fault is recorded and a reviewed pull request opened; a seeded change to the evaluator ends the proposal. **Not done:** a live model; a real repository host or Actions run (`evaluate.yml` has never run); the repository's suites in `/self` |

## Departures from the design, and decisions it left open

Current departures, choices DESIGN leaves to the build, and limits a maintainer needs. What DESIGN
already describes is not repeated.

### The command line

- **One process per session directory**: an SQLite exclusive lock on `session.lock` (as a sandbox
  holds `process.lock`, 28.2); a second process is refused. `log`, `records` and `decisions` open
  the store read-only and run no recovery, so they work beside it.
- **A session that cannot resume** (a whole-session bound, `Cancelled`, `HookFailed`, `CoreFault`,
  `RecoveryFailed`) makes `run` and `chat` exit 1 saying so.
- **Goals** last one turn, root agent only; their checks run read-only.
- **`run` with a prompt reads standard input only from a pipe or a file**, so a parent that leaves a
  socket open does not hold it up.
- **The end-of-turn notice** is `chat`'s only. A command that cannot start or fails is a warning in
  the `cli` log; its exit is not awaited.

### Deno

- **The Deno agent process is not the boundary**: it has `--allow-run` for Deno and `git`. The realm
  is the boundary, as on Node.
- **An ungranted environment variable reads as unset** in the agent's process
  (`host-node/src/cli/deno-environment.ts`), since the SDKs read dozens of their own. On Node they
  see the whole environment, but every option they would read is passed, and the custom-header
  variables no option overrides are removed before any client is made (C1.3).
- **Grants beyond the configuration's**: `serve` gets `--allow-net` for its address; every process
  using a named sandbox gets `--allow-sys=uid` for the ownership check (C1); the Deno test job may
  use loopback, and read its user's id for the ownership checks of `serve --sessions`, whose
  tests it runs though the command runs on Node only.
- **`rpc`, `acp`, `sessions`, `mcp serve` and `egress serve` run on Node only**: the launcher works
  out no permissions for them, and each exits 2 saying so. The Deno CLI cannot start the `Local`
  evaluator either.
- **Three tests outside the Deno job fail on Deno**, for reasons given in the tests: two wheel tests
  expect a decompression stream to yield pieces; one QuickJS test bounds memory Deno collects later.

### Interfaces for other programs

- **`fwa mcp serve`** costs two model turns per call against the role's bounds, and logs
  `model_call` and `assistant_message` entries that stand for the client's choice. A failing
  `AfterEgress` hook stops `fwa egress serve` for good on that ledger.
- **A model switch** (`/model`, `ChangeModel`) is refused while a turn runs. After the first turn it
  costs one summary call by the old model; the new model is sent the summary, not the old model's
  words or reasoning. Only a secret's binding is checked, not its value: a bound but empty secret
  fails at the first call with `SecretMissing`.
- **pi's dialect**: `Model` has no `baseUrl`, `contextWindow` or `reasoning`; `get_state` reports
  `autoCompactionEnabled: true` and no `sessionFile`; `get_session_stats` has no `contextUsage`;
  effort `max` is reported as `xhigh`. **The pi export** leaves out images, reasoning, the agent's
  own tool calls and the summaries of compaction and of a model switch; its `cwd` is where the
  command runs.
- **The ACP agent** never sends `session/request_permission`, `fs/*` or `terminal/*`, takes no MCP
  servers or extra directories, gives tool calls no `locations`, offers no templates as commands,
  and refuses `session/set_model`.

### Server, client protocol and web client

- **Departures from the redesign spec (D59)**: a failed shell line says "exit N", since test output
  is not parsed; runs follow the open agent only; a run, the hover card and a tree row show no
  times or line counts, which the logs do not keep; the context ring measures against the agent's
  token limit; Stop all stops main's turn and children stop from their row; text wraps rather than
  being cut, but for a tool line's object; the breadcrumb starts at the root agent, as the page has
  no session name; images go to main only, as `SendTo` carries text.
- **Changes for main** are its kept turns' diffs. With `project.turnSnapshots` off (the demo) they
  are worked out from the calls that succeeded; a shell command's changes are not counted.
- **Nothing streams**: a run's or a user's command's output appears when it ends. The page asks
  the server to `Wait` for each running command and reads the log again. At most 16 terminals,
  commands of at most 16 KiB.
- **Ctrl+C of a command the shell cannot hear ends the realm** after `processKillGraceMs` (32.5);
  the agent's kills leave such a program to its hard limit. `host-node/test/realm-kill.test.ts`.
- **A killed agent's realm is ended by the next realm on its database** (23.3): one running a
  program synchronously does not see its input close and would hold the database's write lock
  until the program ended. `host-node/test/realm-orphan.test.ts`, Node and Deno.
- **A kill reaches a running Python program, indexer, type check or test run on Node only** (7.1):
  the interrupt check reads the realm's input without waiting. Deno's input reads block, and the
  browser has no shared memory, so there the kill is read when the program ends.
  `host-node/test/realm-kill.test.ts`, `host-node/test/indexers.test.ts`,
  `python/test/limits.test.ts`.
- **The file tree is read, not followed**: on opening and on Refresh, a directory at a time. Reads
  are not policy-checked or logged: the token's holder is the session's user.
- **The WebSocket is written here** (RFC 6455, server side, `host-node/src/websocket`): no extension
  or subprotocol, text messages of at most 1 MiB, no pings or idle timeout; TCP keep-alive is on.
  The page uses it only; the HTTP `Api` stays for other clients, with no fallback.
- **The server's settings are required command-line options**, not configuration.
- **Type removal for the web client** uses `node:module`'s `stripTypeScriptTypes`, experimental on
  Node 26, which warns once.
- **Accessibility choices**: the agent's replies are not read out as they come (a turn's start, its
  end and failures are); some buttons keep their text where an icon would not say enough; touch
  targets of 44 pixels except link-style buttons inside a sentence (WCAG 2.5.8's inline exception);
  a lost connection is shown in the muted status colour.
- **The agent's replies are Markdown drawn as prose** (32.1): headings, lists, emphasis, code and
  http or https links only, built from text nodes; tables, images and HTML show as text.
- **The Turns view says whether a turn was kept or undone**, not how it ended: the turn summary does
  not record its outcome.

### Agents, delegation and workflows

- **A spawn past the count or depth bound stops the agent** (R2); one asking for more budget or
  write scope than the parent has is denied, and the parent continues.
- **A delegated agent's stopping hooks do not run**: its acceptance checks decide how it ends.
- **The judge is one model call with no tools**, so it reads only the files the task changed.
- **A retried node is a new agent** (`<node>-r1`) with a fresh layer, so the failed attempt stays
  viewable.
- **Tokens and spend given to a child are set aside** until it reports; turns and wall time are
  narrowed but not set aside. What a halted agent set aside for its children counts as used.
- **A program cannot spawn, steer or merge agents.** Merge conflicts are paths both sides changed
  differently; identical changes merge.
- **Mail and directory records are delivered exactly once** by committing the recipient's mailbox
  entry and the sender's outbox mark together, which needs one store per session.
- **A halted workflow's report** (K6, K7): its spawner gets one failed result, or, for a plan, the
  planner gets a failed report per unfinished task and per task it adds later. After K7 the reports
  rest on the log as far as it could be read. The directory's halt writes nothing: nothing waits on
  it, but links after it are not recorded.

### Tools

- **Tool names use underscores** (`facts_assert`) where DESIGN writes dots: both vendors allow only
  letters, digits, underscores and hyphens.
- **Read before write (30.3)**: removing and moving are not guarded; a guarded write goes through
  if the file was deleted since.
- **`typecheck`** runs on Node, Deno and the browser; on Cloudflare and wasmtime its description and
  every call say why not. With `files` its options are fixed; only `project` reads options. It must
  fit under `deadlines.runTool`.
- **`diff`**: hidden and unreadable files are counted, never named; binary files are named, never
  shown. A snapshot a rewind dropped should be refused with the workspace's reason (no test).

### Context, memory and stores

- **The plan file is per agent** (`<agent id>.md` in `planDirectory`), to avoid merge conflicts.
- **Injected query results are not in the log**, so a request can be rebuilt from the log except
  for them.
- **The project memory is one database per session directory** (`facts.sqlite`), not per project,
  and a store with a log rather than an actor with a mailbox.
- **Layout versions**: session store 2, workspace 4; a layout 3 workspace is chunked again on open,
  any other version refused. Event schema 11, not frozen before a first release.

### `/self` and `/tools`

- **The check on open** (X2) lists the base layer and compares content hashes with what the running
  build would write; a digest of both mounts lets it hash no file (about 30 ms). An altered
  `/self/manifest.json` cannot be told from another build's, so it is replaced and recorded, not
  refused.
- **The base layer is rewritten even when sealed**, so `rewind` does not restore an earlier build's
  `/self`.
- **`/self/src` is read from the checkout**, not from a content-addressed archive (16). The agent's
  process builds the 6.7 MB manifest text in memory.
- The kill between two staged pieces is tested on the filesystem only.

### Programs, the realm and Python

- **On Node, Pyodide asks for `process.binding`**, which the permission model blocks; the realm
  answers with `fs.constants` alone.
- **Python**: no `os.utime` (so `shutil.copy2` fails), `asyncio.run` raises, and Pyodide's loader
  needs an experimental option.

### Python and wheels

- **Install takes pure-Python wheels from a package index (extends 7.2)**, which the design did not
  plan: it named only the Pyodide lock. The index is the setting `pythonWheels.index`, with no
  default; without it, or without an egress rule for the index and its file host, `install`
  refuses with a typed denial. A lock package wins whenever it satisfies the requirement.
  Requirements follow `Requires-Dist` with markers evaluated for Pyodide (emscripten, wasm32,
  Python 3.14.2). Resolution is greedy: the first version that satisfies what is known so far is
  kept, with no backtracking, so a later conflict is refused, not resolved. A package with only
  platform wheels or an sdist is refused by name, since nothing is built from source.
- **`install -e` for a checkout** writes a dist-info, a `.pth` putting the checkout's import roots on
  `sys.path`, and, for setuptools-scm, hatch-vcs and the like, the version file. A checkout has no
  tags (`git_fetch` brings one commit), so such a version is `0.1.dev1+g<commit>`, as setuptools-scm
  writes it, and does not satisfy a dependency's lower bound. A checkout with only `setup.py` is
  refused.
- **Install does not replace an installed package.** When a test dependency needs the checkout's
  own distribution (hypothesis needs attrs, freezegun needs python-dateutil), the released wheel is
  installed first and `install -e` is refused; the checkout then has to be put first on `sys.path`
  by hand, as the reach study does.
- **Every install is recorded** with name, version, sha256 and source (lock, index with its file
  address, or editable with its directory), and the index's hash is checked before a wheel is
  unpacked.
- **`/tmp` is not writable** (7.2's hygiene): `tempfile` falls back to the working directory.
- **Writing to an open file after it is unlinked fails** with `ENOENT` (Pyodide's filesystem
  forgets it), so `tempfile.TemporaryFile` cannot be written.
- **One click test file ends the interpreter** (`tests/test_utils/test_echo_via_pager.py`, with
  `capfd` and a patched `subprocess.Popen`): an `EACCES` from Pyodide's filesystem escapes to
  JavaScript. The cause is not found.

- **A wheel is held in memory** while downloaded and unpacked, bounded by
  `egress.maxResponseBytes` (32,000,000 in the examples; scipy's wheel is 14,029,750 bytes).
- **Shared libraries (7.2)**: a shared-library wheel unpacks into
  `/.agent/site-packages/.shared-libraries`, seen as `/usr/lib` and first on `LD_LIBRARY_PATH`, so an
  installed `libopenblas` replaces scipy's own copy, as in Pyodide.
- **No library loads until opened or named as needed** (Pyodide loads all with the package), so a
  library needing another it does not name would fail.
- **Library bytes count against `processLimits.memoryBytes`** from read to the run's end
  (`sandbox/python/src/runtime/libraries.ts`); compiled code beyond the bytes is not counted
  (libopenblas's 6.5 MB raised Node's RSS by 7.5 MB). `import scipy.linalg` loads 25 libraries,
  14.2 MB. Sizes are read at the pinned glue's offsets, which tests compare with file sizes.

### Egress and the proxy

- **A missing bound secret is a typed denial** (`SecretUnavailable`), not retried.
- **Minted credentials are GitHub App installations and OAuth client credentials only.** No
  refresh-token grant (it needs a person once, and a stored token that lives on), no request
  signing (AWS SigV4 and the like), and no token attached as a query parameter.
- **Tokens are tested against a fake GitHub and token endpoint**, not the real ones: the JSON Web
  Token is checked with the key's public half, and the request shapes against GitHub's and RFC
  6749's documentation.
- **A GitHub App token on the wasmtime host is untested**: signing needs WebCrypto to import an RSA
  key as PKCS #8, which the engine ComponentizeJS builds on may not do; a key it does not take is a
  `CredentialUnavailable` that says so. OAuth credentials sign nothing.
- **A token handed out works for its hour wherever the agent puts it**; the scan refuses it in a
  request elsewhere only in the forms it knows (24.3).
- **Egress hooks (26.3, M7)** judge each request as its caller made it; a redirect re-enters the
  rules, not the hooks, and in `relay` mode the relay follows redirects unseen. A caller that asks
  fetch for `redirect: 'manual'` or `'error'` gets the redirect, or the error, and nothing is
  followed (relay protocol 6). Model and judge
  calls are not exempt; filter a hook by host to skip them.

### Hooks

- **Program hooks on Node and Deno run on one thread of the process** (H3), in the order they are
  asked for, so one that runs to its deadline holds no Ctrl-C and no other session's turn; a hook
  still waits for the hook before it, so on `serve` one session's slow hook can delay another's by up
  to `deadlines.runHook`. A thread with no answer `processKillGraceMs` past a hook's deadline is
  ended and replaced; so is one that has not said it is ready (it is stuck compiling QuickJS, say)
  `processKillGraceMs` past the deadline of the first hook waiting for it, counted from when that
  hook came to the head of the queue, and that hook times out. `test/hook-thread.test.ts` (Node and
  Deno; the readiness case fails with the check taken out), `test-node/cli-session.test.ts`,
  `test-node/cli-interop.test.ts`.
- **In the browser, program hooks run on a Worker of their own** (H3), which the agent's Worker
  starts and hands QuickJS's bytes to compile there. Hooks run one at a time in the order asked for,
  with the same queue as the Node thread (`host-node/src/session/hook-queue.ts`); a hook Worker with
  no answer, or not yet ready, `processKillGraceMs` past a hook's deadline is ended, the hook times
  out and the next hook gets a new Worker; a hook Worker that fails answers each waiting hook with
  the reason. `host-browser/test-browser/hook-worker.test.ts` checks, in Chromium, that the hook
  Worker's answers equal those of hooks run in place, that a timer in the agent's Worker fires on
  time while a hook loops, that a stuck hook Worker is ended and replaced, that one which never says
  it is ready is ended (it stops ticking on a broadcast channel) and replaced, that a Worker which
  cannot compile QuickJS answers each waiting hook with the reason, and that the page's reads are
  answered quickly while a configured hook loops to its deadline. With the hooks run in place again,
  all but the first of these fail; with the readiness check taken out, the never-ready case fails.
  `conformance.test.ts` runs the hooks suite on the hook Worker too.
- **On Cloudflare, a program hook runs on the agent's thread**: while one runs, a request to the
  Durable Object waits for it, up to `deadlines.runHook`. A Durable Object has no thread to give
  them.
- **A hook told of a stop never stops a later turn** (H4): a `Notification` or `SessionEnd` hook that
  fails after the next message opened a turn, or one asked again as the session opens after a crash,
  is an error in the log. `core/test/agent.test.ts`.
- **Only the Node host reads a hooks file**; the other hosts refuse a `hooksFile` that is a file.
- **Decision hooks cannot rewrite a call** (`onYes` is `Deny` or `AddContext`).

### Decision models

- **Choice questions** have types and a tested pure part; no decision point uses them.
- **OpenAI's Decisions API is asked a yes/no question as a `predicate`**, not a choice between
  `true` and `false`, since developers reported choice probabilities skewed toward the likeliest
  option and by option order (OpenAI's developer forum, 2026-10-07).
- **A vendor that answers with another model name** than the configured one (a dated snapshot for
  an alias) is refused as `WrongModel` until configured by the name it answers with.
- **A failed decision records no usage**, so a refusal a vendor bills is not counted against the
  budget.
- **The example prices** of the zero-shot and Hugging Face chat services are zero, placeholders
  until the vendor's price is put in. The example thresholds (0.9, 0.1) and budgets of three are
  placeholders too, all in shadow mode.
- **A hook's further questions** are shown in `/decisions` and the Decisions view but not edited
  there: a hook with several questions is written in configuration.
- **Defaults left against DM1**: a hook filter's `stops`, `paths` and `prompts` default to none, for
  every kind of hook; and the client protocol's `ChangeDecisions` reads a hook with the stored
  events' codec, whose `probes`, `rule` and `budget` have defaults. Configuration files state all of
  them.

### Extensions, MCP and indexing

- **MCP tool lists are fetched when the session is created**, through the proxy against the
  listing role's budgets. They are not `egress_request` events (E8 expects every request to be
  one); their records are stored with the list.
- **The MCP client is written by hand** (the SDK would hold the connection and the credential):
  tools only, no event stream, sampling or resources. A result asking for input is a failed call.
- **Loading the TypeScript compiler (about 9 MB) cannot be interrupted**: one to two seconds. If
  `processKillGraceMs` is shorter than the rest of the load, the result is `Killed`, not
  `LimitExceeded`.

### Instructions, skills and templates (30.2)

- A skill's `allowed-tools` lasts to the turn's end and is not inherited by children. Keys outside
  the Agent Skills format, and entries such as `Bash(git:*)`, are refused.

### Self-improvement

- **Records go to a collector URL** taking a JSON `POST`, not to issues, which would need a write
  rule on the repository host.
- **X7 is checked at parse**: in `propose`, a non-read rule on the repository host must be for the
  repository role alone, name one exact path, and be one the flow makes.
- **A proposal changes `packages/*/*/src` and adds one regression case**; docs, scripts, CI and
  manifests are not in `/self/src`.
- **A blocking finding is withdrawn by a reviewer of that aspect, or the proposal is abandoned**:
  the code cannot change after its commit is planned.
- **Step 5 runs only pure tests, through `run_tests`**: the TypeScript compiler in the JavaScript
  engine, with its own `node:test`, `node:assert` and Node's built-ins on the workspace. The tests
  run in the same engine as the runner, so test code could patch built-ins and forge a passing
  report. Measured: 441 of 442 (core 182, codec 53 of 54, workspace-core 64, codemode 5, self 84,
  ui-web 53), without codec's `fuzz.test.ts`. Codec's tests of JSON nested thousands deep run out
  of stack in the engine: one fails with the engine's stack overflow, and the fuzz file runs out
  the host's own stack, which ends the engine and every file after it. Core's purity-rules test
  starts a process and does not load; egress passes 94 of 170 (it needs Web Crypto, `Request` and
  streams); facts needs `node:sqlite` and `node:vm`.
- **What `run_tests` does not have**: `stream`, `zlib` and `readline`; processes, sockets and
  threads (their modules fail at import, so a file that imports `child_process` for one test runs
  none); snapshot files, fake timers, module mocks, `test.extend` and `expect.poll`; QUnit and
  ava; hashes other than md5, sha1 and sha256, Web Crypto and keys; `fetch`, `Request` and web
  streams; `vm`, `v8` and `sqlite`; and `Intl`, which the engine does not have. An import from
  `node_modules` needs `npm_install` first, and an import of a package's built output needs its
  build.
- **The retrospective is mechanical**: errors, bound stops, loop warnings and repeated calls.
- **An automatic record can be lost to a kill** (written after its event). An interrupted proposal
  step is not re-run: the model is told the outcome is unknown.
- **The protected-path check fails rather than waits**; the owner merges over it. It tells the
  agent from the owner by the opening account, so the agent's credential must be another account.

### Evaluation

- **The acceptance rule (17.3)** rejects when the sides differ in tasks, model, configuration or
  budget. The one regression case was recorded after the fix and not shown to fail before it.
- **`GitHubActions` evaluator**: dispatches `evaluate.yml` on the default branch only and finds the
  run by its `run-name`; a kill between dispatch and listing can start a second run; only the first
  hundred runs are read. Each pushed proposal starts one paid evaluation; only the agent's bounds
  and the key's limit cap how many.
- **`Local` evaluator**: a harness without a verdict whose heartbeat is over a minute old is
  restarted at most three times.

### WASI tools

- **Which tools**: `awk` (the One True Awk, second edition, 20251225, permissive, over gawk and
  mawk, GPL), `diff` (our own, MIT) and `sqlite3` (the SQLite shell 3.54.1, with FTS5 and math
  functions).
- **`diff` is written here** (`build/wasi/diff.c`, about 900 lines): GNU diffutils is GPL, OpenBSD's
  `diffreg.c` has the advertising clause, and `git diff` starts processes. It takes `-u`, `-U n`,
  `-r`, `-q` and `-N`; no context format, white-space or case options, side by side, or `-x`. It
  follows GNU's algorithm, so its output matches GNU diffutils 3.10 in ordinary cases (34 tests;
  534 changed files of this repository's history and 8,000 random edits by hand). Past 4096 edits
  between two files its script can be slightly longer than GNU's.
- **`awk` is pinned from Debian's snapshot archive**, since upstream's host was unreachable.
  Rebuilding it needs `bison` 3.8.2 exactly and a host C compiler; CI checks hashes only.
- **What WASI 0.1 cannot do fails with the reason**: `awk`'s `system()` and pipes; `sqlite3`'s
  `.shell`, `.system`, extensions and interrupt. `sqlite3` has no file locks and no WAL.
- **Names resolve to built-ins, then the host's tool table, and nothing else** (7.4); a binary with
  the wrong hash stops the realm.
- **Out of memory is the tool's own error** (`awk: out of memory`, exit 2); the run is a memory limit
  only when the module cannot start under the ceiling (7.1).
- **No cooperative time limit** (7.1): a tool that never ends holds the realm until the hard kill.
- **Not on Cloudflare** (7.1, 7.3).

### Budgets

`scripts/budgets.ts`, on Node 26.15.0, Deno 2.9.6 and Chrome Headless Shell 158, on a shared
four-core machine (2026-12-11). No budget is exceeded.

| Budget | Measured | Limit |
|---|---|---|
| Core bundle, browser | 85.4 KB gzipped | 150 KB |
| Agent Worker script, browser host | 799.8 KB gzipped, not minified; the hook Worker's script, 92.0 KB, has no budget | 1 MB |
| Realm Worker script, browser host | 1,992.5 KB gzipped, 6,763.6 KB as served; Pyodide not in it | 2.5 MB |
| Agent Worker script, Cloudflare host | 418.6 KB gzipped, minified, both SDKs | 1 MB |
| Filesystem page cache | 8 MiB in every shipped configuration | 8 MiB |
| Recovery, 10,000 events, Node | 0.82 s scaled (1.85 s here) | 1 s |
| Recovery, Deno | 0.48 s scaled | 1 s |
| Recovery, browser (Chromium) | 0.78 s scaled | 1 s |
| Startup heap, Node | 19.95 MiB, 95% of the limit | baseline 19.95 MiB + 5% |
| Startup heap, Deno | 14.02 MiB, 95% | baseline 14.02 MiB + 5% |
| Startup heap, browser agent Worker | 3.62 MiB, 95%; the hook Worker's heap not counted | baseline 3.62 MiB + 5% (Chromium 158), 3.67 MiB (153, CI) |
| Named sandbox process heap, Node | 12.87 MiB with four sessions joined (12.54 MiB with none) | 32 MiB |
| Named sandbox process heap, Deno | 22.09 MiB with four sessions joined (21.79 MiB with none) | 32 MiB |
| Workspace code on Cloudflare | 9.29 MB gzipped, numpy included | 10 MB |
| Agent Durable Object steady heap | Not measured: local workerd reports no isolate heap | 64 MB |
| Workspace isolate heap | Not measured, the same | 112 MB |

- **The two newest limits** (2026-12-11) were set from these measurements, with about a fifth of
  headroom for the realm's script, as the agent's has, and one figure for both runtimes for the
  sandbox's process. The sandbox's heap is read through the inspector of its process, started as
  `fwa sandbox start` starts it with `--inspect` added, after forced collections; the realm is a
  process of its own and is not counted. It is measured idle: what programs passing through it
  hold is not.
- **The browser agent's Worker is a classic script**, not a module: a module keeps its top level's
  bytecode alive (about 290 KB here). About 150 KB of the browser figure is "(script line ends)",
  which V8 keeps only while DevTools is attached, as during the measurement; it is in the baseline
  too.
- **A codec describes its shape only when asked** (2026-12-11), and a session keeps only the outline
  of its self-manifest, not the manifest's schemas. A session parses with over a thousand codecs
  and needs few shapes: the tools' schemas and the manifest's, each asked for once. Holding them
  all from load was about 235 KB of the browser agent's heap, in a heap snapshot: plain objects
  fell from 279 to 111 KiB and their arrays of fields from 164 to 71 KiB. The browser figure went
  from 3.85 to 3.62 MiB; Node from 20.46 to 19.95 MiB, Deno from 14.48 to 14.02 MiB. The three
  baselines were recorded again with `--record-heap-baseline`; Chromium 153's, which CI uses, was
  not, so CI may note that its heap is below that baseline by more than the tolerance.
- **What the browser figure is now**, by a heap snapshot (3.66 MiB of objects): code 1.76 MiB
  (machine code 555 KiB, bytecode 216 KiB, "(script line ends)" 162 KiB, the rest scope and
  feedback data), object shapes 409 KiB, strings 363 KiB, the browser's bindings 358 KiB, arrays
  309 KiB, objects 241 KiB, closures 228 KiB. The largest single pieces are SQLite's module
  (about 230 KiB of code and 150 KiB of objects) and the source list of `/self` (79 KiB), which
  the session uses.
- **Times are scaled** to a reference machine (four cores of a 2.3 GHz Xeon) by timing a fixed
  piece of work; repeated runs differ by about a tenth.
- **How 3.8 is read where it is silent**: sizes that travel are decimal and gzip at its highest
  level, memory binary; "agent Worker script" applies to every host whose agent is a Worker, as
  served; the core bundle is the core and its codecs bundled alone; Cloudflare's whole upload is
  printed here and checked against the platform's limit by the deployment's dry run
  ([Cloudflare host](#cloudflare-host)); SQLite's own cache (about 2 MiB) is
  outside the page cache; recovery is from process start to an open session of 10,642 events and
  5,000 files, best of nine; startup heap is heap in use after a forced collection, median of
  three, realm and ArrayBuffers not counted.
- **Baselines** are in `scripts/budgets-baseline.json`, one per runtime and per Chromium major. A
  new major fails the check until a baseline is reviewed; the check fails above 5%.
- `pnpm run budgets` takes 12 to 15 minutes (writing the browser's session takes about 8).

### The realm's memory on a large workspace (V5)

`workspace-host/bench/v5.ts`, on Node 26.15.0 and Deno 2.9.6, on a shared machine with four cores
(Intel Xeon, 2.1 GHz) and 16 GiB (2026-12-11). Each phase runs in a fresh process that opens the
database as the realm does, with an 8 MiB page cache. Each turn:

- opens a snapshot with retention, as a turn does;
- lists the workspace and reads every file;
- greps the workspace three ways;
- edits 200 files and writes 20 more of 64 KiB;
- writes a 4 MiB program output through the synchronous view and commits it;
- removes what the turn before last added and diffs its layer.

Each request goes through the realm's protocol codecs. RSS is read after each turn without forcing a
collection, as the realm runs. A second run collects after every turn, to show what is live.

| Workspace | Turns | RSS after a turn | Peak RSS | Live after a collection |
|---|---|---|---|---|
| 10,000 files, 50 MiB, Node | 16 | 300 to 375 MiB from the second turn | 409 MiB, reached by the sixth | heap 11 to 13 MiB; array buffers 8.1 MiB |
| 50,000 files, 443 MiB, Node | 16 | 335 to 470 MiB | 491 MiB, unchanged over the last four turns | heap 8.5 MiB; array buffers 8.1 MiB |
| 10,000 files, 50 MiB, Deno | 8 | 360 to 440 MiB | 470 MiB | heap 11.7 MiB |

Where the memory is, on Node with 50,000 files after 16 turns (RSS 442 MiB):

- **The V8 heap, 139 MiB.** At that moment 70 MiB of it was live, and about 9 MiB after a
  collection. The rest is replies already sent (file text and the encoded lines) that V8 had not
  yet collected. After a collection, V8 keeps about 77 MiB of heap.
- **Array buffers, 36 MiB.** This is the page cache's 8 MiB, plus chunks read from SQLite that have
  not been collected yet.
- **The C allocator (glibc), 175 MiB taken from the system, 48 MiB of it in use.** The memory in
  use is the array buffers above and SQLite. Calling `malloc_trim` from a debugger gave back
  97 MiB. That was memory already freed, which glibc keeps for reuse.
- **SQLite's own cache**, at its default of 2,000 KiB. `cache_size` is not set.
- **54 MiB of mapped files**: the Node binary and its libraries.

So nothing the realm holds grows from turn to turn: its caches stay at their limits and its live
heap stays flat. What goes past the 8 MiB budget is garbage and memory the allocator keeps. One
turn's allocations set the size of both: here, a turn reads 443 MiB and sends 490 MiB of replies.
Both level off. With 50,000 files, the allocator's share kept growing for about ten turns before it
stopped. Collecting after every turn leaves RSS at 290 to 365 MiB. Deno reports no array buffers,
so its bench counts them with the native memory.

Still unknown:

- Cloudflare (Durable Object SQLite, 128 MB isolate) and the browser (SQLite on OPFS in a Worker).
- A realm that also runs programs: the wasm memory of QuickJS and Pyodide comes on top of this.
- Runs of more than 16 turns.
- Allocators other than glibc's.
- Deno with 50,000 files.

### Fuzzing

- **What is fuzzed.** `pnpm run fuzz` (`scripts/fuzz.ts`) runs 22 targets, covering the parsers
  that read input from outside the trust boundary:
  - every codec of the session's wire, the client protocol, OTLP, git, the realm protocol and the
    named-sandbox protocol;
  - the wire upgrades, JSON Schema, front matter and OTLP lines;
  - git's packs, deltas, zlib, trees, commits and pkt-lines;
  - the shell's parser, and command lines run on a real workspace;
  - paths and globs;
  - the URLs and redirect locations that egress judges;
  - the answers of MCP servers.
- **The property.** Each target checks that any input gives a value or the parser's typed error,
  in bounded time and heap, and that a value read encodes back to the same value. Inputs are random
  text and bytes, mutations of valid inputs, and inputs built from each format's structure. Where a
  second reading exists, the target compares against it: Node's zlib, a delta and a glob matcher
  written from their descriptions, the WHATWG URL parser, and UTF-8 byte order.
- **The harness.** The generator and the mutator are our own, seeded: a seed and an input's
  number make that input again. Each target runs in a worker thread of its own, with a 1 GB heap
  and a 1 MB stack, one target after another. A watchdog ends a worker that hangs. Each finding is
  saved with its input and a minimised input, and `--replay` runs it again.
- **In the suite.** `test/fuzz.test.ts` in `codec`, `git`, `workspace-host`, `host-node`, `egress`
  and `ext` runs 60 to 300 inputs per target, with two fixed seeds.
- **Long runs (2026-12-11).** Seed 20261211, 300 s per target, on one core shared with other work:

  | Target | Inputs | Found |
  |---|---|---|
  | `codec.wire` (98 codecs) | 710,861 | nothing |
  | `codec.client` (41 codecs) | 1,109,354 | nothing (a first run's generator ran its own stack out; fixed) |
  | `codec.otlp` | 1,411,766 | nothing |
  | `git.codecs` | 1,076,533 | nothing |
  | `ports.realm` | 1,404,351 | nothing |
  | `host-node.sandbox` | 3,847,097 | nothing |
  | `codec.upgrades` | 407,176 | nothing |
  | `codec.json-schema` | 268,459 | nothing |
  | `codec.front-matter` | 846,555 | nothing |
  | `codec.otlp-line` | 185,461 | nothing |
  | `git.delta` | 7,667,922 | nothing |
  | `git.zlib` | 8,381,725 | nothing |
  | `git.pack` | 144,839 | one input over 2 s (below) |
  | `git.tree` | 14,003,941 | nothing |
  | `git.commit` | 40,334,439 | nothing |
  | `git.pkt-line` | 4,957,878 | nothing |
  | `shell.parse` | 1,351,014 | nothing |
  | `shell.run` | 106,597 | nothing |
  | `paths` | 260,340 | nothing |
  | `glob` | 5,201,216 | nothing |
  | `egress.url` | 17,502,348 | nothing |
  | `mcp` | 49,177 | nothing |

  The slow `git.pack` input is a 3 MB pack of 155,045 one-byte deltas against one base. It is
  indexed in about 1.9 s, about 12 µs per object, spent in SHA-1, inflate and applying deltas:
  linear, not a fault.

- **Findings.** Shorter runs while the harness was being written, of one to five minutes per
  target, found thirteen faults, all fixed with regression tests ([security review P6](SECURITY-REVIEW.md#sixth-pass-p6-2026-12-11-fuzzing-the-parsers)):
  - three stack overflows: deep JSON in a recursive codec, a deep MCP tool schema, and deep
    command substitutions;
  - one exponential time: a JSON Schema naming a type twice;
  - five quadratic times: packs of many deltas, checkouts of many files with one content, front
    matter, here-documents and glob braces;
  - packs of many small objects, which allocated 96 KiB per object;
  - upgrades that threw on stored text that was not JSON;
  - a `__proto__` field lost from a written schema;
  - OTLP times written as other times.

### Git

- **SHA-1 and inflate are pure code here**: the platform's are asynchronous and its inflate cannot
  find an object's end in a pack. SHA-256 repositories are not supported.
- **Fetch speaks protocol v2 only**; push the original protocol, the only one `git-receive-pack`
  has. Fetches are shallow.
- **One commit per push, of the whole directory**: no index, history or merge; the pack holds whole
  objects, no deltas. No force; names starting with `+` or `refs/` are refused.
- **No symbolic links in the workspace**: a link is a file holding its target, pushed back as a
  link while unchanged. A submodule is an empty directory; files under it fail the push.
- **A retried push finds its commit by a record** written before the pack is sent, since a model's
  second call has a new time.
- **The tools cannot be called from programs**: an unpack holds the realm.
- **Egress rules** can allow `git-upload-pack` and not `git-receive-pack`, but cannot protect one
  branch (the body names it). A fetch-only role can still read refs. A pack holding a secret fails
  its checksum after redaction (E7).
- **Large packs**: under the shipped limits (a 10 MB pack, 60 s per tool call), an 8.4 MB pack of
  incompressible files is fetched in about 3 s and 2.3 MB pushed back in under 1 s, on Node and
  Deno, from a remote in the same process (`evals/test/git.test.ts`).
- **No redirect is followed, as 7.5 says.** The git tools asked fetch for `redirect: 'manual'`, but
  the egress proxy's fetch followed every redirect under the rules, so a moved repository's GET was
  followed and its POST then failed with a 403 that blamed the credential (seen at
  `www.github.com`). The proxy's fetch now honours the mode it is given (`manual` answers with the
  redirect, `error` fails on one, as WHATWG fetch; relay protocol 6 carries it), and a redirect is a
  `Redirected` failure that names where it leads and, when it is the same repository moved, says
  to give that as the remote. An HTTP failure also quotes up to 1 KB of a plain-text answer
  (GitHub's "Invalid username or token...") and, for 401 and 403, says the repository may not exist
  or the credential may be missing or wrong (`egress/test/fetch.test.ts`, `relay.test.ts`,
  `tools/test/git-client.test.ts`). The evaluation harness's relay (`protected/harness/live.ts`)
  also asks for `manual`, so a redirect of a model call there is now passed back, not followed.
- **github.com** (`pnpm run test:git-live`, no secret, CI job `git-live`): through the real egress
  proxy and the runtime's fetch, a 322-byte (octocat/Hello-World), a 1.5 MB (jquery 3.7.1, 296
  files) and an 8.4 MB pack (git v2.20.0, 3,522 files and a submodule) are fetched in about 0.3,
  1.5 and 9 s; jquery 3.7.0 and then 3.7.1 into one session with a depth of 3. Each directory
  holds exactly the files real git fetches of the same commit, after `git fsck --strict`: git
  builds the commit's own tree id from the files' modes and blob ids. git v2.47.0 (12 MB) fails
  with `ResponseTooLarge` and writes nothing. A missing repository is GitHub's 401; `www.github.com`
  is a `Redirected` failure, though the rules allow github.com. A push with no credential is refused
  (401 from GitHub, or 403 from a proxy in front of the machine); a wrong credential, attached by
  the proxy, is GitHub's 401 to the push and to a fetch, quoted, and neither it nor its Basic
  form is in the log, the model's requests, the notices or any file of the session.
- **Real git servers** (`pnpm run test:git-server`, CI job `git-server`): `git http-backend` of git
  2.43.0 (Ubuntu 24.04's) and 2.56.1 (the newest release), built by `scripts/fetch-git.sh` from
  source pinned by commit and by the SHA-256 of its files, behind a small web server with Basic
  credentials. On both: a fetch in version 2 and two pushes in the original protocol, the second
  moving the branch the first created, which the server's `git fsck --strict` passes; a fetch of
  the pushed branch two deep and of an annotated tag. A server answering in version 0 (the front
  drops `Git-Protocol`) is a `ProtocolError`; a wrong and a missing credential are the server's
  401, quoted; a push with no user is http-backend's own 403; a 301 of every request and a 307 of
  only the POST are `Redirected` failures. Protocol version 1 is not tested: the client speaks 2
  to fetch, and receive-pack has no other. This is a suite of its own, not part of `pnpm run
  test`, since it needs the two builds (about 8 minutes each to make).
- **Slow network** (same suite): a 9.3 MB pack through a throttle of 100 ms each way and 500 kB/s
  (4 Mbit/s) is fetched in 23 to 26 s. At 125 kB/s (1 Mbit/s) it would take about 75 s: the 60 s
  deadline ends the call after about 7.2 MB, the transfer stops with it, and nothing is written. So a
  pack at the 10 MB limit needs about 170 kB/s (1.4 Mbit/s) sustained. git_fetch changes the
  workspace, so a call cut short is reported as "outcome unknown" (23.2), which does not say that
  the deadline ended it.

### npm packages

- **The layout is npm's on the trees compared.** Without a lock, the trees resolved for chalk
  (448 places, counting the optional packages for other systems, which are laid out and then left
  out) and date-fns (131) were the same, place for place and version for version, as the
  `package-lock.json` npm 11.21.3 writes for the same `package.json`. prettier's (1,182 places in
  npm's lock) differs only in `@emnapi`: npm puts `@emnapi/core` and `@emnapi/runtime`
  2.0.0-beta.3 at the top and nests alpha.6 under `@oxc-parser/binding-wasm32-wasip1`; we put
  alpha.6 at the top and nest 1.11.3 under `@napi-rs/wasm-runtime`, with `@emnapi/wasi-threads`. npm, on meeting a peer that
  the version already in place does not satisfy, can move that version down to make room; we
  nest the peer instead. Both trees satisfy every range. These packages are WebAssembly builds of
  native addons, of no use in the sandbox either way.
- **Large trees**, measured against registry.npmjs.org through the egress proxy on the Node host,
  four shared cores:

  | Project | Source | Packages | Files | Unpacked | Fetched | Requests | Time |
  |---|---|---|---|---|---|---|---|
  | prettier | resolved (923 packuments) | 1,034 | 31,205 | 305.7 MB | 204.3 MB | 1,957 | 25.9 s, two installs |
  | immer | resolved (912 packuments) | 1,227 | 25,076 | 302.8 MB | 141.9 MB | 2,139 | 29.8 s, two installs |
  | dayjs | `package-lock.json` | 1,801 | 34,058 | 243 MB | 55.4 MB | | 26 s |
  | ramda | `package-lock.json` | 970 | | 100.3 MB | | | 11.7 s |
  | js-yaml | `package-lock.json` | 395 | 9,240 | 95.8 MB | 19.9 MB | | 7 to 8 s |

  The second install of the same lists fetched nothing and placed nothing. prettier left out 130
  optional packages for other systems and 2 that only they need, named `@parcel/watcher` as a
  native addon and esbuild and puppeteer as having install scripts. The agent process peaked at
  657 MB on prettier and 1.65 GB on immer: the packuments are held until the tree is resolved,
  and a popular package's packument is megabytes of JSON (typescript's is 8.8 MB).
- **Eight downloads at a time**, with no setting for it; prettier's install took 29 s of the 60 s
  tool deadline in the reach study, and a slower link could take longer.
- **The tree resolved without a lock is remembered** under `/.agent/npm/`, so a second install
  needs no packument; it is dropped when the registry or any dependency list changes. npm would
  write `package-lock.json`; we do not write into the project.
- **No `.bin` links**, no `npm run`, no `npx`: the shell runs no program by name (7.4). The result
  names the packages that declare executables.

### Browser host

- **The demo has one origin, so its sandbox is an opaque frame** (departs from S3 and section 11):
  Pages sends no chosen header. `browser.sandboxOrigin` may be `"null"`: a frame with
  `sandbox="allow-scripts"`, a `<meta>` policy `connect-src 'none'`, the realm started from a
  `blob:` address (the design has `worker-src 'none'`), SQLite in memory. `fwa-browser serve`
  refuses `"null"`.
- **The demo stores the realm's workspace in IndexedDB** after each commit, before its next answer,
  so the store is never behind the log (K1). Past `--stored-workspace-bytes` (64 MiB for the site)
  or a refusal to store, the session goes on in memory until a reload, saying so
  (`test-browser/demo-storage.test.ts`).
- **In the demo, Ctrl+C in a shell can end the session in that tab**: its realm holds the workspace
  in memory and is started once per page, so ending it (32.5) ends every later command with the
  reason. A reload continues from the last stored commit (`test-browser/demo-terminals.test.ts`).
- **"Clear data" removes only the demo's entries**, since Pages shares the origin; `fwa.theme`
  stays.
- **The page ends the agent's Worker only after it answers `Close`** (or after 5 s): a Worker ended
  mid-open of the SQLite pool leaves a `.opfs-sahpool-sync-check-*` file for good. A reload or a
  closed tab can still leave one.
- **The demo's realm is not a secure context**, so Pyodide's files are checked with the core's
  SHA-256, not Web Crypto.
- **One served app is one session**; a second needs another profile or pair of origins.
- **The relay keeps no account of usage**: a token holder that misstates usage is bounded by rules,
  per-request limits, call size and concurrency, not budgets (24.4).
- **With `local-key`, any script on the app origin can read the keys**, and a redirect fails, since
  a browser does not show where it leads (24.4).
- **Secrets may be given in the address fragment** (`#secret.<name>=<value>`, removed at once), for
  tests and self-made links.
- **The realm's script has a stricter policy than its frame**, with `'unsafe-eval'` nowhere; served
  without that header, the realm refuses to start. Its `fetch` refuses all but Pyodide's two reads.
- **The OpenAI adapter sets `dangerouslyAllowBrowser`**; its client holds a placeholder, never a
  key.
- **The agent's Worker is restarted at most three times in a row** (failures within a minute of
  opening).

### Browser engines

What Firefox and WebKit do differently, and what the host or the tests do about it:

- **Firefox has no `Request.body`**: a GET or HEAD now has no body, and an empty body counts as
  none.
- **WebKit reports nothing its policy stops in a Worker**, so the realm's self-check (S6) also tries
  to turn text into code; where neither refusal is reported, both are taken as the policy's. In
  WebKit the check is that much weaker.
- **Firefox ends the realm's Worker on a refused dynamic import**; the containment test counts that
  as refused when the browser asked nothing of the network.
- **Firefox does not report every refusal and WebKit none**: the policy's reports are checked in
  Chromium, the refusals themselves in every engine.
- **WebKit keeps an embedded origin's storage apart per embedding site**, gives a Worker
  `navigator.serviceWorker` (the test checks registering fails), and fails a page's open requests
  on reload, so an interrupted call is a failure on record rather than an outcome unknown (K2).
- **WebKit's quota** for the sandbox origin's private files is a few megabytes; tests needing more
  are skipped there ([open item](#the-browser-host)).
- **In WebKit, the hard kill of a WASI tool's loop leaves the workspace's files held**, so the next
  realm could not open them within 6 seconds; `wasi-kill.test.ts` is skipped there.
- **Playwright's WebKit cannot answer a routed request with a redirect**, so the `local-key`
  redirect test is skipped there.
- **WebKit ends a persistent context when its last page closes**, so each WebKit test context keeps
  a blank page open.
- **WebKit's `WebAssembly.compile` in a Worker once never settled**: an open in CI stopped at
  "assembling the session", whose only wait before the realm starts is that compile of QuickJS.
  The realm and the hook Worker each compile QuickJS on their own thread; the agent's Worker no
  longer compiles it. Earlier opens hung
  at "Opening…" with nothing logged, so each step of opening is now named and bounded at 60 s; the
  realm says `fwa-realm-listening` before it gets its start, and a realm silent for 30 s is ended.
  `host-browser/test-browser/opening.test.ts`.

### Images

- **Size**: a client body and a channel message are at most 1 MiB, below `images.maxBytes`; the web
  client refuses a larger image with the reason. A message held in an old checkpoint gets no images.
- **Cloudflare** keeps an image as one row of the object's SQLite (2 MB at most), so it refuses
  `images.maxBytes` above 1,998,976 bytes (`stored-values.ts`).

### Conformance suites

In `@fwa/runtime/conformance` (shipped by no host), except the BlockStore suite in
`@fwa/workspace-host`.

| Port | Node | Browser | wasmtime |
|---|---|---|---|
| Store | `openSqliteStore` | `sqlStore` on OPFS | `sqlStore` on the host's SQLite |
| The fact graph's `SqlStore` | `openNodeSqlStore` | `factStore` on OPFS | `factStore` on the host's SQLite |
| BlockStore | Node's SQLite | OPFS | the host's SQLite |
| Secrets | `environmentSecrets` | `appOriginSecrets` | not run |
| Timers, Telemetry | Node's | the browser's | not run |
| Workspace realm | a confined Node or Deno process | the realm's Worker behind the frame | not run |
| Egress | `createEgressProxy`, the same in a named sandbox (`SandboxTokens.through`), `relayEgressProxy` | `createEgressProxy`, `relayEgressProxy` | `createEgressProxy`, made as the agent component makes it (`guestEgress`) |

- The actor runner's suite (8.4) runs over each host's Store: Node, Deno, OPFS, and a Durable
  Object's SQL storage in local workerd, where the Store suite runs too. Its cases with a database
  per actor run on Node, Deno and OPFS: an object has one database and reaches another only by an
  asynchronous call.
- One implementation on every host, run on each: Hooks, Decisions, ModelProvider (both adapters
  replaying recorded streams). On Deno the implementations are the Node host's.
- **The Egress suite** gives each implementation the same rules, secrets and a stand-in for the
  network beyond it. A relay client is joined to the relay's own handler (`relayHandler`) without a
  socket: in the browser's Worker the relay is handed the `Origin` a browser would state, which a
  page cannot set; in local workerd, in a Durable Object, through the agent object's own fetch to
  the egress Worker (`egressWorkerFetch`). On wasmtime it runs in the conformance component, which
  has no wasi:http: the proxy is made by the same function as in the agent component
  (`src/guest/egress.ts`), given the suite's stand-in network in place of wasi:http. The
  component's `run` export returns a promise, and ComponentizeJS runs the component's event loop
  (timers, streams) until it settles, so each case ends within one call from the host. Checked by
  breaking the proxy twice, by hand: with the redaction count of response headers dropped, and with
  the transport reading the whole answer before handing it on, one Egress case failed under
  wasmtime each time (the redaction count; the streaming case, after its five-second timer).
  Minted credentials and hand-outs of them are tested by the egress package's own tests.
- **No suite of their own**: the PackageInstaller (in the Workspace suite), and the Workspace `git`
  request (needs a remote).

### Cloudflare host

- **The project memory is in the agent object's database** under the prefix `pm_` (22.8 says an
  object of its own), since its store is synchronous (`host-cloudflare/src/store/object-sql.ts`).
- **`SqlConnection` gained `transaction`, `layoutVersion` and `setLayoutVersion`**: Durable Objects
  refuse `BEGIN`, `SAVEPOINT` and `PRAGMA user_version`.
- **Compiled packages are given to the build, not the configuration** (12 named a setting).
- **The egress Worker is the relay's handler**, by service binding with its own token; the agent
  object sends `redirect: 'manual'` and refuses a redirect.
- **No TypeScript indexer and no `typecheck`**: the compiler would not fit beside the interpreter in
  the workspace budget of 10 MB (3.8).
- **The static assets are served in local workerd by a Worker standing in for the platform**
  (`host-cloudflare/src/assets/local-assets-worker.ts`): it types files by their extension and
  applies `_headers` as this build writes them. The platform's own serving (its types, its `ETag`
  and `304`, `run_worker_first`) has not been tried, since nothing is deployed.
- **In local workerd the facet runs on its object's thread**: while a program computes, the object
  answers nothing and the hard kill (its timer) cannot fire, so a program that never yields stops
  only cooperatively. Whether a deployed facet shares the thread is not known. The same holds for
  a user's terminal: Ctrl+C reaches the facet only after the command it would stop.
- **A deployment is written, not made** (`host-cloudflare/src/bundle/deploy-cli.ts`, USAGE): the
  build laid out as two Workers, each with its `wrangler.json`, uploaded as built (`no_bundle`, each
  module typed by name). The test runs the commands it prints with the package's pinned Wrangler
  (4.170.0) and `--dry-run`, which needs no account (`test-workerd/deploy.test.ts`). Wrangler
  refuses to deploy a Worker without the secrets its configuration requires, so the first deploy
  is given them in a file (`--secrets-file`) rather than by `secret put` after.
- **The egress Worker has no address** (`workers_dev` and preview addresses off, no route): only
  the agent's Worker reaches it, by service binding.
- **The agent's Worker can reach the network on the platform.** Locally its outbound is
  `nowhere`; a deployed Worker's own `fetch` cannot be closed by configuration. Its code is this
  repository's and calls only the egress Worker; the programs, which are not, run in the facet,
  whose outbound is `null` on both.
- **Size**: the platform no longer limits a Worker's compressed size; it checks 64 MiB before
  compression, on every plan (Cloudflare's changelog of 2026-09-04, found by a search, since its pages are not
  reachable from here; Wrangler 4.170.0 checks the same limit).
  The agent's Worker is 28.1 MiB (10.7 MiB gzipped), the egress Worker 0.3 MiB.
- **Local workerd runs the agent's Worker with its deployed flags** (`no_nodejs_compat`); the
  `experimental` flag it was given before was not needed by anything tested.
- **A deployed agent's Worker refuses every session when its `CLIENT_TOKEN` is shorter than 32
  characters**, as the Node server refuses to start; before, a ticket made with any token named an
  object.

### wasmtime host

- **Name**: `host-wasmtime`, not `host-wasi` (5.1). **The host is Python**, on wasmtime's bindings
  51.0.0; nothing needed Rust.
- **No programs**: the engine (SpiderMonkey, interpreted) has no WebAssembly API, so no QuickJS,
  Python, WASI tools, TypeScript indexer or program hooks. The shell's built-ins, git, file tools
  and mounts work.
- **No text search in the fact graph**: the engine lacks `Intl`, `String.prototype.normalize` and
  Unicode property escapes, so asserting a fact about a concept or literal, or searching text,
  fails. For the same reason a protected path matches in any letter case but only in the Unicode
  composition it is written in (18.4, 30.1); this matters only for names outside ASCII.
- **Conformance in a component**: a test-only component (`test-wasmtime/guest/conformance.ts`)
  runs the workspace, Store, fact graph and Egress suites, one case per call of its `run` export
  from the host. A case that waits (all the Egress cases) returns a promise, and ComponentizeJS
  runs the component's event loop until it settles. The Egress suite runs on the egress proxy as
  `src/guest/egress.ts` makes it, the function the agent component uses too, over the suite's
  stand-in network; the conformance component imports no wasi:http (a test checks).
- **Slow**: an engine that compiles ahead (weval) was not reachable here.

  | Measure | Value |
  |---|---|
  | Agent component | 35.9 MB (2.9 MB of JavaScript) |
  | Realm component | 17.3 MB (0.6 MB of JavaScript) |
  | Compiling each with Cranelift | 5 s, up to 24 s under load; cached |
  | Opening a new session | 43 s (84 s under load), mostly writing and hashing `/self` |
  | Reopening a session | 8 to 10 s |
  | A turn of three scripted calls and three file tools | 0.1 to 0.3 s |

### Named sandboxes

Decided where the owner did not answer; each is easy to change.

- **One working tree**, written directly by every session's main agent; last writer wins.
- **`--sandboxes <directory>`** is a command-line option, not configuration.
- **The sandbox's process on Node runs without the permission model** (a Unix socket needs
  `--allow-net`, which is every network); it holds no secret, runs no program and starts its realm
  confined. On Deno its socket is its only network.
- **Who connects is decided by file modes only** (directory 0700, socket 0600); Node cannot read
  peer credentials.
- **Notices are delivered at least once.**

### Local checkout and rewind

- A rewind or import is refused while the root is in a turn, waits on a hook, or has subagents or
  workflows running; nothing is cancelled for it.
- Executable bits are not imported; a patch gives every file 100644.
- An import into a shared tree tells only the importing session; a rewind tells all.
- Turns are numbered as the agent counts user turns; a log from when only snapshotted turns were
  numbered, with a bound stop before a snapshot, numbers later turns one higher.

### Observability

- **The realm writes no signals**; it passes trace context on, and a named sandbox writes the
  program run as a `Server` span. A sandbox process and the Cloudflare agent object hold no secret,
  so do no redaction of their own.
- **In a browser** there is no `Signals` call: signals are on the console and in memory.
- **A rotated file may pass `observability.maxFileBytes` by one line.**
- **An empty file takes a rotated file's name at once**, as logrotate's `create` does. Before, the
  name was free until the next signal, and a Collector that listed the file just before the rename
  failed to open it and logged an error, though no record was lost: in 11 of 20 rotated runs of
  `test-otel/collector.test.ts` (25 errors), against 2 of 20 (2 errors) with the empty file. A
  process that rotates and then ends leaves an empty file.

### Code layout

- **The purity checker** allows type assertions in one file, the generic codec combinators.

## Not verified

- **Live models**: OpenAI; any model but the spot check's; a judge, the self-improvement flow or a
  decision service on a real model; the summary text and prices of a model switch.
- **Decision services**: no request to System One, OpenAI, Anthropic or Hugging Face as a decision
  service; the formats are from the vendors' documentation and SDK types (2026-11-30 and
  2026-12-06). Not measured: whether several questions in one request, named-part states or facts
  combined in code answer better or cheaper; how often OpenAI's cache key saves anything; any
  calibration; any saving (published figures are modest: 14% in arXiv 2610.21412). No threshold
  fitted on real runs.
- **Self-improvement and evaluation**: a real repository host (`base_tree`, a repeated reference,
  listing pull requests by head); the protected-path workflow on GitHub since 2026-12-02 (it does
  not start); GitHub Actions itself (listing delay, `display_title`, the artifact host, the thirty-minute `runListedWithinMs` are guesses); `Local`
  with `OtherUser` or a live provider; `evaluate.yml` live; an evaluation at the configured run
  count.
- **The command line**: Ctrl-C, steering and templates typed by a person: all three are tested at a
  pseudo-terminal (`script`), where readline reads Ctrl-C as a key, not on a person's terminal.
- **The interfaces of 29.5**: an editor (Zed or another) on `acp`; pi's interactive front end on
  `rpc`, and pi with a real model; memory of many ACP sessions or long `rpc` sessions. pi resumes an
  export at its own thinking level, which the export does not name.
- **`mcp serve` and `egress serve`**: a real vendor behind `egress serve`; Claude Code's
  interactive mode, its MCP revision and its handling of the proxy's 404; pi's codemode exposure;
  MCP client libraries other than the MCP SDK client 2.5.0, which uses `mcp serve` in
  `test-node/mcp-sdk-client.test.ts`; how a real vendor answers an inserted output limit; the proxy
  under load. Our MCP client has called the reference server only on loopback, and has not set up a
  new session after a 404 from a real server: the 2025 release answers a forgotten session with
  400. See [INTEROP.md](INTEROP.md) per client.
- **Git**: hosting services other than GitHub (GitLab, Bitbucket, Gitea), and a real push accepted
  by one (only refusals were tried, with no secret); git servers other than 2.43.0 and 2.56.1, or
  behind a web server other than the test's (Apache, nginx); a GitHub repository moved by a rename,
  which GitHub serves in place rather than redirecting; a slow network other than the test's
  throttle (loss, jitter, a slow start).
- **npm**: registries other than registry.npmjs.org (a private one, Verdaccio, GitHub Packages)
  and one that needs a credential; a lock written by npm 6 or older (version 1, refused), by
  pnpm or by yarn (not read); the layout compared with npm's on more than three trees; large
  installs on Deno and in the browser (their tests use the stand-in registry); a slow network.
- **Observability**: a Collector other than 0.166.0, or on a system other than Linux, or one
  exporting to a backend (the test exports to files); a file deleted past `maxFiles` before the
  Collector read it, whose lines are lost (the test keeps every file); two files whose first
  kilobyte is the same, which the receiver takes for one file (our lines carry times and ids, so
  none was seen); Workers Logs and `wrangler tail`; the volume of a long session's files; the cost
  of a synchronous append per signal on a slow disk.
- **Budgets**: the check on a quiet machine (scaled figures vary as much as recent changes saved);
  one of eight browser reopens took 3.2 s, 2.2 s in the mount check, cause not found.
- **wasmtime**: an answered wasi:http request (direct connections are refused here; the Egress
  suite runs the agent's proxy over a stand-in network, not over wasi:http); a model through the
  SDKs in the component; memory use.

### Named sandboxes

- The ownership check against another user's directory is tested only as root. A directory swapped
  between the check and the connection, in a shared directory that is not sticky, is not caught
  (C1.1).
- `fwa sandbox verify` on macOS; a realm that could reach the network failing the network checks.
- macOS and Windows: the socket path limit is Linux's 107 bytes; macOS allows 103.
- Fairness under load (four sessions at once are tested, not timed); two builds in one sandbox; a
  notice delivered twice after a crash; the sandbox process's heap while programs run (its budget
  is measured idle, with four sessions joined). Sessions
  in a workspace served by `fwa serve --sessions --sandboxes` are opened and chatted with in a
  browser (`evals/test-browser/sessions-workspace.test.ts`).

### The Cloudflare host

Out of the tested scope (owner, 2026-12-01): built, tested in local workerd, CI kept. A deployment
is written and dry-run (its upload within the platform's size); deploying it to an account, and the
limits only the platform applies, are later work.

- The platform: the 128 MB isolate limit, the CPU limit as hard kill, the startup limit, facets
  and the Worker loader (both a beta on Workers Paid), the heap budgets, the static assets as the
  platform serves them, a custom domain.
- Hibernation (an object with an open realm channel probably cannot hibernate); an alarm waking an
  evicted object.
- The facet's hard kill (`facets.abort`) ([why](#cloudflare-host)); killing the whole runtime is
  tested.
- A vendor's real service: the SDK's calls are answered by a stand-in that streams the Messages
  API's events (a tool call and a reply) or refuses the key.
- Ctrl+C in a user's terminal while a command runs: the shell runs a command without yielding, and
  locally the facet shares its object's thread, so the Stop is read only once the command has
  ended (by itself or at the program limits, which do end it).

### The browser host

- Safari itself: only WebKit and Firefox as Playwright builds them were run.
- WebKit refuses the sandbox origin's OPFS writes beyond a small quota (QuotaExceededError), so a
  workspace of more than a few megabytes cannot be kept there. A refused write fails saying the
  browser's quota is used up; the model is told the outcome is unknown. The app origin asks once
  for persistent storage; the embedded sandbox origin cannot ask, and no origin can ask for a
  larger quota.
- Firefox on OPFS: the event log reported "database disk image is malformed" (SQLITE_CORRUPT) in
  M1's `/self` test while the test polled the log through Playwright every 50 ms; one page of the
  event table was overwritten. The likely cause: Firefox can run a debugger's evaluation (how
  Playwright reaches a Worker) in the middle of a synchronous file-handle call. The test hook now
  reads in a task of its own, and the host refuses a call into SQLite that starts while another is
  under way. Firefox then passed in all three CI runs. If a database still reports itself
  malformed, the host logs the pool's files
  and SQLite's integrity check of each database, once.
- The vendors' real services: that Anthropic accepts a direct call from a page with the transport's
  header, and that OpenAI accepts one at all.
- A relay on another machine behind TLS.
- Eviction: whether a browser keeps the storage the page asked it to keep.
- Heap and recovery are measured in Chromium for the agent's Worker only, not for the realm's
  (whose script has a size budget, [3.8](#budgets)).
- A `/self` replacement by another build.

### The site and the demo

- The site as Pages serves it under `/fun-with-agents/`: `pages.yml` builds and deploys it on every
  push to `main`, but the deployed pages were not opened from here (`e6qu.github.io` is not
  reachable); the tests serve the built directory locally.
- The demo in Safari, on Pages itself (caching, content types) and against the real vendors.
- The demo's origin, `e6qu.github.io`, is shared by every Pages site of the account, so their
  scripts can read a remembered key, the log and the workspace; the key's tooltip says to use a key
  with a low spending limit.
- That Anthropic reads `anthropic-workspace-id` was taken from the brief.
- CORS for the demo's own key: `api.anthropic.com` answered a preflight from another origin, asking
  for the headers the demo sends, with `Access-Control-Allow-Origin: *` and those headers
  (2026-12-08); whether a real call then succeeds was not run. Whether `api.openai.com` answers
  CORS was not checked: the host is not reachable from where this was built. The chooser says what
  the preflight needs and that a backend (`fwa relay`) is what works in practice.

## Questions for the owner

1. **The repository's test suites in `/self`** (17.2 builds it from `src` only): adding the pure
   suites would take about 470 KB and 46 files, and would let the agent run them on its checkout
   (V11).
2. **Open security findings that need the owner**: W4's rest (a fresh user per side and per
   evaluation) and W7 (a ruleset requiring the protected-path workflow).
3. **`protected-paths.yml` does not start.** Its 13 runs on 2026-12-02 ran (some failing as meant);
   every run since, 141 by 2026-12-11, ended in `startup_failure` with no job. The first failure
   came with PR #3's version of the workflow, which moved the pinned `actions/checkout` and
   `actions/setup-node` to v7.0.1 and v7.2.0; the same pins run in `ci.yml` and `pages.yml`, the
   pins are the actions' own tags, and actionlint 1.7.7 finds nothing in the file. So the cause is
   most likely a setting of the repository or account that applies to `pull_request_target`;
   GitHub names it on any of those runs' page, which cannot be read from here. Until it runs, no
   pull request is checked against the protected paths.

## The actor contract

[The research](../reports/Actor%20model%20for%20agents.md) (notes in `research_notes/Actor model
for agents/`) asked whether agents should be built on an actor model, given that actors and
async/await mix badly. They already are actors that never await: `step` is synchronous, a model or
tool call leaves as an effect, and its answer is a later message in the same durable mailbox as
steering, mail and cancellation. A framework (D7) and a loop rewritten with `await` were declined;
the contract was written down and tested instead.

The contract is DESIGN 8.4; its suite is under [conformance suites](#conformance-suites). Seven
deliberate breaks of the runner (redelivery after the pump, an entry missing from `Resumed`, a
halted actor that redelivers nothing, `accepts` ignored, a K6 halt's effects unrecorded, settling
before delivery, dequeuing after the commit) each fail it.

With each actor on a database of its own, as one Durable Object per agent would keep them, the
contract still holds, and the suite shows what it takes: no transaction posts mail and settles it,
so the post commits in the recipient's database with a record of the mail's id, the sender settles
in its own after, and a process that ends between the two delivers the mail again, which the record
turns away. Each database's process ends at a crash while the others go on. A host that skips the
record, or settles before the post, fails it. The price per mail is a second transaction, a call
between objects and a record the recipient keeps; a sequence number per sender would bound the
records to one per sender, since mail from one sender arrives in order.

## Not started

- A deployment of the Cloudflare host (out of scope until the owner provides an account).
- Programs on the wasmtime host.
- An evaluation on a real model at the configured run count.
- A measurement of prompt caching on a real model (M3).
- A ceiling on mailbox depth: nothing measured shows a need; `fwa.mailbox.depth` would show one.
- One Durable Object per agent, which waits for evidence that a session with many children exceeds
  the agent object's 64 MB heap target ([3.8](#budgets), not measured). Mail across storage is
  priced ([the actor contract](#the-actor-contract)); the shell's reads of other actors' state would
  also become messages, and the workspace, one database per session, would be reached over RPC. The
  workspace is the hard part and is to be priced first.
