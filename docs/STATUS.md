# Implementation status

What works now, where the build departs from [DESIGN.md](DESIGN.md), and what is not verified.
Numbers such as 30.3 are DESIGN's sections; DESIGN says how each part works. Test paths are under
`packages/`, often shortened to the package.

## What runs

On Node 26, from source, with a scripted model. "Deno" and "Chromium" say where it also runs there.
DESIGN says how each part works.

### The agent

| Part | Status, notes and tests |
|---|---|
| The turn loop: model and tool calls under policy, hooks, run bounds, loop checks, compaction, checkpoints, recovery | Works |
| Subagents (20.7): briefs, forked layers, narrowed tools, paths and budget, mail; wait, send, cancel, list, diff, merge | Executable acceptance checks run in the sandbox; model-judged ones go to a judge on the lead-tier role, which sees the files the task changed and must give an exact verdict line |
| Workflows (20) | Works |
| Plans (20.8, D61): a graph of the lead's own and delegated tasks, run as a workflow that grows as the plan is written again; each task's end reported as it comes; a task handed on cancelled while it runs; drawn by stage in Review | Works. A task's role is the lead's choice; nothing routes by difficulty |
| Memory, compaction and handoff (22) | Works |
| The fact graph (22.7, F7, F8), `facts_index` with the TypeScript compiler in QuickJS or Python's parser in Pyodide | The system graph is answered read-only from the logs; a write naming its predicates is refused |
| Extensions (A5, D21): MCP over Streamable HTTP through the proxy, skills, Wasm tool plugins, `tool_search` | A skill or plugin needing more than the loading agent's policy is denied, also when written during the session |
| Project files (30.2, PJ2): `AGENTS.md`, skills that are only a `SKILL.md`, prompt templates as `/name args` | `evals/test/project.test.ts` |
| The hooks of 26.4 (D51, D52): `UserPromptSubmit`, `SubagentStop`, `AfterCompaction`, `SessionEnd`, `Notification`, matchers, program and command hooks, the hooks file | `evals/test/hook-points.test.ts`, `hook-config.test.ts`, `core/test/hook-points.test.ts`. `examples/config.decisions.json` has one hook of each kind |
| Decision models (27) and `fwa decisions` | Against a stand-in service behind the real proxy, both `whenUnavailable` settings, DM1 and DM3, two services each with its own key, role and model: `evals/test/decisions.test.ts`, `core/test/decisions.test.ts` |
| Decision services of every kind (27.2): System One, OpenAI's Decisions API, a Hugging Face zero-shot classifier, and a language model answering in a JSON schema over Messages, Responses or Chat Completions; DM3 by key, so a service may share the agents' host | Each format's request, key header, answer, refusal, cut-short and out-of-range answers through the real proxy, the DM3 refusals, and the harness's stand-in in each format: `evals/test/decision-apis.test.ts`. Every kind in one configuration: `examples/config.decision-models.json` |
| Decision models in the evaluation harness (27.6): the arms `decisions-off`, `decisions-shadow`, `decisions-act` and the comparison `decision-models`; decision requests counted and priced at the relay; the judge's thresholds fitted per arm | A scripted evaluation under the three arms, and the arms skipped without a service: `evals/test/eval-runner.test.ts`; the live relay with the service's key: `test-node/eval-live.test.ts`; the changes, the report and the fit: `eval-codecs.test.ts`, `eval-report.test.ts`, `core/test/decisions.test.ts` |
| Decision hooks of several questions combined by a rule, filters on the kind of stop, the paths a call writes and the opening message, and a budget per user turn (27.4); a hook's questions and the hooks of one point asked in one request; the state as named parts with the request and the tool's description; per-question refusals, cached tokens priced apart, a cache key, `retry-after`, aliases refused (27.2, 27.3) | The blocked-end check of two questions in one request, every question asked in Act and shadow, two hooks of one point in one request each acting on its own answer, the budget spent and renewed, a gate on CI files, the opening message only: `evals/test/decision-probes.test.ts`; the asker (one request, a record each, tokens once, refusals, waits, the alias refusal): `evals/test/decision-asking.test.ts`; `retry-after` through each host's port: the Decisions conformance cases; the rule and the budget: `core/test/decisions.test.ts`; matching: `core/test/hook-points.test.ts`; the refusals: `evals/test/decisions.test.ts` |
| A session's decisions changed by the user (27.7): `/decisions` in `fwa chat`, the web UI's Decisions view, `GET`/`POST /v3/decisions`, `Decisions`/`ChangeDecisions` on the channel | Turned off and on, changed to shadow, a question of the user's own asked of a child spawned after it, refusals, kept when the session is opened again: `evals/test/decision-settings.test.ts`; HTTP and channel: `agents-api.test.ts`; `/decisions` lines: `host-node/test/decisions-command.test.ts`; the view clicked through in a browser: `test-browser/web-client-decisions.test.ts`, axe and labels in `test-a11y/web-client-decisions.test.ts`; on the browser host's pages, with the other views of 32.3: `host-browser/test-browser/views.test.ts` |
| Goals (30.4): `fwa run --goal <file>` | `evals/test/goal.test.ts` |
| How a task ends without a person (Y4, 25.4): `blocked` with a reason, checked by the stopping hooks; the bound on denied tool calls (26.1) | `core/test/blocked.test.ts`, and through a real session `evals/test/blocked.test.ts`; the bound in `core/test/agent.test.ts`; exit 12 in `test-node/cli-run.test.ts`. No live model has been seen to call `blocked`: whether models use it well, too early or not at all is not measured |
| `fwa run --json-schema <file>` (30.5) | A non-conforming answer exits 11 (`test-node/cli-run.test.ts`) |
| The tools of 30.3: images (PJ3), `apply_patch` (PJ4), `typecheck`, `diff`, read before write (PJ5), the end-of-turn notice. Node and Deno | `evals/test/project-tools.test.ts`, `diff-tool.test.ts`, `tools/test/diff-tool.test.ts`, `test-node/cli-images.test.ts`. `typecheck` of one small file: about 4 s and 56 MB, mostly loading the compiler |
| `chat` parity (30.6): steering, `/interrupt`, `/later`, `/stop`, `/model`, `/usage`, a cost line, `--session`, `fwa sessions list` and `fork`. Node and Deno | `test-node/cli-interop.test.ts`, `evals/test/model-change.test.ts` |

### The sandbox and the project

| Part | Status, notes and tests |
|---|---|
| The workspace realm in a confined child process: SQLite filesystem with layers, QuickJS, Pyodide, limits, hard kill | Works |
| The shell: pipes, redirections, here-documents, variables, command substitution, about forty built-ins | Works |
| WASI tools (D5): `awk`, `diff` and `sqlite3`. Node, Deno, Chromium | Pinned in `sandbox/wasm-tools/pins.json`, rebuilt bit for bit by `sandbox/wasm-tools/build/wasi/build.sh`, hashes checked in CI and at realm start ([departures](#wasi-tools)) |
| Python packages: `install` from the pinned Pyodide lock file. Node, Deno, Chromium | End to end with real wheels: numpy; scipy's `scipy.linalg.solve`; libopenblas through `ctypes` ([departures](#python-and-wheels)) |
| Git over HTTPS (7.5): `git_fetch`, `git_push` | Against the system's `git upload-pack` and `receive-pack` under the real proxy, checked with `git fsck`, `log`, `show`; `BranchNotCreatedHere` (L1) in `evals/test/git.test.ts` |
| Named sandboxes (28, D49): `fwa sandbox create`, `start`, `stop`, `status`, `list`, `verify`; `--sandbox <name> --sandboxes <directory>` on every session command. Node and Deno | Socket directory check (C1): `test-node/sandbox-socket.test.ts`. Scenarios, each in its own process (`evals/test/sandbox-shared.test.ts`): two sessions opened at once, a rewind announced, a hard kill with two sessions' programs queued, the sandbox SIGKILLed and restarted, the refusals. Command line: `test-node/cli-sandbox.test.ts`, `test-deno/sandbox-cli.test.ts` |
| `fwa sandbox verify` (30.7). Node and Deno | Each check passes only on the permission model's refusal; with the confinement weakened in a test, the checks it no longer holds fail (`test-node/sandbox-verify.test.ts`, `test-deno/sandbox-cli.test.ts`) |
| Local checkout and rewind (30.1, 30.4, PJ1, PJ6): `fwa import`, `diff`, `export --patch` and `--to`, `turns`, `rewind`, also in a named sandbox and as the `Turns`, `TurnDiff`, `Rewind` channel calls. Node and Deno | `evals/test/checkout.test.ts`, `test-node/cli-project.test.ts`: an import compared with `git ls-files`, `git apply` of an exported patch with a binary file, the refusals, SIGKILL at each step of a rewind and an import |
| Turn snapshots, content-defined chunks, retention (6.2, 6.3, 30.4). Every host | `core/test/turn-snapshots.test.ts`; kills at each retention step in `workspace-host/test/node.test.ts` |
| `project.protectedPaths` (30.1): `ReadOnly`, `Hidden` | Shown by `fwa policy` |

New chunks written for a one-line edit in mid-file:

| File | Chunks cut by content | Fixed 256 KiB chunks |
|---|---|---|
| 1 MiB | 58,993 bytes | 524,272 bytes |
| 4 MiB | 198,974 bytes | 2,097,134 bytes |

### Egress, policy and providers

- **The egress proxy** carries all traffic, model calls included, attaches secrets and redacts them.
- **Claude and OpenAI** through their official SDKs.
- **`fwa policy --config <file>` (30.7, Y2)**, a pure function
  (`runtime/src/config/policy-report.ts`); `chat` and `serve` print its summary. Every denial names
  its rule or missing grant (`test-node/cli-policy.test.ts`).

### Interfaces

| Part | Status, notes and tests |
|---|---|
| The command line `fwa` (`host-node/src/cli/cli.ts`, `fwa help`) | `run`, `chat`, `log`, `record`, `records`, `decisions`, `serve`, `relay`, `sandbox`, `import`, `diff`, `export`, `turns`, `rewind`, `policy`, `logs`, `traces`, `metrics`, `sessions`, `rpc`, `acp`, `mcp serve`, `egress serve` |
| Server mode and the web client (21.4): client protocol v3 over HTTP and a WebSocket at `/v3/channel`. Node and Deno | At most sixteen connections wait for their token; one more is closed with 1013. The views of 32.3 are as DESIGN 32.3 "As built" says |
| Sessions and workspaces (32.6): `fwa serve --sessions [--sandboxes <directory>]`, the home at `/`, each session at `/sessions/<name>/`, pins in `pins.json`, the Sessions side bar. Node only | The home's protocol, routes and refusals, the token read before a session opens: `evals/test/server-home.test.ts`. In Chromium: `evals/test-browser/sessions-home.test.ts`; axe, targets and keyboard: `evals/test-a11y/sessions-home.test.ts`. A real workspace was made, joined by two sessions and reopened after a restart by hand, not in a test: making one starts a sandbox process. The demo's sessions, each with a workspace of its own and no shared workspace (28.9): `host-browser/test-browser/demo-sessions.test.ts`; axe and the keyboard on `?sessions` in `host-browser/test-a11y/demo.test.ts` |
| The user's shells (32.5, D58, D59): a tab group of the bottom panel, beside the agent's runs, running the sandbox's shell, `userShell` required. Node, Deno and Chromium | `evals/test/server-terminal.test.ts` (Node and Deno): a run, the refusal, the program limits, Ctrl+C, the log after a restart, and the agent's write refused after the user changed the file (PJ5). `host-node/test/realm-kill.test.ts`, `codec/test/terminal.test.ts`, `ui-web/test/terminals.test.ts`. In Chromium, `evals/test-browser/web-client-terminals.test.ts`, `host-browser/test-browser/demo-terminals.test.ts` and, on `fwa-browser serve`, Ctrl+C ending the realm and the next command in a new one, `host-browser/test-browser/serve-terminals.test.ts`; axe, the keyboard and the announcements in `test-a11y/web-client-terminals.test.ts` and `host-browser/test-a11y/demo-terminals.test.ts` |
| The design system and the workbench (32.1, 32.2, UI1 to UI3, D57, D59) | Notice, empty state, tool line, chat items, the workbench's parts (strip, side bar, sections, status bar, menu button, popover, hover card, panel bar, run and shell views) and the token scales each have a story. `pnpm run test:a11y` runs axe-core on every story and view in both schemes, at 1280 and 320 pixels with a tooltip, the hover card, the usage popover, the phone's surfaces, dialogs and each tab open; keyboard tests; and scripted checks of target size, the focus ring's contrast, text spacing and text at 200%, in Chromium (CI `a11y`). No screen reader or real phone was used |
| The site (32.4): `pnpm run storybook:build`, `demo:build`, `site:build` write `build/site` | `site/test/site.test.ts` checks every link and anchor, and every relative link in the repository's Markdown; `test-a11y/site.test.ts` runs axe at two widths and crosses the pages by keyboard. `pages.yml` deploys from `main` |
| The demo (32.4) at `/demo`: the browser host as static files (`host-browser/src/node/static-build.ts`), a scripted demo agent, whose turn works through a plan with two subagents, or Claude or OpenAI with the visitor's key | `test/demo-script.test.ts` plays the script twice in a Node session. `test-browser/demo.test.ts` serves it under `/fun-with-agents/demo/` with no header: scripted turns, with the plan drawn in Review, and keyed turns against a stand-in `api.anthropic.com`, a reload, the `anthropic-workspace-id` header, a clear, and a turn at 390 pixels. `test-a11y/demo.test.ts` checks the chooser (its top in reach at 1440 and 390 pixels), the buttons and the dialog ([departures](#browser-host)) |
| `fwa mcp serve --config --role --dir [--project <dir>]` (29.3, I3): one role's tools over MCP on stdio, revision 2026-07-28 and the `initialize` of the three before it. Node | `test-node/cli-mcp.test.ts` (with containment), `test/mcp-stdio-server.test.ts` (Node and Deno), `ext/test/mcp.test.ts`. Works in a named sandbox |
| `fwa egress serve` (29.4, I5): a loopback proxy for `POST /anthropic/v1/messages` and `/openai/v1/responses` under the role's rules, hooks, budgets and key, with a ledger a restart continues. Node | `egress/test/edge.test.ts`, `egress/test/output-limit.test.ts`, `test-node/cli-egress.test.ts` |
| `examples/interop/` for pi, Claude Code, opencode, Qwen Code and Codex CLI ([INTEROP.md](INTEROP.md)) | On 2026-12-03 `try.sh` passed with Claude Code 2.1.335, pi 1.7.0 (both routes), opencode 1.19.6, Qwen Code 0.29.3 and Codex CLI 0.173.0, each importing its project through `--project` and exporting it back. Codex used the OpenAI route with no shim: the proxy inserted `max_output_tokens`. Fake vendors only |
| The interfaces for other programs (29.5): `fwa rpc --dialect fwa` and `--dialect pi`, `fwa acp`, `run --events jsonl`, `fwa export --pi-session`; `Models` and `ChangeModel` in client protocol v3. Node | Driven as child processes (`test-node/cli-rpc.test.ts`, `cli-acp.test.ts`, `cli-interop.test.ts`). The pi shapes are from pi's documentation (`test-node/fixtures/pi-session-format.json`, `pi-rpc-exchange.json`); no pi read them |
| Parts that work alone (29, I1, I6): `@fwa/ports`, `@fwa/git`, the providers and `workspace-host` without `@fwa/runtime`; `examples/foreign-loop` on `@fwa/core` alone | `evals/test/parts-alone.test.ts`; `evals/test/foreign-loop.test.ts` restarts the loop twice mid-turn. `fwa sandbox create` takes realm settings only (`examples/sandbox.json`), `fwa relay` egress and browser settings only (`examples/relay.json`) |

Parts that still cannot be used alone:

| Part | Brings or needs | Why |
|---|---|---|
| `workspace-host` | Pyodide | The realm runs Python and has no build without it |
| `runtime` | `tools`, `egress`, `facts`, `self`, `python` (so Pyodide) | The session renders tool results with the tools' code, runs egress hooks, holds the self-improvement service, and its GitHub Actions evaluator unpacks zips with `@fwa/python/install` |
| `tools` | `egress`, `facts` | The proxy type and URL parsing for `web_fetch` and git; the fact tools. Usable over MCP only through `fwa mcp serve` |
| `ext` (hooks, MCP, extensions) | `runtime` | |
| `@fwa/ports` | The realm protocol's codecs, not only types | Both ends of the channel must decode alike |
| Policy, run, context, improvement and extension sections | One session file | They are checked against each other |

### Self-improvement and evaluation

| Part | Status, notes and tests |
|---|---|
| `/self`, the `self` tools, the self-manifest, bug records for core faults | Works |
| The evaluation suite (17.1 to 17.3, 22.9; `evals/protected/README.md`): thirteen tasks (nine development, four held-out) and one regression case | The scripted reference runs solve 19 of 19 in CI; their tokens and costs are the scripts' numbers |
| Records (18.1): `POST /v3/records`, `fwa record`, `GET /v3/records`, `fwa records` | Works |
| Modes (18.2) `off`, `report`, `propose` | `examples/config.self-improvement.json` is `propose` |
| The proposal flow (18.3) | With a stand-in repository host under the real proxy, a kill at any of fourteen points resumes without a second branch or pull request |
| Self-review (17.4) | Works |
| Protected paths (18.4) | Enforced in the proposal checkout; `.github/workflows/protected-paths.yml` fails a pull request touching a path the agent may not write, and one a person opens unless the owner did |

### Checks and observability

- **Budgets (3.8)**: `pnpm run budgets`, on every push ([figures](#budgets)).
- **Conformance (13, 17.1)**: suites in `@fwa/runtime/conformance` and the BlockStore suite in
  `@fwa/workspace-host`, against every implementation on Node, Deno
  (`evals/test/conformance.test.ts`, `workspace-host/test/node.test.ts`), Chromium and Firefox
  (`host-browser/test-browser/conformance.test.ts`), and WebKit but for the BlockStore suite on OPFS. Which ports have none: [conformance
  suites](#conformance-suites).
- **Observability (31, OB1 to OB6)**: OTLP/JSON lines by our own encoder (`@fwa/codec` `otlp`);
  readers `fwa logs`, `traces`, `metrics`, `POST /v3/signals`, the channel's `Signals`,
  `self_traces`, `self_metrics`. The browser, Cloudflare and wasmtime hosts write to the console.
  Tests: `evals/test/observability.test.ts`, `host-node/test/signal-files.test.ts`,
  `test-node/cli-signals.test.ts`, `codec/test/otlp.test.ts`, `sandbox-shared.test.ts` scenario
  `signals`.

### Other hosts

- **Cloudflare (7.3)**, local workerd only, deployed nowhere. QuickJS, Python with numpy, the shell
  and file tools run; WASI tools and the TypeScript indexer do not. `pnpm run test:cloudflare`.
- **wasmtime (P5, stretch)**: the agent and the realm as two components (ComponentizeJS 0.24,
  SpiderMonkey) under a Python host on wasmtime 51 (`hosts/host-wasmtime`). A scripted session edits
  a file and a second process reads it back; the workspace conformance suite passes in a component.
  No programs ([departures](#wasmtime-host)). `pnpm run test:wasmtime`.
- **Chromium (7.3, 24.4)**: the agent and the realm in Workers on two origins, SQLite on OPFS;
  `install` of numpy, scipy and libopenblas through the relay; model access by `relay` or
  `local-key`. Tests kill the realm's Worker (in Python and in a WASI tool), reload the page and
  fail the agent's Worker mid-tool-call; a second tab is refused, and opens the session once the
  first is closed. The server restarted under another session name is refused the session the
  browser holds, saying how to go on (`test-browser/session-name.test.ts`). A write the browser refuses for want of space, and a redirect under `local-key`,
  fail saying why. `pnpm run test:browser`, after `pnpm --filter
  @fwa/host-browser exec playwright install --only-shell chromium`. The serving commands
  ([USAGE.md](USAGE.md#other-hosts)) answered as expected; no session against a real model was run.
- **Firefox and WebKit**: the same tests, `FWA_BROWSER=firefox` or `webkit`, in the CI job
  `browser-engines` with the builds the pinned Playwright installs. Firefox runs every test. WebKit,
  the engine of Safari, skips with the reason the tests that keep more in the sandbox origin's
  private files than its quota allows: the BlockStore suite on OPFS, scipy, the shared-library
  wheel and T6's replay ([open items](#the-browser-host)). Where an engine differs, the tests say
  how ([departures](#browser-engines)).

### Examples and keys

- `examples/` is written by `scripts/write-examples.ts` from the tests' builder. The model in
  `config.openai.json` is a placeholder.
- No suite needs a key: tests use a scripted model or a fake network. One live spot check was made
  by hand, outside CI.

### Live spot check, 2026-12-01 (Claude Haiku 5.5)

The evaluation suite once against the real API with `examples/config.haiku.json` (`run --provider
live --set all --layer all --arm all --runs 1`, commit 7ccfcb6), every role on `claude-haiku-5-5`,
capped at $3 in all and $0.50 per session, the key organization-scoped (`HeaderAndFixed`).

- **18 of 19 solved**, for 34,096 micro-dollars by the agent and 294 by the graders; 1,659,921
  tokens; 2 min 37 s.
- **The failure**, `cost-one-word`: right answer, 73,240 tokens against a limit of 60,000.
- **One run per task, so these measure nothing**: with facts 1,240 micro-dollars and 98,855 tokens,
  without 2,216 and 49,715; single agent 3,407, delegated 3,945, workflow 4,045.
- The key was in none of the 385 files the run left.
- **Not verified by it:** OpenAI; any other model; more than one run per task; the self-improvement
  flow live; the browser, Deno, Cloudflare and wasmtime hosts live.

## Review

Fixed faults from the independent review of the core and runtime, and from [the security
review](SECURITY-REVIEW.md), have regression tests. What remains:

- The deadline for running a program counts from the request, not the start; a program queued behind
  long ones can be killed by it, and the model is told it timed out or that its outcome is unknown.
- Late model answers are priced at the agent's current model's rates.
- **H1**, closed in part (owner): the Node realm allows no code from text, but values a Python
  program writes onto shared objects can persist. Agents sharing a sandbox share a trust domain,
  tool grants included (D15).
- **M6** (owner, 2026-12-01): the code that applies the policy (agent loop, core control, tool
  registry, extension and MCP admission, session, realm client, relay) is protected as "policy
  enforcement".
- **M7**: egress hooks judge every request an agent's work sends, verdicts logged first; the
  session's own roles are exempt ([departures](#egress-and-the-proxy)).
- **W3**: the verdict gives each held-out metric as within threshold or regressed, with no number
  (17.3). Tokens and money are the harness's counts; a candidate writing crafted counts gets the
  same verdict as an honest one (a test). Verdicts without `heldOut` do not parse.
- Open from the security review's second pass: a Local evaluation's candidate under `SameUser` can
  still read the session's secrets; a branch's workflow can post the protected-path check; a CI
  verdict is matched by its commits only. Named sandboxes, the Deno launcher's environment guard and
  the WebSocket token limit came after it and have had no security pass.
- On Cloudflare the agent's Worker names a Durable Object only for a request with the session's
  ticket, an HMAC of its name keyed with the client token (21.4); no client in the repository makes
  one yet.
- A named sandbox stops itself after `sandboxIdleStopMs` with no session joined (28.4).
- HTTP keep-alive can close a connection a fetch already sent on, on a loaded machine (ECONNRESET);
  the server tests avoid it by building the web client once, and the race is not tested.

## Assumptions (design section 15)

| # | Status | Evidence |
|---|---|---|
| V1 | Decided; tested in local workerd | Durable Object SQLite runs the filesystem; with no commit, the store keeps a journal and a restart undoes what was not committed (owner, 2026-12-01; S4 as written). An object aborted at each of 40 steps keeps its last commit, where a store without the journal keeps uncommitted writes; the runtime killed under four programs at three moments leaves each at a commit (`host-cloudflare/test-workerd/journal.test.ts`). Replication, latency and size limits cannot be seen locally |
| V2 | Size measured; CPU and memory not | QuickJS runs in the built host's workspace facet on its SQLite. Within 10 MB of workspace code with numpy ([budgets](#budgets)). Local workerd enforces no limit; the facet shares its object's thread ([departures](#cloudflare-host)) |
| V3 | Chromium only | SQLite 3.54 on OPFS (pool of access handles) in a Worker in a frame on a second origin, no cross-origin isolation, persists across loads; the app passes in the binary since the CSP blocks the Worker's fetch. The pool deletes its files when an open fails unless told to keep them, and an open fails while another Worker holds them, so the host keeps them and retries for a bounded time; one tab per session. First open 10 to 12 s (mostly Pyodide), reload recovery about 1.5 s. `host-browser/spike/v3-opfs.ts`. Firefox runs the same suites; WebKit refuses the sandbox origin's writes beyond a small quota (QuotaExceededError) |
| V4 | Confirmed | Deno 2.9.6's SQLite passes the workspace tests, in the `deno` CI job |
| V5 | Node | 10,000 files, 50 MiB: grep in about 0.4 s cold, cache at 8 MiB. Process RSS is not bounded by the cache budget (SQLite and V8 allocate per read); to re-check on Cloudflare. `workspace-host/bench/v5.ts` |
| V6 | Size confirmed; Cloudflare heap not measured | Core 46.6 KB of 150 KB; agent Worker 667.6 KB (browser) and 330.4 KB (Cloudflare) of 1 MB ([budgets](#budgets)) |
| V7 | Node | numpy imports from site-packages on the SQLite filesystem in a fresh interpreter |
| V8 | Cooperative only | A deadline through the interpreter's interrupt check and a ceiling on wasm memory growth. Long C calls (`time.sleep`, big numpy operations) are not interrupted; the hard kill covers them (7.1). Memory outside the wasm heap is not capped |
| V9 | **False on Node 24**; true on Node 25+ and Deno 2.9 with stated denials | Node 24 does not deny network, so the owner chose Node 26 (P3 changed). On Deno, imports from default hosts work without network permission, a bare `--deny-import` does nothing, and `localStorage` and the Cache API need no permission: the realm states each denial, names import hosts and checks itself at start (S6). Deno lets it start workers, with no more permissions |
| V10 | Decided; tested in local workerd; limits unverified | Owner (2026-12-01): no Node compatibility, a stand-in `location`; compiled packages as Worker modules fixed at deploy, registered before a program runs. Built (`adoptCompiledPythonAssets`, `runPython`); an agent installs numpy through the egress Worker and uses it. Workspace code with numpy 9.29 of 10 MB. The 128 MB and startup limits untested |
| V11 | Half | Type-checking the core in QuickJS: 6 to 8 s, about 107 MiB of wasm memory for 27 files. The core's tests in QuickJS: 87 of 87 in about 11 s and 62 MiB (`wasm-tools/bench/tests-in-quickjs.ts`). `/self` holds no tests, so the agent cannot run them on its checkout. Tight for Cloudflare |
| V12 | Node | 1,000 files (`evals/bench/v12.ts`): TypeScript indexer 13.4 s alone, 17.6 s as `facts_index`; Python 4.6 s and 8.6 s; inside the example's limits (120 s program, 60 s tool call). About 1.8 KB per fact. No other host |
| V13 | Confirmed | Both SDKs take an injected `fetch` and a placeholder key; the adapters add the idempotency key. Whether Anthropic deduplicates on it is not verified. Both run in a browser Worker ([departures](#browser-host)) |

M0's exit criterion, "every assumption confirmed", is not met: V1, V2 and V10 are in local workerd
only, V3 on one browser of three, V6 and V11 in part, V12 on Node alone.

## Milestones

| # | State |
|---|---|
| M0 | Repo and CI in place; spikes for every assumption as above. CI runs seven jobs on every push and pull request: check, deno, cloudflare, evaluation, browser, a11y, wasmtime |
| M1 | Node and Chromium with a scripted model: edits files, answers from `/self`, survives `SIGKILL` (Node) or a killed realm Worker, a reload and a failed agent Worker (Chromium) mid-tool-call. The relay; both SDKs through it from the Worker. Firefox and WebKit run the same tests in CI, WebKit skipping what its storage quota cannot hold. **Not done:** live models; Safari itself |
| M2 | Node and Chromium: QuickJS, Pyodide, limits, code mode with replay, hooks, snapshots and rewind, the shell, `install` of numpy. WASI tools and wheels with shared libraries on Node, Deno and Chromium. Cloudflare (local): compiled packages bundled at build (7.2), numpy installed and used; platform limits untested |
| M3 | Node: both compaction modes, offload, memory, injected fact queries (F7), the fact graph, the two indexers, the system graph (F8). **Not done:** prompt-cache measurements. The with/without-facts comparison exists as two arms, run with scripted replies only |
| M4 | Node, scripted: subagents, mail, briefs, tiers, write scopes, acceptance and output-shape checks, workflows. A three-stage workflow with a parallel middle completes; invalid graphs, incomplete briefs and overlapping write scopes are refused at parse; a workflow killed at each of twelve points finishes with every node run once. **Not done:** a judge on a real model; MA16's comparison exists as three arms, run with scripted replies only |
| M5 | Node: server, client protocol, web client, CLI; the exit criterion is a test (every conversation and link read through the protocol after a workflow). Terminal and file tree driven in Chromium (`evals/test-browser/web-client.test.ts`); the WebSocket against a real server (`evals/test/server-channel.test.ts`). Deno: the agent and its confined realm through the launcher, `pnpm run test:deno`. Cloudflare (local workerd, outside the tested scope): end-to-end tests pass. **Not done:** a deployment |
| M6 | Node: MCP servers, skills, wasm plugins, runtime extensions. Exit criterion tested: a wasm tool not written here runs sandboxed on its declared paths, and a crash or a module that will not stop is a failed call (`evals/test/extensions.test.ts`). No real MCP server was called |
| M7 | WASI tools: two shipped from one recipe ([departures](#wasi-tools)). Conformance: every port but Egress, Transport and the PackageInstaller, on Node, Deno and Chromium. wasmtime: a spike that holds. Security review done ([open items](#review)). The exit criterion holds for Node, Deno and Chromium; wasmtime for the workspace suite only; Cloudflare only through its own tests and the BlockStore suite. Firefox runs the browser's suites; WebKit all but the BlockStore suite on OPFS |
| M8 | Node (flow tests also on Deno), scripted, with a stand-in repository host: records, modes, proposals, self-review, the protected-path check. Exit criterion tested: a seeded fault is recorded and a pull request reviewed by four reviewers opened; a seeded change to the evaluator ends the proposal. `GitHubActions` tested against a stand-in Actions API; `Local` end to end. `run_tests` runs the pure packages' suites in the sandbox (219 of 220). **Not done:** a live model; a real repository host or Actions run (`evaluate.yml` has never run); the repository's suites in `/self` |

## Departures from the design, and decisions it left open

### The command line

- **One process per session directory**: an SQLite exclusive lock on `session.lock`, as a sandbox
  holds `process.lock` (28.2); a second process is refused ("open in another process"). The system
  releases it however the process ends.
- **Reading without opening**: `log`, `records` and `decisions` open `session.sqlite` read-only and
  run no recovery (K2), so they work while another process has it. A directory without one is
  refused.
- **Ctrl-C** stops the turn (`UserStopped`); a second while it stops exits 130, and the session
  resumes next time. At the `chat` prompt it ends the chat. Two within 500 ms count as one: the Deno
  launcher delivers a terminal's Ctrl-C twice.
- **A session that cannot resume** (a whole-session bound, `Cancelled`, `HookFailed`, `CoreFault`,
  `RecoveryFailed`): `run` and `chat` say so and exit 1. A turn left running is finished before the
  new message.
- These run as real processes in `test-node/cli-session.test.ts`. Not tested: a second Ctrl-C while
  a turn stops (the window is milliseconds), and Ctrl-C read by readline at a terminal.
- **Exit codes**: 3 to 10 and 12 (blocked) per stop reason, 11 for a non-conforming answer, 1 for a
  refusal or a session that would not open. Scripts should test for non-zero.
- **Goals** last one turn, root only; checks run read-only. `goal_set`, `goal_unmet` and `UserGoal`
  came without an event schema version; older logs simply have none.
- **The policy report** is in `@fwa/runtime` (`config/policy-report.ts`), shared by the CLI and the
  web view; it and `cli-policy.ts` are protected paths (policy).
- **`fwa sandbox verify` also takes `--sandboxes`**: on Deno the launcher must grant the scratch
  directory. Its uncontained check on Deno starts the realm with `deno run -A`, which the realm
  refuses. Its files are under the protected `host-node/src/sandbox/**`.

### Deno

- **One package, two runtimes**, chosen by the entry point (`cli.ts`, `cli-deno.ts` pass a
  `RuntimeHost`); only tests (`testing.ts`) ask which runtime.
- **The Deno agent process is not the boundary**: it has `--allow-run` for Deno and `git`. The realm
  is the boundary, as on Node.
- **`serve`** also gets `--allow-net=<host>:<port>` (on Deno this also allows connecting to it) and
  its `--token-env` variable. The launcher forwards SIGINT and SIGTERM.
- **The Deno test job may use loopback** (`--allow-net=127.0.0.1` for `--deny-net`), for the server
  tests; the realm's denials are unchanged.
- **`--allow-sys=uid`** is granted to every Deno process that uses a named sandbox, for the
  ownership check (C1), and to nothing else.
- **An ungranted environment variable reads as unset** in the agent's process
  (`host-node/src/cli/deno-environment.ts`): the SDKs read dozens of their own, which throw on Deno
  when ungranted. They see only the configuration's secrets and the serving token. On Node they see
  the whole environment (`ANTHROPIC_LOG` included). `test-deno/sdk-environment.test.ts`.
- **`rpc`, `acp`, `sessions`, `mcp serve` and `egress serve` run on Node only**: the launcher works
  out no permissions for them (`acp` and `sessions` would need a whole directory of sessions
  granted). On Deno each says so and exits 2.
- **Three tests outside the Deno job fail on Deno**, for reasons in the tests: two wheel tests
  expect a decompression stream to yield pieces; one QuickJS test bounds memory Deno collects later.

### Interfaces for other programs

- **`fwa mcp serve` runs each call as a turn of the role's agent**, with a stand-in model that
  answers with the client's call, so policy, hooks, bounds and the log apply.
  - The cost: two model turns per call against `modelTurnsPerSession` and `modelTurnsPerUserTurn`,
    and `model_call` and `assistant_message` entries that stand for the client's choice.
  - Calls run one at a time. A role holding `spawn` or `spawn_workflow` is refused: a child would
    have no model.
  - `--dir` is not in the design; the directory keeps its role in `mcp-serve-role`.
  - `--project <dir>` imports into the session it makes (its agent has the root role), once, by
    realpath; a later serve with the same project keeps the work.
- **`fwa egress serve` needs more options than the design named**: `--role`, `--dir` (the ledger),
  `--listen`, `--token-env`, `--max-request-bytes`, `--max-concurrent`.
  - A call must name a priced model and an output limit, so its cost has a bound; unreadable usage
    is charged at the bound.
  - `egressServe.missingOutputLimit` per role: `Refuse`, or `Insert` with a number per route.
    "Within what the proxy allows" is read as a rule and key binding for the role on that route, a
    priced model of that vendor, and no more than the smallest output limit among them. Only that
    field is added to the bytes, and the ledger records `OutputLimitInserted`. The examples insert
    16000 for agent roles on their vendor's route and refuse elsewhere.
  - Spend is checked before a call: the call that crosses a budget completes, the next is refused.
  - A request with an `Origin` header is refused; other routes (`count_tokens`, `models`) answer
    404.
  - Egress hooks see the agent `edge`; a failing `AfterEgress` hook stops the proxy for good on that
    ledger.
- **`/model` and `ChangeModel` are refused while a turn runs** (the core answers a mid-turn
  `ModelChanged` with an error). A switch after the first turn costs one summary call, shown as a
  turn. No version changed.
- **`Session.changeModel` offers only models the roles name**, of providers this host has an
  adapter for, the main agent's role may reach under its egress rules, and a secret is bound to that
  role at the vendor's address. One it may not reach, or has no key bound for, is refused with the
  reason. A name two providers have is given as `provider/model`; one named with two settings is
  refused as unclear. The binding is what is checked, not the value: a secret that is bound but
  empty in its store still fails at the first call, with the proxy's `SecretMissing`.
- **A change of provider is summarized by the old model**, which is sent its own reasoning; the new
  model is sent the summary and nothing the old one said. Context assembly also drops another
  vendor's reasoning parts. The client protocol, pi's dialect and the event schema keep their
  versions: `ChangeModel` takes `provider/model` as a name, and pi's `set_model` sends it so.
  The web UI has no model picker; it shows the switch's `provider/model` in the conversation.
- **pi's dialect**: `Model` has no `baseUrl`, `contextWindow` or `reasoning`; `get_state` reports
  `autoCompactionEnabled: true` and no `sessionFile`; `get_session_stats` has no `contextUsage`;
  effort `max` is reported as `xhigh`.
- **The pi export** leaves out images, reasoning, the agent's own tool calls, and the summaries of
  compaction and of a model switch. Its `cwd` is where the command runs.
- **The ACP agent** never sends `session/request_permission`, `fs/*` or `terminal/*`, takes no MCP
  servers or extra directories, gives tool calls no `locations`, offers no templates as commands,
  and refuses `session/set_model`.
- **The `sessions` commands write no signals**: they open no session.
- **`run` with a prompt reads standard input only from a pipe or a file**, so a parent that leaves a
  socket open (Node's `spawn` with `'pipe'`) does not hold it up.
- **Not classified**: `host-node/src/interop/**`, `cli-rpc.ts`, `cli-acp.ts`, `cli-sessions.ts`,
  `cli-stdio.ts` and `cost-line.ts` are on neither list, so protected until the owner classifies
  them. None applies policy, containment or egress; `cli-sessions.ts` copies session directories
  whole and is the one to look at first.

### Server, client protocol and web client

- **The web client is one workbench (D59)**, built to the redesign spec, with these departures:
  - Shells are the session's, so a shell's prompt names main's tree, also from a child's chat.
  - A failed shell line says "exit N", not "N failed": test output is not parsed. Several reads
    are a line each, not "Read 3 files".
  - Runs follow the open agent only: following every agent's log at once would multiply reads.
    A run's head is "#n" and its end, with no times, which the log does not keep.
  - The hover card has no time, and a tree row shows the role only, not time or +N −M: neither
    is in the agent graph the tree is drawn from.
  - The context ring measures against the agent's token limit, the only limit the page has.
  - The composer's delivery button is named "Delivery: After step", which starts with the words
    it shows (WCAG 2.5.3). Images go to main only, as `SendTo` carries text.
  - Stop all stops main's turn; children stop from their row. A turn's diff opens as a diff tab
    "turn N". The session's log is a "Session log" button under the agents tree, also in
    Jump to and the phone's More. Centre tabs reset when another agent opens. Text wraps
    rather than being cut with an ellipsis, but for a tool line's object, which keeps the
    line to one row: its title holds it whole, and opening the line shows it wrapped.
  - The breadcrumb starts at the root agent, with no crumb for the session: the session info
    the page reads has no session name. Changes show the chat's diffs when the layer has none yet, as mid-turn.
  - Main has no base layer, so its Changes are its kept turns' diffs, each the turn's net change. With
    `project.turnSnapshots` off (the demo) there are none, and Changes work out what each file became from
    the calls that succeeded: a write and the edits after it, not the last edit alone. A shell command's
    changes are not in that count. A memory index that does not exist yet is shown as "No notes yet", not
    as a failed read.
  - The browser host's "Forget keys" is a Keys menu (`#host-menu`) in the top bar's host slot.
- **The bottom panel has the agent's runs and the user's shells (32.5, D58).** A user's command
  is no message to the agent: the core's messages (8.2) stay closed and A2 holds. The runs are in a
  log of their own, `terminals`, read by no model and no `self` tool.
- **A terminal's output appears when its command ends**, as the agent's runs do; nothing streams.
  The page asks the server to `Wait` for each running command and then reads the log again, a
  page of 100 events at a time. At most 16 terminals are open at once, a command is at most 16 KiB
  and a name at most 64 characters.
- **Ctrl+C of a command the shell cannot hear ends the realm** after `processKillGraceMs`, as the
  hard limit does (32.5). The port's `kill` takes a mode: `EndRealm` for a terminal's stop, `Ask`
  for the agent's kills, which leave such a program to its hard limit as before. The next program
  starts a new realm. `host-node/test/realm-kill.test.ts` checks both modes, and that the agent is
  then held to its paths and protected files as before.
- **The panel is part of the page's first load** (`ui-web/src/dom/panel.ts`); it reads the shells the
  first time it opens. Logs, Traces and Metrics are still loaded on first use. The session
  imports its terminals' module as any other and makes them on first use (`Session.terminals()`):
  in the agent's one-file Worker script a later `import()` kept nothing out and cost more heap.
- **Hosts.** The Node and Deno servers, the browser host and the demo serve the terminals over the
  same calls and token as every other. Cloudflare answers the `Terminal` call on its socket as any
  call, but serves no web client, and no test runs a terminal there. wasmtime serves no client.
  With `"userShell": "off"` the session answers with the reason, and the panel says it
  when a shell is asked for.
- **A run's output appears when the run ends**; nothing streams. The log records whether a run
  exited 0; any other ending is the first line of the output as the model saw it, shown as recorded.
- **The file tree is read, not followed**: when the Files bar opens and on Refresh, a directory at a time,
  waiting behind a running program. Reads are not policy-checked or logged: the token's holder is
  the session's user. `/self`, `/tools` and `/memory` are listed.
- **Client protocol v3, routes under `/v3/`**; an earlier client gets 404.
- **The WebSocket is written here** (RFC 6455, server side, `host-node/src/websocket`, framing rules
  pure). Tested with the runtime's `WebSocket` and a hand-written client. No extension or
  subprotocol; text messages of at most 1 MiB. No pings and no idle timeout (a channel idle six
  seconds stays open); TCP keep-alive is on.
- **The page uses the WebSocket only.** The HTTP `Api` (`ui-web/src/dom/api.ts`) stays for other
  clients, with no fallback.
- **The server's settings are required command-line options**, not configuration.
- **Type removal for the web client uses `node:module`'s `stripTypeScriptTypes`**, experimental on
  Node 26, which warns once.
- **Turns, Logs, Traces and Metrics are parts of one Activity tab** (32.3), each with the address
  it had, so earlier links still work.
- **The agent's replies are not read out as they come**; the start of a turn and how it ended are,
  and failures. The replies are in the conversation.
- **Some buttons keep their text** rather than an icon, where an icon would not say enough: the
  dialogs' actions, the gates' submit buttons, "Forget stored keys", the Turns view's "Show diff" and
  "Rewind to this turn…", and agent ids shown as links.
- **Touch targets of 44 pixels** apply to buttons, tabs, fields, tree rows and summaries under a
  coarse pointer; link-style buttons inside a sentence keep the size of the text (WCAG 2.5.8's
  inline exception). One alone in a row of an agent's details takes 24 pixels.
- **The agent's replies are Markdown drawn as prose** (32.1): headings, lists, emphasis, code and
  http or https links only, built from text nodes. Tables, images and HTML are shown as the text
  they are. `ui-web/test/markdown.test.ts`; in Chromium, `evals/test-browser/web-client.test.ts`
  and the last test of `evals/test-a11y/web-client.test.ts`.
- **A turn the model provider failed says so in an error notice**, with the provider's words under
  "Details" and a "Send again" that puts the message back in the composer without sending it.
- **The Turns view says whether a turn was kept or undone**, not how it ended: the turn summary
  does not record its outcome, so a failed turn shows as kept until a rewind goes past it.
- **A lost connection is shown in the muted status colour**, not the warning colour, as a passing
  state; its close code is not shown.

### Agents, delegation and workflows

- **More events than 8.1 first listed** (`model_call`, `hook_call`, `host_call`, `layer_changed`), a
  `Failed` stop reason, a `Literal` shape, a `runtime` package.
- **The model switch (9.3) is accepted only between turns.**
- **A spawn past the count or depth bound stops the agent** (R2); one asking for more budget or
  write scope than the parent has is denied, and the parent continues.
- **A delegated agent's stopping hooks do not run**: its acceptance checks decide how it ends, and
  the hook's `acceptance` input is always empty.
- **An executable check names its tool**, runs alone and may only read; a brief whose check needs a
  tool the child lacks is refused at spawn.
- **`acceptanceJudge`**, a new required setting: the lead-tier role that judges and the limit on
  what it is shown. The judge is one model call with no tools, so it reads only the files the task
  changed.
- **A workflow's budget must cover every node's share times its retries plus one.**
- **A retried node is a new agent** (`<node>-r1`) with a fresh layer, so the failed attempt stays
  viewable.
- **A program cannot spawn, steer or merge agents.**
- **`Later` messages** wait until no turn is open.
- **Merge conflicts** are paths both sides changed differently; identical changes merge.
- **Tokens and spend given to a child are set aside** until it reports; turns and wall time are
  narrowed but not set aside.
- **A halted agent's children are cancelled** and its parent told the task failed, with the
  children's budget counted as used.
- **Mail and directory records are delivered exactly once**, by committing the recipient's mailbox
  entry and the sender's outbox mark together, which needs one store per session.

### Tools

- **Tool names use underscores** (`facts_assert`) where DESIGN writes dots: both vendors allow only
  letters, digits, underscores and hyphens.
- **No tool may be named `search` or `describe`** (the code-mode discovery functions, T4).
- **A third-party object schema with no properties** is `unknown` below the top level; at the top it
  stays an empty structure, so such a tool is offered with no arguments.
- **`self_describe` returns the manifest in brief**; the whole is `/self/manifest.json`.
- **An agent-side tool gets the proxy's fetch**, and its requests are recorded with its result.
- **Read before write (30.3)**: a partial read and a read the system made count; a file a command
  made is unread; a rewind (the agent's or `fwa rewind`) and an import clear the records; removing
  and moving are not guarded; a guarded write goes through if the file was deleted since.
- **`apply_patch`** makes the directories a new file needs.
- **`typecheck`** runs on Node, Deno and the browser; on Cloudflare and wasmtime its description and
  every call say why not. Library files are read from `/__fwa_typescript_lib__`. With `files` the
  options are fixed (strict, ES2022, bundler resolution, no ambient types); only `project` reads
  options. `ReadOnly`, in its call's span; a checker ending without an answer is a warning there. It
  must fit under `deadlines.runTool` (the examples: 50 s and 512 MiB).
- **`diff`** is an agent tool run by the session; the event schema is unchanged. `Snapshot` takes an
  id or a label from the agent's log; a snapshot a rewind dropped should be refused with the
  workspace's reason (no test). Hidden and unreadable files are counted, never named; binary files
  are named, never shown. An offloaded answer goes to `/.agent/offload`, outside the working
  directory. The examples allow 200 files and 100 kB.
- **The end-of-turn notice** is `chat`'s only; the Deno launcher grants running its program. A
  command that cannot start or fails is a warning in the `cli` log; its exit is not awaited.
  `host-node/src/cli/turn-end.ts` is protected (containment).

### Context and memory

- **Handoff starts a new epoch, not a new session**: the log and budgets go on, so a per-session
  bound cannot be escaped by handing off.
- **The plan file is per agent** (`<agent id>.md` in `planDirectory`), to avoid merge conflicts
  between parent and children.
- **Required settings**: `memory` (a directory or `NoMemory`), `injectedFacts`, and in handoff mode
  `planDirectory` in place of `keepRecentRounds`.
- **Only `MEMORY.md` survives compaction by itself**; other notes are read on request. A subagent's
  notes reach the parent only by a merge.
- **Injected query results are not in the log**, so a request can be rebuilt from the log except for
  them.
- **The project memory is one database per session directory** (`facts.sqlite`), not per project,
  and a store with a log rather than an actor with a mailbox.

### Stores and versions

- **Layout versions**: session store 2, workspace 4 (content-defined chunks). A layout 3 workspace
  is chunked again in one transaction on open; any other version is refused by name. Event schema 7,
  not frozen before a first release.
- **Outbox upgrades**: a waiting effect goes through its own chain of upgrades, one step per wire
  version (8.5, X16); the outbox records no version, so every step runs. A write or edit stored
  before version 5 reads as `Unguarded` (tested with version 4).
- **A judge's request gained its objective at version 1** without a new version; a judge left
  waiting by an older build does not parse.
- **The evaluation harness reads logs through the upgrades** (17.2); a test grades a version 4 log.

### `/self` and `/tools`

Both are checked on every open (X2), before any agent runs, by listing the base layer and comparing
content hashes with what the running build would write; no file is read.

```mermaid
flowchart TB
  accTitle: The check of /self and /tools when a session opens
  accDescr {
    If the manifest is the running build's and everything matches, nothing is done.
    If it is but anything else differs, or an upper layer holds an entry under either mount, the open fails naming up to five paths.
    If the manifest is another build's, or there is none, the new content is staged in bounded pieces,
    one transaction swaps it into the base layer, and a self_installed event is appended to the log named self.
  }
  open["List /self and /tools in the base layer"] --> manifest{"Whose manifest?"}
  manifest -- "the running build's" --> same{"Everything matches, no upper layer under either mount?"}
  same -- yes --> nothing["Nothing is done"]
  same -- no --> fail["Open fails, naming up to five paths"]
  manifest -- "another build's, or none" --> stage["Stage new content in bounded pieces, where no layer shows it"]
  stage --> swap["One transaction puts it in the base layer"]
  swap --> record["Append self_installed to the log named self"]
```

- **Kills**: before the swap commits, the next open drops what was staged; after the swap and before
  the event, it writes the event. Real `SIGKILL` in `evals/test/self-upgrade.test.ts` and
  `workspace-host/test/mounts.test.ts`. The kill between two staged pieces is tested on the
  filesystem only.
- **"The same build" means the same manifest**, which hashes every document, source file and the
  tool list. An altered `/self/manifest.json` cannot be told from another build's, so it is replaced
  and recorded, not refused.
- **Two hashes per record**: of the manifest as its codec writes it (1.0 MB) and of the indented
  file (6.7 MB), so an open of the last recorded build skips about 140 ms of hashing; the check
  takes about 30 ms. A digest of both mounts lets it compare a listing and hash no file.
- **Apply, then record**: the workspace and the store are two databases. Mounts with no record give
  an event whose replaced build is `Unknown`.
- **The base layer is rewritten even when sealed**, so `rewind` does not restore an earlier build's
  `/self`.
- **The `self` log belongs to no agent**; `fwa log` and the system graphs omit it.
- **Bounded pieces**: about 8.4 MB in requests of at most 1 MiB, each a transaction under layer 0,
  which no view shows. The agent's process still builds the 6.7 MB manifest text in memory.
- **`/self/src` is read from the checkout**, not from a content-addressed archive (16).

### Programs and the realm

- **`processKillGraceMs`**, a new required setting; the deadlines for a program and a file operation
  must exceed the program time limit plus it.
- **On Node, Pyodide asks for `process.binding`**, which the permission model blocks; the realm
  answers with `fs.constants` alone.
- **Python**: no `os.utime` (so `shutil.copy2` fails), `asyncio.run` raises, and Pyodide's loader
  needs an experimental option (comments in `sandbox/python`).

### Python and wheels

- **`pythonWheels.baseUrl`**, a new required setting; an egress rule must allow it.
- **A wheel is held in memory** while downloaded and unpacked (numpy about 11 MiB unpacked, scipy's
  wheel 14,029,750 bytes), bounded by `egress.maxResponseBytes`, which the examples set to
  32,000,000.
- **Shared libraries (7.2)**:
  - In Pyodide 314.0.8 scipy carries its own OpenBLAS (`scipy.libs/libopenblas.so`). A
    shared-library wheel (`install_dir: "dynlib"`) unpacks into
    `/.agent/site-packages/.shared-libraries`, seen as `/usr/lib`, first on `LD_LIBRARY_PATH`, so an
    installed `libopenblas` replaces scipy's copy, as in Pyodide. Only `inspice`, `libgdal` and
    `libsuitesparse` depend on a shared-library wheel.
  - No library loads until opened or named as needed (Pyodide loads all with the package), so a
    library needing another it does not name would fail.
  - Each library's bytes count from its read to the run's end: interpreter memory plus libraries
    must fit `processLimits.memoryBytes`, or the load fails as the memory limit
    (`sandbox/python/src/runtime/libraries.ts`). One library is bounded by
    `filesystem.maxFileBytes`. Not counted: compiled code beyond the bytes (libopenblas's 6.5 MB
    raised Node's RSS by 7.5 MB).
  - `import scipy.linalg` loads 25 libraries, 14.2 MB; the interpreter reaches about 54 MB.
  - Sizes are read at the pinned glue's offsets (28 and 32) in `_dlopen_js`, `_emscripten_dlopen_js`
    and `FS.readFile`; tests compare them with file sizes.

### Egress and the proxy

- **`pathExact`** beside `pathPrefix`: E2 has prefixes only, but a prefix that lets a pull request
  be opened also lets it be merged and approved, so X7 needs exact paths. A rule has exactly one.
- **The proxy gives out its redactor** (text in, bound secret values replaced by markers); records
  and pull request bodies pass it (X6).
- **A missing bound secret is a typed denial** (`SecretUnavailable`), not retried.
- **Egress hooks on requests inside an effect (26.3, M7)**:
  - They judge each request as its caller made it; a redirect re-enters the rules, not the hooks. In
    `relay` mode the relay follows redirects unseen.
  - Exempt: the session's own roles (filing a record, the repository role, the decision service) and
    MCP tool lists fetched at open. Model and judge calls are not exempt; filter a hook by host to
    skip them.
  - A refused request is an `egress_request` not sent, with `HookDenied` and no rule, host and path
    as the caller gave them (unredacted, as `hook_call` already records).
  - Not verified: a kill between two hooks' verdicts at one point; Cloudflare and the browser's
    `relay` mode with an egress hook configured.

### Hooks

- **Session-start hooks cannot deny**; a failure stops the agent.
- **The hooks of 26.4**:
  - `Notification` runs when the main agent stops.
  - The new points run beside the main line, as asides in the agent's state (none in a schema 1
    checkpoint). `fwa run`, `fwa chat` and the tests wait for them.
  - A `UserPromptSubmit` refusal at rest stops the agent as failed; during a turn the message is
    dropped. A broken aside at a point that cannot deny stops a running agent with `HookFailed`.
  - A command hook gets its event in `$FWA_HOOK_EVENT`, since standard input is empty; commands that
    read standard input must change.
  - A command hook's `timeout` (`RoleLimit` or `Seconds`) can only lower the role's.
  - Only the Node host reads a hooks file; the other hosts and every other caller of `parseConfig`
    refuse a `hooksFile` that is a file.
  - Decision hooks cannot rewrite a call (`onYes` is `Deny` or `AddContext`).
  - `runtime/src/config/hooks-config.ts` and `host-node/src/session/node-config.ts` are protected
    (hooks).

### Decision models

A design revision at the owner's request (3.16, D48, 27). Not verified:

- No request to the hosted service or an open server: the wire format and the stand-in are from the
  vendor's documentation of 2026-11-30.
- No request to OpenAI, Anthropic or Hugging Face as a decision service either. The formats are from
  OpenAI's published SDK types (the Decisions API and Responses), Anthropic's structured outputs and
  Hugging Face's inference specification, read on 2026-12-06; the stand-ins are written from them.
  Whether a vendor answers with exactly the configured model name (a dated snapshot for an alias,
  say) is not known: a service that does not is refused as `WrongModel` until it is configured by the
  name it answers with.
- The example price of OpenAI's Decisions API is the one on its model page (0.10 USD a million input
  tokens, 0.01 read from the cache, 0.125 written to it, output free); that the usage it reports
  splits its input tokens so is from its API reference, not from an answer. The example prices of the
  zero-shot and Hugging Face chat services are zero: placeholders that count those decisions as free
  until the vendor's price is put in.
- 27.2: the state as named parts, and several questions and several hooks in one request, follow the
  vendors' guidance; that they answer better or cheaper on this agent's states is not measured here.
  OpenAI's cache needs a prefix of at least 1,024 tokens, and a state changes with each call, so how
  often the cache key saves anything is not known. Thresholds fitted on the earlier text states, or on
  one request a question, do not carry over.
- A language model's probability is its own written estimate, not read off a classifier; no
  calibration of one has been measured.
- A failed decision records no usage, so a refusal a vendor bills is not counted against the budget.
- No threshold fitted on real runs; the example's 0.9 and 0.1 are placeholders, all in shadow mode.
  The harness fits them per arm (27.6), but the decision arms have run scripted only: no live
  evaluation has had a decision service and its key.
- No saving measured. Published figures are modest (14% from answering only when sure, arXiv
  2610.21412); larger ones are the vendor's.
- Not tested: a decision hook or `decideFirst` through the browser's relay, and a real kill between
  a decision and its answer (safe by construction: one transaction, 27.3).
- Choice questions have types and a tested pure part; no decision point uses them.
- 27.4: whether asking facts apart and combining them in code is more accurate than one question
  with the same meaning is not measured here; the reason to expect it is published (most judge
  errors come after a correct reading). The example's budgets of three are not fitted either. The
  further questions of a hook can be seen and are kept in `/decisions` and the Decisions view, and
  are not edited there: a hook with several questions is written in configuration.
- OpenAI's Decisions API is asked a yes/no question as a `predicate`, not a choice between `true` and
  `false`, after developers measured choice probabilities pushed toward the likeliest option and moved
  by option order (OpenAI's developer forum, 2026-10-07). That predicates are calibrated on agent
  state is not measured; thresholds fitted before this change do not carry over.
- 27.7: a change made while a child runs reaches it by the same
  delivery as a child spawned later; only the latter has a test, as the scripted provider cannot
  hold a child at a step while the test makes the change.

### Extensions, MCP and indexing

- **MCP tool lists are fetched when the session is created**, through the proxy as the server's
  listing role and against its budgets. They are not `egress_request` events (E8 expects every
  request to be one); their records are stored with the list and counted again on reopen. A fetch
  that failed part way stores its records and is retried next open.
- **The MCP client is written by hand** (the SDK would hold the connection and the credential):
  tools only, no event stream, sampling or resources. It probes with `server/discover` (2026-07-28)
  and falls back to `initialize`, asking 2025-11-25 first. A result asking for input is a failed
  call. No real 2026-07-28 server was called.
- **A plugin's time limit is the hard kill.**
- **An indexing call ends at the smaller of** the program limits and `deadlines.runTool`; past its
  deadline it records nothing.
- **`indexed_by`**, a predicate not in the seed list, marks a file as read by an indexer version.
- **Loading the TypeScript compiler (about 9 MB) cannot be interrupted**: one to two seconds on a
  laptop. A limit inside it takes effect after; if `processKillGraceMs` is shorter than the rest of
  the load, the result is `Killed`, not `LimitExceeded`.

### Instructions, skills and templates (30.2)

- The walk is its own setting, `instructionFiles`; walked files come after listed ones, outermost
  first; nothing below the working directory. The examples walk for `AGENTS.md` from `/workspace`
  and read `/memory/MEMORY.md` first.
- A skill's `allowed-tools` lasts to the turn's end (`skill_loaded`), not inherited by children.
  Keys outside the Agent Skills format, and entries such as `Bash(git:*)`, are refused. An older
  checkpoint is unscoped.
- The `commands` calls are in client protocol v3 (`/v3/commands`).
- The skill index escapes control characters in manifest problems.
- Not verified: typing a command at the `chat` prompt or in the web composer; the calls are tested
  over HTTP, the channel and the browser host's messages.

### Self-improvement

- **Records go to a collector URL** taking a JSON `POST`, not to issues, which would need a write
  rule on the repository host.
- **The session's own roles hold no tools**; the configuration is refused otherwise.
- **X7 is checked at parse**: in `propose`, a non-read rule on the repository host must be for the
  repository role alone, name one exact path, and be one the flow makes; the credential binds to
  that role alone.
- **A proposal changes `packages/*/*/src` and adds one regression case**; docs, scripts, CI and
  manifests are not in `/self/src`. The commit is built on the running commit's tree.
- **The code cannot change after its commit is planned**, so a blocking finding is withdrawn by a
  reviewer of that aspect, or the proposal is abandoned.
- **Step 5 runs only pure tests, through `run_tests`**: a `Tests` program with the TypeScript
  compiler in the JavaScript engine and its own `node:test` (`test`, `describe`, `skip`, `todo`; no
  hooks or subtests) and `node:assert`. Imports: relative paths and `@fwa/<name>` main entries.
  Measured: core 87/87, codec 11/11, workspace-core 59/60 (one uses `Buffer`), codemode 3/3, self
  55/55, ui-web 4/4; egress and facts need `Request`, `AbortController`, `Buffer`, `node:fs`,
  `node:sqlite`. The agent cites the result, or the step records none.
- **The repository's suites are not in `/self`** (17.2 builds it from `src` only); adding the pure
  suites would take about 470 KB and 46 files. Left to the owner.
- **The retrospective is mechanical**: errors, bound stops, loop warnings and repeated calls, the
  last three recorded as candidates.
- **Automatic records**: repeats are counted, at most `selfImprovement.records.maxAutomatic`
  distinct are stored; core-fault records are outside the limit and made in every mode. One can be
  lost to a kill (written after its event).
- **An interrupted proposal step is not re-run**: the model is told the outcome is unknown.
- **The protected-path check fails rather than waits**; the owner merges over it. It tells the agent
  from the owner by the opening account, so the agent's credential must be another account; in an
  organisation's repository every such pull request fails. The workflow passes `--no-agent-account`
  or `--agent-account <login>`, exactly one.
- **Read-only zones (18.4, 30.1)**: a program's refused write fails with `EROFS`; a push is refused
  with `ProtectedPath`. Directories are checked whole only for `git_fetch`. Event schema 7 carries
  zones in write, move and remove requests. No build runs in the sandbox.
- **Required settings**: `selfImprovement`, a union by `mode`, with `records.maxAutomatic`,
  `destination`, `retrospective.everyTurns`, and in `propose` `repository`, `reviewers`,
  `evaluator`. A `propose` session needs an `evaluation` port.
- **Not verified**: a real repository host (`base_tree`, a repeated reference (422), listing pull
  requests by head); a real model finding, fixing or reviewing anything; the protected-path workflow
  outside a local stand-in; a kill inside the reply that starts the four reviewers.

### Evaluation

- **`evaluation`**, a required key of its own (run count, budget, thresholds, 17.3), so the
  evaluation commands work without self-improvement.
- **Its protected location is `packages/evals/evals/protected`**; the agent's part runs in a
  separate process from the candidate's `packages/evals/evals/src`.
- **The acceptance rule (17.3)**: four metrics; the target on development tasks and every metric on
  held-out; thresholds relative to the unchanged agent, strict, exact; rejection when the sides
  differ in tasks, model, configuration or budget.
- **A regression case is replayed by the revision under evaluation.** The one case was recorded
  after the fix and not shown to fail before it.
- **`GitHubActions` evaluator**: dispatches `evaluate.yml` on the default branch only; finds the run
  by its `run-name` (both commits), so a repeat after a kill starts nothing once listed; a kill
  between dispatch and listing can start a second; only the first hundred runs are read. An
  unreachable host leaves the evidence pending; a refusal or a verdict for other commits fails it.
- **`Local` evaluator**: the `proposal` harness command in a directory per evaluation; a harness
  without a verdict whose heartbeat is over a minute old is restarted at most three times. It
  refuses a candidate changing more than `packages/*/*/src` and one case. The Deno CLI cannot start
  it.
- **`evaluate.yml` changed** (protected): inputs `base` and `target`; runs the base agent first,
  applies the rule with the `verdict` command, uploads `verdict.json` and both logs, titles each run
  with both commits. A test holds workflow and evaluator to the same names.
- **Verdict reasons name no held-out task** (X12).
- **`runtime/src/evaluation` and `host-node/src/evaluation`** are `Refused` protected paths.
- **Each pushed proposal starts one paid evaluation** under `GitHubActions`; only the agent's bounds
  and the key's limit cap how many.
- **Not verified**: GitHub Actions itself (listing delay, `display_title`, the artifact download's
  host; `productionresultssa0.blob.core.windows.net` and the thirty-minute `runListedWithinMs` are
  guesses); `Local` with `OtherUser` or a live provider; another user, tried by hand only as root
  with `nobody`; `evaluate.yml` live (network block, closed checkout, environment secret); a live
  evaluation at the configured run count; resumption quality after compaction. The live path did run
  against a stand-in vendor, with the key in no file left. Tokens, money and log predicates come
  from the candidate's own log; the Cost layer measures tokens, money and time only.

### WASI tools

- **Which tools**: `awk` (the One True Awk, second edition, 20251225, permissive, over gawk and
  mawk, GPL), `diff` (our own, MIT) and `sqlite3` (the SQLite shell 3.54.1, public domain, with
  FTS5 and math functions).
- **`diff` is written here** (`build/wasi/diff.c`, about 900 lines of C, MIT like the rest of the
  repository). No existing one qualified: GNU diffutils is GPL, OpenBSD's `diffreg.c` has the
  four-clause BSD advertising clause, and `git diff` starts processes. It takes `-u`, `-U n`, `-r`,
  `-q` and `-N`, prints the normal format by default, and exits 0, 1 or 2. The `---` and `+++`
  lines carry no timestamps. A file with a NUL in its first 4096 bytes is binary. Not offered:
  context format, ignoring white space or case, side by side, `-x`.
- **`diff` takes GNU diff's steps to find changes**: Myers' algorithm in linear space, after lines
  without an equal in the other file are set aside, then runs of changes slid to the same places.
  The rules are GNU's; the code is new. So its output is GNU's byte for byte in ordinary cases: the
  tests hold it to GNU diffutils 3.10 on 34 runs, and it matched GNU on all 534 changed files in this
  repository's history and on 8,000 random edits, tried by hand. Past 4096 edits between two files
  it stops looking for the shortest script in its own way, so there its output can differ from
  GNU's (still correct, slightly longer).
- **`awk` is pinned from Debian's snapshot archive**, since upstream's host was unreachable here.
- **Rebuilding needs `bison` 3.8.2 exactly** and a host C compiler, besides wasi-sdk, for `awk`;
  `build.sh diff` builds one tool alone and needs neither. CI checks hashes only.
- **What WASI 0.1 cannot do fails with the reason**: `awk`'s `system()`, `cmd | getline` and `print
  | cmd`; `sqlite3`'s `.shell`, `.system` and other process starts (compiled out), extensions and
  interrupt. `.timer` gives wall time only.
- **`sqlite3` has no file locks and no WAL** (one program at a time); a killed run's journal is
  rolled back on next open.
- **Clock and randomness come from the run's seed**.
- **Out of memory is the tool's own error** (`awk: out of memory`, exit 2); the run is a memory
  limit only when the module cannot start under the ceiling (7.1).
- **No cooperative time limit** (7.1): a tool that never ends holds the realm until the hard kill;
  the tool descriptions say so.
- **`run_command`** and the `Wasi` program kind are new, in the example roles that have `shell`.
- **Names resolve to built-ins, then the host's tool table, and nothing else** (7.4); a binary with
  the wrong hash stops the realm.
- **A shell run whose working directory does not exist**: built-ins with absolute paths work; a WASI
  tool exits 126.
- **Not on Cloudflare** (7.1, 7.3). In the browser the server serves each pinned binary at
  `/host/tools/<name>.wasm` and the realm's Worker hashes each, so `run_command` is offered (P7).
- **WASI preview 1 only**, as D5 says for v1.

### Budgets

`scripts/budgets.ts`, on Node 26.13.1, Deno 2.9.6 and Chrome Headless Shell 158, on a shared
four-core machine. No budget is exceeded.

| Budget | Measured | Limit |
|---|---|---|
| Core bundle, browser | 46.6 KB gzipped | 150 KB |
| Agent Worker script, browser host | 667.6 KB gzipped, not minified | 1 MB |
| Agent Worker script, Cloudflare host | 330.4 KB gzipped, minified, both SDKs | 1 MB |
| Filesystem page cache | 8 MiB in every shipped configuration | 8 MiB |
| Recovery, 10,000 events, Node | 0.79 s scaled (1.03 s here) | 1 s |
| Recovery, Deno | 0.42 s scaled | 1 s |
| Recovery, browser (Chromium) | 0.76 s scaled | 1 s |
| Startup heap, Node | 19.63 MiB, 90% of the limit | baseline 20.72 MiB + 5% |
| Startup heap, Deno | 13.26 MiB, 88% | baseline 14.38 MiB + 5% |
| Startup heap, browser agent Worker | 3.62 MiB, 92% | baseline 3.75 MiB + 5% (Chromium 158), 3.67 MiB (153, CI) |
| Workspace code on Cloudflare | 9.29 MB gzipped, numpy included | 10 MB |
| Agent Durable Object steady heap | Not measured: local workerd reports no isolate heap | 64 MB |
| Workspace isolate heap | Not measured, the same | 112 MB |

- **The browser agent's Worker is a classic script**, not a module: a module keeps the bytecode of
  its top level alive after it has run, about 290 KB here. That took the heap from 101% of the
  limit in CI to 92% here. A new baseline is a reviewed change.
- **About 150 KB of the browser figure is "(script line ends)"**, which V8 computes for a `fetch()`
  from the Worker only while DevTools is attached, as the measurement is. It is in the baseline
  too; without DevTools the Worker does not hold it.
- Times are scaled to a reference machine (four cores of a 2.3 GHz Xeon) by timing a fixed piece of
  work (`--record-reference-machine`); this run's factor was 0.77. Repeated runs differ by about a
  tenth.
- **How 3.8 is read where it is silent**:
  - Sizes that travel are decimal and gzip at its highest level; memory is binary.
  - "Agent Worker script" applies to every host whose agent is a Worker, measured as served. The
    realm Worker's script has no budget outside Cloudflare.
  - The core bundle is a stand-in: the core and its codecs bundled alone.
  - Cloudflare is measured as built (`host-cloudflare/src/bundle/measure.ts`); the whole upload is
    printed, not checked ([question](#questions-for-the-owner)).
  - The page cache is checked as the setting in `examples/`; SQLite's own cache (about 2 MiB) is
    outside it.
  - Recovery runs from process start to the session open with every actor folded, on a session of
    10,642 events and 5,000 small files, best of nine. In the browser it is a new Chromium on a
    profile on disk; writing that session takes about 8 minutes, so `pnpm run budgets` takes 12 to
    15 minutes.
  - Startup heap is heap in use with a new session open, after a forced collection, median of three,
    realm not counted. Browser: `Runtime.getHeapUsage`, ArrayBuffers (2.1 MiB) not counted. The
    scripted model loads no SDK; the shipped Worker with both SDKs measured 5.20 MiB once.
- **Baselines** in `scripts/budgets-baseline.json`, one per runtime and per Chromium major (153 is
  CI's, since it cannot be installed here). A new major fails the check until a baseline
  (`--record-heap-baseline`) is reviewed. The check fails above 5%.
- `pnpm run budgets` needs `deno` on PATH and the pinned Playwright's Chromium.
- **Not verified**: the check on a quiet machine (scaled figures vary as much as recent changes
  saved); one of eight browser reopens took 3.2 s, 2.2 s in the mount check, cause not found.

### Git

- **A new required section, `git`**: `maxPackBytes` (at most `egress.maxResponseBytes`),
  `fetchDepth`, `maxDeltaDepth`, `maxUnpackedBytes` (the workspace has no total limit) and
  `identity` (never read from the machine).
- **SHA-1 and inflate are pure code here**: the platform's are asynchronous and its inflate cannot
  find an object's end in a pack. Tested against `git` and `zlib`. SHA-1 is git's naming, not
  security; the tool says a commit id is no proof against a prepared collision. SHA-256 repositories
  are not supported.
- **Fetch speaks protocol v2 only**; push the original protocol, the only one `git-receive-pack`
  has.
- **A push is stricter than fast-forward** (fetches are shallow): it creates an absent branch, or
  updates one a push from that directory created that is still at the commit last pushed (L1);
  anything else is `BranchNotCreatedHere`. It carries the expected id. No force; names starting with
  `+` or `refs/` are refused.
- **One commit per push, of the whole directory**: no index, history or merge; the pack holds whole
  new objects, no deltas.
- **No symbolic links in the workspace**: a link is a file holding its target, pushed back as a link
  while unchanged. A submodule is an empty directory; files under it fail the push.
- **The origin record is under `/.agent/git`**, named by a hash of the path, so a moved directory
  cannot be pushed. It is parsed as input and its remote passes the egress rules; a record without
  the created branches is refused.
- **A retried push finds its commit by a record** written before the pack is sent, since a model's
  second call has a new time.
- **The tools cannot be called from programs**: an unpack holds the realm.
- **The pack is held in memory** (bounded by `git.maxPackBytes`); a delta is rebuilt with its base,
  two objects of at most `filesystem.maxFileBytes`.
- **Egress rules** can allow `git-upload-pack` and not `git-receive-pack` (a test), but not protect
  one branch (the body names it). A fetch-only role can still read refs.
- **Response redaction applies to packs** (E7); a pack holding a secret fails its checksum.
- **Not verified**: a real hosting service (redirects, wrong credentials, size limits, servers other
  than git 2.43); a whole-process kill mid-push or fetch on Deno (Node only); packs over a few
  megabytes and their time against `deadlines.runTool`.

### Browser host

- **`browser`, a new required setting**: `NoBrowser`, or the two origins and `relay` (with its
  origin) or `local-key`. Node and Deno refuse it set, the browser host unset. `secrets.store` has a
  value for each way.
- **`fwa-browser serve`** in `host-browser` builds four bundles with esbuild at start; every option
  is required.
- **The demo has one origin, so its sandbox is an opaque frame** (departs from S3 and section 11):
  Pages sends no chosen header (no COOP, COEP or `frame-ancestors`). `browser.sandboxOrigin` may be
  `"null"`: a frame with `sandbox="allow-scripts"` and a `<meta>` policy `connect-src 'none'`,
  starting the realm from a `blob:` address (the design has `worker-src 'none'`), SQLite in memory.
  The page's `<meta>` policy limits the agent's Worker to the site and the two API hosts.
  `fwa-browser serve` refuses `"null"`.
- **The demo stores the realm's workspace in IndexedDB** after each commit, before its next answer,
  so the store is never behind the log (K1). A session continues only when its `localStorage`
  record, the workspace and the log are all there; otherwise all is deleted, with the reason. Past
  `--stored-workspace-bytes` (64 MiB for the site) or a refusal to store, the session goes on in
  memory until a reload, and a toast says so (`test-browser/demo-storage.test.ts`: a demo built
  with a limit of 4 KB, and a browser whose IndexedDB refuses the write). A hard kill of the realm
  ends the session in that tab.
- **In the demo, Ctrl+C in a shell can end the session in that tab.** A command still running
  after `processKillGraceMs` is stopped by ending the realm (32.5), and the demo's realm holds the
  workspace in memory and is started once per page. The run says "stopped"; every command
  after it, the user's or the agent's, ends with the reason ("no realm is started again"). A reload
  continues from the workspace stored after the last commit, with each shell's history
  (`test-browser/demo-terminals.test.ts`).
- **At 320 pixels the panel is the phone's Terminal surface**: Ctrl+` and every way of opening the
  panel show it, and closing the panel goes back to the surface before; axe and the keyboard in
  `test-a11y/demo-terminals.test.ts`.
- **"Clear data" removes only the demo's entries**, since Pages shares the origin: the
  `fwa-demo` database, `fwa-demo.*` keys, `fwa-agent/` and each listed session's
  `fwa-agent-<name>/`, the two key files, and `fwa-secrets/` if then empty. `fwa.theme` stays. The button is shown only while one of them holds something.
- **The page ends the agent's Worker only after it answers `Close`** (or after 5 s). Each try at
  opening the SQLite pool makes `.opfs-sahpool-sync-check-*` at the origin's root and removes it;
  a Worker ended between the two left it there for good. Clear does this, and so did the tests,
  which clear a session the demo had just continued. A reload or a closed tab can still leave one.
- **The demo's key**: the `Secrets` message says `Memory` or `Device`; the served host always says
  `Device`.
- **The demo's chooser is two choices and Start** (redesign spec 10.3): "Scripted demo" and "Your
  API key". The key's fields show only for the second; where the key goes is in the info button's
  tooltip, and the workspace ID and "About the demo" are closed `<details>`. "Clear data" is one
  button, in the card's footer, then in the session's top bar (`#app > header`, before the theme
  button) beside a "Scripted" badge. Storage warnings are toasts. Words at 1440 by 900, by the
  audit's count: chooser 118 to 33, key entry 240 to 45, the Clear dialog's own 71 to 12.
- **The site's home page leads with "Try the demo"** and shows one screenshot,
  `site/content/screenshot.png`, a stand-in from the redesign's mockup until the build takes one of
  the web client. Each card is one sentence; the nav says "GitHub"; a diagram's text is under
  "Source".
- **The demo's realm is not a secure context**, so Pyodide's files are checked with the core's
  SHA-256, not Web Crypto.
- **The demo's scripted agent** is `scriptedProvider` from `@fwa/evals` with a six-step script
  (`src/web/demo/script.ts`), in its own bundle.
- **One served app is one session**; a second session needs another profile or pair of origins.
- **The relay keeps no account of usage**: a token holder that misstates usage is bounded by rules,
  per-request limits, call size and concurrency, not budgets (24.4). It authenticates by origin and
  token.
- **Secrets are given in a form or the address fragment** (`#secret.<name>=<value>`), removed at
  once; the fragment is for tests and self-made links.
- **With `local-key`, any script on the app origin can read the keys**, and a redirect fails since
  a browser does not show where it leads, so it cannot be checked (24.4). The request fails saying
  so; the place it leads to is not asked.
- **The realm's script has a stricter policy than its frame**, with `'unsafe-eval'` nowhere; served
  without that header, the realm refuses to start. Its `fetch` refuses all but Pyodide's two reads.
- **Pins**: types removed with `amaro` 1.1.11; SQLite `@sqlite.org/sqlite-wasm` 3.54.1-build1,
  checked by hash by the server and each Worker; Playwright 1.63.0, whose Chromium CI installs.
- **The OpenAI adapter sets `dangerouslyAllowBrowser`**; its client holds a placeholder, never a
  key.
- **The agent's Worker is restarted at most three times in a row** (failures within a minute of
  opening); on Node whoever runs the process restarts it.
- **After a reload an interrupted program is replayed; an interrupted request is not**, as on Node.
- **`typecheck`**: the library files are fetched as one file at start and handed to the realm.

### Browser engines

What Firefox and WebKit do differently, found by running the browser tests in each, and what the
host or the tests do about it:

- **Firefox has no `Request.body`.** The egress proxy read every request as having a body, and
  sent a GET with an empty one, which Firefox refuses: installing a wheel failed. A GET or HEAD
  now has none, and an empty body read from another method counts as none.
- **WebKit reports nothing its policy stops in a Worker.** The realm's own check (S6) waited for
  the report of its refused request, and in WebKit no session opened. The realm now also tries to
  turn text into code, which needs no network; where neither refusal is reported, both are taken
  as the policy's. In WebKit the check is that much weaker.
- **Firefox ends the realm's Worker on a refused dynamic import**, where Chromium and WebKit fail
  the import. The containment test counts a realm that ended as refused when the browser asked
  nothing of the network for the attempt. Each attempt runs in the realm of a page of its own.
- **Firefox does not report every refusal** (an EventSource's, for one), and WebKit reports none:
  the policy's reports are checked in Chromium; the refusals themselves in every engine.
- **WebKit keeps an embedded origin's storage apart for each site that embeds it**, so the tests
  read the sandbox origin's files in a frame of an app-origin page, as the realm is.
- **WebKit gives a Worker `navigator.serviceWorker`**; the test checks that registering one fails.
- **WebKit's quota** for the sandbox origin's private files is a few megabytes; what needs more is
  skipped there, saying so ([open item](#the-browser-host)).
- **On a reload, WebKit fails the page's open requests** and the old agent Worker records that: an
  interrupted call is then a failure on record rather than an outcome unknown (K2).
- **In WebKit the demo's realm hears Ctrl+C** before its kill is due, so it is not ended.
- **In WebKit, the hard kill of a WASI tool's loop leaves the workspace's files held.** In CI the
  next realm could not open them within 6 seconds ("The object is in an invalid state"), so that
  test (`wasi-kill.test.ts`) is skipped there; Chromium and Firefox run it. Whether WebKit ends such
  a Worker late or not at all is not known.
- **Playwright's WebKit cannot answer a routed request with a redirect** ("Cannot fulfill with
  redirect status: 302"), so the fetch never ended and the call timed out. The redirect test under
  `local-key` is skipped there; whether Safari fails such a request as the other engines do is not
  known.
- **WebKit ends a persistent context when its last page closes.** The containment tests close one
  page before opening the next, and on `main` after the merge one of them hung there, and every
  one after it. Each WebKit context now keeps a blank page open until it is closed.
- Tests only: Firefox gives a Worker's address relative to the page, revalidates a cached file (a
  304 with no body), and drops files from a `ClipboardEvent` it is given; WebKit routes blob
  addresses through the test's route, and quits its browser with the last page of a context kept
  on disk.

### Images

- **Event schema 5** brought images. Older logs and messages are upgraded
  (`codec/src/wire/domain.ts`, `upgrades.ts`); a message held in a checkpoint gets no images. The
  store stays at layout 2.
- **Size**: a client body and a channel message are at most 1 MiB, below `images.maxBytes`; the web
  client refuses a larger image with the reason.
- `live.ts`, a protected harness file, has an `image` that throws.
- **Command line**: `chat` sends `--image` with its first message only; `run` refuses `--image` with
  `--goal`.
- **The web client attaches images** by picker or paste (PJ3, 21.4); tested in Chromium (PNG by
  picker, JPEG by paste, a text file refused) and under axe.
- **Cloudflare** keeps an image as one row of the object's SQLite (2 MB at most), so it refuses
  `images.maxBytes` above 1,998,976 bytes (`stored-values.ts`). Local workerd does not enforce the
  platform's limit.

### Conformance suites

In `@fwa/runtime/conformance` (shipped by no host), except the BlockStore suite in
`@fwa/workspace-host`.

| Port | Node | Browser |
|---|---|---|
| Store | `openSqliteStore` | `sqlStore` on OPFS |
| The fact graph's `SqlStore` | `openNodeSqlStore` | `factStore` on OPFS |
| BlockStore | Node's SQLite | OPFS |
| Secrets | `environmentSecrets` | `appOriginSecrets` |
| Timers, Telemetry | Node's | the browser's |
| Workspace realm | a confined Node or Deno process | the realm's Worker behind the frame |

- One implementation on every host, run on each: Hooks, Decisions, ModelProvider (both adapters
  replaying recorded streams, 13). On Deno the implementations are the Node host's.
- **No suite of their own**: the Egress port (one implementation, tested on Node; relay and
  `local-key` by the browser tests), Transport (tested where each runs), the PackageInstaller (in
  the Workspace suite), and the Workspace `git` request (needs a remote).
- In the browser a "second connection" is a second handle in the same Worker; restarts across
  Workers are the M1 tests.

### Cloudflare host

- **The project memory is in the agent object's database** under the prefix `pm_` (22.8 says an
  object of its own), since its store is synchronous (`host-cloudflare/src/store/object-sql.ts`).
- **The connection carries transactions and the layout version**: Durable Objects refuse `BEGIN`,
  `SAVEPOINT` and `PRAGMA user_version`, so `SqlConnection` gained `transaction`, `layoutVersion`
  and `setLayoutVersion`.
- **A `HostProfile` given to `assembleSession`**: no WASI tools, so a configuration naming
  `run_command` does not parse (P7); compiled packages are the deployment's; QuickJS comes compiled.
- **Compiled packages are given to the build, not the configuration** (12 named a setting). The
  shipped build has numpy; a compiled wheel is told by its platform tag.
- **No TypeScript indexer and no `typecheck`**: the compiler would not fit beside the interpreter in
  10 MB. The Python indexer runs.
- **The type remover is amaro's WebAssembly**, taken out by the build; two lines are changed and any
  other difference stops the build.
- **The egress Worker is the relay's handler**, by service binding with its own token; the agent
  object sends `redirect: 'manual'` and refuses a redirect.
- **In local workerd the facet runs on its object's thread**: while a program computes the object
  answers nothing and the hard kill (its timer) cannot fire, so a program that never yields stops
  only cooperatively. On the platform the hard kill is the CPU limit (7.1); whether a deployed facet
  shares the thread is not known.
- **A socket's follows end with the instance**; a new instance tells the client, which follows again
  from its last event (A4).

### wasmtime host

- **Name**: `host-wasmtime`, not `host-wasi` (5.1).
- **Two components** in separate stores, so the realm has no network, secrets or other database: it
  is built without HTTP and linked without wasi:http; neither gets a directory, variable or socket.
  The host carries the realm protocol between them. Each opens only its own databases (agent:
  `session.sqlite`, `facts.sqlite`; realm: `workspace.sqlite`).
- **Fetch, timers, secrets**: the egress proxy takes the engine's `fetch` (wasi:http) at load and
  the global is replaced by one that refuses; timers on wasi:clocks; a `secrets` import answers only
  for variables named on the host's command line.
- **The host is Python**, on wasmtime's bindings 51.0.0 (six wheels pinned in
  `host/requirements.txt`); nothing needed Rust.
- **No programs**: the engine (SpiderMonkey, interpreted) has no WebAssembly API, so no QuickJS,
  Python, WASI tools, TypeScript indexer or program hooks (a configuration with one does not open).
  Each program says `this host has no JavaScript executor`. The shell's built-ins, git, file tools
  and mounts work. Pyodide's loader is replaced by a module saying there is no interpreter.
- **No text search in the fact graph**: no `Intl`, `String.prototype.normalize` or Unicode property
  escapes, so asserting a fact about a concept or literal, or searching text, fails. Needs an ICU
  engine or our own letter classes.
- **Interpreted, so slow**: NightMonkey was killed for lack of memory after two minutes; weval's
  binary is on GitHub releases, unreachable here.
- **The toolchain** (hundreds of megabytes) installs alone in `hosts/host-wasmtime/toolchain` from
  an npm lock file.
- Measured on a shared four-core machine:

  | Measure | Value |
  |---|---|
  | Agent component | 35.9 MB (2.9 MB of JavaScript) |
  | Realm component | 17.3 MB (0.6 MB of JavaScript) |
  | Compiling each with Cranelift | 5 s, up to 24 s under load; cached beside it |
  | Loading, then instantiating | Under 0.05 s, then under 0.03 s |
  | Opening a new session | 43 s (84 s under load), mostly writing and hashing `/self` |
  | Reopening a session | 8 to 10 s |
  | A turn of three scripted calls and three file tools | 0.1 to 0.3 s |

- **Not verified**: an answered wasi:http request (direct connections are refused here); a kill
  mid-tool-call; a model through the SDKs in the component; memory use; the Store, egress and other
  port suites.

### Named sandboxes

Decided where the owner did not answer; each is easy to change.

- **One working tree**, the realm's main layer, written directly by every session's main agent; last
  writer wins. A rewind is never refused; a layer another session's subagent forked from stays for
  that fork.
- **`--sandboxes <directory>`** is a command-line option, not configuration.
- **Realm settings** (working directory, largest file, layer depth, page cache, kill grace) are the
  creating configuration's; a session with other values is refused, each difference named. Other
  limits travel with requests.
- **The sandbox's process** on Node runs without the permission model (a Unix socket needs
  `--allow-net`, which is every network); it holds no secret, runs no program and starts its realm
  confined. On Deno its socket is its only network.
- **Who connects**: file modes only (directory 0700, socket 0600); Node cannot read peer
  credentials.
- **Notices** are a `SandboxNotice` message recorded as `sandbox_notice`, a note in the next
  request, opening no turn. "Joined" is said once. At least once delivery.
- **Protocols**: `SessionInfo` has `sandbox`, shown beside the build. `RealmLink` has `leave`
  (elsewhere the kill). `RealmClient` retries a failed start at the next request, for every realm.
  The realm protocol has `SharedTree` and `SharedTreeDone`, sent only by the sandbox's process.
- **Tests on Deno**: a socket is granted by exact path only, so each scenario runs in its own
  process (`sandboxDriverProcess`).
- **Loading**: `@fwa/host-node/sandbox`, loaded only when used.
- **Protected**: `host-node/src/sandbox/**` (containment), and the realm client's hosts that
  implement `leave` (`host-node/src/realm`, `host-node/src/hosts`, `deno-launch.ts`, the Cloudflare
  facet realm, the wasmtime agent).

### Local checkout and rewind

- A rewind or import is refused while the root is in a turn, waits on a hook, or has subagents or
  workflows running or being cancelled, which it names; nothing is cancelled for it.
- A turn whose snapshot was merged past `filesystem.maxLayerDepth` is listed with unknown changes
  and refused.
- Executable bits are not imported; a patch gives every file 100644.
- An import into a shared tree tells only the importing session; a rewind tells all.
- Required: `project.turnSnapshots`, `project.import.maxFiles`, `maxFileBytes`, `maxTotalBytes`.
  Node examples snapshot at most every five minutes; browser examples and test fixtures have it off.
- The protected regression case `stopped-by-turn-bound-takes-next-message` sets
  `project.turnSnapshots` to `Off` itself (2026-12-02, owner's go-ahead), since it expects a model
  call right after the opening message.
- `Turns`, `TurnDiff`, `Rewind` are channel calls of v3, with no HTTP routes.
- Protected (containment): `host-node/src/project/**`, `host-node/src/cli/cli-project.ts`,
  `runtime/src/project/**`, `deno-launch.ts`, `hosts/deno-host.ts`.

### Turn snapshots and retention

- `project.turnSnapshots` is `{"kind": "Off"}`, `{"kind": "EachTurn"}` or `{"kind": "Interval",
  "minIntervalMs": n}`; `"On"` and `"Off"` strings do not parse. `project.retention` and
  `filesystem.chunking` are required.
- `filesystem.chunking` parses as three whole numbers; powers of two, min < average < max, 64 B to
  16 MiB, is checked when the workspace opens.
- Turns are numbered as the agent counts user turns. A log from when only snapshotted turns were
  numbered, with a bound stop before a snapshot, now numbers later turns one higher.
- A snapshot's size is the distinct chunks its layer refers to that no lower layer does, without
  rows or overhead. A chain's first snapshot is never compacted.
- `Turns` entries have `snapshot` and `through` (v3). The sandbox protocol is 3; an older sandbox is
  refused, to be made again.
- Since event schema 6 a checkpoint carries `turnSnapshotAt`.

### Observability

The decisions are in section 31; these are how it meets the code.

- **Observers, not callbacks**: the hosts' options take an observer, and what they report is a log
  of its component. A core fault is logged once; `notify` publishes it.
- **Command output is not signals.**
- **`Telemetry`** is `emit` and `read`, with a suite.
- **Protocols**: v3 messages carry `trace`; `POST /v3/signals` and `Signals` read them. Realm
  requests and `CommandRequest` carry `trace`. Relay protocol 3 allows `traceparent` across origins.
- **The realm writes no signals**; it passes trace context on, and a named sandbox writes the
  program run as a `Server` span. A sandbox process and the Cloudflare agent object hold no secret,
  so do no redaction of their own; the egress Worker and the wasmtime guest redact.
- **In a browser** there is no `Signals` call: signals are on the console and in memory, read by
  `self_traces` and `self_metrics`.
- **On Deno** the launcher grants the signal directory read and write to a session and a sandbox,
  and read to the readers.
- **`mcp serve`** logs as `server` (`fwa.server.protocol` `mcp`), egress serve as `egress`.
- Import and rewind are spans, errors with the reason when refused.
- The protected harness (`grade-session.ts`, `run.ts`) passes no `diagnostics`.
- **Rotation**: `observability.maxFileBytes` and `maxFiles` are required (examples: 16 MiB, eight
  files); a rotated file may pass the limit by one line. A named sandbox without them is refused.

### Code layout

- **Each package's `src/` has a directory per concern**
  ([CONTRIBUTING.md](../CONTRIBUTING.md#layout)). The protected paths cover
  `host-node/src/realm/**`, `host-node/src/hosts/**` and `packages/hosts/host-browser/**`.
- **The purity checker** allows type assertions in one file, the generic codec combinators.

## Not verified

### The interfaces of 29.5

- No real pi or ACP client (Zed or another) was run: the pi shapes come from pi's `docs/rpc.md` and
  `docs/session.md`, the ACP messages from its schema.
- No live model: the switch summary's text, real tokens and prices were not seen.
- Steering at a terminal is tested through `script` with waiting replies, not a person; Ctrl-C
  during a turn is not tested.
- Memory of many ACP sessions in one process, or long `fwa rpc` sessions.
- No security pass of their own.

### Observability

- An OpenTelemetry Collector reading the files; a test checks the fields it reads.
- Workers Logs and `wrangler tail`; a browser console only through the test harness.
- The volume of a long session's files; a Collector following a file across rotation.
- The cost of a synchronous append per signal on a slow disk.

### `fwa mcp serve` and `fwa egress serve`

- A real vendor behind `fwa egress serve`; every run used fake vendors.
- Claude Code's interactive mode, its MCP revision, its handling of a 404; pi's codemode exposure;
  any MCP client library; Codex's interactive mode with an inserted limit; how a real vendor answers
  an inserted limit. See [INTEROP.md](INTEROP.md) per client.
- The proxy under load beyond `--max-concurrent`.
- No security pass of their own.

### Named sandboxes

- The ownership check against another user's directory is tested only as root. A directory swapped
  between the check and the connection, in a shared directory that is not sticky, is not caught
  (C1.1).
- `fwa sandbox verify` on macOS; a realm that could reach the network failing the network checks;
  the refusal is matched by the runtime's own words.
- macOS and Windows: the socket path limit is Linux's 107 bytes; macOS allows 103.
- More than two sessions at once, and fairness under load.
- A served session in a named sandbox opened in a browser.
- Two builds in one sandbox, each replacing `/self` and `/tools`.
- A notice delivered twice after a crash before its acknowledgement.
- The sandbox process's heap: no budget covers it.

### The Cloudflare host

Out of this pull request's tested scope (owner, 2026-12-01): built, tested in local workerd, CI
kept; finishing it (a deployment, the limits, the upload size) is later work.

- The platform: the 128 MB isolate limit, the CPU limit as hard kill, startup and Worker size
  limits, facets and the Worker loader, the heap budgets.
- Hibernation: no idle object was evicted; one with an open realm channel probably cannot hibernate.
- An alarm waking an evicted object.
- The facet's hard kill (`facets.abort`) ([why](#cloudflare-host)); killing the whole runtime is
  tested.
- A successful model call through a vendor's SDK; the stand-in refuses every key.
- The user's terminals (32.5): the object answers the `Terminal` call as any other, but no test
  sends one, and it serves no page with the tabs.

### The browser host

- Safari itself: only WebKit as Playwright builds it was run, and Firefox as it builds it.
- WebKit refuses the sandbox origin's OPFS writes beyond a small quota (QuotaExceededError), so a
  workspace of more than a few megabytes cannot be kept there. A refused write now fails saying the
  browser's quota is used up, not SQLite's "disk I/O error"; the model is told the outcome is
  unknown, and the agent's log has the reason. The app origin asks the browser once, when a session
  opens, to keep its storage (`navigator.storage.persist()`); the sandbox origin, embedded, asks
  nothing, and no origin can ask for a larger quota.
- Firefox, on OPFS: the agent's event log reported "database disk image is malformed"
  (SQLITE_CORRUPT) on a write, and the session stalled. It hit 3 CI runs of the previous pull
  request (of about twenty), then every Firefox run of three commits on this one; never Chromium or
  WebKit. Each time it was in M1's `/self` test, while the test polled the log through Playwright
  every 50 ms. SQLite's integrity check, logged on the third commit, found one page of the event
  table overwritten with other bytes (cell offsets far past the end of the page) while the pool's
  other database was whole. The likely cause: Firefox can run a debugger's evaluation (how
  Playwright reaches a Worker) in the middle of a synchronous file-handle call, so the test's read
  ran on the agent's connection in the middle of its write. The test hook now reads in a task of
  its own, and the host refuses a call into SQLite that starts while another is under way, with an
  error saying so. Since then Firefox passed in all three CI runs, and the refusal was never logged.
  Three runs make the cause likely, not certain. If a database still reports itself malformed, the
  host logs the pool's files and SQLite's integrity check of each database, once.
- The vendors' real services: that Anthropic accepts a direct call from a page with the transport's
  header, and that OpenAI accepts one at all.
- A relay on another machine behind TLS.
- Eviction: whether a browser keeps the storage the page asked it to keep, and what it clears when it does not.
- The realm's script, 6.5 MB as served, has no budget; heap and recovery are measured in Chromium
  for the agent's Worker only.
- A `/self` replacement by another build.

### The site and the demo

- `pages.yml` has never run; Pages must use "GitHub Actions" as its source. The site was served from
  a local directory, not under `/<repository>/`.
- The raised action versions (checkout 7.0.1, pnpm/action-setup 6.1.1, setup-node 7.2.0,
  upload-artifact 7.0.2, setup-python 7.1.0; new upload-pages-artifact 5.0.0 and deploy-pages
  5.0.1), pinned by commit, have not run. upload-pages-artifact drops hidden files; the only one is
  `.fwa-site`.
- The demo in Safari itself; it runs in Firefox and in WebKit as Playwright builds them.
- The demo on Pages itself (caching, content types); it was served here under
  `/fun-with-agents/demo/` with no header.
- The demo against the real vendors. Its OpenAI mode is tested against a stand-in for the Responses
  API, as its Claude mode is against one for the Messages API.
- The demo's origin, `e6qu.github.io`, is shared by every Pages site of the account, so their
  scripts can read a remembered key, the log and the workspace; the key's tooltip says only to use a
  key with a low spending limit.
- That Anthropic reads `anthropic-workspace-id` was taken from the brief.

### The views of 32.3

- A message from an agent's details reaching a running delegated agent, and a cancel or rewind
  confirmed in its dialog: the scripted sessions have stopped by then. Refusal, escape and focus are
  tested; the rewind route by `fwa rewind` and HTTP tests.

## Questions for the owner

1. **The Cloudflare host does not fit one Worker of 10 MB** (deferred with the rest of [that
   host](#the-cloudflare-host)). The agent's Worker carries the workspace Worker as its facet, so
   the upload is the agent's script, `/self`'s sources and the workspace code: 10.29 MB gzipped.
   Each part is within 3.8; the platform's 10 MB is not. Parts cannot be split across Workers as
   built. Leaving the sources out of `/self` (661 KB) would fit, narrowly. Nothing was deployed.

## Not started

- A deployment of the Cloudflare host (out of scope).
- Programs on the wasmtime host.
- An evaluation on a real model at the configured run count.
