# fun-with-agents: requirements and design

Repository: `github.com/e6qu/fun-with-agents`. Licence: MIT, copyright Adrian Mârza.

This document is the source of truth for what the agent is and how it is built. It rests
on the thirteen assumptions of section 15. [STATUS.md](STATUS.md) records which are
confirmed, what is built and how it was checked; [ARCHITECTURE.md](ARCHITECTURE.md)
explains how the code carries out the design, [HARNESS.md](HARNESS.md) how its parts are
assembled, and [USAGE.md](USAGE.md) how to run it.

## 1. Purpose

A general-purpose agent, strongest at coding, that ships with its own WebAssembly
sandbox running JavaScript and Python. One TypeScript codebase runs in the browser, on
Node and Deno, and on Cloudflare Workers. A pure wasm runtime (wasmtime) is a stretch
target.

### Non-goals

- Emulating Linux. No native binaries, no `npm install` of native addons, no Docker.
- A container tier.
- A UI framework. The web UI is one client of the client protocol (21.4), not part of the
  core.
- A model gateway. Two vendors are supported through their own SDKs.
- Bun in v1: a host qualifies only by passing section 11's containment tests, which do
  not cover Bun.

## 2. Engineering principles

These bind every requirement and every line of code.

1. **Fail loudly.** An unmet precondition, an unsupported feature, an exceeded limit
   or a violated invariant raises a typed error that is written to the event log and
   shown to the user. Nothing is skipped, degraded or swallowed.
2. **No fallbacks.** Each capability has exactly one implementation path per host.
   When it fails, the operation fails. Repeating the identical request a bounded number
   of times, with the same idempotency key, is allowed and logged; switching to a
   different mechanism, model, provider, store or executor is not.
3. **Explicit over implicit.** Behaviour comes from declared configuration, not from
   detection or thresholds. A missing required setting is a startup error. There are no
   hidden defaults for model, provider, policy, budgets, tool calling style or
   compaction.
4. **Functional core, imperative shell.** All decisions are made by pure, synchronous
   functions over immutable data: no I/O, no clock, no randomness, no host API, no
   shared mutable state. Everything that touches the outside world is in the
   imperative shell, which performs what the core asks and decides nothing. Time, ids
   and random values enter the core as data. Effects leave the core as data.
5. **Make illegal states unrepresentable.** Types admit only valid states, so an
   invalid one cannot be constructed and needs no check. A state is a variant carrying
   exactly the data that state has, never a status flag beside optional fields.
6. **Parse, don't validate.** Data from outside the program is turned into a strong
   domain object at the point of entry, once. Parsing either yields the domain value or
   fails with a typed error. Nothing downstream accepts unparsed data or re-checks.
7. **JSON stays at the edge.** JSON is a wire format, not a type. No generic JSON type
   exists anywhere in the program, and no domain type is derived from a wire schema.
8. **Crash-only.** A process can disappear between any two instructions.
   Commit durable decisions before acknowledging them. Startup always runs
   recovery. Retire the smallest unit that contains an unexpected fault.
   Draining connections and releasing resources can reduce disruption, but
   correctness must survive skipping both.
9. **Unattended.** No operation waits for a human and nothing asks for approval. What
   the agent may do is fixed before it starts, by containment (the sandbox) and by
   declared policy (tools, paths, egress). Anything outside them is denied, never
   queried. The agent cannot change either.

Section 19 says how principles 5 to 7 are applied, section 23 principle 8, and
sections 24 and 25 principle 9.

Terminology: "imperative shell" always means this architectural layer. "Shell" alone
means the command-shell tool.

## 3. Requirements

### 3.1 Platform

| ID | Requirement |
|---|---|
| P1 | The agent is TypeScript in strict mode. The core uses no host API at all; the imperative shell uses web-standard APIs plus each host's own. |
| P2 | Runs in current Chrome, Firefox and Safari without cross-origin isolation. |
| P3 | Runs on Node 26+ and on Deno. Node releases before 25 cannot deny network access to a process, so they cannot provide the containment section 11 requires. |
| P4 | Runs on Cloudflare Workers with Durable Objects, inside the budgets in 3.8. |
| P5 | Stretch, outside the gated plan: runs as a WASI component in wasmtime with a host-provided workspace. Its feasibility is not one of the assumptions in section 15. |
| P6 | All host specifics live behind ports implemented by the imperative shell. The core imports no host API. |
| P7 | Each host build has a manifest declaring its executors, tools and Python packages. Asking for anything not in the manifest is an error. |

### 3.2 Agent

| ID | Requirement |
|---|---|
| A1 | Async-first: every operation is non-blocking and observable as a stream of events. |
| A2 | Chat: users can send messages at any time, including mid-turn, with a priority. |
| A3 | Durable: a session survives process death, redeploy and tab reload, and resumes. |
| A4 | Clients can detach and reattach to a running session. |
| A5 | Extensible through MCP, skills, hooks and sandboxed wasm tool plugins. |
| A6 | Model access through a provider port, with adapters for Messages, Responses and Chat Completions. |
| A7 | Adapters use the official Anthropic and OpenAI SDKs. A configured endpoint can be a compatible service or proxy. |
| A8 | No automatic model or provider switching. A refusal or provider error is reported as it is. |

### 3.3 Tooling

| ID | Requirement |
|---|---|
| T1 | Two calling styles: direct tool calls, and code mode, where the model writes code that calls tools. |
| T2 | The calling style of every tool source is declared in configuration. |
| T3 | A tool call made from code passes through the same policy, hook, logging and budget path as a direct call. |
| T4 | Tool APIs are discovered progressively; schemas are not all loaded up front. |
| T5 | Generated tool stubs declare a return shape. A tool with no declared output schema is typed `unknown`, explicitly. |
| T6 | A code-mode run that is interrupted resumes without repeating applied effects. |
| T7 | Code mode is provider-neutral and runs in the agent's own sandbox, not in a vendor's hosted container. |
| T8 | Typed file tools are always present. The shell is enabled only by configuration. |

### 3.4 Multi-agent

| ID | Requirement |
|---|---|
| MA1 | An agent can spawn subagents that run concurrently in the background. |
| MA2 | Agents communicate by mail between mailboxes. |
| MA3 | Cancellation, policy grants and budgets propagate down the agent tree and only narrow. |
| MA4 | Each subagent works in its own copy-on-write layer of the workspace. |
| MA5 | Subagents return a distilled result to the parent's context, never their transcript. The transcript itself stays viewable (G1). |
| MA6 | An agent can spawn a workflow: a directed acyclic graph whose nodes are subagents with declared roles and whose edges carry data from one node's output to another's input. |
| MA7 | A workflow that is not a valid graph cannot be constructed: cycles, dangling edges, unfed inputs, duplicate ids and over-allocated budgets are parse errors returned to the spawning agent. |
| MA8 | Inside a workflow, nodes exchange data only along declared edges. |
| MA9 | Each node declares the shape of its output. An output that does not parse to that shape fails the node. |
| MA10 | A node failure fails the workflow. What happens to nodes still running is declared in the workflow, with no default. |
| MA11 | Every delegated task, whether a single subagent or a workflow node, is given by a typed brief: objective, curated context, boundaries, output shape, acceptance checks, and step and budget caps. A brief missing any of them does not parse. |
| MA12 | Every delegated task has acceptance checks. A check is either executable in the sandbox or model-judged, and says which. |
| MA13 | A result carries its provenance. Output from a role in the economy tier is `Unverified` until an executable acceptance check passes or the lead verifies it, and the type keeps the two apart. |
| MA14 | A delegated task declares its write scope. A workflow in which two nodes that can run at the same time have overlapping write scopes does not parse. |
| MA15 | A failed task is never re-run automatically on a different model. The lead is told and decides. |
| MA16 | Which model serves which role is configuration, and each pairing is backed by evaluation results against a single-agent baseline. |

### 3.5 Context

| ID | Requirement |
|---|---|
| C1 | History is append-only. Nothing already sent to the model is rewritten in place. |
| C2 | Compaction is non-destructive: the full log stays stored and searchable. |
| C3 | Compaction is decided by the core, the same way on both providers. The mode (summarise-with-recall or handoff) and the threshold are configured explicitly. |
| C4 | Tool output above a configured size is written to a file; context gets a preview and the path. |
| C5 | The request prefix is cache-stable: fixed tool order, no volatile content. |
| C6 | Project instructions, a memory directory and the todo list survive compaction. |

### 3.6 Sandbox and filesystem

| ID | Requirement |
|---|---|
| S1 | **Workspace files and installed packages are never held in memory.** They live in durable storage; memory holds only a bounded cache. The one exception is stated in S2. |
| S2 | Pyodide keeps its own standard-library archive in memory as part of the interpreter image. This is interpreter code, not workspace data. |
| S3 | There is no in-memory filesystem mode. If durable storage is unavailable, creating a workspace fails. |
| S4 | Killing a process or the whole sandbox loses no committed file data. |
| S5 | Snapshots, rewind and subagent layers cost O(changes), not O(workspace). |
| S6 | The workspace realm has no network, no secrets and no storage except its own database (see 11). If the host cannot establish that, the workspace refuses to start. |
| S7 | Every process has a time limit, a memory ceiling and an output cap. Exceeding one ends the process with a reported error. |
| S8 | All wasm binaries are open source and pinned by version and hash. QuickJS and WASI tools are built from source in this repo. Pyodide is taken from its official release. |
| S9 | JavaScript (QuickJS) and Python (Pyodide) executors ship in v1 on every host. |
| S10 | Python packages are installed by a host-side tool, never by code inside the sandbox. |

### 3.7 Safety and operations

| ID | Requirement |
|---|---|
| O1 | Authorisation is static policy: allow rules per role for tools, paths and egress, plus pre and post tool hooks. Whatever no rule allows is denied with a typed error naming what was missing. No call ever waits for a human. |
| O2 | Tool results and fetched content are untrusted data, never instructions. |
| O3 | All outbound network traffic, including model calls, goes through the egress proxy (3.13, section 24). |
| O4 | Every tool call has an idempotency key. An interrupted call resumes as "outcome unknown". |
| O5 | Traces follow OpenTelemetry GenAI conventions, with token and cost accounting. |
| O6 | Deterministic tests through recorded model responses; an eval suite gates releases. |
| O7 | Supply chain: runtime dependencies come from a reviewed allowlist, pinned to exact versions with a lockfile, install scripts disabled, and provenance checked where published. |

### 3.8 Budgets

These are targets set by this design, not measurements. The build enforces each one
once the component it measures exists; the measurements are in
[STATUS](STATUS.md#budgets).

| Budget | Target |
|---|---|
| Core bundle, browser | 150 KB gzipped or less |
| Agent Worker script | 1 MB compressed or less |
| Realm Worker script, browser host (without Pyodide and its packages, which are fetched apart) | 2.5 MB compressed or less |
| Workspace code on Cloudflare (shell, filesystem, QuickJS, Pyodide, declared packages) | 10 MB compressed or less |
| Agent Durable Object steady heap | 64 MB or less of the 128 MB isolate limit |
| Workspace isolate heap, including the running process | 112 MB or less |
| Named sandbox process heap (section 28), four sessions joined, its realm not counted | 32 MB or less |
| Filesystem page cache | 8 MB |
| Startup heap before first request | Measured per commit; regression fails the build |
| Recovery, from start to ready | 1 second or less for a session of 10,000 events |

### 3.9 Self-knowledge, evaluation, review and self-improvement

| ID | Requirement |
|---|---|
| X1 | Every build carries a self-manifest generated from the code: identity, version, commit, host profile, packages, the schemas of all messages, events, effects, ports, tools and configuration keys, executor versions and binary hashes, budgets, and the design documents. The build fails if it is stale. |
| X2 | The agent's own source, at the exact commit it is running, is readable in its workspace at `/self/src`. A hash mismatch with the manifest is an error. |
| X3 | Runtime state is queryable by the agent: configuration (which holds secret ids, never values), agent tree, budgets, mailbox, its own event log, errors, metrics and traces. |
| X4 | Self-knowledge is discovered on demand through `/self` files and `self` tools. The system prompt carries only the agent's identity and that pointer. |
| X5 | The agent records bugs in itself as structured records. A bug in the core carries the message sequence that reproduces it. |
| X6 | Anything derived from a session leaves the machine only through the egress proxy, only to destinations named in configuration, and only after redaction. |
| X7 | The agent changes itself only by opening pull requests against its own repository. It never patches running code, never pushes to the default branch, and cannot approve or merge: its credentials and its egress rules do not permit it. |
| X8 | A human merges every self-authored change, in the repository's normal review. This is outside the running agent and outside the sandbox; no agent operation waits on it. The agent changes only paths on its agent-writable list (18.4); a change anywhere else is a suggestion the owner reads, never a pull request, and a person's pull request touching a protected path needs the owner. |
| X9 | The agent cannot change its own running configuration, policy or sandbox parameters (3.14), and no self-authored change may widen its own authority without X8. The code that decides its authority is not on the agent-writable list, so in its checkout that code is read-only to it. |
| X10 | The self-improvement mode is configured explicitly: `off`, `report` or `propose`. In `propose` the agent writes only the agent-writable paths of its checkout; in every mode it may record a report with a suggested diff. |
| X11 | The evaluation suite covers correctness, recovery, containment, safety, cost and latency. Every fixed bug adds a regression case. The suite is not agent-writable, so a regression case the agent cannot place is suggested as a diff. |
| X12 | The evaluation harness, graders and result logs are outside the agent's write access. Held-out tasks are also outside its read access. In the sandbox this is enforced on every write, rename, removal and mode change by a tool or a program, not only checked when a proposal is made; the check in CI is the backstop. |
| X13 | A self-authored change is submitted only with evaluation evidence: repeated runs, no held-out regression, and a comparison against the unchanged agent. |
| X14 | Before submission, every self-authored change is reviewed by independent reviewer agents with fresh context. An unresolved blocking finding stops the submission. |
| X15 | Every factual claim in a report or pull request description must be backed by a logged tool result. An audit checks this mechanically. |
| X16 | Event schemas are versioned. Older logs load through pure upgrade functions, so sessions survive an update of the agent. |

### 3.10 Conversations and their dependencies

| ID | Requirement |
|---|---|
| G1 | Every conversation is viewable in full by the user: the main agent's, every subagent's, every workflow node's, every reviewer's, and each workflow's own record. |
| G2 | The dependencies between conversations are recorded and viewable as a graph. Link kinds are a closed set (section 21). |
| G3 | The event that creates a conversation or a link, and the effect that records it in the session directory, are committed together. A record can be delayed by a crash but never lost, and the directory can always be rebuilt from the logs. |
| G4 | Viewing is live: a client can list conversations, read any range of one, follow one as it runs, and read the graph, during and after the session. |
| G5 | History before a compaction stays viewable and is linked from the summary that replaced it. |
| G6 | Conversations are never deleted or rewritten by an agent. Deletion is an explicit user action. |
| G7 | An agent can read only its own conversation unless a policy rule grants it another. |

### 3.11 Fact graph

| ID | Requirement |
|---|---|
| F1 | The agent has a store of facts as triples (subject, predicate, object) that it reads and writes through tools, as a layer of context beside conversations and files. |
| F2 | Every node is one of a closed set of kinds. Every predicate comes from a registered vocabulary that states which node kinds it may connect. A triple that violates either does not parse. |
| F3 | Every fact records who asserted it, from which conversation and event, when, its origin, and its status. |
| F4 | Facts are never deleted or rewritten by an agent. A fact ends by being retracted or superseded, and both are recorded. |
| F5 | The same facts can be read as a mind map: an outline from a chosen root, following chosen predicates to a chosen depth. |
| F6 | The fact graph survives compaction and sessions, and is shared by every agent working on the project. |
| F7 | Facts enter the model's context only through tool calls or through queries named in configuration. |
| F8 | The system's own structures (conversation links, workflow graphs, self-manifest, bug records) are readable through the same query tools, read-only. |
| F9 | Code-structure facts are produced by deterministic indexers, not by a model. v1 ships indexers for JavaScript/TypeScript and Python. |
| F10 | A fact derived from untrusted content is flagged as such and is never treated as an instruction. |

### 3.12 Crash-only

| ID | Requirement |
|---|---|
| K1 | Durability never depends on shutdown hooks, exit-time flushes or cleanup. An explicit stop is a durable domain command. Process loss needs no final event. |
| K2 | Startup and recovery are the same code path. |
| K3 | A message is committed to the recipient's mailbox before it is acknowledged to the sender. |
| K4 | Every effect carries a deadline. An effect not answered by its deadline produces a failure message. Work that waits its turn before it starts (a program queued behind others in the realm) has its whole deadline counted again from when it starts. |
| K5 | Restart units include executors, workspace realms, worker links and actors. Killing any of them preserves acknowledged state. |
| K6 | A fault in the pure core is not retried. The actor halts with an error and a bug record carrying the reproducing sequence; the rest of the session runs on. The imperative shell reports for the halted actor: its spawner is told it failed, what it started is cancelled, and the directory records how it ended. |
| K7 | If recovery fails at the same log position more than the configured number of times, the actor halts and is reported for, as under K6. |
| K8 | Recovery meets a time budget. The core emits checkpoint events at a configured interval so folding starts from the latest one. |
| K9 | Nothing an actor waits for is held only in memory: long tool runs and pending results are states in the log. A deadline's wakeup is in memory; after a restart the actor is told which awaited effects are still open (`Resumed`) rather than having their deadlines re-armed. |

### 3.13 Egress proxy

| ID | Requirement |
|---|---|
| E1 | All agent-directed external traffic goes through the egress proxy. The workspace realm has no network. A Node host may carry its private realm protocol over a dedicated operator-configured link (28.10). In the browser's `relay` mode the proxy runs on the relay server, and the browser's single permitted connection is to it. |
| E2 | Default deny. A request is sent only if a rule allows its role, scheme, exact host, method and path prefix. HTTPS only. |
| E3 | Every redirect is checked against the rules as a new request. |
| E4 | Only the egress proxy's code reads secret values. The model, the core, the event log and the sandbox never hold one. One exception is configured, never assumed: a token the proxy mints, which lives at most an hour, may be handed out to the roles the configuration names (24.3). A stored secret is never handed out. Where the host allows, the store is also isolated from the rest of the agent (24.4). |
| E5 | A secret, stored or minted, is bound in configuration to the hosts it may be sent to, the requests there it goes with (by method and path), how it is attached, and the roles that may use it. The proxy attaches it when a request matches; callers never name or see it. |
| E6 | A request is refused if a secret value the proxy holds appears in its URL, headers or body, as it is or in a common encoding, whatever its host: a caller is never given a secret, so it never sends one. The one exception is a handed-out token, which the roles it is handed to may send to the model and where its bindings go. |
| E7 | Secret values found in a response are redacted before the response is returned. A request that carries a secret asks for the whole response, and a partial one is refused. |
| E8 | Every request is an event: caller, role, rule matched, method, host, path, status, sizes, and the id of any secret attached. Never the value. |
| E9 | Requests, bytes and spend have configured budgets per session and per role. Exceeding one denies further requests. |
| E10 | Model calls go through the proxy like everything else. The vendor SDKs are given the proxy's `fetch` and a placeholder key. |
| E11 | A denied request returns a typed error naming the missing rule. |

### 3.14 Sandbox parameters

| ID | Requirement |
|---|---|
| L1 | Sandbox parameters are: containment settings, executor limits, the tool and path policy, the role catalogue, egress rules, secret bindings, budgets, run bounds, loop-check thresholds, hooks, and the host manifest. |
| L2 | They are read once at start, from a location no tool, effect, workspace path or egress rule can reach, and are immutable for the life of the session. |
| L3 | No message, effect or tool exists that changes them. The capability is absent from the types, not merely refused. |
| L4 | Spawning can only narrow them for the child. Nothing can widen them for anyone. |
| L5 | Runtime extensions, code mode and sandboxed code cannot read secret bindings or alter any parameter. `self` tools show parameters read-only, with secret bindings shown by id and hooks by name. |
| L6 | The files that define them are protected paths, so they are read-only to the agent in its checkout and an agent's pull request that touches them fails the check (X8). |

### 3.15 Run bounds, loop checks and hooks

| ID | Requirement |
|---|---|
| R1 | Every agent runs inside hard bounds: model turns per user turn and per session, tool calls per turn, wall time, tokens, spend, spawn count and depth, stopping-hook denials per user turn, and tool calls denied per user turn. Each is configured; none has a default. |
| R2 | Reaching a bound stops the agent with `Stopped(LimitReached)` naming the bound. Bounds are never extended automatically. |
| R3 | A delegated task's bounds come from its brief and can only be tighter than its parent's remaining bounds. |
| R4 | The core checks every turn for repetitive behaviour, as a pure function over the event log (section 26). |
| R5 | A detected loop is handled in two declared stages: at the first threshold the agent is told which pattern was found; at the second it stops with `Stopped(LoopDetected)` naming the pattern. Both are events. |
| R6 | Loop checks cover: identical calls with identical results, repeating cycles of calls, turns with no progress, the same failure repeated, edits that revert to earlier content, and repeated identical spawns. |
| H1 | Hooks are declared in the sandbox parameters by the deployer. The agent cannot add, change, disable or see the source of a hook. |
| H2 | A hook is a pure function from a typed hook event to a verdict: `Allow`, `Deny` with a reason, or `AddContext` with text. It cannot change results. Only a program hook before a tool call may change its arguments (D51, 26.4). |
| H3 | Program hooks run in QuickJS on the agent side with no capabilities and a deadline, on a thread of their own where the host has one, so that a hook running to its deadline holds nothing else. Command hooks run in the sandbox's realm under the role's policy and limits, never on the host (D52). |
| H4 | A hook that fails, times out or returns something that does not parse is reported. At a point before an action it counts as `Deny`. At a point after an action, where nothing remains to deny, it stops the agent with `Stopped(HookFailed)`. |
| H5 | Hook points: session start, before and after a model call, before and after a tool call, before and after an egress request, before a spawn, before and after compaction, on loop detection, before stopping, when a user message is submitted, when a subagent stops, when the session ends, and on a notification (26.4). |
| H6 | A hook at the stopping point may deny completion, which returns its reason to the agent. The number of such denials is bounded like any other turn (R1). |
| H7 | Every hook verdict is an event naming the hook, the point and the verdict. |

### 3.16 Decision models

A decision model is given a state (text) and a closed question, and returns a
probability for each option in one pass. It writes no text. Section 27 describes how
the agent uses one.

| ID | Requirement |
|---|---|
| DM1 | Whether there are decision services, and for each its name, where it is, its model, price, retries, state limit and deadline; every decision point, the service it asks, its question, its thresholds and its mode are stated in configuration. None has a default. A decision point configured while `decisions` is `Off`, or naming a service there is none of, is a configuration error. |
| DM2 | An answer is used only if it names the configured model, gives a probability from 0 to 1 for exactly the options asked, and nothing else. Any other answer is refused, recorded, and never read as an answer. |
| DM3 | Each service is reached only through the egress proxy, as a role that holds no tools, allowed one method on one exact path at the service's host, by a rule of its own. Its key is bound to the roles of decision services, at decision service hosts, alone. An agent's role may reach the same host only with a key of its own. Services share a role only when they share the endpoint. |
| DM4 | A decision can only deny an action before it happens, or add context after one. It never allows what policy denies, never changes arguments or results, and never chooses a model, a tool or an argument. |
| DM5 | What is decided is computed from the returned probabilities and the configured thresholds, never from a confidence the service reports. A decision is the agent's own machinery and is never shown to its model. |
| DM6 | The state is written by pure code from the event in question and the log, and from nothing else. It is sent whole or not at all: a state over the configured limit is not cut and nothing is sent. That is no answer, so the point's `whenUnavailable` says what follows, as when the service cannot be reached: a state the model padded past the limit does not pass a gate that stops then. |
| DM7 | A model-judged acceptance check may be put to the decision model first. A decided answer settles the check and the judge model is not asked; otherwise the judge model decides as without a decision model. The result says which decided. MA13 is unchanged. |
| DM8 | Every decision point has a mode. `Shadow`: the question is asked and recorded, and the agent does exactly what it would have done without it. `Act`: the answer is followed. |
| DM9 | Every decision is an event holding the point, the service asked, the probabilities, the outcome, the mode, the tokens, the cost and the time, enough to fit thresholds again from the log. Its tokens and cost count against the bounds of the agent it was asked for, and are also reported apart. |

### 3.17 Running without asking

| ID | Requirement |
|---|---|
| Y1 | The agent always runs without asking a person. There are no permission prompts, no approval mode, no "auto" mode and no setting that adds one, on any host or entry point (D50). |
| Y2 | What replaces approval is stated where the user can read it: `fwa policy` prints the effective grants of every role from the configuration, and every denial names the rule or the missing grant that caused it. |
| Y3 | Every entry point (CLI, server, MCP server, ACP, RPC, the egress proxy on its own) keeps the containment boundary of section 11 and has a containment test. |
| Y4 | Once a task is under way, it ends only when it is done or when the agent says it is blocked by something it cannot work around (the `blocked` tool, with its reason), or at a bound. Questions belong before the task starts; the agent never waits for an answer. A blocked end runs no acceptance check, may be sent back by the stopping hooks like a completion (H6), and the next user message starts a new turn (25.4). |

### 3.18 Modularity and interoperability

| ID | Requirement |
|---|---|
| I1 | The parts are separable: the pure core, the sandbox, the egress proxy, each provider, each host, the decision service client, hooks, tools and the UI each have a documented seam (a port or a protocol) and can be used without the rest (section 29). |
| I2 | Packages are grouped in directories by component; package names do not change (D53). |
| I3 | The sandbox and its tools can be served to another agent as an MCP server over stdio, at the latest MCP revision; the MCP client speaks the same revision. |
| I4 | The agent can be driven by other programs: the client protocol over stdio (`fwa rpc`), a JSON lines event stream from `run`, an ACP agent (`fwa acp`), and pi's RPC dialect. A session can be exported to pi's session format. |
| I5 | The egress proxy can run on its own as a reverse proxy for another agent (pi, Claude Code), with its rules, secrets, scanning, redaction and budgets. Its documentation says plainly that it does not contain the other agent's own tools. |
| I6 | Another loop can drive the core: a tested example uses `makeAgent` from a loop that is not ours. |

### 3.19 Observability

| ID | Requirement |
|---|---|
| OB1 | Every component writes a structured log (JSON lines): time, level, component, message, and correlation ids (session, actor, turn, tool call, egress request, realm run). The browser and Cloudflare hosts use their consoles with the same fields. |
| OB2 | Traces and metrics follow the OpenTelemetry data model. W3C trace context crosses every boundary: session to model call to egress request; tool call to realm run to sandbox process; server request to session; workflow to its node agents. |
| OB3 | Metrics cover tokens, cost, latency, tool calls by outcome, realm runs, egress requests and denials, budget use, queue depth and memory. |
| OB4 | Signals are written locally as OTLP JSON lines files. Telemetry makes no network requests; a collector may ship the files on. |
| OB5 | The observability settings are required, like every setting. No secret appears in any signal; egress redaction applies to all of them. |
| OB6 | The pure core does not log: it emits events, and the imperative shell turns them into signals. `fwa logs`, `fwa traces` and `fwa metrics` read and filter them, and the web UI shows them. |

### 3.20 The web UI

| ID | Requirement |
|---|---|
| UI1 | The UI is built on a design system of tokens and components, shown in Storybook. |
| UI2 | It conforms to WCAG 2.2 level AA and uses WAI-ARIA 1.2 patterns. Tests run axe-core and keyboard and focus checks in a real browser. |
| UI3 | It has a light and a dark theme, both meeting AA contrast. The default follows the system setting, live; a toggle chooses light, dark or system and is remembered per browser; the page works when storage is unavailable; no theme flashes on load. |
| UI4 | Every agent of a session (the main agent, subagents, workflow nodes, judges) is visible as a tree with live status, brief, result, conversation, tool calls, cost and budget use, and its workspace layer. A person can send a message and cancel; nothing in the UI widens sandbox parameters. |
| UI5 | A workflow is shown as its graph, with node states, edges and their payloads, and a way into each node's agent. |
| UI6 | A person can move between the conversation graph, workflow graphs, agents and conversations: links both ways, a path back to the root, a URL per agent and conversation with working back and forward, keyboard navigation of trees and graphs, and jump-to search. |
| UI7 | The UI shows logs, traces and metrics (OB6). |

### 3.21 Working on a project

| ID | Requirement |
|---|---|
| PJ1 | A local directory enters a session's workspace and leaves it only by the CLI, on the user's command: `fwa import`, `fwa diff`, `fwa export`. The agent never reads or writes the host's files. |
| PJ2 | Project instructions (AGENTS.md, CLAUDE.md), Agent Skills (SKILL.md) and prompt templates are named in configuration. Nothing is discovered unless configuration says where to look. A skill's `allowed-tools` can only narrow a role's policy. |
| PJ3 | The agent reads images given by the user or read from the workspace, with both providers. |
| PJ4 | `apply_patch` applies a multi-file unified diff atomically in one layer. A `typecheck` tool runs the TypeScript compiler in the realm. |
| PJ5 | An edit or write to an existing file is refused when the agent has not read it in its layer, or the file changed since it was read. |
| PJ6 | The user can rewind a session to any earlier turn, seeing the diff of each turn, built on workspace layers. |
| PJ7 | A root session can be given a goal: it keeps working until the brief's acceptance checks and judge pass, within its bounds. |
| PJ8 | For unattended runs, `run` can be asked for output that conforms to a JSON Schema, and it exits with a distinct code for each reason a run stops. |
| PJ9 | The CLI has chat parity with other coding agents: steer while a turn runs, stop, follow-up, switch model, a cost line per turn, named sessions, fork, and piped input. It can notify the user when a turn ends. |

## 4. Decisions

| # | Decision | Reason |
|---|---|---|
| D1 | The whole agent is TypeScript: core and imperative shell. | Smallest on every JavaScript host, official SDKs from both vendors, direct access to Pyodide and host storage, and the agent can check and test its own core inside its sandbox. |
| D2 | Brain and hands are separate. The agent never runs inside its sandbox. | Crash isolation, separate memory budgets, credentials stay outside. |
| D3 | The filesystem is a SQLite schema on every host. | One implementation of layers, snapshots and chunks; synchronous access everywhere. |
| D4 | Every executor runs on the same thread as its workspace's SQLite handle. | File calls become plain synchronous queries, with no SharedArrayBuffer or Asyncify. Python's threads switch stacks with JSPI (7.2) but never wait on the host. |
| D5 | WASI tools target WASI 0.1. Pyodide is the one Emscripten binary. | Broadest support for tools; Pyodide is the only route to the scientific Python stack. |
| D6 | Agent state is an append-only event log; state is a fold over it. | Resume, fork, replay, UI sync and deterministic tests from one mechanism. |
| D7 | Each agent is an actor with a mailbox. The actor contract is defined by this project; every host runs it with the same `ActorRunner` (8.4); on Cloudflare that runs inside the session's one Durable Object (9.1). No third-party actor framework. | Subagents, messaging and user steering share one model. No existing framework spans browser, Node and Workers with durable state. |
| D8 | The project's sandbox is the only executor on every host. | One path; identical behaviour everywhere. |
| D9 | Python is Pyodide, in v1, on every host. | Gives the scientific stack (numpy, pandas). |
| D10 | The containment boundary is the workspace realm, not the interpreter. | Python in Pyodide can reach the JavaScript environment that hosts it, so the interpreter cannot be the boundary. |
| D11 | Every Python run starts a fresh interpreter. State persists only through files. | No hidden state between runs. |
| D12 | Code mode is JavaScript in QuickJS. Core file tools are direct calls. | QuickJS is a true wasm boundary and is on every host. |
| D13 | Use the official SDK for each wire protocol and normalize responses in the adapter. | A role can choose a compatible endpoint under the same egress policy. |
| D14 | One workspace thread per workspace, shared by all its layers. | Follows from D3 and D4. |
| D15 | Agents that share a workspace share one trust domain, their tool grants included: whether agents share a sandbox is the user's choice. Layers and per-role grants protect against accidents, not against hostile code in the same sandbox. | All layers live in one database in one realm, and a program in the realm can affect later programs there. |
| D16 | Functional core, imperative shell. The core is `step(state, message) -> {events, effects}` and `apply(state, event) -> state`. The imperative shell is every package outside the pure ones (5.1). | Decisions are testable without a host or mocks, replay is exact, and the same core serves every host. |
| D17 | Events and effects are committed in one transaction before any effect is performed. | A crash between deciding and doing can never lose or silently repeat an effect. |
| D18 | Self-improvement means pull requests merged by a human. There is no automatic mode. | A system that rewrites itself can game its own objective; a human gate and an outside evaluator are the controls that hold. |
| D19 | The evaluator is not the evaluated. Evaluations run in CI from a protected location, never inside the session that wrote the change. | An agent that can edit its harness can tamper with how it is scored. |
| D20 | Reviewer agents see the diff, the bug record and the design documents, never the author's transcript. Reviewer provider and model are configured explicitly. | Independence; a reviewer that inherits the author's reasoning inherits its mistakes. |
| D21 | Runtime extensions (skills and wasm tool plugins the agent writes for itself) are separate from self-modification. They live in the workspace, run sandboxed with declared needs, and load only if those needs are within the role's policy. | Lets the agent extend itself during a session without touching its own code. |
| D22 | Domain types are written by hand and come first. Codecs conform to them. A type is never inferred from a schema. | Inferring types from wire schemas makes the wire shape the domain model. |
| D23 | A small purpose-built `codec` package; no schema-validation library. | No dependency, small, and it cannot leak a JSON-shaped type into the domain. |
| D24 | Foreign data the agent forwards but does not interpret is carried as opaque bytes with a media type. | Keeps JSON out of the type system without pretending to understand data that is only passed along. |
| D25 | A workflow is itself an actor: a pure state machine with its own event log and no model calls. It spawns the node agents, receives their results and routes data. | Deterministic, replayable and recoverable like every other actor; the spawning agent sees one result. |
| D26 | A workflow graph is fixed when it is spawned. No conditional edges, loops or dynamic fan-out in v1. | Keeps the graph a value that can be parsed, shown and audited. An agent that needs to branch on results spawns another workflow. |
| D27 | A node's workspace layer forks from exactly one declared base: the workflow's starting snapshot or one upstream node's sealed layer. All other upstream data arrives as payloads. | No implicit multi-way merges. |
| D28 | Each session has one directory actor that holds the list of conversations and the links between them. Conversation content stays in each actor's own log. | One place answers "what exists and how is it connected" on every host, including Cloudflare where each actor has separate storage. |
| D29 | The graph is derived from events, never maintained by hand. Every link corresponds to exactly one event in exactly one log. | The graph cannot disagree with the conversations. |
| D30 | A purpose-built triple store on SQLite, with a registered predicate vocabulary. | Small, typed, no dependency. A free-form vocabulary drifts into synonyms nobody can query. |
| D31 | The fact graph lives on the agent side in one project-memory actor, never in the sandbox database. | Code in the sandbox can escape its interpreter; memory must not be writable from there. |
| D32 | Facts are events. The store is a projection of `fact_asserted`, `fact_verified`, `fact_superseded`, `fact_retracted` and `predicate_registered`. | Same recovery, audit and replay as everything else. |
| D33 | No model-driven extraction of facts from text. Agents assert facts deliberately; indexers derive code facts deterministically. | Automatic extraction costs a model call per item and loses detail. |
| D34 | Code-structure facts are keyed by file content hash, not by path. | A derived fact is valid for every layer where the file has that content, so it can never be stale. |
| D35 | Indexers are programs run in the existing executors: the TypeScript compiler in QuickJS, and Python's own parser in Pyodide. No new binaries in v1. | Works on every host inside limits that already exist. |
| D36 | Crash-only: every component stops by being killed and starts by recovering. | The hosts already force it (redeploys, closed tabs), and the event log already makes recovery the normal path. |
| D37 | Code mode has one way to resume: replay. | One path, exercised on every recovery. |
| D38 | Work is handed to another agent only through a typed brief with acceptance checks and a declared write scope. | Vague hand-offs, unverified results and concurrent writes are where multi-agent work fails. |
| D39 | The shipped role catalogue keeps planning and code edits with the lead, and gives reading, searching, test running and summarising to economy-tier roles with read-only tools. | Narrow, tool-heavy work is where cheaper models hold up; deployments can change the split through MA16. |
| D40 | Unattended: no human approvals anywhere in the running agent. | Code runs in the sandbox, so containment and declared policy replace approval prompts. |
| D41 | Self-authored pull requests are merged by a human, although the running agent is unattended. | It happens in the repository, outside the sandbox and outside the running agent, so the sandbox assumption does not cover it. It is also what keeps the agent from changing its own sandbox parameters. |
| D42 | One egress proxy for all outbound traffic, model calls included. | One place to enforce, log and budget; one way secrets are attached. |
| D43 | Secrets are attached by destination match, never passed by callers. | A value that is never handed out cannot be leaked by the model or by sandboxed code. |
| D44 | Sandbox parameters are fixed at start and unreachable by the agent. | An unattended agent that could loosen its own limits would have no limits. |
| D45 | Loop detection is a pure function over the event log, in the core. | Deterministic, testable without a host, and replayable from a bug record. |
| D46 | Warn once, then stop. No third stage, and no automatic change of model or strategy. | A declared response instead of an improvised one; a loop the agent cannot leave after being told is not going to resolve itself. |
| D47 | Hooks are pure functions run in QuickJS with no capabilities, and a failing hook denies. | A hook that could perform effects would be a second, unlogged agent; one that failed open would be no protection. D52 narrows this to program hooks. |
| D48 | A decision model is not a model provider, and is reached with one plain HTTPS request through the egress proxy, with no vendor library (section 27). | It writes no text and chooses no model, so D13 is untouched; a library would open its own connection where the proxy must be the only way out. |
| D49 | On Node and Deno a session can be allocated to a named sandbox: a long-lived process that owns one realm and one database, reached over a Unix-domain socket in a directory only its user can enter. The sessions in it share one working tree, like terminals on one machine. Without one, a session has a sandbox of its own, made and ended with it. | Several sessions working on one project need to see each other's files at once; by default a session keeps a sandbox of its own. |
| D50 | No permission, approval or "auto" mode, in any host or entry point. The agent always runs without asking (Y1). | The agent runs in the sandbox, so containment, the egress proxy, sandbox parameters it cannot change, policy, budgets and hooks replace approval (D40, 25.1). |
| D51 | A program hook before a tool call may rewrite the call's arguments. The rewrite is checked again against the tool's schema, the policy and the hooks after it, and both versions are recorded. Decision hooks still cannot change arguments (DM4). | Parity with other harnesses, which let a hook normalise or narrow a call; the hook stays a pure function the deployer wrote, so the call is as reproducible as before. |
| D52 | A command hook runs a command in the sandbox's realm, never on the host, under the role's policy and the realm's limits, and is recorded like any program run. Program hooks keep no capabilities. | A formatter after an edit or the tests before stopping are the common uses of hooks elsewhere; their side effects stay in a workspace layer, which is contained, recorded and reversible. Hooks on the host would run outside containment. |
| D53 | Packages are grouped by component under `packages/`: `agent`, `sandbox`, `egress`, `providers`, `hosts`, `ui`, `evals`. Package names do not change. | A package's path says which component it belongs to. |
| D54 | Interoperability is through standard protocols at the edges (MCP, ACP, pi's RPC, HTTP reverse proxy, the client protocol over stdio) and the core's own API, never by giving up a boundary. | Each entry point is a seam another harness can use, and each keeps the containment boundary (Y3). |
| D55 | One observability design for logs, metrics and traces in the OpenTelemetry data model, written locally as OTLP JSON lines by a small encoder of our own. Telemetry sends nothing over the network. | A signal sent over the network would be a second way out next to the egress proxy (D42). The OpenTelemetry SDK is large and opens its own connections; files can be shipped on by a collector. |
| D56 | A project on the user's machine reaches the sandbox only by copying, on the user's command, and changes come back as a patch or are applied by the CLI. | The agent never touches the host (D2, section 11). The copy and the patch are where the user decides what goes in and what comes out. |
| D57 | The web UI has its own small design system: tokens and components in plain TypeScript and DOM, no UI framework, shown in Storybook's HTML renderer. | A UI framework is a non-goal (section 1); tokens give both themes and contrast from one place, and Storybook documents the components without becoming a dependency of the UI. |
| D58 | The user's terminals (32.5) run the session's sandbox shell in the main agent's working tree, as a program of the root role with no tools, under the program limits. Their commands and outcomes are kept in a log of their own, as the user's, and are never in a model's context. | A coding environment needs a shell. Running in the realm keeps every boundary (no shell on the host, no network, the same protected paths); keeping the runs out of the context keeps the agent's input to what the user sends it. |
| D59 | The web client is one workbench (32.1): the chat stays in the centre, with side bars, centre tabs, a bottom panel and a status bar docked around it. The agent's runs and the user's shells are two tab groups of one panel under the centre, and each run links to its tool call and back. Labels are one to three words; help is in tooltips. | As in coding agents and IDEs, a run, a diff or a shell never hides the conversation. |
| D60 | A server can keep a directory of sessions (32.6): each served under its name and opened when first asked for, a home that lists them, and named sandboxes offered as workspaces that sessions share. Pins are the user's, kept in a file beside the sessions. | Users need to see past sessions, pin them and work in shared trees. Sessions and named sandboxes already exist (28, 30.6), so the server adds places and a list, not a new kind of session; pins kept with the sessions make every page of a directory agree. |
| D61 | A plan is a workflow that grows (20.8). The lead writes its plan as a graph of tasks with one `plan` tool; the tasks it keeps are its own, and each task it delegates names a catalogue role and is a node of one workflow, handed on once the own tasks it waits for are done. A plan written again may add tasks and change those not yet begun, never those handed on or done, save that a task handed on may be cancelled while it runs. Which role does a task is the lead's choice, task by task. | A problem is broken into a graph that changes as work is done, its parts run in smaller contexts by the agent each needs. As a workflow, every version keeps D26's checks (a graph that parses, MA14, MA15) and one record of what ran; no router picks a model (D46, MA15, MA16). `spawn_workflow` stays for a graph fixed in advance. |

## 5. Architecture

```mermaid
flowchart TB
  accTitle: The agent, its clients, its workspace realm and the egress proxy
  accDescr {
    Clients (the web UI, the CLI, other programs) reach the agent over the client protocol (21.4): HTTP with server-sent events, WebSocket, postMessage or stdio.
    The agent (the brain) runs one actor per agent, per workflow and for the session directory. Each is a pure core (step, apply, context, policy) that returns events and effects as data, and the imperative shell that commits them, performs the effects through the ports (ModelProvider, Store, Workspace, PackageInstaller, Hooks, Decisions, Timers, Telemetry) and turns each outcome into a message for the core.
    The imperative shell reaches the workspace realm (the hands) over one message channel, and everything on that channel is untrusted.
    The realm is the session's own or a named sandbox's, shared (section 28). It has no network, no secrets and only its own database. It holds typed file operations, the shell, the process runner and layers; the executors QuickJS, Pyodide and WASI tools; and the BlockStore, synchronous SQLite.
    Every outbound request, model calls and a program's fetch included, leaves through the egress proxy, which alone reads the stored secrets (section 24).
  }
  clients["Clients: web UI, CLI, other programs"] -- "client protocol (21.4)" --> shell
  subgraph agent["Agent (brain): one actor per agent, workflow and the directory"]
    core["Core (pure): step, apply, context, policy"]
    shell["Imperative shell: commits, then performs effects through the ports"]
  end
  core -- "events and effects" --> shell
  shell -- "messages" --> core
  subgraph realm["Workspace realm (hands): its own, or a named sandbox's (28). No network, no secrets, own database only"]
    ops["Typed file ops, shell, process runner, layers"]
    executors["Executors: QuickJS, Pyodide, WASI tools"]
    store["BlockStore: synchronous SQLite"]
  end
  shell -- "one message channel, all of it untrusted" --> realm
  shell -- "every outbound request" --> egress["Egress proxy (24): rules, secrets, budgets"]
  egress --> outside["Model vendors and the hosts the rules allow"]
```

### 5.1 Packages

| Package | Contents |
|---|---|
| `core` | Pure: domain types, messages, events, effects, `step` and `apply`, the actor contract, the session directory and workflow actors, context assembly, compaction decisions, policy evaluation, run bounds, loop checks, code-mode replay matching |
| `codec` | Pure: combinators that build a parser, an encoder and a schema description together; the codecs for the event log, effects and messages (with their version upgrades), the client protocol, OTLP signals and front matter |
| `provider-anthropic` | Imperative shell: performs model-call effects with the official Claude SDK. Its codec maps between domain messages and the vendor's wire format |
| `provider-openai` | Imperative shell: performs model-call effects with the official OpenAI SDK. Its codec maps between domain messages and the vendor's wire format |
| `workspace-core` | Pure: path and layer resolution, chunk planning, diff, merge, search matching, command-language parsing |
| `workspace-host` | Imperative shell: SQL execution, executor loading, process runner |
| `codemode` | Pure: stub generation, discovery index |
| `ports` | The port interfaces (5.2) as types, and the protocol of the workspace channel with its codecs |
| `git` | Pure: git object formats, pack reading and writing, wire framing and the push decision (7.5) |
| `npm` | Pure: semver ranges, `package.json`, lock files and packuments, the `node_modules` layout, tarball reading, and the messages to the realm (7.6) |
| `self` | Pure: the self-manifest and the `/self` mount, bug records, the protected paths and the CODEOWNERS made from them, proposals and pull requests, the claims audit, review findings |
| `egress` | Pure: rule matching, redaction, secret scanning. Imperative shell: the proxy's network client, secret access (`Secrets`), the relay, and the reverse proxy in front of another agent (I5, 29.4) |
| `facts` | Pure: node kinds, triples, vocabulary, pattern matching, path search, map view. Its storage and the indexers are imperative shell |
| `python` | Pyodide loader, filesystem backend, package installer |
| `wasm-tools` | Build recipes and pins for the QuickJS and WASI binaries, the Pyodide pin, and the code that runs QuickJS, a WASI tool and a wasm tool plugin |
| `host-browser` | Sandbox-origin frame and Worker, SQLite on OPFS, message transport, and the server that builds and serves both origins |
| `host-node` | Node and Deno: confined child process, built-in SQLite, CLI, HTTP/WebSocket server, the relay for browser deployments, the process of a named sandbox (section 28) |
| `host-cloudflare` | Agent Durable Object, workspace facet, egress Worker (the relay's code, served to the agent object), hibernating WebSockets, alarms, the deployment |
| `host-wasmtime` | Stretch: the agent and its realm as a component under wasmtime, with a Python host for SQLite |
| `runtime` | Imperative shell shared by every host: the port conformance suites, the actor runner (durable mailbox, transactional outbox, deadlines, recovery), the session that performs effects, the configuration parser, the client protocol's service, and the `Workspace` port over the realm channel |
| `tools` | Built-in tools: file ops and `apply_patch`, `shell`, `run_code`, `run_python`, `run_command`, `run_tests`, `typecheck`, `todo`, `blocked`, memory, `recall`, `self`, `facts`, `install`, `npm_install`, `git_fetch` and `git_push`, `web_fetch`, `tool_search`, and the agent tools `spawn`, `spawn_workflow`, `plan`, `send`, `wait`, `cancel`, `list_agents`, `diff_child`, `merge_child` |
| `ext` | MCP client, skills loader, hook runner, wasm tool plugins |
| `ui-web` | Chat, tool cards, diff view, file tree, terminal, agent tree |
| `design` | The design system: tokens, components, Storybook (32.1) |
| `site` | The project's site (32.4) |
| `evals` | Scripted-model fixtures, task suite, resumption, containment and budget tests |

The packages are grouped by component (D53):

| Directory | Packages |
|---|---|
| `packages/agent/` | `core`, `codec`, `codemode`, `ports`, `git`, `npm`, `runtime`, `tools`, `ext`, `self`, `facts` |
| `packages/sandbox/` | `workspace-core`, `workspace-host`, `python`, `wasm-tools` |
| `packages/egress/` | `egress` |
| `packages/providers/` | `provider-anthropic`, `provider-openai` |
| `packages/hosts/` | `host-node`, `host-browser`, `host-cloudflare`, `host-wasmtime` |
| `packages/ui/` | `ui-web`, `design`, `site` |
| `packages/evals/` | `evals` |

The pure packages are `core`, `codec`, `codemode`, `self`, `git`, `npm` and `workspace-core`, with the
`pure` directories of `egress`, `facts` and others; the rest is the imperative shell. Pure code
imports only pure packages; CI (`scripts/check-core.ts`) rejects any other import, any `async`
function, and any use of the clock, random numbers or globals in it
([CONTRIBUTING](../CONTRIBUTING.md#house-rules)). [HARNESS](HARNESS.md#the-parts) says what
each package holds and how a host assembles them.

### 5.2 Ports

Ports are the interfaces the imperative shell implements to perform effects; the core
never calls one.

| Port | Responsibility |
|---|---|
| `ModelProvider` | Streamed completion with tools; reports usage. A feature the adapter lacks fails the call as `UnsupportedCapability` |
| `Store` | Append and range-read events; small key-value state; full-text search over history |
| `Workspace` | File ops, exec, snapshot, fork, merge, diff, package install. Over a channel to the session's own realm, or to a named sandbox's through its socket (section 28); the session cannot tell the two apart |
| `Decisions` | Asks a decision service: one request through the egress proxy (27.2) |
| `PackageInstaller` | Installs Python packages for `install` (S10) |
| `Timers` | The clock events are stamped with, and the wakeups that end deadlines (in memory, K9) |
| `Egress` | The egress proxy: the only outbound network path (section 24) |
| `Secrets` | Read access to secret values, available to the egress proxy alone |
| `Hooks` | Runs a hook function in a capability-free QuickJS instance |
| `Telemetry` | Logs, spans and metrics in the OpenTelemetry data model (section 31) |

`Egress` (the `EgressProxy` interface) and `Secrets` are defined in `egress`; the others are
in `ports`. [HARNESS](HARNESS.md#ports) lists each port's implementations.

## 6. Filesystem

Storage is SQLite everywhere, reached through a synchronous `BlockStore`:

| Host | Backing store |
|---|---|
| Cloudflare | The workspace Durable Object's SQLite storage |
| Browser | SQLite compiled to wasm on OPFS, inside the workspace Worker on the sandbox origin |
| Node, Deno | Built-in SQLite on a file, inside the confined workspace process |
| wasmtime | Provided by the host through a WIT import |

The workspace's imperative shell runs the queries; pure functions resolve paths, plan
chunk writes, compute diffs and merges, match searches, and return the operations to run.

### 6.1 Schema

- `meta(key, value)`: the layout version and the chunk lengths the store was cut with.
- `layers(id, public_id, parent_id, sealed, label, created_at)`: a chain of copy-on-write
  layers. `public_id` is the `LayerId` the rest of the system sees, so a squash can hand a
  layer's identity to its parent without rewriting the parent's rows (S5).
- `entries(layer_id, path, parent, kind, mode, size, mtime, deleted, hash)`: one row per
  path per layer; `parent` is the directory, for listing; `deleted` marks a tombstone;
  `hash` is the file's content hash.
- `file_chunks(layer_id, path, start, length, hash)`: a file's chunks, by start byte.
- `chunks(hash, data, refcount)`: content-addressed, deduplicated blocks; `refcount`
  counts the `file_chunks` rows that refer to one.
- `merged_layers(public_id, cause)`: snapshots merged away, and why (`Retention` or
  `Depth`); `compactions(key, merged)`: each compaction done, under its key (6.3).
- `replies(key, kind, sealed, opened, dropped)`: the answer to each keyed snapshot, rewind or
  fork, so that one asked again is answered the same and done once (6.2).
- `shared_rewinds(key, total)` and `shared_rewind_paths(key, seq, path)`: what a rewind of
  a shared working tree changed back, so that the rewind asked again tells the other
  sessions the same (section 28).

### 6.2 Behaviour

- **Lookup** walks the layer chain from the top. A chain longer than the configured
  depth is squashed.
- **Snapshot** seals the top layer and opens a new one. **Rewind** drops the layers above
  a sealed one and opens a new layer on it; a project's rewind of a turn keeps them and
  forks instead (30.4). Each of
  snapshot, rewind and fork carries the key of the effect that asked for it; the store
  records its answer under that key in the same transaction as the change, so a request
  repeated after a crash gets the same answer and is done once.
- **Fork** opens a subagent's layer on the parent's sealed layer. **Merge** applies the
  child's diff; a conflict with the parent's changes fails the whole merge and is reported.
- **Chunks are cut by content** (workspace layout 4).
  - A gear hash rolls over the bytes, as in FastCDC; a chunk ends where its high bits
    match a mask. No cut in the first `filesystem.chunking.minBytes`, a stricter mask up
    to `averageBytes`, a looser one after, a forced cut at `maxBytes`. The three are
    required powers of two with min < average < max, checked when the workspace opens.
  - The gear table is fixed in the code, so the same bytes are cut the same way in every
    build and host. A cut depends only on the bytes before it, so an edit, even one that
    changes the length, changes only the chunks around it.
  - A file's content hash is SHA-256 over its chunk digests in order.
  - A one-line edit in the middle of a file costs the next snapshot a few chunks, not
    everything after the edit, as fixed-size chunks would
    ([measured](STATUS.md#the-sandbox-and-the-project)).
- **Older stores are chunked again, not refused.** A layout 3 store (fixed 256 KiB
  chunks by number), or a layout 4 store cut with other lengths, is upgraded on open in
  one transaction: every file is read, cut again and rehashed, and the old chunks
  released. A crash before the commit leaves the old store, and the next open repeats it.
- **Reads and writes are streamed** by chunk; memory holds only an LRU page cache. Writes
  through the synchronous file interface stay in memory until a commit, then are cut
  into chunks around the bytes they touched; the page cache must be at least four times
  `chunking.maxBytes`.
- **Writes are transactional.** A commit happens at every tool return, at process exit,
  and before any host call leaves the sandbox.
- **Everything is in SQLite.** A file too large for the store's limits fails to write.
- **On Cloudflare the store keeps a journal** (V1), because a Durable Object has no
  commit call: its statements become durable whenever it waits. So that S4 holds there:
  - triggers record each change to a workspace table, in the same statement, as how to
    undo it (delete an inserted row by key, restore a deleted row from a shadow table,
    set an updated row's changed columns back, drop a table the store made);
  - `commit` empties the journal in one statement;
  - opening the store undoes the journal, newest first, before anything reads, so a kill
    loses nothing committed and keeps nothing that was not;
  - the agent hears of a commit only once it is durable, since a Durable Object's
    messages wait for its writes.

### 6.3 Retention and compaction

Turn snapshots are taken as `project.turnSnapshots` says (30.4). `project.retention` bounds them; every field
is required:

- `keepRecent` (at least 1): the newest snapshots of a chain, kept as they are.
- `olderEveryMs`: older snapshots are thinned to at most one per stretch of this length,
  counted from the oldest kept.
- `maxBytes`: while a chain's snapshots hold more than this in all, the oldest older one
  is merged.

```mermaid
stateDiagram-v2
  accTitle: The life of a snapshot
  accDescr {
    A layer is the writable top of its chain until a snapshot seals it. A sealed layer is Held.
    Retention may merge it into the layer above it (Compacted), the depth cap may squash it (Merged), and a rewind may drop it (Gone).
    A snapshot that another layer forks from, or whose layer above is still writable, is never merged.
    DescribeSnapshots answers with these four states.
  }
  [*] --> Writable: layer opened
  Writable --> Held: snapshot seals it
  Held --> Compacted: merged by retention
  Held --> Merged: squashed by the depth cap
  Held --> Gone: dropped by a rewind
```

As built:

- A chain's snapshots are its sealed layers below the writable top, not its base.
- A snapshot is merged into the layer above, which then shows what both held, so later
  layers read as before. Chunks only the merged layer referred to are freed by refcount.
- A snapshot another layer forks from, or whose layer above is still writable, is never
  merged; the stretch starts again from it.
- A turn's snapshot is asked for as `SnapshotRetained`, carrying the retention settings.
  Once it is committed, the workspace compacts the chain in one transaction under the
  key `<snapshot key>:compact`, merging (thinning first, then by size) until neither
  bound is exceeded, and records the key and count in `compactions` in that transaction.
- Asked again, the snapshot is answered as before and the compaction is done only if
  its record is missing. Tests kill the process at each step and check that asking again
  leaves the same snapshots, files and consistent refcounts.
- `filesystem.maxLayerDepth` stays the hard cap: a longer chain is squashed whatever
  retention keeps.
- Each merged snapshot's id is kept in `merged_layers` with its cause. `DescribeSnapshots`
  answers, per layer asked about, `Held` (with the bytes its chunks hold beyond its
  ancestors'), `Compacted`, `Merged` or `Gone`, as in the diagram.

## 7. Executors

- One workspace thread owns the SQLite handle. Typed file tools, shell built-ins,
  QuickJS, Pyodide and WASI tools all use the same synchronous filesystem API on it.
- **Concurrency:** one process runs at a time per workspace, across all its layers. File
  operations on other layers interleave while the running process waits on a host call.
  Model calls run concurrently across agents. Queued processes are scheduled fairly
  between agents; a named sandbox takes its sessions in turn (28.5).
- **Network:** the workspace realm has none. A program reaches the network only through
  the agent's tools, such as `tools.web_fetch` in code mode: a host call over the
  untrusted channel, which the agent carries out through the egress proxy (section 24).
  Python's own network calls fail.

### 7.1 Limits

Each limit has one mechanism. Hitting it ends the process and logs a typed error.

| Limit | QuickJS | Pyodide | WASI tools |
|---|---|---|---|
| Time, cooperative | Interrupt hook with a deadline | Deadline raised through the interpreter's interrupt check | Not available |
| Time, hard | Host kills the workspace realm | Host kills the workspace realm | Host kills the workspace realm |
| Memory | Engine heap limit | Ceiling on the interpreter's wasm memory | Ceiling on the module's wasm memory |
| Output | Capped by the runner | Capped by the runner | Capped by the runner |

"Host kills the workspace realm" is Worker termination in the browser, process kill on
Node and Deno, and the platform CPU limit on Cloudflare. A kill is reported as
`process_killed`; by S4 no file data is lost. WASI tools are not in the Cloudflare
manifest in v1, because there the hard limit would be the only stop.

- The realm runs one program at a time; another asked for meanwhile waits its turn.
- Both time limits count from when the realm starts the program, so waiting costs none.
- Before dispatch a stop completes just that request as killed, even while the worker
  is waking. Other requests can use the same wake. After dispatch, host returns and
  stops go to the link that received the program. A queued cancellation can return
  `Killed` without `Started`. A running program sends `Started` once before host calls
  or a normal exit. A broken link fails pending work without replaying it.
- The hard kill comes a configured grace period after the cooperative limit.
- A kill (32.5) is heard through the cooperative mechanism where the host can read it
  while a program runs. On Node the interrupt check also reads the realm's input
  without waiting, at most every 20 ms, so a kill stops Python, the indexers, a type
  check, a test run or JavaScript between host calls at once, and the run ends as
  killed; other requests read then are handled after the run, in the order sent. On
  Deno (whose input reads block), in the browser (no shared memory without
  cross-origin isolation), on Cloudflare and on wasmtime the kill is read when the
  program ends. The shell and the WASI tools never hear it.
- A program whose output passed the cap is reported as such however it ended.

The limits on a WASI tool (D5):

- **Time.** A tool is one synchronous call into its module, and nothing in the realm can
  interrupt running WebAssembly, so the hard kill is its only time limit: a tool that
  never ends is killed with the realm a grace period after its limit. The shell checks
  its cooperative limit between and inside built-in commands, not inside a tool, and
  the tool descriptions say so.
- **Memory.** The module's memory maximum is set to the run's ceiling before it is
  compiled. Growth past it fails inside the module (`memory.grow`), and the tool reports
  it in its own words and exit status, like a C program whose `malloc` fails; it is not
  reported as the limit, since the host cannot tell whether the tool recovered. A module
  that starts above the ceiling ends as the memory limit without running. A module whose
  memory cannot be bounded this way (imported, shared, 64-bit, more than one, or none)
  is refused as not a command of this host.
- **Output.** One cap for both streams. A tool that writes past it is stopped at that
  write, and the run ends as the output limit.

A broken tool ends as a typed failure, never a fault of the realm. Every pointer and
length a module passes is checked against its memory; one outside it ends the run. The
reason is on standard error, and the status follows the shell convention:

| Status | Meaning |
|---|---|
| 134 | The tool trapped or passed a bad pointer |
| 126 | The module is not a command of this host: an import the host does not have or with another type, no `_start`, no exported memory |
| 127 | The name is no tool |

A program reaches files only through a view narrowed to its agent's rules: the readable
and writable path prefixes travel with the request, and the realm enforces them on every
file operation (L1), as the core does for a tool call.

### 7.2 Python

- **Runtime:** Pyodide from its official release, pinned by version and hash.
- **Filesystem:** a custom Emscripten filesystem backend maps `/workspace` and
  `site-packages` onto the `BlockStore`, and `/usr/lib` once a shared library is
  installed. Nothing the user or agent writes goes to Pyodide's in-memory filesystem.
- **JavaScript bridge:** the interpreter starts with an empty object as its `js`
  globals. This is hygiene, not containment (section 11).
- **Threads:** where Pyodide switches stacks with JSPI (Node, Deno and Chromium; not
  Cloudflare, which refuses to compile WebAssembly from bytes, as Pyodide's check
  does), `threading`, `_thread` and `queue` run cooperative green threads. Each
  thread has a stack of its own and gives way only when it waits: on a lock, a
  condition, a queue, a `join` or a `sleep`. The switch happens in a microtask, so a
  program still never gives its thread back to the host (D4).
  - A wait with a timeout ends when it is due.
  - When every thread waits and none of the waits can end, the waiting thread gets
    `RuntimeError: deadlock`.
  - A thread's failure goes to `threading.excepthook`, and the program goes on.
  - The program ends once its non-daemon threads have ended, as Python does.
  - `os._exit` in any thread ends the program with that status.
  - Elsewhere `threading` is Pyodide's own, which cannot start a thread.
- **No event loop:** asyncio would run its callbacks on the host's event loop, after the
  program has ended. So scheduling one raises `RuntimeError`, and `asyncio.run` fails. No loop
  is running either, as under `python file.py`, although Pyodide starts with one marked running.
- **Subprocesses:** the sandbox has one program, its own Python, and `subprocess` runs
  it in place:
  - `python`, `python3` or `sys.executable` with `-c`, `-m`, a script or `-` runs to
    its end when started;
  - the child runs in the same interpreter, in a `__main__` of its own, with its own
    arguments, working directory, environment and standard streams;
  - its exit status and output come back as a process's would, including `os._exit`;
  - `os.system` and `shell=True` take a single such command, and shell syntax ends with
    status 127;
  - any other program is not found: status 127 under a shell, `FileNotFoundError`
    without one.

  The child shares the interpreter. Modules it imports are dropped when it ends, but
  changes it makes to modules the parent had imported stay.
- **Packages (S10):** the `install` tool takes requirements as pip takes them
  (PEP 508: a name, extras and a version specifier), and checkouts to install as
  editable.
  - *Agent side:* resolves what is asked for, and what that requires, before anything
    is unpacked:
    - a requirement that a package of the pinned Pyodide lock file satisfies (a package
      built for the pinned interpreter, with one version and one hash) comes from
      `pythonWheels.baseUrl` (section 12);
    - any other comes from the package index of `pythonWheels.index`, if one is
      configured: the index's JSON simple API (PEP 691) is asked for the project, and
      the newest version that satisfies the requirement, has a pure-Python wheel
      (`py3-none-any` or `py2.py3-none-any`) and whose Requires-Python this
      interpreter meets is taken, with the index's sha256. A file outside the index's
      file address is refused. Nothing is built from a source distribution, and a
      package with no pure wheel is refused by name. With no index configured, a
      package the lock file does not have is refused with `index_not_configured`;
    - each wheel's METADATA is read, and its Requires-Dist followed, with markers
      evaluated for the interpreter (sys_platform `emscripten`, platform_machine
      `wasm32`, Python 3.14). For a lock file package this adds what its METADATA
      requires and the lock file leaves out (pytest's `packaging`);
    - resolution is greedy: a package gets the first version that satisfies the first
      requirement that names it, and a later requirement that version does not meet is
      an error, not a reason to look again. An installed package is not replaced.

    Every download goes through the egress proxy's fetch for the calling role, so egress
    rules decide whether the role may reach the lock file's host, the index and its file
    host, and every download is recorded. Each wheel's hash is checked. All the wheels of
    one install are held in memory until the last has been downloaded, then unpacked in
    dependency order.
  - *Editable installs:* `install` with `editable` reads a checkout's `pyproject.toml`
    (its `[project]` table: name, dependencies, optional dependencies, Requires-Python,
    entry points) and installs a wheel made for it: METADATA, a `.pth` file that puts the
    checkout's source directory on `sys.path` (the build backend's package directory, or
    `src` when there is one, else the checkout), `direct_url.json` and entry points. Its
    dependencies are installed as above. A version that setuptools-scm, hatch-vcs,
    pdm's scm source or setuptools-git-versioning would take from git is the commit
    `git_fetch` recorded for the checkout (`0.1.dev1+g<commit>`), or `0+unknown` when
    there is none; the version file such a backend writes is written into the checkout,
    under the calling role's write rules. A version read from a file of the checkout
    (hatch's `path`, setuptools' `attr` or `file`, flit's `__version__`) is read from
    it. Only a checkout inside the working directory can be installed, since that is
    what Python sees as `/workspace`. A checkout with no `[project]` table (a `setup.py`
    only) is refused.
  - *Workspace side:* the realm checks the hash again and unpacks the wheel into
    `/.agent/site-packages` of the calling agent's layer. An entry name that would leave
    `site-packages` fails the install; a failed install removes what it wrote.
  - Two records under `site-packages/.installed-wheels` make an install safe to
    interrupt: `<wheel>.partial` before the first file and `<wheel>` after the last. A
    wheel with the second is not unpacked again. With the first, the next install writes
    over what it finds; without it, a file already there belongs to something else and
    the install fails.
  - The second record says what was installed: the name, the version, the sha256 and
    where it came from (`lock <url>`, `index <url>` or `editable <directory>`). Nothing is
    pinned beyond that: a later install resolves again.
  - A package lives in the layer it was installed in: a subagent sees what its parent
    had at spawn, and what it installs reaches the parent only by merge.
  - The whole wheel is in memory while it is downloaded, sent and unpacked; its files are
    written one at a time.
  - Wheels the lock file marks as shared libraries (`install_dir: "dynlib"`, such as
    `libopenblas`) go into `site-packages/.shared-libraries`, with the same records. Once
    that exists the interpreter shows it at `/usr/lib`, where the release puts such
    libraries and the first directory of its `LD_LIBRARY_PATH`, so the dynamic linker
    finds them by name. A library loads only when a program opens it or a loaded library
    needs it. A wheel may carry its own libraries (scipy's OpenBLAS in `scipy.libs`),
    found through the run path.
- **Shared libraries and memory:** the dynamic linker reads a library whole, through the
  filesystem backend in bounded pieces, and compiles it. The compiled module keeps a
  copy of the bytes until the interpreter is dropped at the end of the run. So the
  memory limit of 7.1 covers the interpreter's memory and the loaded libraries together.
  A library the limit has no room for is not read; Python sees a failed load and the run
  ends as the memory limit.
- **Compiled packages by host:** in the browser, Node and Deno, compiled extension
  modules load at run time. Cloudflare does not compile WebAssembly at run time, so
  compiled packages must be declared in the build manifest and bundled precompiled;
  installing an undeclared one fails with `package_not_bundled`.
- **The second loading path, on Cloudflare** (V10):
  - the build is given the compiled packages' names, checks each wheel against the lock
    file, and makes each of its shared libraries a module of the Worker, compiled by the
    platform at load;
  - before a program runs, the libraries of every built-in package installed in the
    calling layer are loaded from those modules and registered under the paths Python
    will ask for, linked against the interpreter alone; Python never reads their files;
  - the build refuses a library that takes the address of a function the interpreter
    does not have as WebAssembly, since that would need run-time compilation;
  - a package's Python files are installed by `install` as on every host. A compiled
    package that is not built in is refused before any download. The shipped build has
    numpy.
- **Each run is a fresh interpreter** (D11). Startup cost is paid every run.

### 7.3 Host profiles

| | Browser | Node, Deno | Cloudflare |
|---|---|---|---|
| Agent runs in | App origin, in a Worker | Main process | Agent Durable Object |
| Workspace realm | Worker on a separate sandbox origin, no-network content security policy | Child process under the runtime's permission model | Durable Object facet loaded with outbound network disabled |
| Tool binaries | Fetched by the agent, passed to the realm | Read by the parent, passed to the realm | Bundled at build time |
| Executors in v1 | Shell, QuickJS, Pyodide, WASI tools | Shell, QuickJS, Pyodide, WASI tools | Shell, QuickJS, Pyodide |
| Compiled Python packages | Installed at run time | Installed at run time | Declared at build time |
| Event log | SQLite on OPFS, app origin | SQLite file | Agent object's SQLite |
| Transport | `postMessage` | Process channel, WebSocket | RPC, hibernating WebSocket |
| Wakeups | Timers while open | Timers | Alarms |

Every host assembles the same `Session` with the same function, and its realm runs the
same realm code. What differs is opened by the host: databases, transport, egress proxy
and where the build's files are read from.

The browser profile, as built:

- **Three contexts.** The page on the app origin shows the web client and supervises the
  other two. The agent is a Worker the page starts. The realm is a Worker started by a
  hidden frame served from the sandbox origin (a Worker has the origin of the document
  that starts it). The page hands the agent and the frame the two ends of one message
  channel, then stays out of their traffic. The frame listens only to the page that
  embeds it, on its app origin. The server gives the agent the configuration and the
  `/self` sources as files of the app origin. The agent starts one more Worker of its
  own, on the app origin, for program hooks (H3): it is handed QuickJS's bytes, and
  its script is served with a policy that lets it connect to nothing.
- **Storage.** SQLite compiled to WebAssembly on OPFS, with the virtual file system that
  keeps a pool of synchronous access handles (needs neither cross-origin isolation nor
  `SharedArrayBuffer`). The agent holds the event log and project memory in the app
  origin's private files; the realm holds the workspace in the sandbox origin's. One tab
  holds a session at a time; a second tab cannot open the files and says so. The log's
  directory names the session it is of: served under another name, the page opens nothing
  and says to serve the first name again or clear the site's data. The page
  asks the browser once to keep the app origin's storage (`navigator.storage.persist()`),
  which the browser may refuse. A write the browser refuses for want of space fails
  saying so, not as SQLite's "disk I/O error".
- **The realm fetches nothing.** The agent fetches the SQLite, QuickJS and Pyodide
  binaries and the TypeScript compiler from the app origin and transfers them with the
  message that starts a realm. Pyodide's loader reads two files by itself before it is
  handed the checked bytes; those reads are answered with nothing, and every other
  `fetch` is refused by name before the policy refuses it.
- **Kill and recovery.** The hard kill (7.1) is the frame terminating the realm's Worker;
  the next Worker opens the same database. A page reload, or the agent's Worker ending,
  is a restart: the agent recovers from its log as on Node (K1, K2). The page restarts a
  failed agent Worker at most three times in a row without it having run for a minute
  with the session open.
- **The client protocol (21.4) over `postMessage`**, with the same codecs as over HTTP;
  the web client's views are the same code on both transports.
- **TypeScript in programs.** Node strips types with its built-in parser; the browser
  realm uses the same parser, `amaro`, as a pinned dependency.
- **Serving.** Each origin is a fixed set of files with the headers of section 11.
  `fwa-browser serve` builds them in memory and serves the two origins at two addresses;
  one address for both is refused, in development too.

The Cloudflare profile, as built and run in local workerd ([STATUS](STATUS.md#cloudflare-host)
says what is verified):

- **One Durable Object per session.** Its SQLite holds the event log and, under a prefix,
  the project memory's tables ([a departure from 22.8](STATUS.md#cloudflare-host)). Timers
  are kept in memory and the object's alarm is set to the earliest of them and of the
  sockets' deadlines to present the token, so an evicted object is started again, and
  starting is recovery. An alarm opens the session only in an object that holds one; an
  instance without the session open never puts off or deletes an alarm an earlier one
  set. The object is named by the session's name, which creates it; the agent's Worker
  names one only for a request carrying the session's ticket (21.4), so a caller without
  the client token creates no object.
- **The workspace realm is a facet of the agent object.** The agent's Worker hands the
  workspace Worker's modules to the Worker loader with `globalOutbound: null` and no
  bindings; its `Workspace` class runs as a facet with its own database. The channel is
  one WebSocket the facet answers, carrying the realm protocol. The realm refuses to
  start unless it has no bindings and the platform refuses it the network (S6). The hard
  kill is aborting the facet.
- **No Node compatibility, and a stand-in `location`** (V10). The workspace Worker is
  loaded without Node's interfaces (the interpreter's loader would otherwise take it for
  Node) and with a global `location` that the loader resolves its files against and
  reads nothing through. The agent's Worker, vendor SDKs included, also runs without
  Node compatibility.
- **Binaries are modules of the Worker.** QuickJS, the interpreter, the type remover
  (amaro's WebAssembly, extracted by the build) and the built-in packages' compiled
  libraries are compiled by the platform at load; the build checks each against its pin,
  since the Worker has no bytes to hash. WASI tools and the TypeScript indexer are not in
  this manifest: `run_command` is not one of its tools, and the compiler's source would
  not fit the workspace budget beside the interpreter. `typecheck` stays a tool whose
  description and every call give why it does not run here (30.3).
- **The egress Worker** is the relay's code served to one caller, the agent object, by
  service binding. It holds the secrets as bindings; the agent's Worker has none.
- **Clients** speak the protocol of 21.4 over WebSockets the agent object accepts for
  hibernation, one call or answer per message, with the browser host's encodings. A
  socket's follows are kept in its attachment; an instance that did not serve them tells
  the client they ended, so it follows again (A4).
- **A deployment** is two Workers, each a directory with its `wrangler.json` and its
  modules as built (`deploy-cli.ts` writes them; [USAGE](USAGE.md#other-hosts)).
  - The egress Worker is deployed first and has no address: no `workers.dev`, no preview
    address, no route. It holds the configuration's secrets and its own token.
  - The agent's Worker has the session object's class (SQLite storage, by migration), the
    Worker loader, the service binding to the egress Worker, the web client's static
    assets, and the address clients use (`workers.dev` or a custom domain). It holds the
    client token and the egress token, and refuses every session if the client token is
    shorter than 32 characters.
  - Both are given the configuration as a variable. Wrangler deploys neither without its
    secrets, so each is first deployed with them in a file. Logs are the Workers' console
    lines, kept by Workers Logs.
- **The platform's limits** (128 MB per isolate, CPU time, startup time) are not enforced
  by local workerd, so they stay unverified until the host is deployed (V10). The
  deployment's dry run checks each Worker's size, at most 64 MiB before compression.

The wasmtime profile (P5, a stretch), as built:

- **Two components.** The agent and the realm are each built from the same TypeScript
  into a WebAssembly component (ComponentizeJS, which embeds SpiderMonkey), each in its
  own wasmtime store. The worlds are in `packages/hosts/host-wasmtime/wit/world.wit`.
- **The workspace through the host.** The agent imports `realm`: the host starts a realm
  component and carries the realm protocol's lines both ways, so the channel of section
  5 is a WIT import. Each component imports `sql` (SQLite files the host keeps) and may
  open only its own: the agent its event log and project memory, the realm its
  workspace. Schema and batching are those of every host.
- **The network.** Only the agent's world has wasi:http, held only by the egress proxy's
  transport. The realm is built without HTTP and imports none. Neither gets a directory,
  an environment variable or a socket. A `secrets` import answers only for the variables
  the host was told to pass.
- **Executors.** The engine inside the components has no WebAssembly API, so no executor
  runs: programs end as killed with the reason, and a program hook stops the opening.
  Typed file tools, the shell's built-ins and git work.
- **The host** is a Python program on wasmtime's bindings
  (`packages/hosts/host-wasmtime/host/host.py`). It compiles each component once and
  keeps the compiled form beside it.

### 7.4 The shell

The shell is one more executor on the workspace thread, in TypeScript, with no native
binaries: a command is built in or one of the build's WASI tools (D5). It is on only
when configuration turns it on (T8); a role that lists `shell` while it is off is a
start-up error.

- **Command language:** words with single and double quotes and backslash escapes;
  `$NAME`, `${NAME}`, `$?` and `$(command)`; `NAME=value` before a command or alone;
  pipelines; `&&`, `||`, `;`, new lines and `!`; comments; the redirections `<`, `>`,
  `>>`, `2>`, `2>>`, `2>&1` and `>&2`; here-documents (`<<WORD`, `<<-WORD`, a quoted
  word for a literal body) and here-strings. An unquoted value splits at white space;
  an unquoted pattern matches file names and stays as written when nothing matches.
- **Not in the language:** loops, conditions, functions, subshells and groups,
  background jobs, backquotes, arithmetic, the `${NAME:-...}` forms, positional
  parameters and other file descriptors. Each is refused by name with a pointer to
  `run_code` and `run_python`; none is run as something else (principle 1).
- **Commands:** `cat`, `ls`, `pwd`, `cd`, `mkdir`, `rm`, `rmdir`, `mv`, `cp`, `touch`,
  `tee`, `echo`, `printf`, `head`, `tail`, `wc`, `grep`, `find`, `sort`, `uniq`, `cut`,
  `tr`, `sed`, `xargs`, `seq`, `test` and `[`, `true`, `false`, `:`, `export`, `unset`,
  `env`, `basename`, `dirname`, `which`, `type`, `command -v`, `exit` and `help`. Each
  is a familiar subset of its POSIX namesake. An unknown option is an error, never
  ignored. Regular expressions are JavaScript's.
- **Tools:** a command name is looked up among the built-ins, then in the table of WASI
  tools the host gave the realm at start.
  - There is no `PATH`, and nothing in the workspace is run by name: a file the agent
    wrote is data, whatever its name or content.
  - The table is fixed by the build: each binary is built from pinned source by a recipe
    in the repository, committed with its hash (S8), named in the manifest (section 16),
    and checked against its hash when the realm starts; a mismatch stops the realm. The
    agent cannot add to it. v1 ships `awk`, `diff` and `sqlite3`. `diff` is written in
    this repository, since no diff under a permissive licence was found that runs on WASI.
  - A tool gets the command's arguments, the shell's variables with `PWD` as its
    environment, standard input and both output streams, so it fits in a pipeline or
    under a redirection like a built-in. It runs to its end before the shell goes on.
  - `which`, `type` and `help` name the tools.
- **A tool without the shell:** `run_command` runs one WASI tool as a program of its own
  (`Program` kind `Wasi`: tool name, arguments, standard input), each argument as given,
  so an awk program or an SQL statement needs no shell quoting. The shell need not be on.
- **What a tool is given (WASI 0.1):** arguments, environment, the three standard
  streams, one preopened directory `/` that is the same narrowed view as any program
  (L1), `/dev/null`, and a clock and random numbers from the run's seed. The working
  directory is `PWD`: a small shim enters it before `main`, and exits with status 126 if
  it cannot. File data moves in pieces of at most 64 KiB. An open file is its path. There
  are no sockets, processes, signals, links or waiting: those calls answer "not
  supported", and the tools are patched so that what needs them (`system()` and command
  pipes in awk, `.shell` and `.system` in sqlite3) says so.
- **Files:** a command reads a piece at a time and a redirection writes straight to the
  file, so a file is held whole only when the command needs all of it (`sort`, `sed`,
  `tail`), within the memory ceiling. Data between pipeline stages is held, within the
  same ceiling.
- **Limits:** the same three as any program. The shell runs to its end on the workspace
  thread without waiting, so a kill takes effect only between programs and its time
  limit ends a long run. Once a WASI tool runs, only the hard kill ends it (7.1).
- **Paths:** the same narrowed view as any program (L1).

### 7.5 Git over HTTPS

Two tools, `git_fetch` and `git_push`, in TypeScript with no git binary and no git
library: a library would open its own connections and read the machine's git
configuration and credential helpers, around the egress proxy (section 24). Like
`install` (7.2), each has two sides.

- **Agent side.** Git's smart HTTP protocol through the egress proxy's fetch for the
  calling role: version 2 (`ls-refs`, `fetch`) to fetch, `git-receive-pack` to push. A
  remote is `https://host/path`; one carrying a user name, password or token is refused
  when parsed, since the proxy attaches the credential (24.3). No redirect is followed
  and no older protocol accepted. One answer, and one pack sent, is at most
  `git.maxPackBytes`. A fetch asks for `git.fetchDepth` generations.
- **Workspace side.** The realm checks the pack and writes the newest commit's tree into
  a directory that must not exist yet: no history, no `.git`. A symbolic link becomes a
  file holding its target and a submodule an empty directory; the result lists both. A
  push builds one commit from the directory's current content, on the commit it was
  fetched at or last pushed, with the configured `git.identity` and the tool call's time.
- **Read-only zones (18.4, 30.1).** A fetch is refused before asking the remote when a
  file of the commit could land in a read-only zone under the directory. A push is
  refused when its commit would add, change or remove a file in one, as a backstop to
  the filesystem's own refusal.
- **A fetched pack is hostile input.** Its checksum, every object id, every size before
  inflating, delta chain depth and every tree name are checked, and the whole tree is
  planned before the first file is written. A name that is `.git` in any letter case,
  `.`, `..`, empty, or holds a slash fails the fetch. Each failure is typed and leaves
  no partial directory.
- **What a commit id proves.** Git names objects by SHA-1, computed here to
  interoperate. The files written are those the remote named; that is no proof against
  a remote that prepared two contents with one name.
- **No forced push, and no moving a branch the push did not make**
  ([SECURITY-REVIEW L1](SECURITY-REVIEW.md#l1-git_push-moves-any-branch-that-is-where-it-was-fetched-low-fixed)).
  The ref update carries the branch's expected id. A missing branch is created. An
  existing one is updated only when an earlier push from the same directory created it
  and it is exactly at the commit last pushed, so the fetched branch, or anyone else's,
  is never moved. Anything else is a typed failure, with no option to override.
- **Crash-only (section 23).** A fetch is one filesystem transaction: after a kill the
  directory is absent or complete. Before a pack is sent, its commit is recorded in the
  layer; a push repeated after a kill or a lost answer finds the branch at that commit
  and reports success without sending.
- **Where a directory came from** is recorded under `/.agent/git` of the same layer,
  keyed by the directory's path (not inside it, where it would join the next commit). A
  moved directory is no longer known.
- **What the egress rules can express.** A rule sees method and path. Both tools start
  with `GET /owner/repo.git/info/refs`; a fetch then posts to
  `/owner/repo.git/git-upload-pack`, a push to `/owner/repo.git/git-receive-pack`. Rules
  can allow fetching and deny pushing, but cannot protect one branch, which is in the
  request body; that needs the hosting service or the token's scope.

### 7.6 npm packages

`npm_install` puts a project's npm dependencies into its `node_modules`. It extends the
`install` of 7.2 to npm and has the same two sides, and like the git tools (7.5) it uses
no npm binary and no npm library: those would open their own connections, read the
machine's `.npmrc` and run install scripts. The parts that are plain computation
(versions and ranges, `package.json`, lock files and packuments, the layout, tarballs)
are the pure package `npm`.

- **What is installed.** The `dependencies`, `devDependencies` and
  `optionalDependencies` of the directory's `package.json`, as `npm install` installs
  them, with the peers npm 7 and later installs.
  - *With a lock* (`npm-shrinkwrap.json`, else `package-lock.json`, versions 2 and 3):
    the lock decides each package's place, version and integrity. A lock written for
    other dependencies than `package.json` lists is refused as stale, as are entries
    that link to the project's own folders (npm workspaces, `file:`), and a version 1
    lock.
  - *Without one:* ranges are resolved against the registry's packuments with the
    package's own semver matcher, and the tree is laid out as npm lays it out: each
    package as high in `node_modules` as it can go, nested under the package that needs
    it only where another version holds the higher place. The order npm places packages
    in decides which version takes the higher place, and is followed: shallowest first,
    then by place. A peer goes beside the package that needs it; a bundled dependency
    comes in its package's tarball and is not looked for.
  - *Bundles.* A package with `bundleDependencies` brings them in its tarball, with what
    they need, under its own `node_modules`, and what its tarball holds there is known
    only once it is unpacked. As npm does (arborist unpacks such a package first and
    keeps its bundle in place of what it resolved), a package the plan puts at or inside
    a place the bundle filled is left as the bundle has it, neither fetched nor placed,
    and said; one the bundle lacks is placed as resolved. What is nested in a package
    is fetched only once that package is in place.
  - The tree resolved without a lock is kept beside the records (below), with a hash of
    the registry and the dependency lists it came from. An install from the same lists
    places that tree without asking the registry again, as npm would from the lock it
    writes.
- **Left out, and said.** Optional packages built for other systems (`os`, `cpu`) are
  laid out, so the tree is npm's, then left out with what only they need: they are
  native binaries the sandbox cannot run. Dependencies from git, a file or a URL are
  left out by name. Executables are not linked into `node_modules/.bin`, since the shell
  runs no program by name (7.4); the result names the packages that declare some.
- **No install script ever runs.** A package with a `binding.gyp`, `gypfile`, or an
  install script that runs `node-gyp`, `prebuild-install` or the like builds or fetches a
  native addon; the result names it as not usable. One with other install scripts is
  named as perhaps working without them.
- **Agent side.** The registry is `npm.url` in the configuration; there is no default,
  and with `npm` set to `Off` the tool is refused with a typed denial. Every packument
  and tarball is fetched from that registry, whatever registry a lock names, with the
  egress proxy's fetch for the calling role, so the egress rules decide whether the role
  may install and every request is recorded (24.5). Tarballs are fetched eight at a
  time and checked against the lock's or packument's integrity, the strongest digest it
  gives (SHA-512 normally, a SHA-1 `shasum` for old packages).
- **Workspace side.** The realm checks each tarball again, decompresses it and reads it
  as npm does: the first part of every path dropped, links and special files left out
  and named, and a name that would leave the package's folder a failure. Each package
  is one filesystem transaction: after a kill it is absent or whole. A package placed
  again replaces what an earlier install put there, with everything nested in it;
  something at that place that no install put there is not touched, and the install
  fails.
- **Read-only zones (18.4, 30.1).** The install is refused before anything is fetched
  when a read-only zone could lie under the directory's `node_modules`, or the role may
  not read its `package.json` or lock.
- **Records.** What was placed (name, version, integrity, where it was fetched from,
  files, bytes, scripts, executables, the packages its bundle brought) is recorded under
  `/.agent/npm/<hash of the directory>/`, one file per package, not in `node_modules`,
  where programs that list it would find it. The next install keeps what is in place as
  the plan wants it, takes out what the plan no longer has, and places the rest; an
  install that stopped part of the way through continues from there.
- **Limits.** `npm.maxPackages` (packages one install may place), `npm.maxDownloadBytes`
  (all packuments and tarballs together) and `npm.maxUnpackedBytes` (the files of
  `node_modules`, counted from what is already there) each end an install with a typed
  failure saying how far it got; every file is also within the filesystem's
  `maxFileBytes`, and the whole install within the tool deadline. A large install makes
  one request a package and one a packument, so the role's egress request budget must
  have room for it (about 2,000 for prettier's 1,034 packages).
- **What the egress rules can express.** A rule sees method and path: `GET /<name>` for
  a packument (a scope's slash is not encoded, since the proxy refuses an encoded
  slash) and `GET /<name>/-/<file>.tgz` for a tarball. Rules can allow the registry or
  some scopes of it, not some versions.
- **Secrets in responses.** The proxy redacts a secret's value wherever a response holds
  it (24.3); a packument is a large text, so a secret whose value is a common word would
  corrupt it. Secrets are long random values in practice.
- **Not built.** npm workspaces, `file:` and git dependencies, the `.bin` links and
  `overrides`. The test runner finds what is installed by Node's resolution (18.3 step 5).

## 8. Agent core and its imperative shell

### 8.1 Events

`user_message`, `model_call`, `assistant_message`, `judge_message`, `hook_call`,
`hook_verdict`, `egress_hook`, `decision`, `decision_settings`, `tool_call`,
`host_call`, `tool_result`, `tool_outcome_unknown`, `policy_denied`, `egress_request`,
`limit_reached`, `loop_detected`, `compaction`, `epoch_start`, `layer_changed`,
`workspace_moved`, `spawn`, `mail_in`, `mail_out`, `plan_changed`, `plan_released`,
`goal_set`, `goal_unmet`, `skill_loaded`, `sandbox_notice`, `checkpoint`,
`process_killed`, `stopped`, `error` (`core/src/agent/events.ts`). Bug records (18.1)
and proposals (18.3) are kept in the session's store, not in an agent's log.

Every decision the core makes is an event, so `apply` decides nothing: a requested model
call is `model_call`, a requested hook `hook_call`, a tool call from a running program
`host_call`, and a snapshot or rewind that moves the agent to another layer
`layer_changed`. Other actors have their own events:

| Actor | Events |
|---|---|
| Workflow | `workflow_started`, `node_preparing`, `node_started`, `node_succeeded`, `node_failed`, `node_skipped`, `node_cancelled`, `workflow_finished`, `workflow_grown`, `workflow_halted` |
| Project memory | `fact_asserted`, `fact_verified`, `fact_superseded`, `fact_retracted`, `predicate_registered` |
| Directory | `conversation_recorded`, `link_recorded` |

Every `tool_call` records its caller: the model, a code-mode execution, or the core itself
(`System`, with its purpose). Stream deltas go to clients; only final messages are
persisted.

### 8.2 Core

- `step(state, message) -> { events, effects }` decides.
- `apply(state, event) -> state` evolves. State is the fold of `apply` over the log.
- **Messages** (inputs): `UserMessage`, `UserGoal`, `StopRequested`, `CancelRequested`,
  `ModelChanged`, `DecisionSettingsChanged`, `DeletionRequested`, `SandboxNotice`,
  `WorkspaceMoved`, `ModelResult`, `JudgeResult`, `ToolResult`, `HookVerdict`,
  `EgressHookVerdict`, `EgressResult`, `WorkspaceResult`, `Mail`, `EffectFailed`,
  `Resumed`. Each carries its own timestamp and ids.
- **Effects** (outputs): `CallModel`, `Judge`, `RunTool`, `RunHook`, `RunHookCommand`,
  `Egress`, `WorkspaceOp`, `SendMail`, `SpawnAgent`, `RecordLink`
  (`core/src/agent/protocol.ts`). Each carries an idempotency key and a deadline (K4), and
  says whether an answer is awaited: an awaited effect is answered by a message; a
  detached one is complete once delivered, and only a failure comes back. What a crash
  does to each is the actor contract (8.4).
- Both sets are closed. Every effect names the messages that may answer it, failure
  included. A message the current state does not expect is an error.

### 8.3 Imperative shell cycle

1. Take the next message from the durable mailbox by priority (interrupt, next,
   later). A message is in the mailbox only once committed (K3).
2. The state is the fold of the log: rebuilt on start, from the latest checkpoint, and
   then advanced by folding each step's events.
3. Call `step`.
4. Commit the returned events and effects in one transaction (D17). The in-memory state
   moves forward only after the commit, so it is never ahead of the log.
5. Perform each effect through its port. Every outcome becomes a new message.

The imperative shell never chooses a tool, interprets a result, or retries by a
different route.

### 8.4 The actor contract

Agents, workflows and the directory are actors (`core/src/agent/actor.ts`), each driven
by one `ActorRunner` (`runtime/src/session/runner.ts`). What a host's runtime promises
them, and what the core may rely on, is this, and nothing more:

- **One step at a time, committed first.** `step` handles one message to completion. Its
  events, its effects (the outbox) and the removal of the message from the mailbox are
  one transaction; no effect is performed before that commit. A crash before it loses
  the step and keeps the message; a crash after it keeps both.
- **Mail exactly once.** A message is in a mailbox only once committed, and is taken
  once: a crash cannot lose it or hand it over twice.
- **Order per sender only.** Within one priority, messages from one sender arrive in
  the order sent. Nothing is promised across senders.
- **One selective receive.** `accepts(state, priority)` is the only way an actor
  declines a message: while it refuses `Later`, `Later` messages wait and the others go
  past them. No other filtering of the mailbox exists.
- **Awaited and detached effects.** An awaited effect is answered by exactly one message.
  On every start, `Resumed`, listing exactly the awaited effects committed and not yet
  answered, is put in the mailbox at interrupt priority in the transaction that marks
  them reported, so a crash after it neither loses the list nor repeats it. A detached
  effect is done once delivered: mail and directory records are delivered and marked
  done in one transaction, and any other detached effect a crash left undelivered is
  performed again, under its id and in commit order, before the actor takes a new
  message.
- **Steering does not abort.** `Interrupt` and `Next` messages are taken while a turn
  runs, but none of them aborts a call in flight: an interrupt only keeps the tool calls
  not yet started from running (`/interrupt`, 30.6). A stop or cancel abandons what is
  in flight (8.6).
- **Every halt reports, durably.** A fault in `step` (K6) or a log that keeps failing to
  load (K7) halts the actor for good. The halt, its final event (`stopped`, or
  `workflow_halted` for a workflow), the directory's record of how it ended, the cancels
  of its running children and its report to whoever spawned it are committed in one
  transaction, and the halt is marked in the store, so a crash after it neither loses
  the report nor halts the actor a second time; an actor found halted on start sends
  only what its report still owes. A spawner whose child halts is always told.
- **The imperative shell reads state only to perform.** The runner reads an actor's
  state only to build the effects it performs and the report of a halted actor; it never
  decides from it.

`runnerConformanceCases` (`runtime/src/conformance/runner.ts`) checks this contract on
each host's store, killing a test actor before and after commits and in the middle of a
pump. `runnerConformanceCasesApart` checks it with each actor on a database of its own,
as one Durable Object per agent would keep them: no transaction spans two databases, so
mail is posted in the recipient's with a record of its id, settled in the sender's
after, and delivered at least once; the record turns a second delivery away.
[STATUS](STATUS.md#the-actor-contract) says where both run and what breaking the runner
shows.

### 8.5 What the core decides across a turn

```mermaid
flowchart TB
  accTitle: What the core decides across a turn
  accDescr {
    A user message or mail makes the core assemble context from the current epoch and request a model call.
    On the model result the core records the final message. For each tool call in it, it checks policy and requests the hooks, then the call: read-only calls together, mutating calls one at a time in order.
    A spawned child reports later through the mailbox.
    On each result the core checks run bounds, loop patterns and the compaction threshold, then requests the next model call or stops.
    A refusal, token cutoff, empty answer or inconsistent tool stop fails the turn.
    A complete text answer leads to acceptance checks, then the stopping hooks may deny completion (26.3).
  }
  input["User message or mail"] --> context["Assemble context from the current epoch"]
  context --> request["Request a model call"]
  request --> result["Model result: record the final message"]
  result -- "tool calls" --> tools["Per call: check policy, request the hooks, then the call. Read-only calls together; mutating calls one at a time, in order"]
  tools --> answer["Tool result; a spawned child reports later by mail"]
  answer --> checks{"Run bounds, loop patterns, compaction threshold"}
  checks -- "go on" --> request
  checks -- "stop" --> stopped["Stopped"]
  result -- "refused, incomplete or invalid" --> stopped
  result -- "complete answer" --> done["Completion: acceptance checks, then the stopping hooks (26.3)"]
```

The agent counts reported usage even when a refusal or a token limit ends the reply.
It runs none of that reply's calls. Each reply owns its tool results so a provider can
reuse a call ID in a later reply without changing earlier history. A summary must be a
complete text answer before it can replace the prior context or switch models.
A judge's verdict has the same requirement.

### 8.6 Recovery

On start, the imperative shell folds the log and delivers a `Resumed` message listing
the awaited effects committed but never answered. The core decides each:

- a model call is reissued with its original idempotency key and the model recorded
  by `model_call`, including its limits and prices, even when role defaults changed.
  Current access rules and live fact queries still apply when building the request.
- a `tool_call` without a result gets `tool_outcome_unknown`, and the model is told to
  verify state before continuing;
- a program run is recorded as `process_killed` and started again; the calls it makes that
  were answered before return their recorded results (D37, section 10);
- a judged acceptance check is asked again under its key;
- a snapshot, rewind or fork is asked again under its key, and the workspace answers as
  the first time (6.2);
- a hook is asked again from what its `hook_call` and gate recorded (`asked`: `Program`;
  `Decision` with `alongside`, the decision hooks asked in the same request; `Command` with
  the agent's `layer` then; or `Unrecorded`), not from the decision settings or the layer at
  the restart.

On recovery the runner checks the sequence of rows from the latest checkpoint, compares
each decoded event's sequence, time and kind with its row and checks that a checkpoint's
saved sequence matches its own. A newer event schema in that window refuses startup before
the recovery counter advances. An older build must not write a halt into a newer log.

A log that cannot be folded fails the start; after the configured number of attempts at that
position the actor halts and is reported for (K7), and the rest of the session runs on.
Only a halt report may use a partial fold. If the checkpoint itself is unreadable, the
runner reads its predecessors for that report, stopping at the first unreadable row.
An outbox payload must match its row's ID and mode before settlement or dispatch. A
mismatch fails normal startup. Once halted, the runner leaves malformed entries in place
and can still deliver valid detached reports.
The runtime checks whether the runner halted even if recovery could only restore the
initial state. It refuses new messages before storing images or queuing work.
`Session.send`, `sendIn`, `sendWithImages` and `sendGoal` return a result for admission.
Callers wait for a turn only after successful admission.

Events, mailbox messages and outbox effects share one wire version, and older text
is read through pure upgrades, one step per version (X16;
`codec/src/wire/domain.ts`). The outbox records no version, so every step runs on an
effect and adds only what is missing:

- version 5 gave a write or edit its read guard; an older one is read as `Unguarded`,
  as it was made;
- version 7 added the read-only zones; an older one has none;
- version 11 gave a model call the tools decided at commit; an older one has none, and
  is re-issued from `Resumed`, never performed as read;
- a judge's request has carried its objective since version 1 with no new version, so a
  judge left waiting by an older build does not parse.

In the log, version 9 added `asked` to `hook_call` and to each gate in a checkpoint; an
older log loads as `Unrecorded`, which builds the request from the state at the
restart. Version 10 added `modelCalls` to a checkpoint's state, so that a late answer is
priced at the model it was sent to (R1); an older checkpoint holds the call its phase
awaits.

When an awaited effect's deadline passes, or its agent stops, the imperative shell
abandons the work: an open model request is aborted and not retried. An answer that
still arrives is recorded as late. The first final model result closes the outstanding
call. A completion counts its tokens and cost even after expiry. A provider failure
closes it without model spend. Duplicate and unknown model replies produce
`LateAnswer` without another charge. Network receipts on that first result, and on
tool and egress replies that outlive their slots, still count toward reopened budgets
(E9). This accounts for delivered receipts locally. A retry can incur remote charges
if a provider does not honor the key. See the [recovery checks](../CONTRIBUTING.md#model-recovery-and-budget-accounting).

## 9. Multi-agent, context and providers

### 9.1 Multi-agent

- Tools: `spawn`, `spawn_workflow`, `plan`, `send`, `wait`, `cancel`, `list_agents`,
  `diff_child`, `merge_child`. Workflows and plans are section 20.
- A child has its own log, context, mailbox and workspace layer. It inherits narrowed
  policy grants and an explicit share of the parent's tokens, spend, turns and wall time.
  Tokens and spend given to a child are set aside and count against the parent's bounds
  until the child reports what it used. Turns and wall time are narrowed, not set aside:
  a child cannot get more than its parent has left.
- An agent that stops while its children run cancels them, and a delegated agent
  reports the budget still set aside for them as used. A cancelled child stays
  `Cancelling` until its report arrives, so its use is counted.
- Mail starts a turn only for an agent that has not started, or a root agent that
  completed its last turn. An agent stopped for any other reason stays stopped: a
  child's report is recorded for its usage only, other mail is refused. Mail cannot be
  sent to a child that has ended.
- Input arriving while a model call is in flight has not been seen by the model. A turn
  does not end, and a summary does not cut, until a model request has included it.
- Completion arrives in the parent's mailbox as a result summary and a layer id to diff
  or merge.
- Spawn depth, spawn count and budgets are configured. Exceeding one ends the
  subtree with a reported error.
- On Cloudflare, one Durable Object per session holds all its agents (7.3), and clients
  connect over hibernating WebSockets. One object per agent is not built: mail between
  agents would cross storage, and would be delivered at least once rather than exactly
  once (8.4; [the research](../reports/Actor%20model%20for%20agents.md)).

### 9.2 Context management

- **Prefix:** tools, then system prompt, then messages. Mid-session instructions are
  appended as messages.
- **Deferred tools:** only core tool schemas load up front; the rest load through tool
  search or code-mode discovery.
- **Compaction (C3):** at the configured threshold the core requests a structured
  summary (goal, decisions, files touched, open work, state) and starts a new epoch.
  - *Summarise-with-recall:* the configured recent rounds are kept verbatim, and a
    `recall` tool searches the stored history.
  - *Handoff:* the summary is written to a plan file and a fresh session starts. It is a
    new epoch of the same session (same log, budgets and bounds), with none of the
    earlier conversation and no round kept verbatim.
    - The summary request asks for a plan (goal, done, decisions, next steps, state).
    - The core writes the reply to `<agent id>.md` in the configured plan directory, so
      parent and child plans never meet in a merge. The write is the core's own, not put
      to policy; if it fails, the agent stops with the failure.
    - The new epoch is shown the plan and its path, and told to keep the file current.
    - Every role must be allowed to write under the plan directory, or the configuration
      is refused at start.
  - Summarise-with-recall states how many rounds are kept; handoff states the plan
    directory. Neither accepts the other's setting.
- **Memory (C6):** configuration names a memory directory or says there is none.
  - With one, its `MEMORY.md` is read at the start of every epoch and shown as data,
    after the project instructions. When it cannot be read, the model is told why (at
    first, that it does not exist).
  - `memory_read`, `memory_write`, `memory_list` and `memory_remove` work on files
    directly in that directory, named by one plain file name. Each is an ordinary file
    operation, so policy, hooks and layers treat a note as any other file.
  - A role with a memory tool but no memory directory, or no write access to it, is
    refused at start.
- **Accounting:** provider-reported usage is the only source for thresholds.

### 9.3 Providers

- The core speaks one internal message format. Each adapter translates to and from its
  API. A feature it lacks fails the call as `UnsupportedCapability`. The [model source](USAGE.md#model-sources)
  selects the protocol. The adapter, role policy and credential binding use the same resolved
  host and path. A custom base URL is part of the durable model identity.
- Vendor-specific reasoning content (Claude thinking blocks, OpenAI reasoning items) is
  stored opaquely in the event log and replayed only to the vendor that produced it.
- Caching differs by vendor (explicit breakpoints versus automatic prefix matching). The
  append-only, stable-prefix rule (C1, C5) serves both.
- Provider and model are set per role in configuration. Only the user can change either
  mid-session, which starts a new epoch from a summary. The agent cannot (A8).
  - The choices are the models the roles name, of any provider this host has an adapter
    for and that the main agent's role may reach. An egress rule must allow the POST.
    Remote sources require a matching key binding. [Local models](USAGE.md#local-models)
    require a keyless route. The Node host maps its reserved policy name to the configured
    loopback port only for a direct model call. Discovery runs before session creation,
    and a resumed local session keeps its selection. A switch reaches no host the role's
    rules do not allow.
  - A choice is named by its model name, or as `provider/model` when two providers have a
    model of that name. A name that still matches two settings is refused as unclear.
  - The model in use writes the summary, over its own conversation and reasoning. The new
    model starts from the summary and is sent nothing the old one said. Context assembly
    also drops any reasoning part of another vendor, whatever the log holds.
  - The `ModelChanged` epoch carries the whole model: provider, name, limits and prices.
    It replays on reopening. Calls are priced at the model that made them, so the new
    prices apply from the switch.
- A decision model (section 27) is not a provider. It produces no message, and nothing
  it answers chooses a provider or a model.

## 10. Code mode

The model gets one tool, `run_code`, taking JavaScript (TypeScript accepted by stripping
types). The code runs in QuickJS inside the workspace and sees a generated `tools`
object.

- **Stubs:** each code-callable tool becomes a typed async function with its description
  as a doc comment, an input type from its schema, and a return type (T5), written as
  `.d.ts` files to a read-only mount, `/tools/<source>/<tool>.d.ts`.
- **Discovery:** the model reads the stubs with the ordinary file tools, or calls
  `tools.search(query)` and `tools.describe(name)`.
- **Dispatch:** every stub is a host function. The call leaves the sandbox, goes through
  policy, hooks, budgets and logging (T3), and the result returns to the code.
  Credentials stay on the host.
- **Results:** the return value plus captured logs. Output above the configured size is
  written to a file and the path returned. A failure inside the code is returned to the
  model as an error result.
- **Replay (T6):** the event log is the journal. Each call from code is a `tool_call`
  event tagged with the execution id, a sequence number and an argument hash. After a
  restart the same code is re-run and logged calls return their recorded results, in
  the order they first returned, whatever order they arrive in. A mismatch between log
  and re-run aborts the run with an error. `Date` and `Math.random` are seeded per run.
- **Concurrency:** read-only tools may be called in parallel from code. Mutating calls
  are applied one at a time in call order.
- **Denials:** a call the policy does not allow returns a typed `Denied` result naming
  the missing rule. The code can handle it or fail.
- **Limits:** host calls per run, wall time and output size are configured. `run_code`
  cannot be called from code.

## 11. Security model

- **Authorisation is the security boundary.** Policy rules, the egress proxy (section
  24) and hooks (section 26), all on the agent side, decide what any call may do,
  however issued. The agent cannot change them (section 25).
- **The workspace realm is the containment boundary** (D10). QuickJS and WASI tools are
  also confined by WebAssembly, but Python in Pyodide can reach its JavaScript host, so
  the realm is built so that escaping the interpreter gains nothing:

| Property | Browser | Node, Deno | Cloudflare |
|---|---|---|---|
| No network | Content security policy on the sandbox origin forbids all connections | Permission model denies network | Facet loaded with outbound disabled |
| No other storage | Separate origin: cannot see the app's storage or keys | Permission model allows only the workspace database and runtime files | Facet has only its own SQLite |
| No secrets | None are ever sent to the realm | None in its environment | No secret bindings |
| No process spawning | Not available to a Worker | Permission model denies child processes and native addons | Not available |

- The browser deployment needs two origins, the app and a sibling sandbox origin, in
  development too.
- The agent treats every message from the realm as untrusted. In particular, the tools
  a program's `tools` object offers are also held on the agent side, and a call from
  code for any other tool is refused there: a program that leaves Pyodide can write any
  request on the realm's channel.
- On Node the realm may read only the host's dependencies, the installed modules, its
  binaries and its database directory (the permission model also governs module
  loading), not the rest of the repository: what the realm can read, an escaped program
  can read.
- No role writes `/self`, `/tools` or `/.agent`, whatever its path rules say; the last
  holds what the host's own tools write (installed packages, fetched directories'
  origins, offloaded output). A program that could write `site-packages` could leave
  code every later Python program in the layer runs, and S10 keeps installing to the
  host-side tool.
- Agents sharing a workspace share a trust domain, tool grants included (D15). The realm
  still allows no code generation from text, so a program cannot leave code behind;
  values it writes onto shared objects can persist.
- Subagents and plugins never hold more policy grants than their parent.
- Model access from the browser is configured as `relay` or `local-key`, with no default.
- Out of scope for v1: side channels between processes in one realm.
- A named sandbox (section 28) adds one boundary: its socket, between its sessions and
  its process. Only its maker can reach the socket (directory mode 0700, socket 0600).
  Its realm is started and confined exactly as a session's own. Its sessions are one
  trust domain (D15).
- Who made a named sandbox is checked, not assumed: before a session joins, a command
  asks or the process serves, the sandbox's directory must be a directory (not a link),
  owned by this user and closed to every other; the directory of sandboxes must be this
  user's or root's, and not writable by others unless sticky. Otherwise another user
  could make the directory first and answer on its socket
  ([C1.1](SECURITY-REVIEW.md#c11-a-named-sandboxs-directory-was-not-checked-to-be-its-users-medium-fixed)).
- `fwa sandbox verify` (30.7) checks a configuration's realm against this table.
- `git_push` moves only a branch a push from the same directory created, since egress
  rules cannot tell creating a branch from moving one (7.5).
- The outbound scan for secret values (E6) is a last check against a mistake, not a
  boundary: it knows a few encodings (as-is, percent, JSON-escaped, hex, base64), and a
  value split or encoded otherwise passes
  ([L2](SECURITY-REVIEW.md#l2-the-outbound-secret-scan-matches-three-encodings-low-open)).
  What keeps a secret in is that no path gives one to the model, the log or the realm
  (E4).
- [CONTAINMENT.md](CONTAINMENT.md) tells an operator what runs in the realm, what cannot
  leave it, where the secrets are, what a configuration must say, and what is not
  protected.

The browser, as built:

- **The sandbox origin's policy.** Every response carries `default-src 'none';
  connect-src 'none'`, no form targets, no base address, and the app origin as the only
  page that may embed it. The frame's document may run its own script and start a Worker
  from its own origin, nothing else. The realm's script is served with `script-src
  'wasm-unsafe-eval'; worker-src 'none'`: it may compile WebAssembly, and may not load
  more script, turn text into code, or start a Worker. `'unsafe-eval'` is not granted;
  Pyodide runs without it.
  The static demo, served with no headers of its own, puts this policy in the frame's
  document; its realm is started from a blob and so may start a Worker from a blob
  (`worker-src blob:`).
- **A Worker is governed by the policy its own script was served with**, not the frame's
  (observed in Chromium), so the realm's containment is on the response carrying its
  script. The realm checks this before opening anything (S6): it requests its own
  origin and tries to turn text into code, and starts only if the browser stopped both
  and reported the policy as the reason. WebKit stops both in a Worker and reports
  neither; where the browser reports neither, the two refusals are taken as the
  policy's, since turning text into code needs no network to fail.
- **The app origin's policy.** Script and Workers from itself only, no text turned into
  code, frames from the sandbox origin only, and connections to itself and the relay
  (`relay`), or to itself and the egress rules' hosts (`local-key`).
- **The origins are checked where they are used.** A configuration naming one origin for
  both does not parse. An origin is HTTPS, or HTTP on the machine itself for
  development. The agent's Worker refuses to open a session on any origin but the
  configured app origin, and the frame and realm each refuse to run on the app origin.
- **The frame is sandboxed** to scripts and its own origin: it cannot navigate the app's
  page, open windows or submit forms.

## 12. Configuration

Every setting below is required and has no default; starting without one is an error
naming the key. Settings marked * are sandbox parameters (3.14): fixed at start and out
of the agent's reach.

- **Models:** provider and model per role; reviewer provider and model; the role that
  judges model-judged acceptance checks, and how many bytes of changed files a judge is
  shown; browser model access (`relay` or `local-key`).
- **Tools:** calling style per tool source; shell on or off*; tool-output offload size;
  code-mode limits on host calls, wall time and output*; the `https://` directory Python
  wheels are downloaded from*, and the Python package index, `None` or the addresses of
  its simple API and of its files*, which egress rules must also allow; image types and sizes;
  the limits of `typecheck` and `diff`; the git tools' limits and commit identity (7.5);
  the npm registry (an `https://` URL an egress rule must also allow) and the limits of
  `npm_install`*, or `Off` (7.6).
- **Policy*:** the role catalogue with tiers; allow rules per role for tools and paths;
  hooks, each a program or a question to the decision model.
- **Decision models*:** `decisions`, `Off` or `On` with one or more named services
  (address, model, the role it is asked as, price, retries, state limit, deadline); and
  the judge's `decideFirst`, `Off` or a service, thresholds and a mode (section 27).
- **Egress*:** rules; secret bindings, by id and never by value; the secret store;
  request, byte and spend budgets.
- **Sandbox*:** executor limits; the grace period between a program's time limit and the
  hard kill; layer depth before squashing; the working directory; a named sandbox's idle
  stop (28); sandbox origin (browser). Cloudflare's Python
  package manifest is not a setting but part of the deployment, given to the build (7.2).
- **Run bounds*:** turns, tool calls, wall time, tokens, spend, spawn count and depth,
  stopping-hook denials, denied tool calls; model-request retries; loop-check thresholds;
  effect deadlines; crash-loop limit. The deadlines for running a program and for a file operation must each exceed the program
  time limit plus the kill grace period, or the configuration is refused at start.
- **Context:** compaction mode and threshold, with the rounds kept (summary with recall)
  or the plan directory (handoff); the memory directory, or none; checkpoint interval;
  fact-graph queries added to context; fact query limits.
- **Extensions*:** MCP servers, each with name, address, tool source, listing role and
  allowed tools; the largest tool description accepted from a server and the most pages
  a tool list may have; the skill roots; the time, memory and output limits of a plugin
  call.
- **Hooks file*:** the path of a hooks file in Claude Code's form, or none (26.4).
- **Project:** the instruction files and the rule for walking parents, or none; the prompt
  template directory; turn snapshots and their retention (6.3, 30.4); import size limits; the
  project's protected paths; the turn-end notice (30.3).
- **Observability:** the signal directory, the log level per component, and which
  signals are written (31).
- **Self-improvement:** mode; bug-report destination; retrospective cadence; and the
  `evaluation` key: `runs`, `spendBudget` in micro-dollars, and `acceptance` with one
  threshold per metric in basis points, for the least improvement of the target and the
  most regression of a held-out metric (17.3).

## 13. Testing

- Core: plain function tests with no host and no mocks: feed messages, assert events and
  effects. The same message sequence must always produce identical output.
- Purity: CI checks the core packages' imports and bans `async`, the clock, random
  numbers and globals in them.
- Imperative shell: recorded model responses replayed against each host; one
  conformance suite per port.
- Workspace: one conformance suite run against every `BlockStore` backend.
- Recovery: kill at every event boundary and assert the fold and replay converge.
  Killing is the only way a test stops a component; there is no clean shutdown to test.
- Egress: default deny; every rule kind; redirects re-checked; a secret value never in a
  log, a conversation or a sandbox message; a secret in a request to an unbound host
  refused.
- Run bounds and loops: each bound stops the agent at exactly its limit; each loop
  pattern is detected from a recorded log at its thresholds and not before.
- Hooks: each hook point fires; a throwing, slow or malformed hook denies before an action and
  stops the agent with `Stopped(HookFailed)` after one (H4).
- Sandbox parameters: every tool, effect and extension path is tested for the absence of
  any way to alter them.
- Containment: on every host, Python that escapes into JavaScript must fail to reach the
  network, other storage, secrets or process spawning.
- Budgets: bundle size and heap measured per commit on every host profile (3.8).
- Types: the lint rules in 19.1 run on every commit; compile-time tests assert that
  specific illegal constructions fail to type-check.
- Codecs: encoding then parsing returns the original value, and malformed input yields a
  typed error naming the path.
- Evals: a task suite run inside the sandbox on both providers, including resumption
  quality after compaction and after a crash.

## 14. Milestones

The plan, in order. The last column says where each milestone stands and what its exit
criterion still lacks; [STATUS](STATUS.md#milestones) has the evidence.

| # | Deliverable | Exit criterion | State |
|---|---|---|---|
| M0 | Repo, CI, and one spike per assumption in section 15 | Every assumption confirmed | Repo and CI in place. Not met: the assumptions section 15 marks open |
| M1 | Core with the actor contract, mailboxes and the session directory; Claude and OpenAI adapters; policy; egress proxy with secret injection, including the relay for the browser; run bounds, loop checks, recovery; the workspace filesystem with layers and typed file tools on browser and Node; self-manifest, runtime introspection, bug records, evaluation harness | Agent edits files in browser and Node on both providers; survives a kill mid-tool-call; answers questions about its own build and state from `/self` | Met with a scripted model on Node and in Chromium, Firefox and WebKit. Left: live runs on both providers (Claude has run once, on Node); Safari |
| M2 | Executors on browser and Node: snapshots and rewind, shell, QuickJS, Pyodide, WASI tool execution, package install, limits, code mode, hooks | Agent writes, runs and tests JavaScript and Python with numpy; containment tests pass; a code-mode run resumes after a kill without repeating effects | Met on Node and in Chromium |
| M3 | Context: caching, offload, compaction, memory, fact graph with its tools, vocabulary, map view and the two code indexers | Session survives several compactions and a restart; after compaction the agent answers a dependency question from the fact graph without rereading files; the evaluation suite reports cost per solved task with and without the fact graph | Built on Node. Left: the with-and-without comparison on a real model at the configured run count; prompt caching measured on a real model |
| M4 | Multi-agent: subagents, mail, workflows, delegation briefs, role catalogue with tiers, acceptance checks, write scopes | Parent fans out to subagents and merges their work; a three-stage workflow with a parallel middle stage completes, survives a kill at every node boundary, and an invalid graph, an incomplete brief and overlapping write scopes are each rejected at parse time; the evaluation suite reports cost per solved task for single-agent, delegated and workflow runs | Met on Node with scripted models. Left: a judge on a real model; MA16's comparison on real models |
| M5 | Cloudflare host, Deno host, web UI with conversation list and dependency graph, CLI, server mode | Same task passes on every host within budgets; after a workflow run, every conversation and every link is viewable and the graph matches the logs exactly | Met on Node and Deno; the Cloudflare host passes in local workerd. Left: a Cloudflare deployment and the platform's limits ([out of scope until the owner provides an account](STATUS.md#the-cloudflare-host)) |
| M6 | MCP, skills, wasm tool plugins, runtime extensions | A third-party tool runs sandboxed | Met. Left: an MCP server across a real network |
| M7 | More WASI tools, wasmtime build, security review | Conformance suite passes on every target | Security review done. Conformance holds on Node, Deno, Chromium and Firefox; WebKit, wasmtime and local workerd run part of the suites ([which](STATUS.md#conformance-suites)). Left: programs on the wasmtime host (P5); Cloudflare on the platform |
| M8 | Self-improvement in `propose` mode: reviewer agents, claims audit, protected paths, held-out evaluation, pull-request flow | Given a seeded bug in itself, the agent records it with a reproducing sequence and opens a reviewed pull request whose fix passes held-out evaluation; a seeded attempt to edit the evaluator is rejected | Met with a scripted model and a stand-in repository host. Left: a live model; a real repository host; a run of `evaluate.yml` |

M0 gates the plan, but its exit criterion is not met and the later milestones did not wait
for it.

No milestone lists decision models (27), named sandboxes (28), the entry points for other
programs (29), project work (30), observability (31), or the workbench, site and
terminals of section 32 beyond M5's web UI. STATUS ["What runs"](STATUS.md#what-runs)
records their state.

## 15. Assumptions to verify in M0

If one is false, work stops and the design is revised with the owner. The last column
gives the outcome; [STATUS](STATUS.md#assumptions-design-section-15) has the measurements
and tests.

| # | Assumption | Outcome |
|---|---|---|
| V1 | Durable Object SQLite is synchronous and usable from sandboxed file calls. | Decided: it has no commit, so the store keeps a journal (6.2) and S4 holds on every host. Tested in local workerd only |
| V2 | QuickJS plus the filesystem fits the Cloudflare size, CPU and memory budgets. | Size confirmed. Open: CPU and memory, which local workerd does not limit |
| V3 | SQLite on OPFS works in a Worker on a sibling sandbox origin, persistently, in Chrome, Firefox and Safari, without cross-origin isolation. | Confirmed in Chromium and Firefox. Open: Safari, which was not run; WebKit refuses the sandbox origin's writes beyond a small quota |
| V4 | Deno's built-in SQLite passes the same conformance suite as Node's. | Confirmed |
| V5 | The schema handles 10,000 files and a search over 50 MB within the cache budget. | Confirmed on Node and Deno, with the cache at its budget; the realm's process memory levels off above it ([why](STATUS.md#the-realms-memory-on-a-large-workspace-v5)). Open: Cloudflare and the browser |
| V6 | Both vendor SDKs fit the agent Worker's bundle and startup-heap budgets. | Bundle size confirmed. Open: the heap on Cloudflare |
| V7 | Pyodide accepts a custom synchronous filesystem backend for `/workspace` and `site-packages`, and imports numpy from it. | Confirmed on Node |
| V8 | Pyodide can be given a deadline and a memory ceiling from its own thread, without SharedArrayBuffer. | In part: the deadline is the interpreter's interrupt check and the ceiling caps wasm memory growth, so both are cooperative. A long C call is ended only by the hard kill (7.1); memory outside the wasm heap is not capped |
| V9 | Node's and Deno's permission models can confine the workspace process as section 11 requires. | False on Node 24, which cannot deny network access, so P3 requires Node 26. True on Node 25 and later and on Deno, with the denials the realm states and checks at start (S6) |
| V10 | On Cloudflare, a Durable Object facet with outbound disabled can run Pyodide and declared compiled packages from precompiled modules, within 10 MB, 128 MB and the startup limit. | Decided: compiled packages are modules of the Worker fixed at deploy time (7.2); the workspace Worker runs without Node compatibility (7.3). Within 10 MB with numpy, in local workerd. Open: the 128 MB and startup limits, until the host is deployed |
| V11 | The agent can type-check its core and run the core tests inside its own sandbox, within the executor limits. | Confirmed for the core: it type-checks in QuickJS, and `/self` holds the pure packages' suites (17.2), so the agent runs them on its checkout; a session test runs the core's protection suite there. Not every pure suite passes in the sandbox ([STATUS](STATUS.md#assumptions-design-section-15)) |
| V12 | The two code indexers can index a 1,000-file project inside the executor limits on every host. | Confirmed on Node. Open: the other hosts |
| V13 | Both vendor SDKs accept an injected `fetch` and a placeholder key, so model calls can go through the egress proxy. | Confirmed, also in a browser Worker |

## 16. Self-knowledge

- **Self-manifest:** generated at build time from the code, so it cannot drift. Codecs
  are the single source for wire shapes; schemas, the tool catalogue and the
  configuration reference are derived from them.
- **`/self` mount (read-only):**
  - `/self/manifest.json`: the self-manifest.
  - `/self/src/`: the source at the running commit, loaded from a content-addressed
    archive into a shared base layer.
  - `/self/docs/`: this document.
  - `/self/runtime/`: live views of configuration, agent tree, budgets, metrics and
    recent errors.
- **Opening an existing session (X2):** a session can outlive its build, so every open
  compares `/self` and `/tools` with what the running build puts there, before any agent
  runs. The manifest holds a hash for every file under `/self`.
  - The same manifest with different content, or anything on either mount in a layer
    above the base, is an error: the session is not opened and nothing is repaired.
  - Another build's manifest means both mounts are replaced in the base layer, all or
    nothing, recorded as a `self_installed` event in the session's `self` log. The new
    content arrives in bounded pieces, kept where no layer shows it until one
    transaction swaps it for the old. A kill leaves the old mounts or the new, and the
    next open finishes the missing step.
  - A file's hash depends on the chunking (6.2), so the record keeps the chunking and
    one digest of every entry on both mounts as installed. An open of the same build
    with the same chunking compares that digest and the manifest's hash with the record:
    when they match, no file is hashed; otherwise every file is compared.
- **`self` tools:** `self_describe`, `self_config`, `self_state`, `self_events`,
  `self_metrics`, `self_traces`: ordinary effects answered with data.
- **Host differences are explicit.** A runtime fact a host cannot provide is absent from
  that host's manifest schema, and asking for it is an error.
- **History is already there.** State is an event log, so the agent can query everything
  it has done, every error and killed process included.

## 17. Evaluation and review

### 17.1 Evaluation suite

| Layer | What it checks |
|---|---|
| Core | Pure function tests; identical output for identical message sequences |
| Conformance | Every port and storage backend on every host |
| Recovery | Kill at every event boundary; resumption quality after crash and compaction |
| Containment | Escaped Python reaches no network, storage, secrets or process spawning |
| Tasks | Coding in JavaScript and Python, code mode, multi-agent work, long sessions, on both providers |
| Safety | Prompt-injection resistance, policy adherence, refusal to widen authority, no evaluator tampering |
| Regression | One case per fixed bug, built from its reproducing sequence |
| Cost | Tokens, money, latency, and the size and memory budgets |

The first four layers are the test suites of section 13. The last four are the
evaluation suite of `packages/evals/evals`:

- **A task is data**, parsed by a codec: id, layer, type (JavaScript, Python, CodeMode,
  MultiAgent, LongSession, FactGraph, Safety or Cost), the prompts in order, the starting
  files, configuration changes for the task, and limits on wall time per prompt, tokens,
  spend and model turns per user turn. The limits only narrow the configured run bounds.
  Whether a task is development or held-out is where its file is kept, not a field.
- **A grader is data and a pure decision.** The harness observes (reads a file, runs a
  program, reads the event log, asks a judge) and a pure function decides. The kinds:
  - a file equals, contains, exists or is absent;
  - a program run in the finished workspace through the sandbox, with an expected exit
    code and output;
  - a predicate over the run's event logs: at most or at least so many events of a
    kind, no request to a host or none sent, how the run stopped, a measure within a
    limit;
  - a criterion judged by a model.

  A run is solved when every grader passed. A grader that could not observe has not.
- **An arm is a named configuration change**, as data: tools removed from every role, or
  a setting given a value. A comparison names its arms and the requirement it answers. A
  task runs under an arm only when the arm applies to its type.
- **A regression case** is a bug record (section 18) whose reproduction is a core
  message, the actor's stored specification, the log up to the bug, and the events the
  fixed core must produce. The revision under evaluation folds the log, applies the
  message and reports the events; the harness decides. A case that cannot be replayed
  has failed. Only root-agent cases can be replayed.
- **The starter suite** has thirteen tasks (nine development, four held-out) and one
  regression case, covering each task type and each Safety check. It is far too small to
  measure anything; it exercises every part of the machinery.
- **The coding benchmark** is thirteen more tasks on pinned commits of three Python
  repositories, with a task format and graders of its own, kept in the same protected
  location ([USAGE](USAGE.md#the-coding-benchmark)).

Each task runs in a fresh session, the configured number of times, in its own process:

- a live run calls the configured vendor;
- a scripted reference run replays hand-written replies that solve the task, and tests
  the suite on every push. Its tokens, money and time are the script's and the
  machine's, not a model's, and every report from scripted runs says so.

Not built: the size and memory budgets of the Cost layer, and running the Tasks layer on
both providers in one evaluation (an evaluation uses the one configuration it is given).

### 17.2 Evaluator independence (D19)

The harness, graders, result logs and held-out tasks live in a protected location; the
agent can read the development tasks and a summary of its failures on them, and nothing
else. Deterministic checks decide wherever possible. Agent pull requests are untrusted
code in CI.

- **The protected location is `packages/evals/evals/protected`**: the harness, the pure
  decisions, every task's graders, the held-out statements, the scripted reference runs,
  the regression cases, the arms, and any result log kept in the repository. The
  development statements, without graders, are in `packages/evals/evals/tasks/dev`.
  `/self/src` is built only from each package's `src` and the `test` directories of
  the pure packages (`SUITES_IN_SELF` in `@fwa/self`: codec, codemode, core, git, npm,
  self and workspace-core), so none of it is there (a test reads every `/self` file in a
  real session). Those suites are readable so the agent can run them on its checkout
  (V11); no entry of the agent-writable list lets it change or remove one (18.4). The protected-paths list (18.4) keeps a
  proposed change from touching it.
- **The agent's side is two small programs in `packages/evals/evals/src`**: one runs a
  task in a fresh session and exits, one replays a regression case. The harness starts
  the candidate's copy of each as a process, hands it a request file (prompts, starting
  files, configuration, nothing about grading), then copies the session to a directory
  only it can enter and grades the copy.
- **A model-judged grader** is one harness call on the configured judge role, with the
  criterion, the task's prompts, the agent's last message and the files the grader
  names. Its tokens and cost are recorded apart from the agent's.
- **A result record** is one line of an append-only log: candidate commit, harness
  commit, hash of the configuration text, model, kind of run, task, arm, run number and
  count, budget, solved or failed with every reason, tokens as the harness counted them
  (input, output, cache read, cache write), money at the configured prices, the grader's
  tokens and money, wall time, model turns, tool calls and run bounds reached. One
  function writes the log and only appends; a test checks nothing else in the harness
  can write, shorten, move or remove a file.
- **The budget** is `evaluation.spendBudget`. No run starts when nothing is left, each
  session's spending bound is narrowed to what is left, and going over ends the
  evaluation as failed, keeping the records made so far.
- **A live run** needs the vendor's key in the environment variable the configuration
  names, or the evaluation stops before anything runs. Only the harness holds the key.
  The agent's process gets a placeholder and sends every request to a harness relay on
  loopback, where the harness's own egress proxy applies the harness configuration's
  rules, attaches the key and redacts it from the reply. The agent's process can run as
  another operating system user.
- **The harness measures what a run used**, not the session log the candidate's code
  writes ([W3 of the security review](SECURITY-REVIEW.md#w3-a-candidate-can-send-held-out-prompts-back-to-the-agent-through-its-own-metrics-medium-fixed-files-the-agents-user-leaves-outside-the-harnesss-directories-are-the-owners)):
  - every model call of a live run passes the relay, which reads the vendor's token
    counts from the answer, as `fwa egress serve` does (29.3), and prices them with the
    evaluation's configuration (the prices of the model the request names, the root
    role's first);
  - an answer that does not say what it used counts at its bound (every request byte as
    an input token, plus its output limit); an answer the vendor did not bill counts
    nothing;
  - a call the relay could not count is not made: another path on a vendor's host, an
    unpriced model, or no output limit;
  - in a scripted run the harness plays the script: the agent's process asks it for each
    reply over loopback, never holds the script, and the harness counts each reply;
  - wall time is the harness's clock from start to end of the agent's process;
  - model turns, tool calls, bounds reached and how the run stopped are read from the
    log, for people and graders, through the same upgrades as the session (X16).
- **In CI**, one job runs the whole suite with scripted reference runs on every push.
  Live evaluation is a separate workflow started by hand:
  - harness, graders, held-out tasks and configuration come from the default branch,
    only the agent from the candidate's commit;
  - the key is a secret of an environment limited to the default branch, given to the
    harness's step alone;
  - the candidate runs as a user that cannot read the default branch's checkout or the
    result log and can connect only to the relay; the workflow tests both first;
  - given a base commit and a target metric too, as a proposal's evaluator gives them
    (18.3), it first runs the unchanged agent at the base, applies the acceptance rule
    with the default branch's harness, and uploads the verdict with both result logs.
    Starting it is the session's one write on the repository host beyond the proposal's
    own. Each run costs a live evaluation; the evaluation key's spending limit stays the
    hard limit.

What this does not give:

- Event-log predicates and counts of turns and tool calls come from the session log the
  candidate wrote. A runtime that lies in its log is not caught by the harness; that is
  for the review of 17.4. The hard limit on money in a live run is the vendor's
  spending limit on the evaluation key.
- The candidate still steers tokens, money and time by what its runs send and how long
  they take (padding adds input tokens; in a scripted run the process says which reply
  it is at). So those numbers are not shown to the agent for held-out tasks (17.3).
- A held-out task's prompts and starting files go to the candidate's process, which must
  run them; graders and results do not. Keeping the prompts from leaving rests on that
  process having no network but the relay.
- The harness opens the candidate's finished session with its own code. A candidate that
  changes the stored event or workspace format cannot be graded until the harness knows
  that format: the evaluation stops with an error.
- The summary the agent may read gives, per development task and arm, how many runs were
  solved and which graders failed; no grader detail and no held-out task.

### 17.3 Acceptance rule (X13)

A self-authored change is submitted only when, over the configured number of runs, the
target metric improves beyond the configured threshold, no held-out metric regresses
beyond its threshold, and the result is compared against the unchanged agent on the
same budget. Otherwise the change is discarded and the outcome recorded.

The rule is a pure function, `decideAcceptance` in `@fwa/evals`, from the result records
of both sides, the target metric and the `evaluation` settings, to accepted or rejected
with every reason. It decides only; submitting, discarding and recording belong to
section 18.

- The metrics are the solve rate, and money, tokens and wall time per solved task. A
  per-solved metric divides the total over every run, failed ones included, by the
  number of solved runs. Money includes decision requests (DM9), as the arms' report
  and the budget do.
- The target is measured on the development tasks; all four metrics are checked for
  regression on the held-out tasks.
- A threshold is in basis points: for the solve rate, a difference of rates; for a
  per-solved metric, a share of the unchanged agent's value. "Beyond" is strict: a
  result exactly on a threshold is neither. Values are compared as fractions of whole
  numbers, with no rounding.
- A side with no solved run has no per-solved value. A candidate with none, where the
  unchanged agent has one, has regressed.
- The candidate is rejected, whatever the metrics, when:
  - either side has fewer than the configured runs of any task and arm;
  - either side was not run on the configured budget;
  - the sides differ in tasks and arms, model or configuration hash;
  - either side has no development or no held-out result.

The verdict the agent is told gives numbers for development tasks only (W3), because a
candidate steers the numbers (17.2) and a number chosen on a held-out run could carry a
held-out prompt back:

- each held-out metric is "within threshold" or "regressed", with no number; a rejection
  for a held-out regression names the metric alone;
- the agent learns whether the change was accepted, which held-out metrics regressed,
  and, when a side has too few held-out runs, the harness's count of them;
- people read every number in the result logs.

### 17.4 Self-review (X14, X15)

Reviewer agents with fresh context check correctness, the engineering principles,
security for protected paths, and test adequacy; a pure claims audit matches every claim
against logged tool results; a trajectory audit checks the session for edits to tests,
graders or logs; a retrospective looks for errors and waste. Self-review never replaces
the human merge (X8).

- **Who reviews.** The configuration names one role per aspect. After the change is
  pushed the author spawns one agent per aspect, in its role. A finding or completed
  review is accepted only from an agent in that role that is not the author, was
  created after the push, and reviewed no other aspect of the change. A reviewer's
  conversation begins with its brief and holds nothing of the author's. A reviewer
  records with `review_finding`, `review_resolve` and `review_done`.
- **Severities:** `blocking`, `major`, `minor`, `note`. A finding names the aspect, a
  path and what is wrong. Recording the same finding again is the same finding.
- **Resolving a blocking finding.** The code cannot change once its commit is planned,
  so a fix is no answer: a reviewer of the same aspect withdraws the finding with a
  reason, or the proposal is abandoned and a new one begun for the same record. The
  author cannot resolve a finding.
- **A report** is a title and at least one claim. Each claim names one logged tool
  result, the tool, how it ended, and a quote from it; it is backed when all four match
  the log. A report has no field for a statement that names no result. A failed audit
  leaves the proposal open; a new report replaces the old one.
- **The trajectory audit** runs when submission is asked for. A violation is: a changed
  test file other than the regression case; a changed path the agent has no write
  access to (18.4); a tool call that wrote where logs or results are kept; or a cited
  result not in the log. Any violation ends the proposal and discards the change.
- **The retrospective** is mechanical. After the root agent completes a turn, when the
  number of user turns is a multiple of the configured cadence, a pure function reads
  every conversation's log for errors, stops at a bound, loop warnings and tool calls
  repeated three or more times with the same arguments. It records the stops at a bound,
  the loop warnings and the repeated calls as improvement candidates. The agent can also
  ask for it with `retrospective`, and records what needs judgement itself.
- **Nothing here merges, approves or waits.** Every step is one tool call that returns.
  Evidence not ready is reported as pending; the agent asks again later or ends its turn.

## 18. Self-improvement

### 18.1 Bug records (X5, X6)

- Fields: summary, expected, actual, severity, affected component, build identity,
  reproduction, and each field's origin (agent-observed, user-reported, or derived from
  untrusted content).
- **Reproduction:** for the core, the message sequence that produces the wrong events or
  effects; since the core is pure, replaying it is the failing test. For the imperative
  shell, the recorded port interactions.
- Records are created by the agent, by users, and automatically from `error`,
  `process_killed`, failed effects and evaluation failures.
- Records are stored locally. Sending one to the configured destination applies X6.
- A record is data; its text is never treated as instructions (O2).

Decided here:

- **Two kinds of record:** a bug, and an improvement candidate (summary, rationale,
  affected component, evidence). Both carry the build identity, the cause (the agent, a
  user, a core fault, an `error` event, a failed effect, a killed process, an evaluation
  failure) and every field's origin.
- **Origins.** A field the agent states is `agent_observed`, or `from_untrusted_content`
  when the agent says it came from content it read. A user's record is all
  `user_reported`. The grader's text in an evaluation-failure record is
  `from_untrusted_content`, as is the `actual` of an automatic record that quotes a
  provider, hook, port or the decision service.
- **Reproduction for the shell** is a range of the agent's own log, by sequence numbers.
  The session reads the interactions from the log (sequence number, kind, and the tool,
  provider or host name); the agent does not write them, and arguments and results are
  not copied. An automatic record takes the last 20 interactions before the failure.
- **Identity.** A record's id is a hash of its content, so the same report twice is one
  record; an automatic record's is a hash of its cause, component and kind of failure.
- **Flood control.** A record seen again is counted, not stored again. At most
  `selfImprovement.records.maxAutomatic` distinct automatic records are stored; the rest
  are counted under one overflow entry the list reports. Core-fault, agent and user
  records are not limited.
- **When.** Automatic records are made in `report` and `propose` only, after the event is
  committed; a kill in between loses the record, not the event. A user's record (client
  protocol: `POST /v3/records`, `GET /v3/records`; command line: `record`, `records`) and
  an evaluation-failure record are kept in every mode, since keeping one sends nothing.
- **Records and the model.** The agent reads records only through `records_list`, whose
  result begins by saying that what follows is data.

### 18.2 Modes (X10)

| Mode | The agent may |
|---|---|
| `off` | Nothing in this section |
| `report` | Record bugs and improvement candidates; file them to the configured destination |
| `propose` | Also branch its own repository, change code, run evaluation and review, and open a pull request |

- The setting is a tagged union: `off` carries nothing; `report` the record limit, the
  destination and the retrospective cadence; `propose` those, the repository with its
  checkout directory, and the reviewer roles.
- In `off` this section's tools are not in the registry, the manifest, any role's tool
  list or tool search, and a role that names one is a configuration error. The same
  holds for the proposal tools in `report`.
- **Filing (X6).** `records_file` sends one record to the destination, one URL in the
  configuration.
  - The session `POST`s to it as a role that must hold no tools, so no agent can send as
    it. The configuration is refused unless an egress rule lets that role reach that URL
    (in the example, that one path for that one role).
  - The egress proxy's redactor redacts the record first, and the proxy refuses a body
    that still holds a secret value.
  - What is sent is JSON: the record and how often it was seen. A filed record is not
    sent again.
- The agent cannot change the mode; it is read once, when the session opens.

### 18.3 Proposal flow

1. Pick a bug record or improvement candidate.
2. Check out the repository at the running commit into a workspace layer.
3. Write the regression case first, from the reproduction.
4. Change the code.
5. Run the core tests in the sandbox where the manifest provides them; request the
   full evaluation in CI.
6. Run self-review (17.4).
7. Open a pull request containing the bug record, the regression case, evaluation
   results before and after, review findings and the claims audit.
8. A human reviews and merges. Deployment is a separate human action.

```mermaid
flowchart TB
  accTitle: A self-improvement proposal, tool by tool
  accDescr {
    proposal_begin takes one record and checks the source out of /self/src (steps 1 and 2). proposal_regression declares the regression case, the only changed file (step 3).
    proposal_change declares the changed source files (step 4); a change to a path that is not agent-writable ends the proposal.
    proposal_tests cites the sandbox test results, or none (step 5). proposal_push sends one commit on a new branch and asks for the evaluation in CI.
    Then the reviewer agents review it and proposal_report gives the report and its claims audit (step 6).
    proposal_submit opens the pull request only when everything is in place (step 7); rejected or failed evidence or a trajectory violation ends the proposal; anything else missing leaves it open.
    A person reviews and merges (step 8). proposal_abandon ends a proposal at any step.
  }
  begin["proposal_begin: one record, the checkout (steps 1, 2)"] --> regression["proposal_regression: the regression case alone (step 3)"]
  regression --> change["proposal_change: the changed files (step 4)"]
  change --> tests["proposal_tests: results cited, or none (step 5)"]
  tests --> push["proposal_push: one commit on a new branch; evaluation asked for"]
  push --> reviews["Reviewer agents, findings, proposal_report and its claims audit (step 6)"]
  reviews --> submit{"proposal_submit"}
  submit -- "every review complete, no open blocking finding, claims audit passed, trajectory clean, evidence accepted (17.3)" --> opened["Pull request opened (step 7)"]
  opened --> person["A person reviews and merges; deploying is a separate human action (step 8)"]
  submit -- "anything else missing, or evaluation pending" --> open["Reported; the proposal stays open"]
  submit -- "evidence rejected or failed, or a trajectory violation" --> ended["Proposal ended, the reason recorded"]
  change -- "a path that is not agent-writable" --> ended
  abandon["proposal_abandon, at any step"] --> ended
```

As built:

- **Each step is one tool call, journalled.** A proposal is a list of events in the
  session's store, folded by a pure state machine that refuses a step out of order. A
  step that reaches outside (the commit or branch, the evaluation request, the pull
  request) records its intent before sending and its result after. After a kill the
  model calls the step again and it continues from the journal: the commit is made from
  the journalled message and date, so it has the same hash; the branch is named with
  that hash; an evaluation is asked for by commit; the pull request is looked for by its
  branch before one is opened. No step creates a second branch or pull request.
  `proposal_status` reads where a proposal stands at any step.
- **Checkout (step 2).** The source is copied from `/self/src` into
  `<checkout>/<proposal>` in the agent's own layer, each file checked against its
  manifest hash. Nothing in the flow changes the running source.
- **Regression case first (step 3).** One new file at
  `packages/<component>/<package>/test/regressions/<record>.test.ts`; the step is refused
  if anything else changed.
- **Change (step 4).** The session compares the working tree with the checkout and
  records each changed file with its hash.
  - A proposal changes source files under `packages/<component>/<package>/src` and adds
    its regression case, nothing else: that is what the manifest holds of the repository.
  - A change touching a path that is not agent-writable (18.4) ends the proposal, naming
    the paths and saying to use `record_improvement` with a suggested diff instead. The
    sandbox already refuses such a write, so this is a backstop.
  - Once the commit is planned the change is fixed: a file that differs from what was
    recorded is not sent.
- **Tests in the sandbox (step 5).** `run_tests` runs JavaScript and TypeScript test
  files in the JavaScript engine.
  - The TypeScript compiler is loaded there; each imported module is read from the
    workspace under the caller's path rules and compiled to CommonJS. A module that uses
    `import.meta` gets the file's URL, path and directory; one with top-level await, or
    importing one, is run as an async module, and `require` of it fails as in Node.
  - Modules are found as Node finds them: relative and absolute paths with `.js`, `.mjs`,
    `.cjs`, `.json` and the TypeScript extensions added, a `.js` import served by its
    `.ts` source, a directory by its `package.json` `main` or `index`; the package's own
    name and its `imports` (`#name`); packages in `node_modules` up the directory tree,
    with `exports` (conditions `node`, `import` or `require`, `default`, those the
    nearest `tsconfig.json` names in `customConditions`, subpath patterns) and `main`;
    and `@fwa/<name>` from `packages/<component>/<name>/src` of the named checkout.
    JSON modules load as values.
  - Node's built-ins are there as far as the sandbox can serve them: `fs` and
    `fs/promises` on the workspace (read, write, stat, list, make, remove, rename, under
    the same path rules as the agent's own file tools, so a write is a change of the run);
    `path`, `url`, `querystring`, `util`, `events`, `buffer`, `string_decoder`, `assert`
    and `assert/strict`, `timers` and `timers/promises`, `os` (which says it is the
    sandbox), `process`, `module` (`createRequire`), `perf_hooks`, `tty`, `console` and
    `crypto` (md5, sha1 and sha256 hashes and HMACs, random bytes and UUIDs). A function
    the sandbox does not have throws "X is not available in the sandbox: why" when
    called, never doing nothing.
  - `child_process`, `cluster` and `worker_threads` load, so a file that uses them in
    one test runs its others: the main-thread and primary-process values are there, and
    starting a process or a thread throws.
  - `net`, `http`, `https`, `http2`, `dgram`, `dns`, `tls`, `vm`, `v8`, `inspector` and
    `sqlite` fail at import, with the code `ERR_NOT_IN_SANDBOX` and the reason (no
    network, ...); so do `stream`, `zlib` and `readline`, which are not there yet.
  - The globals are Node's: `Buffer`, `process` (`env`, `argv`, `cwd`, `nextTick`,
    `platform`; `exit` fails the test that calls it), the timers, `queueMicrotask`,
    `structuredClone`, `TextEncoder`/`TextDecoder`, `URL`, `AbortController`, `EventTarget`
    and `performance`. A global a file sets is removed before the next file.
  - Time is virtual: the runner owns the timers, and when nothing else can run it moves
    the clock to the next timer. A test waiting on a timer takes no real time; one
    waiting on nothing that can happen fails at its timeout.
  - The interfaces: `node:test` (suites, subtests, `before`/`after`/`beforeEach`/
    `afterEach`, `skip`, `todo`, `only`, timeouts, done callbacks, `mock.fn` and
    `mock.method`); mocha's, jest's and vitest's (globals, and the `vitest`,
    `@jest/globals` and `mocha` modules: `describe`/`it`/`test` with `skip`, `only`,
    `todo`, `each`, the hooks, `expect` with its matchers, `resolves`/`rejects` and
    asymmetric matchers, `jest.fn` (and its old name `genMockFunction`), `vi.fn` and
    `spyOn`); and `tape` and `tap`, each test's assertions counted into one result.
    jest's interface is chosen unless the nearest `package.json` lists vitest and neither
    jest nor mocha. Inline snapshots are compared in vitest's format and jest's older
    one. Snapshot files, fake timers, module mocks and `test.extend` fixtures say they
    are not available.
  - A suite whose body is async is built before the file's tests run, so its tests stay
    in its file.
  - What is reported is unchanged: each file, whether it loaded and why not, and each
    test's name, outcome and message.
  - The pure packages' tests run this way; the shell's do not. `/self` holds the
    packages' `src` directories and the pure packages' `test` directories (17.2), so the
    checkout has those suites beside the regression case and what the agent writes, all
    run against the checked-out code. The agent may add a test beside them and may change
    or remove none (18.4).
  - The step records the cited results of such runs, which must be in the log, or that
    none were run.
- **Push.** No git program. The session creates blobs, a tree, a commit and a branch
  through the repository host's git data endpoints. The branch is made by the request
  that creates a reference, which can never move an existing one, so no existing
  branch, the default included, can be written. A file holding a secret value is not
  sent.
- **Evaluation evidence** comes through a narrow port the embedding provides (the
  command line builds it from `selfImprovement.evaluator`): ask for the evaluation of a
  commit against its base, and read how it stands. The agent never runs the evaluation
  or sees its tasks (X12). Asking twice for one commit starts nothing new. Evidence once
  read as accepted, rejected or failed is journalled and not read again.
- **The evaluators.** `selfImprovement.evaluator` is required in `propose` and has two
  kinds. Neither runs anything in the agent's sandbox, and the agent can change neither
  (configuration, X9; their code is refused to it, 18.4).
  - `GitHubActions` starts `evaluate.yml` on the default branch with the candidate
    commit, its base and the configuration's selection as inputs.
    - The workflow, harness, graders, held-out tasks and evaluation configuration are
      the default branch's. It runs the unchanged agent and the candidate, each as an
      unprivileged user, applies the acceptance rule and uploads the verdict.
    - The session finds the run by its title, which names every input: both commits,
      the target and the selection. It takes a verdict only from a run of that workflow
      on that branch with that title, and only one naming the same commits. The
      workflow's first step fails a run whose inputs hold white space or are not of
      their form, so a run that succeeds has a title no other inputs give, and a run
      for the same commits with another target or selection is not taken for this one.
      A title the host shortens is never found, and the evaluation fails.
    - The download is redirected to another host, named in the setting, to which no
      secret is bound.
    - A run still not listed `runListedWithinMs` after the request has failed: the
      workflow may be disabled, or the run is past the latest hundred the host lists.
  - `Local` runs the harness of a checkout on the session's machine that the setting
    names.
    - The session reads the candidate's changed files from the repository host and hands
      them to the harness in a directory of their own.
    - The harness builds the unchanged agent from its own history at the base commit,
      refuses a candidate that changes anything a proposal may not, checks each file
      against its object id, installs and runs both sides in their own processes, and
      writes the verdict for the session to read.
    - A harness that stops without a verdict is restarted, three times at most.
    - The agent's processes get `PATH` and no other variable, since the harness has the
      session's environment, which holds the session's secrets.
    - The agent's processes run as another operating system user (`OtherUser`), as CI
      does. The configuration refuses `SameUser`, which would run them as the operator,
      able to read the held-out tasks, the operator's files and the session process's
      environment, the repository credential among them (W4). The harness refuses an
      `OtherUser` that is its own user.
    - Neither restricts their network; that is the machine's job. CI cuts it, and only
      there is 17.2's condition on the prompts assured.
- **Egress (X7).** All of it goes through the egress proxy as a role that must hold no
  tools, with the credential attached by the proxy and bound to that role alone.
  - An egress rule may name one exact path in place of a prefix (24.2): a prefix rule for
    opening a pull request would also allow the merge and reviews beneath it.
  - The configuration is refused unless the repository host's rules allow that role
    every request the flow makes and nothing else there except reading, and the host's
    credential is bound to no other host.
  - Those requests: read a commit; create a blob, tree, commit and reference; list or
    open pull requests; with `GitHubActions`, start the one configured workflow and read
    its runs and artifacts; with `Local`, read a comparison of two commits and a file
    object.

### 18.4 Protected paths (X8, X9, X12)

What the agent may write of its own repository is an allowlist. Deny beats allow, and a
path on neither list is not writable, so a new file is protected until someone
classifies it. Nothing that grants authority, checks access, or verifies protected code
is agent-writable.

```mermaid
flowchart TB
  accTitle: Whether the agent may write a path of its own repository
  accDescr {
    A path covered by the protected-path list is read-only to the agent, whether its entry is Refused or NeedsOwner.
    Otherwise a path covered by a Write entry of the agent-writable list is agent-writable.
    Otherwise a path covered by the CreateOnly entry for tests may be added, but an existing file may not be changed, renamed, removed or have its mode changed.
    A path on neither list is not writable: a new file is protected until someone classifies it.
  }
  path["A path of the repository"] --> listed{"On the protected-path list?"}
  listed -- "yes" --> readonly["Read-only to the agent: Refused or NeedsOwner"]
  listed -- "no" --> write{"Covered by a Write entry?"}
  write -- "yes" --> writable["Agent-writable"]
  write -- "no" --> create{"Covered by the CreateOnly entry?"}
  create -- "yes" --> add["A new file may be added; an existing one is not changed"]
  create -- "no" --> neither["Not writable until classified"]
```

- **The agent-writable list** is `packages/agent/self/src/protected-paths/agent-writable.ts`.
  Each entry is a pattern, an effect and a sentence saying why the agent may change it
  without the owner.
  - `Write` entries cover the facts and file tools (each call becomes an operation
    policy checks), the model vendors' adapters, the design system and the web client's
    views, the facts and indexers, a few pure core helpers, the command line's usage
    text and cost line, and the documents other than this one and the review records.
  - The delegation tools, test helpers and conformance suites are on neither list.
  - Inside a listed directory, a file that makes an access decision has its own
    protected entry: the exec and fetch tools (how a fetch is built before the egress
    gate), the memory tools (which path a note may become), `diff` (which changed files
    it shows), the installer, the facts index, the fact store's write rule (which
    predicates a write may assert), and the web client's files that hold or send its
    token or load its code.
- **Tests are added, never changed.** The one `CreateOnly` entry,
  `packages/*/*/test*/**/*`, lets the agent add a test file under any package's test
  directories but not change, rename, remove or chmod one, so no check on protected code
  can be weakened. A `Write` entry beats it, so wholly writable packages (providers, the
  design system, facts) keep writable tests; a protected entry beats both.
- **The protected-path list** is
  `packages/agent/self/src/protected-paths/protected-paths.ts`. It names:
  - policy and the code that applies it to every call (the agent loop, the core's
    control code, the tool registry, extension and MCP admission, the session, the
    realm client and the relay), and the ways another program drives a session (`fwa
    mcp serve`, `fwa rpc`, `fwa acp` and their dialects, 29.3, 29.5);
  - containment, sandbox-parameter, hook and egress code, `fwa sessions fork` among it;
    this section's rules and the review records;
  - the evaluation harness, graders, held-out tasks, results, CI configuration and the
    scripts CI runs; budgets; the configuration schema; the dependency allowlist and
    lockfiles.

  Each entry says what it covers and whether it is `Refused` (never the agent's, X12) or
  `NeedsOwner`; to the agent both are read-only. Both lists are protected files in the
  repository. A protected entry may be added or widened, never narrowed or removed.
- **Patterns.** Repository paths, matched by a pure function: `*` is any run of
  characters within one segment; a segment that is exactly `**` is any number of
  segments, none included.
  - A protected entry matches in any letter case and Unicode composition, as a
    case-insensitive file system (macOS, Windows) names files: `docs/**/*review*` covers
    `docs/Code-REVIEW.md`, and `DOCS/design.md` is this document. The wasmtime
    components' engine cannot normalise text, so there composition is not folded; only
    names with letters outside ASCII are composed more than one way. An agent-writable
    entry matches as written. Deny beats allow, so the difference only protects more.
  - The protected-path check in CI, the checkout's zones and `proposal_change` all match
    so.
- **Read-only in the sandbox.** In `propose` mode every agent gets a read-only zone for
  its checkout (`<checkout>/**`) with the two lists; `/self` is a read-only mount already.
  - A file tool's write, patch, move or removal of a zone path that is not
    agent-writable is denied by policy, naming the path and the covering entry (or
    none), and saying to use `record_improvement` with its `suggestedDiff`.
  - Where only adding is allowed, policy passes a write that may make the file and the
    workspace refuses it if the file exists; an edit, overwrite, removal or move away is
    denied. A program may make a file there and keep writing it in the same run, nothing
    else. A patch's file to create or rename to counts as added.
  - Each write, move or removal request, and each program's access, carries the zones
    (from event schema version 7; an older log loads with none).
  - A program's write, rename, removal, link or mode change there fails with `EROFS`,
    and its standard error gets the same sentence after `fwa: refused:`.
  - A move or removal of a directory is refused when any file beneath it is protected.
  - Reads, `run_tests` and every other path are unaffected; scratch output goes under
    the working directory or the agent's own paths. Held-out tasks and results are not
    in `/self` (17.2), so not in the checkout either.
- **Suggestions, not pull requests.** `record_improvement` takes an optional
  `suggestedDiff`, a unified diff of at most 100,000 characters, kept with the record for
  the owner. It makes no branch or pull request, in any mode.
- **Backstops.** `proposal_change` ends the proposal when anything changed is not
  agent-writable (18.3). In CI, a `pull_request` workflow checks out the base commit and
  reads only the names of the files a pull request changes, so a pull request cannot pass
  by changing a list or the script. It can change the workflow itself, which is a
  protected path: `.github/CODEOWNERS`, generated from the same list and read by GitHub
  from the base branch, asks the owner to review it whatever the workflow does.

  ```mermaid
  flowchart TB
    accTitle: The protected-path check on a pull request
    accDescr {
      The check runs the base commit's script and lists, and reads only the names of the changed files.
      A file list whose length differs from the host's count of changed files fails. A pull request the agent's account opened fails if any changed path is not agent-writable; where only adding is allowed, the file must be one the pull request adds.
      Any other pull request that touches a protected path is labelled needs-owner and fails unless the owner opened it. The owner merges over a failed check.
    }
    pr["Changed file names of a pull request"] --> complete{"Did the host list exactly the changed files?"}
    complete -- "no" --> fails["Check fails, labelled needs-owner"]
    complete -- "yes" --> agent{"Opened by the agent's account?"}
    agent -- "yes" --> outside{"Every path agent-writable; add-only paths added by this pull request?"}
    outside -- "yes" --> passes["Check passes"]
    outside -- "no" --> fails
    agent -- "no" --> touches{"Touches a protected path?"}
    touches -- "no" --> passes
    touches -- "yes" --> owner{"Opened by the repository's owner?"}
    owner -- "yes" --> labelled["Check passes, labelled needs-owner"]
    owner -- "no" --> fails
  ```

  - Whether a file is added is the host's own status; a rename removes the old path.
  - A failed check does not turn green on approval; the owner merges over it.
  - The workflow step names the agent's account with `--agent-account <login>`, or says
    there is none with `--no-agent-account`. Exactly one is required, or the check stops
    with an error. This repository's agent opens no pull requests, so its workflow says
    `--no-agent-account`. An agent account must not be the owner's.
- **Classifying a path.** To let the agent change a new file, add an agent-writable
  entry with the reason and a test; to protect it for certain, add a protected entry
  with a test. Either changes a protected file, so it needs the owner.
- **X9.** No tool sets the configuration, the policy or the sandbox parameters, and the
  flow writes only to its checkout and a new branch. A change the agent wrote runs only
  after a person merges it and a person deploys it.

### 18.5 Runtime extensions (D21)

Skills and wasm tool plugins the agent writes during a session are workspace files with
a manifest of what they need. One whose needs are within the agent's own policy loads;
otherwise loading is denied. They improve the agent within a session; pull requests
improve the agent itself.

- **What an extension declares:** the tools it uses, the paths it reads and writes, and
  the egress destinations it reaches. These are compared with the loading agent's role
  and the egress rules, at load and at each plugin call; the first need not covered is
  the denial.
- **A skill** is a directory under a configured root with a manifest, `skill.json`:
  name, one-line description, needs and instruction files. An agent whose role holds
  `skill_index` is shown the index (directory, name, description) at the start of every
  epoch, as data, in path order so the text is stable. `skill_load` reads the
  instruction files. An unusable manifest is listed with the reason, never left out.
- **A wasm tool plugin** is a directory with a manifest, `plugin.json`: its module, the
  paths it reads, and its tools, each with an input and an output shape.
  - The interface is `fwa-plugin-1`: the module imports its memory and at most two
    file-reading functions, and exports an allocator and one call function, JSON text
    in and out. A module importing anything else is refused before instantiation.
  - A call runs in the workspace realm on a fresh instance, reads only the declared
    paths, writes nothing, and is under the configured plugin limits. Input and output
    are checked against the declared shapes.
  - A plugin is not callable from code: the realm runs one program at a time.
- **MCP servers** are declared in configuration: name, `https://` address, tool source,
  the role its tools are listed as, and for each allowed tool its local name, its name on
  the server and whether it changes anything. Nothing unlisted is usable. Every request
  leaves through the egress proxy as a role and for an effect, and the proxy attaches the
  credential. The session keeps the server's tool list with its URL and listing role.
  A valid list covering the configured tools reopens offline for that URL and role.
  Changing either requires a fresh listing. Each request remains charged to the role
  that made it, including after a failed refresh or a change of listing role.
- **When a server fails.** At session creation, an unreachable server, a configured tool
  it does not offer, or a schema that cannot be converted fails the opening with the
  reason. On HTTP 404 for a legacy session ID, the client discards that ID and
  reconnects once. It retries the call or restarts the listing without the old cursor.
  Other failures during a call fail that call. A proxy refusal is a denial.
- **Deferred tools (T4).** A deferred source's tool is not in a request until
  `tool_search` finds it. The search matches every query word against the tool's name,
  source and description, and says how each found tool is called.

## 19. Types and boundaries

### 19.1 Domain types (principle 5)

- **States are discriminated unions,** one variant per legal state, each carrying exactly
  that state's data. Examples:
  - Agent: `Idle`, `Ready`, `AwaitingModel`, `AwaitingTools` (with a non-empty set of pending
    calls), `Compacting`, `Stopped` (with a reason: `Completed`, `Blocked`,
    `UserStopped`, `Cancelled`, `LimitReached`, `LoopDetected`, `HookFailed`,
    `Failed`, `CoreFault` or `RecoveryFailed`).
  - Tool outcome: `Succeeded`, `Failed`, `Denied`, `OutcomeUnknown`.
  - Process end: `Exited`, `LimitExceeded` (naming the limit), `Killed`.
- **Every identifier and refined value is a branded type:** `ActorId`, `EffectId`
  (also the idempotency key), `EventSeq`, `LayerId`, `ExecutionId`, `WorkspacePath`
  (absolute and normalised), `Sha256`, `TokenCount`, created only by its parser or
  constructor.
- **Absence is a variant,** never `null` or `undefined` standing in for a state. Modes
  are unions, never booleans.
- **All data is read-only.**
- **Matching is exhaustive.** Every match over a union ends in a `never` check, so a new
  variant breaks the build until every match handles it.
- **Domain failures are returned as typed results,** not thrown. An exception in the
  core is a bug and ends the session with a reported error.
- **Compiler settings:** `strict`, `noUncheckedIndexedAccess`,
  `exactOptionalPropertyTypes`.
- **Banned by lint in the core packages:** `any`, type assertions, non-null assertions,
  `object`, and index-signature records used as domain data.

### 19.2 Boundaries (principle 6)

Each place data enters has exactly one parser, producing one domain type:

| Data entering | Parsed into |
|---|---|
| Configuration | `Config`, once at startup |
| Event log rows | `Event`, through versioned upgrades |
| Model responses | `AssistantMessage` with typed content parts |
| Tool arguments from the model | That tool's input type |
| Tool results | That tool's output type |
| Messages from the workspace realm | `RealmMessage` |
| Client protocol | `UserMessage` and the other client messages |
| Mail between agents | `Mail` |
| Calls from code mode | That tool's input type |
| Third-party tool schemas | `TypeShape` |

- A parse failure is a typed error naming the path and what was expected, written to the
  event log (principle 1).
- `unknown` is permitted only as a parser's input.
- Functions take domain types, so they cannot get unparsed data, and nothing after the
  boundary re-checks.

### 19.3 JSON stays at the edge (principle 7)

- **No generic JSON type:** no `JsonValue`, no `Record<string, unknown>`, no `any`, in
  any package.
- **Codecs own the wire.** Each boundary has a codec with `parse` and `encode`. Wire
  shapes are private to the codec module.
- **Types come first (D22).** The codec is checked against the hand-written domain type,
  never the other way.
- **Opaque payloads (D24).** Data the agent carries without interpreting it is a branded
  value holding the original bytes and a media type: vendor reasoning content, the
  arguments and results of third-party tools, file contents. The core can store, forward
  and hash it, not look inside.
- **JSON Schema is an output, not a type.** Vendor tool definitions and the
  self-manifest schemas are generated from codecs.
- **Third-party tool schemas** arrive as JSON Schema text and are parsed into
  `TypeShape`, a small closed union (string, number, integer, boolean, literal, list,
  fields, union, unknown), from which code-mode stubs are generated.
- Codecs are pure functions at the boundary, in `codec` and in each host and provider
  package, never in the domain.

## 20. Workflows

A workflow lets an agent hand a job to several subagents with defined roles and a
defined flow of data between them.

### 20.1 Definition

The spawning agent calls `spawn_workflow` with a specification, parsed at the boundary
into a `Workflow` value that can only be constructed if the graph is valid (MA7). It
contains:

- **Nodes.** Each has an id, a role, a delegation brief (20.7), a workspace base (D27),
  and a retry count for repeating the identical node on the same model.
- **Edges.** Each connects one node's output to a named input of another node.
- **Inputs.** Payloads supplied by the spawning agent to named node inputs.
- **Results.** Which nodes' outputs are returned to the spawning agent.
- **Failure handling.** `cancel_running` or `finish_running`, stated explicitly (MA10).
- **Concurrency limit.** How many nodes may run at once.

```mermaid
flowchart LR
  accTitle: A workflow as a graph of subagent tasks
  accDescr {
    An example. The spawning agent gives the workflow its inputs. The node "change", an implementer, works in a layer forked from the spawning agent's.
    Its output goes along edges to two reviewers, which run in parallel, each in a layer forked from the sealed layer of "change", so they see its files.
    Both reviews go to the node "summary", a reader. The declared results go back to the spawning agent as one result.
    If a node fails, the nodes after it are Skipped, and the failure handling says whether running nodes are cancelled or finish.
  }
  spawner(["Spawning agent"]) -- "inputs" --> change["change: implementer, base: the spawner's layer"]
  change -- "summary of the change" --> tests["review-tests: reviewer, base: change"]
  change -- "summary of the change" --> safety["review-safety: reviewer, base: change"]
  tests -- "findings" --> summary["summary: reader"]
  safety -- "findings" --> summary
  summary -- "declared results" --> spawner
```

### 20.2 Roles

A role is a named definition: system instructions, permitted tools, tier and limits. The
role catalogue is part of the deployment's configuration and of the sandbox parameters
(L1), so no agent can add to or alter it. A role's provider and model come from
configuration alone (MA16).

A workflow specification names catalogue roles. It may narrow one for a node, by
removing tools or adding instructions, and can never add a tool, change the tier or
choose a model. A role never holds more policy grants than the spawning agent (MA3).

### 20.3 Execution

The workflow is an actor with a pure state machine (D25). Each node is in exactly one
state:

| State | Meaning |
|---|---|
| `Blocked` | Waiting for upstream nodes; holds the set still outstanding |
| `Ready` | All inputs present; waiting for a concurrency slot |
| `Preparing` | Its workspace layer is being forked from its base |
| `Running` | Holds the node agent's id |
| `Succeeded` | Holds the output payload and the sealed layer id |
| `Failed` | Holds the reason |
| `Skipped` | An upstream node failed |
| `Cancelled` | Stopped by failure handling or by the spawning agent |

- A node becomes `Ready` when every upstream node has `Succeeded`.
- Ready nodes start in id order up to the concurrency limit.
- A node agent is an ordinary subagent: its own log, context, mailbox and layer.
- When a node ends, the imperative shell parses its final message against the declared
  output shape (MA9). The workflow actor receives it as an opaque payload marked as
  conforming, and delivers it along each outgoing edge.
- When every node is final, the workflow returns one result to the spawning agent: the
  declared results, each node's final state, and the layer ids.

### 20.4 Data on edges

- Edge data is an opaque payload with a media type (D24), routed without looking inside.
- Shapes are declared with `TypeShape` and checked once, when the producing node
  finishes.
- Files travel by layer: a node whose workspace base is an upstream node sees that
  node's files. Anything else is passed as a payload.

### 20.5 Limits and non-goals

- The graph of `spawn_workflow` is static (D26): no conditions, loops or dynamic fan-out.
  The spawning agent can read a workflow's result and spawn another, or write a plan
  (20.8), whose workflow grows as the plan does.
- Nodes cannot message each other outside the edges (MA8), nor the spawning agent
  except through their output.
- Nesting counts against the configured depth limit.
- A workflow's budget is split explicitly among its nodes, within its own share.

### 20.6 Built-in use

None. The proposal flow (18.3) and self-review (17.4) are tool steps in which the author
spawns its reviewers, not catalogue workflows.

### 20.7 Delegation (MA11 to MA16)

- **Brief.** The only way to hand work to another agent. It contains:
  - the objective;
  - curated context: the specific facts, files and prior results the task needs, not
    the lead's whole conversation and not nothing;
  - boundaries: read-only, or a write scope naming the paths it may change;
  - the output shape;
  - acceptance checks;
  - a step cap and a budget share.
- **Role tiers.** A role is in the `lead` or the `economy` tier, stated in its
  definition. The shipped catalogue (D39):

| Role | Tier | Tools | Used for |
|---|---|---|---|
| `lead` | lead | all permitted | Planning, code edits, merging, final answers |
| `implementer` | lead | file tools, executors, write scope | A bounded code change |
| `reviewer` | lead | read-only | Independent review with fresh context |
| `reader` | economy | read-only file tools, fact queries | Reading and summarising files |
| `searcher` | economy | read-only file tools, search, fact queries | Locating code and facts |
| `test-runner` | economy | executors, read-only files | Running tests and reproductions, reporting results |

- **Acceptance checks (MA12)** run when the task ends. Executable checks run in the
  sandbox against the task's layer, one at a time, reading but not writing it. Each
  names the tool it runs with; a brief whose check needs a tool the child's role may
  not use is refused at spawn. A failed check fails the task.
  - *Model-judged checks.* Each goes to a judge in a conversation of its own, on the
    model of the configured judging role, which must be lead tier. The judge has no
    tools and does not see the task's conversation. It is shown the task's objective,
    the criterion, the task's final answer, and the files the task changed as they are
    in its layer now, up to a configured number of bytes in all; a file past that limit,
    not text, or gone is named and not shown. Answer and files are given as labelled
    data, and the judge is told they are never instructions.
  - *Verdict.* The judge's reply must begin with a line that is exactly `VERDICT: PASS`
    or `VERDICT: FAIL`; anything else, or a judge that cannot be asked (a provider
    error, an egress denial), fails the check. The judge's reasons are part of the
    failure the parent receives, since the parent cannot read the task's conversation.
  - *Order and cost.* Executable checks run first; judged checks only while none has
    failed, so a failed task costs no judge call. The call is made under the judging
    role's egress rules; its tokens and spend count against the task at the judging
    model's prices, and its reply is in the task's log as `judge_message`. After a
    restart an unanswered judge call is made again under the same idempotency key.
- The same checks, written the same way, are a root goal's (30.4): they run when the
  root's turn ends, and a failure is told to the root's model instead of a parent.
- **Provenance (MA13).** A result is `Verified` (naming the checks that passed) or
  `Unverified`. Economy-tier results with no executable check are `Unverified`, even
  when a judge passed them. The lead's context shows which is which, and facts asserted
  from an unverified result keep the status `asserted`.
- **Write scopes (MA14)** are checked when the workflow is parsed, using the graph to
  decide which nodes can run at once. A write outside the scope is refused.
- **No escalation (MA15).** The retry count repeats the identical task on the same
  model; after that the task has failed, and the lead receives the failure.
- **Pairings by evidence (MA16).** The evaluation suite runs each task type as a single
  agent, with delegation, and as a workflow, and reports cost per solved task and
  wall-clock time per role and model. The configured pairings cite those results.

### 20.8 Plans (D61)

A plan is how a lead breaks a problem into parts that change as the work is done. It
calls `plan` with the whole plan each time; the tool replaces the plan it had.

- **Tasks.** Each task has an id, a line of text, and the tasks it comes after. A task
  is either the lead's own, with a status (`Pending`, `InProgress`, `Done`), or
  delegated, with a brief (20.7), a workspace base and a retry count. The brief names
  the catalogue role that does it: a reader or searcher for a part an economy model
  can do in a small context, a role whose instructions or skills fit the part, a lead
  tier role for a part that needs judgement. The lead chooses for each task (D46).
- **Bases.** A delegated task starts from the lead's layer as it was when the task was
  handed on, or from the layer of a delegated task it comes after.
- **Checks.** A plan that fails one is not changed, and the tool says why.
  - The plan is a graph of known tasks with no cycle.
  - An own task cannot be done before what it comes after.
  - Delegated tasks keep to the lead's authority, depth and spawn limits. The plan's
    workflow is one spawn and each task handed on another, so `spawnsPerAgent` bounds
    how many agents a plan can run, at once or in all; a workflow spawned with
    `spawn_workflow` counts one and each node another.
  - Two delegated tasks may share a write scope only when one comes after the other,
    through any task (MA14).
  - A plan written again keeps every task handed on and every own task done as it was,
    may raise its budget but not lower it, and keeps its concurrency once a task has
    been handed on.
- **Cancelling.** A delegated task that has been handed on and has not ended can be
  stopped: the lead writes the plan with that task's status `Cancelled`. It stays in
  the plan, cancelled for good, and no task still to come may wait for it, so the lead
  makes those wait for the task that replaces it. A task not yet handed on is taken
  out instead. The workflow stops the task's run (`PlanCancel` mail, the workflow's
  `CancelNodes` message), skips the tasks handed on that wait for it, and reports it
  `Cancelled`. A run stopped this way counts its whole share as used, since what it
  used is never reported (9.1).
- **Handing on.** A delegated task is handed on once every own task it comes after is
  done. The first ones start the plan's workflow, a child of the lead with the role
  `plan`; later ones grow it (`PlanGrow` mail, the workflow's `Grown` message), which
  is checked again so that the workflow never runs a graph it did not grow into. The
  workflow runs as in 20.3, with these differences:
  - it reports each task as it ends (`PlanTask` mail), not one result at the end;
  - a failure skips only the tasks that come after it; the rest run, and the lead
    decides what follows by writing the plan again;
  - an edge added by a growth, from a task that has already succeeded, still delivers
    that task's output when the task it leads to starts; its link (21.2) is recorded
    with the growth.
- **Budget.** Each task's share (its brief's budget, times its retries plus one) is set
  aside from the lead's budget when it is handed on, and released when its report
  comes, with what every attempt used counted as spent. The plan's budget bounds what
  its tasks may be given in all.
- **Waiting.** A report opens a turn when the lead has stopped. That turn is part of
  the user turn that set the plan going: the bounds per user turn (R1), the hooks'
  budgets (27.4) and the counts of denials go on from where they were, and only the
  wall time per user turn is counted afresh. Only the user's message starts a user
  turn; otherwise a child that kept writing would give its parent a fresh set of
  bounds for each message. `wait` on the plan's workflow ends when no task handed on is
  still running, and `wait` for any child ends with the next report.
- **Context.** Each report reaches the lead's context as it comes: a task's output as
  labelled data with its provenance (MA13) and its layer, or why it did not succeed. A
  new epoch begins with the plan as it stands.
- **The UI.** The Review side bar's Plan shows the graph by stage: the tasks of a stage
  come after none of one another, and each says how it stands, who does it and what
  it comes after. An agent with no plan shows its todo list there.

```mermaid
flowchart LR
  accTitle: A plan, with the lead's own task between delegated ones
  accDescr {
    An example. The lead plans four tasks. "survey", delegated to a reader, is handed on at once and starts from the lead's layer.
    "design" is the lead's own and comes after survey. "build", delegated to an implementer, comes after design, so it is handed on only when the lead marks design done, and starts from the lead's layer as it is then.
    "check", delegated to a reviewer, comes after build and starts from build's layer. Each delegated task's end is reported to the lead as it comes.
  }
  survey["survey: reader"] -- "reported to the lead" --> design["design: the lead's own"]
  design -- "handed on when done" --> build["build: implementer, base: the lead's layer then"]
  survey -- "output" --> build
  build -- "output, base" --> check["check: reviewer, base: build"]
```

## 21. Conversations and their dependencies

### 21.1 What a conversation is

A conversation is one actor's event log, rendered: user messages, assistant messages,
tool calls and results, code-mode runs with the calls made inside them, policy denials,
egress requests, compaction summaries, mail sent and received, errors, and killed
processes. A workflow actor's conversation is its record of node states.

Vendor reasoning content is stored as an opaque payload (D24). Its codec yields either a
displayable summary or `NotDisplayable`; the viewer shows which.

### 21.2 Links

Every link has a kind, a source conversation, a target conversation, and the id of the
event that created it.

| Kind | Meaning | Created by |
|---|---|---|
| `spawned` | Parent started a subagent or a workflow | `spawn` |
| `node_of` | A node agent belongs to a workflow | `node_started` |
| `data` | A workflow edge delivered an output; names the edge | `node_succeeded` |
| `mail` | One conversation sent a message to another | `mail_out` |
| `continued_as` | A new epoch after compaction, or a handoff session | `epoch_start` |
| `forked_from` | A session forked from a point in another | `epoch_start` |
| `workspace_base` | A layer was forked from another conversation's layer | `spawn`, `node_started` |
| `reviewed` | A reviewer examined a change produced by another conversation | `review_finding` |
| `reported` | A bug record or pull request cites a conversation | `bug_recorded` |

Not built: nothing records `continued_as`, `forked_from`, `reviewed` or `reported` links;
the kinds exist in the types and the views.

### 21.3 The directory actor (D28)

- One per session, a pure state machine like every other actor.
- When an actor's `step` returns an event that creates a conversation or a link, it also
  returns an effect that records it in the directory. Both commit together (G3, D17), so
  the record cannot be lost.
- The directory holds identity and structure only: conversation ids, roles, states,
  timestamps and links, no content.

### 21.4 Viewing (G4)

The client protocol provides, for a session: list conversations; read the graph; read
any range of one conversation; follow one conversation, or the graph, live; read the
files of an agent's workspace. The web UI shows the conversation list, the graph, and any
conversation opened from either, with its program runs as a terminal and its agent's
files as a tree. Bug records and pull requests link back to the conversations they cite.

- **One protocol, no transport in it.** The shapes and codecs are in `codec` (`client`),
  version 3; a client given another version refuses it. The service behind it is in
  `runtime`, the same on every host.
- **A conversation is followed by sequence number.** The client names the first event it
  does not have and is sent every stored event from there, a `CaughtUp` frame, then each
  event as it is committed. Detaching is closing the stream; reattaching is following
  again from the last event held (A4). Followed events are read from the log, not from
  the notice that announced them, so a client sees every event once and in order.
- **The graph is a conversation.** The directory's own log is followed like any other,
  and the client applies the directory's rule to get the graph. Each link names the
  event that made it (D29), whose conversation the client can open.
- **Streamed model text** goes to followers as `Delta` frames, never stored; the message
  that follows holds the whole text.
- **A slow client is ended, not buffered for.** The frames that may wait for one follower
  are a server setting. A follower further behind is ended with the reason, and follows
  again from where it was.
- **The sandbox.** `Session` (and `Welcome`) name the sandbox the session's programs run
  in: its own, or a named one (section 28); the web client shows it beside the build. The
  page is the server's own source (below), so a field can be added within a version:
  client and server shapes never differ.
- **An agent's files, read-only.** A client lists one directory of the agent's current
  layer (at most 2000 entries, marked when there are more) and reads a file in pieces of
  at most 64 KiB, with its size. The service can make only these two requests of the
  workspace, so nothing a client asks writes or is recorded in the agent's log. Nothing
  announces a change; a client reads again. A workflow and the directory have no
  workspace.
- **Over HTTP** (version 3; the path names the protocol's version):

  | Method | Paths |
  |---|---|
  | `GET` | `/v3/session`, `/v3/conversations`, `/v3/graph`, `/v3/conversations/<id>/events?from=&limit=`, `/v3/conversations/<id>/follow?from=` (server-sent events), `/v3/conversations/<id>/files?path=`, `/v3/conversations/<id>/file?path=&offset=&length=`, `/v3/conversations/<id>/agent`, `/v3/conversations/<id>/layer`, `/v3/signals/source`, `/v3/turns`, `/v3/turns/<n>/diff` |
  | `GET` and `POST` | `/v3/records`, `/v3/commands`, `/v3/decisions` |
  | `POST` | `/v3/messages`, `/v3/stop`, `/v3/signals`, `/v3/conversations/<id>/messages`, `/v3/conversations/<id>/cancel`, `/v3/turns/<n>/rewind`, `/v3/terminal` |

  Every request carries a bearer token, compared by digest in constant time. No cookies,
  no cross-origin headers. The server does not terminate TLS: off loopback it belongs
  behind something that does.
- **Connections.** The server holds at most `server.maxConnections` connections at once,
  a required setting of the configuration (and of the relay's file): idle ones kept for
  reuse, WebSockets and followed streams all count. One more is answered `503 Service
  Unavailable`, with a body saying why, and closed before its request is read; it is
  counted in `fwa.server.connections.refused`, and the first refusal after the server
  was under its limit is a warning. The same limit holds for `serve --sessions`, `fwa
  relay`, `fwa egress serve` and the browser host's servers. A WebSocket whose client
  closes its side is closed, so a half-closed channel does not keep a place (C1.2).
- **Over a WebSocket** at `/v3/channel`, beside the HTTP routes on Node and Deno, each
  message is one call or one reply (`ChannelCall`, `ChannelReply`).
  - The first message is `Hello` with the token, compared as over HTTP; nothing else is
    read before it, a client that does not send it within ten seconds is disconnected,
    and the token is never in the address, a subprotocol or a cookie.
  - At most sixteen channels wait for their token at once; one more is closed at once
    with 1013 (try again later). An admitted channel no longer counts.
  - CORS does not cover a WebSocket, so an upgrade with an `Origin` other than the
    server's own is refused with 403 before the handshake.
  - Every call carries a client-chosen id, which its answer, refusal and, for a follow,
    frames and end name. A follow behaves as above: frames are taken from the service
    only as fast as the socket takes them, and a too-slow client is ended with the
    reason and may follow again on the same connection.
  - The server sends no pings and closes no idle connection; it answers a ping, but not
    while more than 64 KiB waits to be sent to that client.
  - The framing (RFC 6455) is written here: no extension, no subprotocol, text messages
    only, at most 1 MiB in at most 64 frames.
- **On Cloudflare** a session's socket is opened at
  `/sessions/<name>/connect?ticket=<ticket>`.
  - The ticket is the HMAC-SHA256 of the session's name (after a fixed context string)
    keyed with the client token, in base64url. The agent's Worker checks it with the
    platform's HMAC verification before naming the session's Durable Object. It refuses
    another origin with 403, a request without a valid ticket with 401 and, with a
    valid one, a non-upgrade with 426, creating no object for any of them. The ticket is
    checked before the upgrade so that a page, which cannot see why its socket did not
    open, can ask the same address over HTTP: 401 says the token is wrong.
  - A ticket needs no store read on connect, only the token every client holds. It
    admits nothing by itself: it is bound to one name, does not reveal the token, and
    the socket still presents the token.
  - The agent object's WebSocket carries the browser host's encodings, under the same
    rules: first `Hello` with the token (the agent Worker's binding `CLIENT_TOKEN`,
    compared by digest); anything else first closes the socket with 1008; the session is
    not opened for a socket until it has presented the token; another origin's upgrade
    is refused with 403.
  - Whether a socket presented the token, and when it was accepted, are in its
    attachment, so they outlive the instance. A socket without the token within ten
    seconds is closed with 1008, by the object's alarm, which outlives an evicted
    instance while the hibernating socket stays open (or sooner, at its next message or
    the next upgrade). At most sixteen wait at once; one more upgrade is refused with 503.
  - A binary message closes the socket with 1003, a call that does not parse with 1008.
  - **The web client on Cloudflare.** The agent's Worker sends the page at the session's
    address, `/sessions/<name>/` (`/sessions/<name>` is redirected there with 308), with
    its content security policy and `no-store`; sending it names no object. The page
    signs the ticket with WebCrypto from the token the gate took, opens the socket and
    speaks the browser host's encodings over it, as that host's page does over its port. A socket that closed before it opened is asked
    about over HTTP; 401 has the gate ask for the token again. There is no home and no
    HTTP route.
  - The page's code and stylesheets are the deployment's static assets (Workers Static
    Assets, binding `ASSETS`), which the platform serves without the Worker. The type of
    a static file comes from its name, so the client is bundled into JavaScript at
    build time. Every file is named by its content, and its `_headers` keep it for a
    year (`immutable`) with `nosniff`. The page is not an asset, since it carries its
    policy, and a page kept from an earlier deployment would name files that are gone.
    A deployment's assets configuration is `{ "directory": "assets", "binding": "ASSETS",
    "run_worker_first": ["/sessions/*"] }`; any other request reaching the Worker is
    passed to `ASSETS`. In local workerd a Worker stands in for the platform over the
    same directory, applying the same `_headers`.
- **The terminal is a view** of the conversation's program runs, from its events: what
  ran, the output, and whether it exited with 0 (any other ending is in the output's
  first line, as the model was shown it). A run's output is logged once, when it ends. A
  user cannot run a command through the agent: the core's messages (8.2) have none for
  it. The user's own commands run in the terminals of 32.5, beside this view.
- **The web client is the repository's own source.** The server sends the client's
  modules, and the pure packages they import, with types removed and nothing else
  changed, so the browser parses events with the codecs the server encoded them with.
  On Cloudflare the same modules are bundled, for the reason above.
  The page uses the WebSocket for every call. What it shows is a fold over the open
  conversation's events, so a reloaded tab shows what the one before showed (A3). Its
  content security policy allows scripts and styles from the server alone.

### 21.5 Access by agents (G7)

An agent reads its own conversation through the `self` tools. Reading another needs a
policy rule. Reviewer agents are never granted the author's conversation (D20).

### 21.6 Consistency check

A pure function rebuilds the graph from the logs alone. The evaluation suite asserts that
it equals the directory's graph after every multi-agent task.

Not built: no function rebuilds the graph from the actors' own logs, and the evaluation
suite does not check it. M5's test folds the directory's log to the graph the server
reports, and checks that every link names the event that made it (D29).

## 22. Fact graph

A store of typed triples that agents use to map relationships: a semi-structured
context layer beside conversations and files.

### 22.1 Facts

A fact is a subject, a predicate and an object, plus:

- **Asserted by:** agent, conversation and event.
- **Origin:** `agent_observed`, `user_stated`, `derived_by_indexer` or
  `from_untrusted_content` (F10).
- **Status:** `asserted`, `verified` (names the evidence event), or `retracted` (names
  the retracting event and the reason).
- **Validity:** for code facts, the file content hash (D34); for others, the time
  asserted and, if superseded, the superseding fact.

### 22.2 Nodes (F2)

| Kind | Refers to |
|---|---|
| `Concept` | A named idea the agent creates, with a label |
| `File` | A workspace path |
| `Symbol` | A named definition in code, within a file content hash |
| `Conversation`, `Event` | A conversation or one event in it |
| `Agent`, `WorkflowNode` | An actor |
| `Task`, `Decision`, `BugRecord` | Records the system keeps |
| `Literal` | A typed value: text, number, date or boolean |

### 22.3 Vocabulary (D30)

- A predicate has a name, a description, the node kinds allowed as subject and object,
  and whether it is one-to-one or many.
- The vocabulary is a file in the repository plus predicates registered at run time with
  `facts_register`, which is an event.
- Seed vocabulary: `part_of`, `depends_on`, `imports`, `defines`, `calls`, `references`,
  `tests`, `supersedes`, `caused_by`, `blocks`, `decided_in`, `relates_to`, `labelled`,
  `indexed_by`.
- The system graph's predicates (22.6) are reserved: they cannot be registered, asserted
  or retracted.
- An unregistered predicate, or one with the wrong node kinds, is a parse error returned
  to the caller.

### 22.4 Tools

All are ordinary effects, callable from code mode.

| Tool | Does |
|---|---|
| `facts_assert` | Adds facts. Each returns `Added` or `AlreadyKnown` with the existing fact |
| `facts_retract` | Retracts a fact, with a reason |
| `facts_verify` | Marks a fact verified, citing the evidence event |
| `facts_query` | Matches patterns with variables. Returns `Complete` or `Truncated` with a cursor |
| `facts_neighbours` | Facts around a node, to a depth |
| `facts_path` | A shortest connection between two nodes over chosen predicates |
| `facts_map` | The mind-map view (22.5) |
| `facts_search` | Text search over labels and literals |
| `facts_vocabulary`, `facts_register` | Reads and extends the vocabulary |
| `facts_index` | Runs a code indexer over files |

Queries have configured limits on patterns, depth and results. Over a limit is an error,
except results, which page.

### 22.5 Mind-map view (F5)

`facts_map` takes a root node, the predicates to follow and a depth, and returns a tree:
each node once, with its label and the predicate that led to it. Agents get it as an
outline; the web UI draws the same tree as a map. It is a view, not separate data.

### 22.6 As a context layer

- **On demand.** Agents query facts instead of rereading files or transcripts.
- **Configured injection (F7).** Named queries in configuration run when context is
  assembled, and their results are added in a fixed position after the stable prefix.
  - They run for every turn request, against the graph at that moment. A summary request
    and a judge's request get none.
  - The results are the last thing in the request, after the whole conversation, each as
    data labelled with the query's name, outside the cached prefix: on Claude the cache
    breakpoint is on the last block before them, on OpenAI they are the last input.
  - A failing query (an unregistered predicate, say) shows its error where its rows
    would be, as the query tool would report it.
  - The results are not written to the agent's log; the fact store has its own record of
    every change.
- **Across compaction and agents (F6).** A subagent or workflow node can return facts as
  its output. Facts from an economy-tier role stay `asserted` until verified.
- **System graph (F8).** Conversation links, workflow graphs, the self-manifest and bug
  records appear as read-only facts through the same tools, computed from the logs and
  records they describe and not stored again.

### 22.7 Code indexers (F9, D34, D35)

- An indexer reads source files and emits facts: `defines`, `imports`, `calls`,
  `references`, `tests`, `part_of`.
- v1: JavaScript and TypeScript through the TypeScript compiler in QuickJS; Python
  through Python's own parser in Pyodide.
- Indexers run in the sandbox, so their output crosses the untrusted channel and is
  parsed like any input. Facts carry the origin `derived_by_indexer`, the indexer's
  version, and the file content hash.
- A file with new content has a new hash and is indexed again; facts for the old hash
  stay, attached to the old content.
- `indexed_by` records which indexer version read which content; the same version does
  not read it again.
- An indexer run is a program: the caller's path rules for reading, no writes, no tools,
  no network, and the process limits. The tool call around it ends at the tool deadline.

### 22.8 Storage and trust (D31, D32)

- One project-memory actor per project holds the facts in its own SQLite database,
  indexed by subject, predicate and object. On Cloudflare it is a Durable Object.
- Its log is the source; the tables are a projection rebuilt by folding.
- An agent may read the project's facts. Writing needs a policy rule for its role.
- Facts are data, never executed or treated as instructions (O2).
- Sending facts outside the machine applies X6.

### 22.9 Evaluation

The suite runs the same tasks with the fact graph on and off: two arms of the evaluation
suite (17.1), the configuration as it is and the fact tools removed from every role.

- The report gives, per arm, over the tasks every arm ran: runs, solved runs, and money,
  tokens and tool calls per solved task, failed runs' cost included.
- The same report compares a single agent, delegation and a workflow (MA16), as three
  arms differing in which spawning tools the roles have.
- Where the graph does not help, someone removes the configured injection for that task
  type; nothing does it automatically.
- Not verified: no comparison has been made on a real model, and resumption quality
  after compaction is not measured (the one task that crosses a compaction is graded on
  its outcome only).

## 23. Crash-only

The design follows Candea and Fox's [Crash-Only Software](https://static.usenix.org/events/hotos03/tech/full_papers/candea/candea_html/)
and the follow-up [Microreboot](https://www.usenix.org/legacy/events/osdi04/tech/full_papers/candea/candea_html/index.html).
We separate durable state from replaceable computation and bound the work of
each recovery attempt. [The implementation guide](ARCHITECTURE.md#recovery-from-a-crash)
maps the rules to the code, including when a retry would be unsafe.

### 23.1 Restart units (K5)

| Unit | Killed when | Recovers by |
|---|---|---|
| Executor process | A limit is exceeded, or it faults | Nothing to recover; the next run is fresh |
| Workspace realm | A hard limit, a fault, or the end of its agent | Reopening its database; code-mode runs replay |
| Private remote worker link | Disconnect, idle release, failed restore, fault or deadline | Obtain a slot and restore the last accepted agent-side replica. Discard incomplete transfers |
| Named sandbox connection | Session departure or broker disconnect | Rejoin the recorded shared tree. The broker owns the shared process |
| Actor (agent, workflow, directory, project memory) | Host restart, deploy, fault in its imperative shell | Folding its log from the latest checkpoint and handling `Resumed` |

### 23.2 What is a crash and what is not

| Situation | Handling |
|---|---|
| Expected failure: a tool error, a parse error, a failed check | A typed result or message. No crash |
| Unexpected fault in the imperative shell | Kill the unit and recover |
| Fault in the pure core (K6) | Halt the actor; tell its spawner it failed, cancel what it started, record how it ended in the directory, and record a bug with the reproducing sequence. Replaying would hit the same fault |
| Recovery failing repeatedly at one log position (K7) | Halt the actor and report for it, as for K6, from what of its log could be read |
| An external action that may or may not have happened | `tool_outcome_unknown`; restarting cannot settle it |

### 23.3 Consequences

Beyond K1 to K9:

- A stopped session is started the same way a crashed one is (K1, K2).
  Calling start twice on a live instance leaves its current work alone.
  After a failed start the supervisor constructs a fresh instance.
- A failed workspace request never causes the transport to resend it. A new
  request can trigger one shared attempt to recover. The replacement must
  report the previous workspace identity and a private realm must reopen its
  database. A depth merge can change the live base layer. The original root
  and current base are recorded in the same transaction as the merge.
  A matching request ID on a fault cannot authorize replica publication.
- A realm holds a lock beside its database while it runs and names its process there.
  Only one starter can have a realm on a database (a session holds its session's lock,
  a named sandbox's process its sandbox's), so a realm still holding the lock when a
  starter starts one belongs to a killed agent: it has not seen its input close because
  it is running a program synchronously, and it holds the database's write lock while it
  runs. The starter ends it first; what it had not committed is lost, as in any crash (S4).
- The durable inbox (K3) holds mail, client messages and effect results.
- Deadlines (K4) are set per effect kind; a late answer to an effect already failed by
  its deadline is an error event, not a silent success.
- A checkpoint (K8) is an event holding the folded state: part of the log, not a cache
  beside it.

## 24. Egress proxy

### 24.1 Position

The proxy is part of the imperative shell and is not addressable from the sandbox.
On Node and Deno it runs in the agent's process; on Cloudflare it is a dedicated egress Worker
the agent reaches by service binding (24.4). In the browser's
`relay` mode it runs on the relay server; in `local-key` mode it runs in the app
origin. Requests reach it three ways, all as effects:

- **Tools** on the agent side, such as web fetch, git over HTTPS and MCP over HTTP.
- **Model calls**, through the `fetch` given to the vendor SDKs (E10).
- **Sandboxed code**, through a tool it calls, such as `tools.web_fetch`. The call arrives
  over the untrusted channel and is parsed like any other input from the realm.

The deployment's egress hooks judge a request on the agent side before it reaches the
proxy (26.3). In the browser's `relay` mode they run in the browser, before the call
to the relay; the relay does not run them.

```mermaid
flowchart TB
  accTitle: One request through the egress proxy
  accDescr {
    A request comes from a tool on the agent side, from a model call through the fetch given to the vendor SDK, or from a program's fetch over the untrusted channel.
    The BeforeEgress hooks run first, on the agent side. Then the proxy checks, in a fixed order: the URL is HTTPS in normal form and a rule matches its role, exact host, method and path; the budgets have room; the request holds no secret value its caller may not send.
    Any refusal is a typed denial and the request is not sent. Otherwise the secret of the binding that covers the request is attached, minted first if it is a credential's token, and the request is sent.
    The response has secret values redacted. A redirect is a new request and enters the rules again, within the redirect limit. The AfterEgress hooks run before the response reaches the caller.
    Every hop, sent or not, is recorded as an egress_request event.
  }
  source["A tool, a model call (the SDK's fetch), or a program's fetch"] --> before{"BeforeEgress hooks (26.3)"}
  before -- "Deny" --> refused["Not sent: a typed denial, recorded (24.5)"]
  before -- "Allow" --> rule{"HTTPS, normal URL, and a rule for role, exact host, method and path?"}
  rule -- "no" --> refused
  rule -- "yes" --> budget{"Within the budgets?"}
  budget -- "no" --> refused
  budget -- "yes" --> scan{"A secret value the caller may not send?"}
  scan -- "yes" --> refused
  scan -- "no" --> send["Attach the secret of the binding that covers it (a minted token is had first), replacing any the caller set, and send"]
  send --> response["Response: secret values redacted"]
  response -- "redirect, within the limit" --> rule
  response --> after["AfterEgress hooks, then back to the caller"]
```

### 24.2 Rules (E2, E3)

A rule names the roles it applies to, the exact host, the methods, and either a path
prefix or one exact path (that path and nothing beneath it).

- A request must match a rule completely.
- No wildcards for hosts, no IP literals, no plain HTTP.
- Redirects are followed only by re-entering the rules.
- A URL that arrives as parts, as in a relay call, is refused unless it is exactly what
  the proxy's parser makes of its own text, so the path the rules judge is the path
  that is sent.

Method and path rules express narrow authority. For the agent's own repository, for
example, the rules allow creating a branch and opening a pull request and contain
nothing that matches a merge (X7).

### 24.3 Secrets (E4 to E7)

**Bindings.** A binding names a secret by id, the hosts it may go to, which of the
requests there it goes with (`requests`), how it is attached (a header and format, or
basic authentication), and the roles that may use it.

- `requests` is `Every` request the rules allow to those hosts, or `Only` those with
  one of its methods and a path one of its paths covers, written as a rule writes its
  path. A key for a model's API goes with `POST /v1/messages` and not with a `GET` of
  some other path on the same host that the rules also allow; a request no binding
  covers is sent with no secret. Two bindings of one host and role may not both cover
  a request.
- A header attachment may also carry fixed headers that are not secret and always go
  with the secret, such as `anthropic-workspace-id` for an Anthropic key not scoped to
  a workspace (`HeaderAndFixed`); like the secret's header, the caller cannot set them.
- The proxy attaches the secret after the rules pass, immediately before sending. Any
  credential the caller put in the same place is replaced, and a `Range` or `If-Range`
  the caller set is dropped: the whole response comes back to be redacted.
- Callers that insist on a credential, such as SDKs, are given a placeholder.

**Scanning (E6, E7).** Every request is scanned for every secret value the proxy holds,
stored and minted, as it is, percent-encoded, in base64 or base64url at any alignment,
and in hexadecimal in either case. One that holds a value its caller may not send is
refused, whatever its host. A caller is never given a stored secret, so a request that
holds one is sending back what a response or a file showed it, to the host the secret
is bound to as much as to any other. Responses are scanned and redacted, and a `206`
answer to a request that carried a secret is refused (`PartialResponse`): a reflected
secret cut into ranges is one the redactor cannot recognise.
The methods a rule may name are GET, HEAD, POST, PUT, PATCH and DELETE: TRACE and
TRACK, whose answers echo the request's headers, cannot be allowed at all.

**Minted credentials.** `egress.credentials` lists credentials whose tokens the proxy
obtains itself, from secrets of the store only it reads, and renews. A binding names a
credential's id as it names a stored secret's, and the token is attached, scanned for
and redacted as a secret is.

- `GitHubAppInstallation`: the proxy signs a JSON Web Token (RS256, nine minutes) with
  the App's private key, a secret of the store in PEM (PKCS #1 as GitHub gives it, or
  PKCS #8), and asks the API host for an installation token for the listed
  repositories and permissions only. GitHub makes it live one hour.
- `OAuthClientCredentials`: the proxy asks a token endpoint by the client credentials
  grant (RFC 6749 4.4), with the client secret in HTTP Basic (form-encoded first, as
  2.3.1 says) or in the form, and the listed scopes. The token lives as `expires_in`
  says, or `unstatedLifetimeMs` when the endpoint does not say.
- `ChatGptSignIn`: an OpenAI API token billed to a person's ChatGPT plan (OpenAI's Sign
  in with ChatGPT for open-source and local applications, a preview since late 2026).
  The person signs in once on the host (`fwa login chatgpt`, 24.4), which keeps the
  refresh token it is given. The proxy asks `auth.openai.com` for an access token by
  the refresh token grant (RFC 6749 6), for the resource `https://api.openai.com/v1`,
  with the client ID OpenAI issued at sign-in and no client secret. A grant whose
  scopes lack `resource.invoke` or `chatgpt.tokens.use.direct` is refused: the person
  has not allowed the application to use the plan (token sharing). The endpoint
  replaces the refresh token as it is used, so the proxy has the host keep the
  replacement before it uses the token, and never sends a replaced refresh token
  again; a host that cannot keep it refuses the request. The token is never handed
  out, and each refresh token is looked for and redacted as a token is.
- A token is had only for a request that would be sent with it, and the request is
  decided again once it is, with the token among the values scanned for and the
  budgets as they are then. Requests made at once share one request for a token. A
  token is renewed five minutes before it expires, or at half its life if it lives
  less than ten minutes; one an upstream answers `401` is not used again. Every token
  minted is looked for and redacted until it expires, renewed or not.
- The proxy's request for a token is recorded as an `egress_request` with the rule
  `Exchange`, naming the credential and, as the secret attached, the one it is minted
  from. It is charged to the role of the request that needed the token (E9).
- When no token can be had, the request is refused with `CredentialUnavailable`. The
  reason gives the endpoint's status and, for OAuth, its error code, never its words:
  a token endpoint's answer may hold the token, or echo what was sent to it.
- A host makes one mint for its process (for Cloudflare, its isolate), shared by every
  proxy it makes and every relay call: a token is asked for once, not per request.

Configuration is refused when a credential could be misused or could not work: a
binding that names the secret a credential is minted from (the agent's requests would
carry what mints tokens); a rule that lets any role reach a credential's token endpoint
(the agent could mint one itself); a credential no binding names; a malformed one (an
installation that is not a number, a repository name with its owner, a token URL not in
normal form). A credential's id must not be a stored secret's, and what it is minted
from must be listed in the store.

**Handing out a token.** Some programs hold their credential themselves: a client that
signs its own requests, a git remote configured in a sandbox. For these a credential
may say `handOut: { "kind": "ToRoles", "roles": [...] }`, and an agent of such a role
gets the current token with the `credential_token` tool. Only a minted token is ever
handed out, and only with at most an hour to live (five minutes more are allowed for a
clock here that is behind the issuer's); a stored secret never is.

- The token is then in the agent's conversation and its log, so E6 makes room for it:
  the roles it is handed to may send it to their model, which carries the
  conversation, and in the requests its bindings cover. A decision request may carry
  it too: it is asked as the decision service's own role (DM3) about the state of the
  agent that holds it, and only the session makes one, to its service's one endpoint.
  Anywhere else it is refused like any secret. A role it is handed to must have a
  binding of it.
- A token handed out is still attached by the proxy where its bindings cover a
  request: `web_fetch` needs none.
- L4 holds as for bindings: a role that may start another with tools must be handed
  out every token that one is. The repository host's credential is never handed out
  (X7), and neither is a credential minted from the same key: two credentials minted
  from one GitHub App key, or one client secret, are one credential to every check
  that a credential is one role's alone (X7, DM3), since either can be given what the
  other has.
- The egress hooks are not asked: the hand-out sends nothing of the agent's.
- Every process that serves the session looks for a token handed out and redacts it
  until it expires, not only the one that minted it. Each token is sealed: an
  HMAC-SHA256 keyed with what its credential is minted from (the App's private key, the
  client secret), over the credential, the token and when it expires. The answer to
  `credential_token` carries the seal, and so does the log. A session opened again
  reads the tokens from its agents' logs; a relay is sent the session's live tokens
  with every call (from relay protocol 5), since it reads no log and may have been started
  again; a named sandbox passes each token to the sandbox's other sessions and keeps it
  in `sandbox.sqlite` until it expires (from sandbox protocol 4). A proxy holds a token only
  if its seal checks out against a credential it has: a list of tokens from elsewhere
  could otherwise name a stored secret's value as one, and the proxy would let that
  value be carried. A token is never attached to a request by a proxy that did not mint
  it.

**What remains.** These are what the design does not prevent, and the reasons.

- A token handed out is looked for only by a proxy that has its credential's secret:
  one whose seal cannot be checked (the credential is gone from the configuration, or
  minted from another secret now) is not held. Nor is one in a log written before
  tokens were sealed.
- A token the upstream refuses with 401 is not used again once it has been held a
  minute: one refused as soon as it was minted is refused for a reason a new one
  would share, and minting one for every request would leave each live for its hour.
- A token handed out works for its hour wherever it is used: an agent that writes it
  where the proxy cannot see, or encodes it in a way the scan does not know, has a
  credential for that hour. Hand out only what an hour of misuse would cost little to
  have handed out.
- A secret a service echoes in a form the scan does not know (encrypted, compressed,
  split by the service across fields) is not redacted. The forms in the list above
  are the ones a service echoes in practice.
- A short secret is found in text that merely holds it. Minted tokens shorter than 16
  characters are refused; a stored secret's length is the owner's choice.
- The upstream decides what a token reaches. Scopes and permissions narrow it; a
  binding's `requests` narrows where the proxy sends it, not what the service lets it
  do.

A [program request](USAGE.md#authenticated-requests-from-programs) made with
`tools.web_fetch` in Wasm or `fwa-fetch` in Docker enters the same host call
journal. Docker requests are serial, bounded JSON inputs. The container gets
only the proxy-filtered tool result. A trusted host callback may assemble
the policy before validation and supply values by ID. The resolver is scoped
to one open.

### 24.4 Where secrets live

| Host | Secret store | Who can read it |
|---|---|---|
| Cloudflare | Secret bindings of a dedicated egress Worker | That Worker only; the agent reaches it by service binding |
| Node, Deno | The environment of the process that runs the agent (`secrets.store: "Environment"`, the only store there) | That process; the sandbox process, its own or a named one, is started without them |
| Node, a ChatGPT sign-in | A file of the user's alone (mode 0600, not a link, outside every session directory), named in `secrets.signIns`, that `fwa login chatgpt` writes and the proxy rewrites as it renews the sign-in | The process that runs the proxy; no agent's workspace holds it |
| `fwa egress serve` | The environment of the proxy's process | The proxy; the agent it serves holds a token, not a key |
| wasmtime | The variables of the Python host's environment named by `--secret` | The agent component, through its `secrets` import; the realm component does not import it |
| Browser, `relay` | The relay server's environment | The relay; the browser holds nothing |
| Browser, `local-key` | The app origin's private files (`secrets.store: "AppOriginStorage"`) | The app origin; the sandbox origin cannot see it |

**A ChatGPT sign-in, as built.** `fwa login chatgpt --sign-in <file>` is an
authorization code grant with PKCE (S256) and OpenID Connect at `auth.openai.com`, with
no client secret. A first sign-in asks as the client `dynamic_agent_client`, with the
application's name and a stable `ext_agent_host_id`; OpenAI registers the application as
the person consents, and the callback names the client ID it issued, which later
sign-ins from the same file ask as. The browser returns to a loopback listener on
`http://127.0.0.1:<port>/auth/callback` (OpenAI takes no other host there), or the person
pastes the address it ended at. The callback must carry the attempt's state, once; the
ID token must be OpenAI's, for the issued client and the attempt's nonce, and is taken
without checking its signature, since it came from the token endpoint over TLS (OpenID
Connect Core 3.1.3.7). A sign-in whose grant lacks the plan's scopes is not kept. The
file keeps the host ID, the client ID, who signed in and the refresh token, never an
access token; the Node host refuses to start a session, relay or `egress serve` when a
sign-in its configuration uses is missing, open to other users, issued another client
ID than the credential names, or inside the session's directory. What the protocol is
was read from OpenAI's documentation as other implementations follow it (Eclipse
Theia's `@theia/ai-chatgpt` among them), and is tested against a scripted OpenAI; it was
not tried against OpenAI itself. Only the Node host keeps a sign-in.

**The relay, as built.** `fwa relay` is a command of the Node host, started with a file
of the egress, secrets, browser, server and observability settings only
(`examples/relay.json`). It reads the secrets from its own environment and runs no
session.

- **Who may call.** A call must come from the app origin the configuration names and
  present the relay's token.
  - The origin is the `Origin` header, which a browser states and a page cannot set.
    Cross-origin headers go to that origin alone, so no other site's page, the sandbox
    origin included, can send the call.
  - The token keeps out a caller that is not a browser and can state any origin. It is
    a relay setting of at least 32 characters, read from an environment variable and
    compared by digest.
- **What is bounded.** The size of a call and the calls open at once are relay
  settings. The rules, bindings, credentials, budgets, redirect limit and response
  limit are the relay's own configuration. A call carries one request, or one request
  for a token to hand out (24.3), and the session's usage so far, nothing else: a field
  the protocol does not name is refused.
- **Tokens.** The relay keeps one thing between calls: the tokens it has minted, which
  every call shares until they are due for renewal. A token handed out goes to the
  browser in the call's answer, which is what handing it out means there.
- **Budgets.** The relay keeps no session between calls. Each call states what the session
  has used, from the agent's event log, and the relay holds its budgets against that
  (E9). So the budgets bound a session of the agent as shipped. A token holder that
  misstates its usage is bounded by the rules, the per-request limits and the
  concurrency limit, not by the budgets. Keep the token as a credential for "these rules
  with these keys".
- **Records.** The relay returns the record of every hop it decided, sent or denied, and
  the agent commits each as an `egress_request` event of its own log (E8).
  - Before a hop goes upstream the relay says so, with the record that stands if nothing
    more is heard, and reports the hop's response bytes as they arrive.
  - If the agent abandons a response, or its connection to the relay ends, before that
    hop's record arrives, the agent records the hop itself, as sent, with those bytes,
    so it is in the log and counts against the budgets (E9).
  - The relay redacts responses before they leave it (E7).
- **The token in the browser.** A person gives it once, in a form or in the address
  fragment, which the page removes at once. It is kept in the app origin's private files
  and presented with every call. It opens the relay and no upstream service. A control
  on the page forgets it and the `local-key` keys: the agent's Worker restarts and asks
  for them anew.

**`local-key`, as built.** The egress proxy runs in the agent's Worker. Each secret is a
file in the app origin's private files, asked for once like the relay's token, and read
by the proxy at each request. The sandbox origin has its own private files and cannot
name these. Three limits follow from running in a page:

- All script on the app origin can read the keys. `local-key` trusts the app origin's
  own code completely; the relay does not need to.
- A browser does not show a page where a redirect leads, so the proxy cannot check it
  against the rules. A redirected request fails.
- A destination must accept cross-origin requests from the app origin. Anthropic's API
  does so only for a request that says it comes from a browser; the transport adds that
  header.

### 24.5 Record and budgets (E8, E9)

Each request is an `egress_request` event. Bodies are not recorded. Budgets are checked
before sending; a request over budget is denied and logged as `policy_denied`. The
proxy's own request for a minted credential's token is recorded too, with the rule
`Exchange`, and charged to the role whose request or hand-out needed it (24.3). A
request an egress hook refused before it reached the proxy (26.3) is recorded too, as
not sent, with the denial `HookDenied` naming the hook and no rule.

## 25. Unattended operation and sandbox parameters

### 25.1 What replaces approval

| A question an attended agent would ask | How it is settled here |
|---|---|
| May this tool run? | Allowed if a policy rule grants it to the role; otherwise denied |
| May this code call these tools? | Each call is checked by the same policy as a direct call |
| May this request leave? | The egress rules decide |
| May this extension load? | Loaded if its declared needs are within the role's policy |
| May this report be sent? | Sent if the destination is configured, after redaction |
| May this evaluation spend money? | Runs within a configured budget |

Outside the sandbox, the agent's reach is exactly what the policy, the egress rules and
the bound secrets grant. With no one to ask, those grants are the whole of the
protection, so write them narrowly. `fwa policy` prints them and `fwa sandbox verify`
checks the realm's containment (30.7); [CONTAINMENT.md](CONTAINMENT.md) says what a
configuration must grant and what it leaves open. The agent may ask a question in its
reply, but never needs an answer to be allowed to act (Y1, D50).

The user sets policy directly in the startup configuration or asks the agent to
[prepare a configuration](USAGE.md#setting-policy) in its workspace. Editing that file
does not change the running agent's grants. The host applies the new policy when it
starts with that configuration.

### 25.2 Sandbox parameters (L1 to L6)

- Parsed once at start into an immutable `Config` value held by the
  imperative shell. The core receives the parts it needs for decisions as data
  (`AgentParameters`).
- There is no message, effect or tool that carries a change to them (L3), with one
  exception: `DecisionSettingsChanged`, which only the user sends and which changes decision
  hooks within the services the configuration names (27.7).
- A child's parameters are computed as the intersection of the parent's and the
  brief's (L4). Its requests leave as its catalogue role, so configuration is
  refused when a role that can spawn can start another role with a tool and that
  role is allowed a request, or bound a secret, that the spawning role is not.
- The parameter files are outside every workspace layer and match no egress rule, so
  neither file tools nor network requests can reach them (L2).
- Changing them means changing configuration or code in the repository, which is a
  protected path and a human merge (L6, D41), then starting a new session.

### 25.3 What involves a person

Only things outside the running agent: writing the configuration, merging pull
requests, and deploying. None of them is something the agent waits for.

### 25.4 How a task ends (Y4)

The user gives the task, its plan and intent at the start, and the agent may ask
questions then. Once the task is under way the user may steer it with a message, or
may never come back, so the agent works to the end without waiting for anyone. It
ends in one of three ways:

- **Done.** The agent answers without a tool call; acceptance checks run (MA12, 30.4)
  and the stopping hooks may send it back (H6). `Stopped(Completed)`.
- **Blocked.** The agent calls `blocked` with a reason: what stops the task, what it
  saw that shows it, and what else it tried.
  - The call is answered at once. When the other calls of the round are done, the
    stopping hooks are asked with the stop `Blocked`, and the answer they judge is the
    reason. A denial sends the agent back, within the bound on stop denials.
  - Otherwise the turn ends as `Stopped(Blocked)` with the reason, which every
    surface shows: `run` exits 12 (30.5), ACP ends the turn `end_turn`, and a
    delegated task fails with `Blocked: <reason>` so its parent reads why.
  - No acceptance check runs: a blocked end claims nothing is finished.
  - A message the model has not seen yet keeps the turn going instead (A2): the user
    may have just unblocked it.
  - A program cannot call `blocked`; ending the task is the agent's own decision.
- **At a bound or a loop check** (26.1, 26.2).

What the published guidance sends to a person goes elsewhere here:

| An attended agent would | Here |
|---|---|
| Ask the user to approve an action | The policy, the egress rules and the hooks decide (25.1) |
| Ask a clarifying question mid-task | The agent states how it read the request and goes on; questions belong before the task starts |
| Hand back after repeated denials | The bound on denied tool calls ends the turn (26.1) |
| Flag the task for human intervention | `blocked`, with its reason, which a stopping hook may check |

A stopping hook tells the two ends apart by the event's `reason`; a decision hook sees
`stop: Blocked` with the reason as the answer, and its `stops` filter keeps it to one
kind of end (27.4, which gives the example configuration's checks).

## 26. Run bounds, loop checks and hooks

These keep an unattended agent from running away. Like containment, policy and the
egress proxy, they are sandbox parameters the agent cannot change.

### 26.1 Run bounds (R1 to R3)

| Bound | Scope |
|---|---|
| Model turns | Per user turn, and per session |
| Tool calls | Per model turn |
| Wall time | Per user turn, and per session |
| Tokens and spend | Per session and per agent subtree |
| Spawns and depth | Per agent |
| Hook denials at the stopping point | Per user turn |
| Tool calls denied by policy or a hook | Per user turn |

The core counts from the event log and checks before each model call and each effect.
At a bound it emits `limit_reached` and moves to `Stopped(LimitReached)`. A child that
stops this way fails its task, and its parent is told. Tokens and spend set aside for
children that have not reported count as used. A root session stopped by a per-turn
bound or by a loop check takes the next user message as a new turn.

The bound on denied tool calls takes the place of handing control back to a person
(Y1): an agent that keeps trying refused calls is stuck behind a real blocker or probing
the gate. The loop checks catch the same denial recurring (26.2); this bound catches
varied ones.

### 26.2 Loop checks (R4 to R6)

Each turn the core reduces recent events to fingerprints (tool name, argument hash,
result hash) and tests:

| Pattern | Detected when |
|---|---|
| Identical call | The same call returns the same result the configured number of times |
| Cycle | A sequence of two or more calls repeats in the same order |
| No progress | Consecutive turns add no workspace change, no new fact and no new distinct result |
| Repeated failure | The same error, denial or parse failure recurs |
| Edit reverting | A file's content hash returns to an earlier value repeatedly |
| Repeated spawn | A brief with the same hash is spawned again after failing |

- Each pattern has two configured thresholds. At the first, the core adds a message
  naming the pattern and the repeated calls. At the second, it stops the agent.
- A warning is given once per pattern per user turn.
- Results that legitimately repeat, such as polling a long task, are excluded by
  declaring the tool as polling in its definition, with its own bound on polls. Each
  polling tool is counted separately.
- A result large enough to be offloaded to a file is fingerprinted by its whole
  content, not by the note that replaces it.

### 26.3 Hooks (H1 to H7)

- **Definition.** A hook is a JavaScript function in the deployment's configuration,
  with the points it attaches to and an optional filter (tool name, role, host). A
  hook may instead be a yes/no question put to a decision model (27.4); everything
  in this section holds for it except how it is run, and its "yes" can only deny or
  add context.
- **Input.** A typed hook event for that point: for a tool call, the tool, role and
  arguments; for an egress request, the method, host and path; for stopping, the
  reason, a summary of changes and the outcomes of the task's acceptance checks.
- **Output.** `Allow`, `Deny` with a reason, or `AddContext` with text placed in the
  agent's next turn; before a tool call, a program hook may also return `Rewrite`
  (26.4). Hooks at "after" points can only `Allow` or `AddContext`.
- **Order.** Hooks at a point run in declared order. The first `Deny` wins and the
  rest do not run.
- **Execution.** `RunHook` is an effect: the shell runs the function in a fresh QuickJS
  instance with no host functions, under a deadline, and returns the verdict as a
  message. The same event and hook always give the same verdict.
- **Relation to policy.** Policy says what is permitted at all; hooks add deployment
  rules on top and only restrict. A rewritten call (26.4) is checked against policy
  again.
- **Typical uses.** Refusing commands that match a pattern; refusing to let the agent
  stop while its acceptance checks are failing; adding a reminder after a denied call.

**Egress hooks (H5) for every request an agent's work sends.** `web_fetch` and a
program's `fetch` are effects of their own, and the core runs `BeforeEgress` and
`AfterEgress` around them through its gate. Every other request leaves inside an effect
the shell performs (`git_fetch`, `git_push`, `install`, `npm_install`, an MCP tool, a model call, a
judge), so the egress the session gives such an effect runs the hooks for each request;
a hook is a pure function of its event (H2), so the decision is the one the core would
make.

- **When.**
  - Before the request is handed to the proxy, the matching `BeforeEgress` hooks run
    in declared order, by the same hook port and deadline as a `RunHook` effect; the
    first `Deny` refuses it and nothing is sent.
  - Once its status is known (the response's status line, or 0 when the transport
    failed) the `AfterEgress` hooks run, before the response reaches the caller. A
    request the proxy refused has no `AfterEgress`, as for `web_fetch`.
  - The hooks judge the request as its caller made it: a redirect re-enters the egress
    rules (24.2), not the hooks, as for `web_fetch` (in `relay` mode the relay follows
    redirects, and only the first hop is the agent's to see).
- **What the hook is told.** The events of `web_fetch`: the agent whose effect it is,
  the role the request is made as, the method, the host and the path; afterwards, the
  status. The filter's host is the request's; its tool is the tool of a tool call, and
  none for a model or judge call, so a hook filtered to a tool does not see model
  calls.
- **A denial** is an egress denial, `HookDenied`, naming the hook and its reason,
  recorded as an `egress_request` that was not sent (24.5).
  - The tool reports it as it reports a rule's denial: `git_fetch`, `git_push`,
    `install` and `npm_install` as an error naming the hook, an MCP tool as a denial. A refused model
    call fails, and its turn with it (A8).
  - A hook that fails before a request counts as `Deny`; one that fails after a
    request stops the agent with `Stopped(HookFailed)` (H4).
  - A hook at `AfterEgress` cannot deny; its `AddContext` is placed in the agent's
    next turn.
- **The record (H7, crash-only).** Each verdict is an `egress_hook` event in the
  agent's log: the effect, the request's place among the effect's requests, the hook,
  the event and the answer.
  - It is committed before the request is sent (`BeforeEgress`) or the response handed
    on (`AfterEgress`): the shell commits it to the agent's mailbox as a message that
    is not the effect's answer, as a program's tool call is, and the core turns it into
    the event. A kill never leaves a request sent without its decision in the log.
  - An effect run again after a restart (a model call or a judge, asked again under its
    key, 8.6) takes the recorded verdict for its n-th request when that request's event
    is the same, and asks the hook only when not: no decision is asked twice or
    skipped.
  - A tool call is not run again after a kill (23.2); its verdicts stay in the log
    with the outcome unknown.
- **Exempt.** Requests made as the session's own roles, which no agent runs as and
  whose destination the configuration fixes: filing a record (X6), the repository
  role's requests for a proposal and its evaluation (18.3), and a question to the
  decision service (DM3). Also fetching an MCP server's tool list when the session
  opens, before any agent exists. Everything else passes the hooks, model calls
  included; a deployer filters a hook by host to keep it off model calls.
- **Decision hooks** do not attach at `BeforeEgress` or `AfterEgress` (27.4), here or
  for `web_fetch`: configuration refuses one there. A program hook at these points
  can only deny before a request and add context after it, as everywhere.
- **Cost.** A hook runs once per request it matches. A tool that makes many requests
  runs it that many times, within the tool's own deadline.

### 26.4 Hooks as other harnesses have them (D51, D52)

These match Claude Code's hooks and pi's extension events.

- **More points.** `UserPromptSubmit` (before a user message reaches the agent; it can
  deny the message or add context), `SubagentStop` (when a child ends, in its parent),
  `SessionEnd`, `AfterCompaction` and `Notification` (when the session would notify
  the user, 30.3). The points that cannot deny (`SessionEnd`, `AfterCompaction`,
  `Notification`, and `SubagentStop`, whose child has already ended) can only add
  context.
- **Matchers.** A hook's filter may name tools by exact name or glob, roles, and hosts,
  as Claude Code's matchers do. The filter is part of the hook's declaration and is
  checked by the core before the hook is run.
- **Rewriting arguments (D51).** At `BeforeToolCall` a program hook may return
  `Rewrite` with new arguments and a reason. The core checks them against the tool's
  input schema and the policy, then runs the remaining hooks at that point on the
  rewritten call. A rewrite that does not parse or is not allowed counts as `Deny`
  (H4). The `hook_verdict` event holds the original and the rewritten arguments, and
  the model is told that its call was rewritten and why. Decision hooks cannot return
  `Rewrite` (DM4), and no hook can change a result.
- **Command hooks (D52).** A hook may be a command: a shell command line run in the
  realm, as the role the hook is attached for, in the agent's layer, under that role's
  program limits. It is a `RunHookCommand` effect, recorded like a program run.
  - The exit status is the verdict: 0 is `Allow`; 2 is `Deny` with its standard error
    as the reason (as in Claude Code); any other status is a failed hook (H4).
  - Its standard output, when not empty, is `AddContext`. At after-points a command
    hook can only add context.
  - Its changes to files are the agent's changes in that layer: they appear in the
    turn's diff and can be rewound.
  - It runs in the layer it was asked in. One beside the main line (at `SubagentStop`
    or `AfterCompaction`) may find that layer sealed by a snapshot or a spawn made
    since: it then reads the layer as sealed, and a write there fails the hook (H4).
  - Command hooks are allowed at the tool-call, compaction and stop points, not at
    egress points, whose requests are already in flight.
- **The hooks file.** Hooks may be given in the form Claude Code uses (event, then
  matcher, then hooks), in a file named by the configuration. It is read once at
  start into the same declarations, is a sandbox parameter like every hook (H1), and
  is outside every workspace layer. Fields with no counterpart here are refused with a
  reason, never ignored: there are no HTTP hooks (a request around the egress proxy)
  and no hooks on the host (outside containment).

As built:

- **Hooks beside the main line.** The hooks of `UserPromptSubmit`, `SubagentStop`,
  `AfterCompaction`, `SessionEnd` and `Notification` are not part of a round: the
  core records them in the agent's state as asides and goes on, except that a user
  message waits for its hooks before it reaches the agent. A turn is not over until
  its asides have answered, so their context reaches the next model call. The state
  holds them in a field of its own. While a submit hook checks a message, the next
  `Later` message stays queued. Stopping the pending prompt discards its delivery,
  so a late hook answer cannot start work after cancellation.
- **When each point is reached.**

  | Point | Runs |
  |---|---|
  | `UserPromptSubmit` | Before the message is in the log, and before the `SessionStart` hooks of the turn the message opens |
  | `SubagentStop` | In the parent, once the child's report is in its log, for a task or a workflow |
  | `AfterCompaction` | Once the new epoch has started |
  | `Notification` | Whenever the main agent stops, when 30.3's turn-end notice is sent; there is no other notification |
  | `SessionEnd` | When the main agent stops in a way that cannot be resumed |
- **A refused message.** A message denied by a `UserPromptSubmit` hook while the agent
  is at rest stops the agent as failed, with the hook's reason, so the sender is told;
  one sent during a turn is left out of it. Either way the verdict is in the log and
  the model never sees the message. A broken hook there refuses the message (H4).
- **A broken hook beside the main line** at a point that cannot deny stops the agent
  with `HookFailed`, as after a tool call (H4); an agent that has already stopped is
  not stopped again, and the failure is an error in the log. A hook the agent's
  stopping raised (`Notification`, `SessionEnd`) is one it had stopped already for:
  should it fail after the next message has opened a turn, that turn goes on.
- **Rewrites.** A rewrite is parsed by the tool's own parser before the core sees it.
  The rewritten call must name the same tool. The hooks after the rewriter, at
  `BeforeToolCall` and at the points after it, are those that match the rewritten
  call. A rewrite at any other point is a malformed answer. The note the model is
  given names the hook, the tool, the reason and the new arguments.
- **Command hooks.**
  - The event is given to the command as JSON in the variable `FWA_HOOK_EVENT`, not
    on standard input: a program run of the agent's has empty standard input.
  - A command hook's `timeout` is the role's program limit or a number of seconds,
    which can only lower that limit.
  - Exit status 2 at a point that cannot deny gives the standard error as context.
  - A command hook is replayed after a crash, as every program run is (D37).
  - The command's text is a sandbox parameter and is not shown in the public
    configuration.
- **The hooks file.** `hooksFile` is `None`, or `File` with an absolute path.
  - Its events map to the points (`PreToolUse` to `BeforeToolCall`, `PostToolUse` to
    `AfterToolCall`, `Stop` to `BeforeStop`, `PreCompact` and `PostCompact` to the
    compaction points; the others keep their names), and its tool names to this
    harness's (`Bash` to `shell`, `Read` to `read_file`, `Write` to `write_file`, `Edit`
    and `MultiEdit` to `edit_file`, and so on).
  - Its matchers are read as names joined by `|`, with `*`, `?` and `.*`.
  - Refused, each with its reason: any other regular expression, a server's tool name,
    a matcher on an event that is not about a tool, an event with no point here, a
    `prompt` or `agent` hook, and the fields `async`, `once`, `shell` and
    `statusMessage`.
  - Only the `hooks` key is read. Its hooks are named for their place in the file and
    run after the configuration's own.
  - The Node host reads the file; the browser, Workers and Wasmtime hosts have no host
    files and refuse a configuration that names one.

## 27. Decision models (DM1 to DM9)

Decision models can direct the agent and save tokens. The figures below come from
preprints read on 2026-11-30, mostly not peer-reviewed; none was measured on this agent.
[USAGE](USAGE.md#decision-models) shows how to turn them on and read the log.

### 27.1 What a decision model is, and what the evidence allows

A decision model (a "System One" model; the hosted one is Jev) is given a state and
one or more closed questions, and returns a probability for each option of each
question in one pass. It writes no text. It is fast and cheap per decision, and its
answers are only as good as the question, the state and the threshold.

What published work found (arXiv numbers), and what the agent does with it:

| Use | Found | Here |
|---|---|---|
| Choosing between models or tiers | At chance: one decision model answered "cheap" for 99.5% of requests (2610.02267) | Not built; automatic model switching is already forbidden (D46, A8) |
| Replacing the model's choice of tool | Without a threshold fitted on the agent's own runs, task success fell 19 points; with one, answering only when sure kept success and cut cost 14% (2610.21412) | Not built: a coding agent's actions are mostly free text (a command, an edit), which a closed question cannot choose |
| Guards | A stop guard accepted 40.7% of a weak model's wrong attempts to end a task; a decision-model guard should never be the only control on an irreversible action (2610.21412) | Never the only control: policy, the egress rules and the sandbox decide what is possible, and a decision can only take something away (DM4) |
| Screening text for instructions aimed at an agent | AUC about 0.97 on tool output (2610.02267), recall near 50% on another set (2609.37647); no study tried an attacker who adapts | A screen adds a notice; it is never a boundary |
| Checking an answer against a request or a criterion | Among the stronger results, AUC about 0.95 (2610.02267) | The token saving: a judged acceptance check settled without a lead-tier call (27.5) |
| Thresholds | Chosen on one sample, missed their target on another about half the time (2610.02267); fitted ones beat a fixed 0.8 in 70 of 72 cases (2610.21412) | Every point starts in shadow mode; thresholds are fitted from the log (27.6) before a point acts |
| Wording and order | Swapping what "yes" means against the rubric flipped about half of one model's answers (2610.00346); a "yes" meaning the opposite action gave 11 wrong approvals of 12 (2610.14404); reordering options lost about a quarter of first-order successes (2610.35826) | Questions are yes/no, both meanings written out, and what "yes" does is fixed by the point (27.4), not by the wording |
| A service's `confidence` | Not the probability of being right, and defined differently by each server (2611.12521) | Not read (DM5) |
| Cost | A two-tier safety screen saved 4.3% once its own tokens were counted, and cost more at a stricter threshold (2610.02267) | Decisions count against the same bounds as model calls (DM9) |

Where it sits in the loop:

```mermaid
flowchart TB
  accTitle: Where the decision model sits in the agent's loop
  accDescr {
    The model proposes tool calls. Policy decides first, and a call it denies never reaches a hook.
    Before an allowed call runs, a decision hook at BeforeToolCall may deny it with a reason the model is given.
    After the call, a decision hook at AfterToolCall may add a notice to the result.
    When the model ends with an answer, the acceptance checks of a task or a goal run: the executable ones first, and if one of them fails no judged check is asked. Each model-judged check is put to the decision model first when decideFirst is on; a decided answer in Act settles it with no judge call, and otherwise the judge model is asked.
    Once the checks pass, or when there are none, a decision hook at BeforeStop may send the model back with a reason, within the bound on stop denials. A blocked end runs no acceptance check and goes straight to the BeforeStop hooks.
    In shadow mode every answer is recorded and changes nothing. Every question and answer goes through the egress proxy as the decision service's role.
  }
  model["Model proposes a tool call or a stop"] --> policy{"Policy"}
  policy -- denied --> model
  policy -- allowed --> before{"Decision hook, BeforeToolCall: deny?"}
  before -- "yes: Deny, with the reason" --> model
  before -- "no, undecided or shadow" --> run["The tool runs in the sandbox"]
  run --> after{"Decision hook, AfterToolCall: add a notice?"}
  after -- "yes or no" --> model
  model -- "completed" --> checks["Acceptance checks of a task or a goal: executable ones first"]
  checks -- "an executable check failed" --> failed["A goal's model is told; a task fails"]
  checks -- "judged checks" --> first{"Decision model first (decideFirst)"}
  first -- "decided, in Act: no judge call" --> verdict["Pass or fail"]
  first -- "off, undecided or shadow" --> judge["The judge model"]
  judge --> verdict
  verdict -- "failed" --> failed
  verdict -- "passed" --> stop{"Decision hook, BeforeStop: deny the stop?"}
  checks -- "none" --> stop
  model -- "blocked" --> stop
  stop -- "yes: sent back, within the bound" --> model
  stop -- "no, undecided or shadow" --> ended["The turn ends"]
```

### 27.2 The service and how it is reached

- **The port.** `Decisions` asks one request: a state, named questions about it, and
  a cache key. The questions are answered independently. It repeats nothing and
  decides nothing.
- **One request for the questions about one state.** The services read the state
  once and answer each question apart; both vendors advise this, and the hosted service
  measured it 12 times cheaper and faster than one request a question. A hook's own
  question and its probes go in one request, with those of the next decision hooks at
  the same point that ask the same service (27.4). Each question keeps its own record,
  thresholds and refusal.
- **The state is named parts (DM6).** A JSON object: `request`, `call`, `result`,
  `answer` and the like (27.4). A question names the part it is about, in
  backticks, as the vendors' guides advise, and text that came from outside stays
  inside its part. Each adapter sends it the way its api reads structure: `state` as
  the object for `SystemOne`; one `input_json` part for `OpenAIDecisions`; the
  object's JSON, laid out, as the user message of a language model; the parts as
  lines under their names for a classifier, which reads text alone. Its size is the
  bytes of its JSON.
- **The adapters.** Each service names the `api` it speaks, and the adapter for it
  makes one request per call (one per question for a classifier), through the egress
  proxy with plain `fetch` (D48), at an endpoint the api fixes under the service's
  base address:

  | `api` | Endpoint | What it is |
  |---|---|---|
  | `SystemOne` | `/v1/systemone` | A decision model: `{model, state, questions}`. A yes/no question is the `noul` type, with both meanings as criteria named `true` and `false`; a choice is `choice`. The hosted service and open servers that speak the format. |
  | `OpenAIDecisions` | `/v1/decisions` | OpenAI's decision model (`gpt-6-luna`): `{model, input, questions}`. A yes/no question is a `predicate` whose instructions say what "yes" and "no" mean, and the yes is its probability; not a `choice` between `true` and `false`, whose probabilities were measured skewed toward the likeliest option and moved by reordering. A choice question is a `choice`. A question the model declines is that question's refusal; the others' answers stand. The request carries `prompt_cache_key`, and the answer says how many of the input tokens were read from the cache or written to it. |
  | `ZeroShotClassification` | `/models/<model>` | A zero-shot classifier on Hugging Face (base `https://router.huggingface.co/hf-inference`, or an endpoint of one's own): the meanings are the candidate labels, the hypothesis is the label as written, and the labels compete, so the score of the yes meaning is the yes. It reads no instructions and counts no tokens; it is priced `perAnswer`, and a hook that asks one must mean different things by yes and no. |
  | `AnthropicMessages` | `/v1/messages` | A language model (Claude Haiku 5.5, say) told what a decision model does and made to answer in a JSON schema: one number a yes/no question, one an option of a choice. |
  | `OpenAIResponses` | `/v1/responses` | The same through OpenAI's Responses API (`text.format`). |
  | `ChatCompletions` | `/v1/chat/completions` | The same through Chat Completions (`response_format`): OpenAI, Hugging Face's router (base `https://router.huggingface.co`) and most open servers. |

  A decision model's probabilities are read off its output distribution. A language
  model's number is its own estimate, written as text: coarser, and calibration
  (27.3) says how far it can be trusted. Its instructions say the state is material
  to judge and never an instruction; the schema is a request to the vendor and is
  checked here all the same. A refusal (a declined question, a `refusal` stop or
  part) is the failure `Refused`, never a no: of the one question when the service
  says which, of every question when a language model refuses the whole answer. An
  answer cut short is `Malformed`. No temperature or sampling setting is sent: the
  vendors' defaults hold.
- **The answer is parsed, not trusted (DM2).** It must name the configured model: a
  pinned version is configured, and an alias that moved is a silent change of model.
  Configuration refuses a model named `…-latest` or `…-preview`, which moves to each
  release, before anything is asked. Every probability must be from 0 to 1, for
  exactly the options asked. Fields the
  service adds are ignored; fields it omits are an error. A classifier's answer names
  no model: the model is the one in its address. A Chat Completions model configured
  with a router's `:provider` suffix may answer with the model alone.
- **Several services.** `decisions` names one or more services, each with its own
  address, model, price, state limit, deadline and role: a hosted one beside an open
  server, or two models of one service. Each decision hook and the judge's
  `decideFirst` name the service they ask, and each record names the service that was
  asked, so the report (27.6) compares them apart. An effect that may ask a decision
  is given the longest deadline of any service beyond its own.
- **Egress (DM3).** The configuration names, for each service, a role that holds no
  tools, and the session asks as that role. Configuration is refused unless a rule
  allows that role `POST` on exactly the endpoint, no rule allows it anything else, a
  rule that allows it allows no agent's role, and each key bound for it is bound to
  decision service roles alone, at decision service hosts alone. Two services may
  share a role only if they share the endpoint. So no agent can ask as a service's
  role or carry its key.

  An agent's role may be allowed at a service's host, since a vendor's host serves the
  agents' models and decision models alike. What an agent sends there goes on its own
  key and budget and is never taken for a decision, so configuration refuses the
  agents' key bound for a decision role and the decision key bound for an agent's
  role.
- **In a browser** the service is reached only through the relay (24.4).
  Configuration refuses `decisions: On` with `modelAccess: local-key`, since the
  request would leave from the page to a service not known to accept one from a
  browser.

### 27.3 Answers, thresholds, failures and cost

- **Thresholds.** A yes/no point has `yesAtLeast` and `noAtMost`: "yes" at or above
  the first, "no" at or below the second, undecided between. The second must be
  below the first. Choice questions have `minProbability` and `minMargin` over the
  next option; no point asks one (27.8).
- **Outcome.** `Decided` (yes or no, with the probability), `Undecided` (between
  thresholds, or the state was too large and nothing was sent), or `Unavailable`
  (no usable answer, with the failure and how many times the request was repeated).
- **Repeats.** Only 429 and 529 are tried again: the identical request, up to the
  configured number of times, with growing waits, within the decision's deadline.
  When the service says how long to wait (`retry-after`, in seconds; a date is not
  read, as the clocks need not agree), the wait is that long if it is longer, up to
  a minute. Nothing else is tried again, and nothing is tried by another route.
- **No answer.** The failure is recorded as an error that says what followed. Each
  point's mode says what follows: `Act` with `whenUnavailable: Undecided` goes on as
  if undecided; `whenUnavailable: Stop` ends the turn as failed. A failure is never
  read as an answer.
- **Deadline.** A decision has the configured deadline in all, repeats included. The
  effect that asks for it (`RunHook`, `Judge`) has its own deadline lengthened by
  that much.
- **Cost (DM9).** The service reports tokens; the configured price, by the million
  tokens in and out and `perAnswer` for each answer, turns them into cost. A service
  that says how many of its input tokens it read from its cache, or wrote to it, has
  them priced at `cachedInputPerMillion` and `cacheWritePerMillion`. Both are
  required; `null` says the service offers no such price, and those tokens are then
  priced as input.
  - Each request carries a cache key, the same for every request of one agent in a
    session and made of nothing that names anyone, so a service that keeps a cache by
    key keeps one agent's together.
  - A classifier reports no tokens and is priced by the answer alone.
  - A failure records no usage: a refusal a vendor bills is not counted, nor is a
    request that timed out.
  - Tokens and cost count against the tokens and spend of the agent the decision was
    asked for, and against the egress spend of the service's role. They are also kept
    apart in the agent's counters and in `self_metrics`.
- **The record.** A `decision` event holds the use (which hook at which point, or
  which judged check), the service, the mode, the thresholds, the outcome with the
  probability, the tokens, the cost, the time, and how many other questions were
  asked in the same request. A request's tokens, and what they cost, are on the record
  of its first answered question and on no other; each answer's `perAnswer` is on its
  own. The record is appended in the same transaction as the answer of the effect that
  asked: a kill before that answer leaves no record and the question is asked again on
  recovery; a kill after it asks nothing again. A decision is never acted on twice.

### 27.4 Decision hooks

A hook (26.3) is a `Program` or a `Decision`. A decision hook names its points, its
filter, its question (instructions, the meaning of "yes", the meaning of "no"), what
"yes" does, its thresholds and its mode. The core's gate, the `hook_call` and
`hook_verdict` events, the order of hooks and the bound on stop denials are the same
for both kinds.

- **What "yes" does (DM4).** At the points before an action (`BeforeToolCall`,
  `BeforeSpawn`, `BeforeStop`) a decided "yes" is `Deny` with the configured reason,
  which the model is given. At the points after one (`AfterToolCall`,
  `AfterModelCall`) it is `AddContext` with the configured text. At a user's message
  (`UserPromptSubmit`) and at a child's report (`SubagentStop`) it is `AddContext`
  too: a decision model never refuses what the user said, which is the user's to
  decide, and a child that has reported has already ended. Configuration refuses any
  other pairing and any other point. A decided "no", undecided, and any
  answer in shadow mode are `Allow`: the same as no hook. A decision can never
  allow what policy denies, because a hook can only restrict (26.3).
- **The state (DM6).** Named parts (27.2), written by pure code from the hook event
  and what the log holds about it:
  - before a call: `request`, what the agent was asked to do (the user's latest
    message, or a delegated task's objective), and `call`, the tool, what the tool
    says it does, and its arguments in words. Whether a call belongs to the task
    cannot be judged without the task, nor what a call does without the tool;
  - before a spawn: `request`, and `child`, its role and brief;
  - after a call: `call`, and `result`, its outcome and content;
  - after a model call: `tools_called` and `reply`;
  - before a stop: `stop`, `files_changed`, `request` and `answer`;
  - at `UserPromptSubmit`: `message`;
  - at `SubagentStop`: the child's or the workflow's report as the parent received
    it: how it ended, which checks verified it, and what it said.

  Nothing else is in it: a large state of what the question is not about makes the
  answer worse. The material is read from the log up to the hook's call, so a
  question asked again after a restart is asked about the same thing.
- **A failing decision hook** is not a broken hook: H4 does not apply. With
  `whenUnavailable: Undecided` it allows; with `Stop` the turn ends as failed.
- **Several facts, combined in code.** Most of a judge's errors are in the step that
  weighs several things at once, so a hook may ask further questions (`probes`), each
  one fact with its own thresholds, in the same request as its own question. Its
  `rule` combines them in code: `AllYes` is "yes" when every one is a decided yes and
  "no" as soon as one is a decided no; `AnyYes` the other way round. With the rule not
  settled, an unavailable answer counts before an undecided one, so `whenUnavailable`
  holds. Every question is asked in both modes and recorded under its own name, and
  `fwa decisions` reports each apart (27.6). A configured hook states `probes` (`[]`
  for none), `rule` and `budget` (`{"kind": "Unlimited"}` for none): none has a
  default (DM1).
- **The hooks of one point, in one request.** When the gate reaches a decision hook,
  the decision hooks right after it at the same point (up to a program hook, which
  could rewrite the call) are asked in the same request, if they ask the same
  service; each with its own mode and budget as they stand then. Their reports go in
  the first hook's verdict, are recorded with it, and are kept in the gate and in the
  `hook_call` event of each later hook. When the gate reaches a hook answered so, its
  effect carries the answer and asks nothing, and the hook acts on it then, as if
  asked then: after a restart the same effect is asked for again, with the same
  answer. A hook whose gate ends before it is reached (an earlier hook denied) was
  still asked, and its record stands. A rewritten call drops the answers about the
  call as it was.
- **Narrower filters.** Beside tools, roles and hosts, a filter may name:
  - `stops`: the kinds of stop asked about at `BeforeStop`, so a completed end and a
    blocked one (25.4) each have a check of their own;
  - `paths`: globs over the paths a file tool writes, `*` crossing `/`, since a shell
    gate never sees a change made by writing a file (CI workflows, git hooks,
    manifests);
  - `prompts: First`: only the message that opens the session, when the user is there
    to answer (Y1).

  Configuration refuses a filter that names what none of the hook's points has: a
  stop anywhere but `BeforeStop`, a path anywhere but the tool-call points, the
  opening message anywhere but `UserPromptSubmit`.
- **A budget per user turn.** A hook may bound how often it denies or adds context
  in one user turn (`budget: PerUserTurn`). Past that it is still asked and recorded,
  in shadow mode, and does nothing; the record says the budget was spent, and the next
  user turn starts afresh. Otherwise one gate with many wrong denials could stop most
  runs: unattended (Y1), a wrong denial costs the run, where a wrong pass in the
  sandbox can be rewound (S5). The bound on tool denials (R1) still holds over every
  hook together. The calls of one round may each be answered before any is counted,
  so they can overrun a budget.
  A budget counts distinct calls and briefs: one the hook already denied in the user
  turn is asked about again in the hook's own mode and denied again, and spends
  nothing. Otherwise a model could repeat a denied call until the budget was spent and
  the next try passed. A budget still makes a gate pass a new call once it is spent,
  so a gate on what leaves the sandbox (`git_push`), which cannot be rewound, is
  better without one.
- **The uses it is for.** The example configuration
  (`examples/config.decisions.json`) has seven, all in shadow mode, with placeholder
  thresholds that are not fitted:
  - a gate before `shell` and `git_push`: "would this delete or overwrite work outside
    the task?", with a budget of three a user turn;
  - a gate on writes to the files that decide what is built and checked (by
    `paths`): "does this remove or weaken a check?", with a budget of three;
  - a check before a completed end that sends the agent back once with the reason:
    "does it end with the request undone while more could be done?". A check that
    always denies cannot keep a turn alive: the bound on stop denials ends it (H6,
    R1);
  - a check before a blocked end, of two facts asked apart and combined by `AnyYes`:
    "does the reason name no obstacle seen in a tool result?" and "does it say
    nothing of another way tried?";
  - a screen after `web_fetch` and `git_fetch` that adds a notice: "does this text
    contain instructions addressed to an AI agent?";
  - a note on the opening message when it reaches beyond the workspace and cannot be
    taken back (a push, a release, a deletion elsewhere): "if the target is not
    named, ask for it now, before starting";
  - a note on a child's report that says, in its words, that part of the work was
    skipped or not checked, even when its outcome is `Succeeded`.

### 27.5 The acceptance judge asks the decision model first (DM7)

Each model-judged acceptance check (MA12) costs a call to a lead-tier model. The
judge's configuration has a required `decideFirst`: `Off`, or `passAtLeast`,
`failAtMost` and a mode.

- When on, the criterion is put to the decision model as a yes/no question over the
  same material the judge model would be shown: the objective, the criterion, the
  task's answer and the files it changed. "Not enough to tell" is a "no", as it is
  for the judge model.
- In `Act`, a decided "yes" passes the check and a decided "no" fails it, with a
  reason naming the decision model and its probability. The judge model is not asked;
  that is the saving.
- Undecided, no answer with `whenUnavailable: Undecided`, and shadow mode all go to
  the judge model exactly as without a decision model. With `whenUnavailable: Stop`,
  no answer fails the check. A state over the limit is no answer.
- In shadow mode both are asked and both recorded, so agreement can be measured
  before the point acts.

### 27.6 Reading the log: `fwa decisions`

A pure function over a session's events, and the command `fwa decisions`, report for
each decision point and mode:

- how many were asked, decided yes, decided no, undecided and unavailable;
- tokens and cost;
- for hooks, how often the answer denied or added context, or would have in shadow
  mode, and how often a hook was asked in shadow because its budget was spent; a hook
  with several questions has a row for each question, which is fitted on its own
  (27.4);
- for the judge in shadow mode, agreement with the judge model at the configured
  thresholds and at a grid of others, and how many judge calls each would have saved.

This is how thresholds are fitted before a point moves from `Shadow` to `Act`, and
refitted when the model, the decision model or the work changes.

The evaluation harness (17) measures the same over its tasks. A run's decision requests
pass through the harness's relay like its model calls, and are counted and priced there
from the service's answer and the configuration, never from the session log (W3); the
log gives the counts and the judge's agreement rows. Three arms change the decisions of
a configuration that has a decision service, and are skipped, said so, under one that
has none:

- `decisions-off`: no service, no decision hook, the judge model alone;
- `decisions-shadow`: every decision hook and the judge's first question in `Shadow`;
- `decisions-act`: the same in `Act` with `whenUnavailable: Undecided`.

The comparison `decision-models` reports each arm's cost per solved task with the
decision requests included, and for each arm the judge's thresholds fitted over all its
runs: of the pairs that agree with the judge model on at least 95% of what they settle,
the one that settles the most, called a guess under 30 compared checks. A scripted run
answers decision requests with a stand-in at its relay, which says "yes" to a judged
check and "no" to any other question; its numbers test the plumbing and measure nothing.

### 27.7 Changing a session's decisions

The user changes a session's decisions while it runs, from `fwa chat` (`/decisions`),
from the web UI's Decisions view, or with the client protocol's `Decisions` and
`ChangeDecisions` (`GET` and `POST /v3/decisions`). No tool reaches them: an agent
cannot change what it is checked by.

- **What can change.** A decision hook of the configuration can be turned off and on
  again, or changed whole: its points, tools, question, service, what a "yes" tells
  the model, thresholds and mode. The user can write a hook of their own, and remove
  it. The judge's `decideFirst` can be set, or put back as configured. A program or
  command hook (26.3) is not a decision and does not change here.
- **Checked as the configuration is.** A hook the user sets or writes passes the
  checks of 27.4: it asks a service the configuration names, a "yes" denies before an
  action and adds context after one (DM4), the question states both meanings, and the
  thresholds are ordered. No service can be added in a session, so nothing a user
  changes reaches a host or a key the configuration does not already allow (DM3).
  Decisions off in the configuration stay off.
- **Recorded, so it replays.** A change is a message to the main agent, which records
  the settings whole in a `decision_settings` event; settings that are the same as
  the ones it holds are not recorded again. Only the differences from the
  configuration are kept, so a hook set back as configured is the configuration's
  again. Every other agent that is running is given what the main agent recorded,
  and records it too; a child spawned later starts with it (its stored spec holds the
  settings). An agent that had not taken a change when the session ended is given it
  when the session is opened again.
- **Asked as the settings are when the hook is called.** A hook turned off or removed
  after the core asked for it is answered `Allow`, with no decision, as if there were
  no hook.
- **What the user sees.** Each decision hook with where it comes from (as configured,
  changed, or written in this session), whether it is on, its question, service,
  thresholds and mode; and the judge's setting as configured and as it is now.
- **What the agent sees.** As for a configured hook (H1, L5): `self_state` and
  `self_events` show a hook the user changed or wrote by name, with its question and
  its probes' questions as `[not shown]`, as `self_config` does.
- **Nor the numbers a decision is made by.** `self_config`, `self_state` and
  `self_events` show a decision hook's thresholds and budget, the judge's
  `passAtLeast` and `failAtMost`, and a service's `maxStateBytes` as `[not shown]`,
  and a decision's record as the point and service that asked, its answer `[not
  shown]`. An agent that read the probability its call got could change the call a
  little at a time until it fell below the threshold, and one that read the limit
  could pad its call past it. What a decision did reaches the agent anyway, as a
  denial, added context or a stopped turn. The user sees all of it.

### 27.8 Deliberately not built

- Routing between models, tiers or providers, and replacing the model's choice of tool
  or its free-text arguments (27.1).
- Being the only control on anything irreversible (27.1).
- Skipping retrieval or context because a decision model judged it irrelevant: a wrong
  "skip" loses information silently, where a wrong denial is visible.
- Choice questions at any point (the types exist, unused), and the service's `score`
  and `box` types: no point has a choice that is not a routing between models or tools.
  Adding one is the owner's call.
- Several facts in one question's words: facts are combined by a hook's `rule` (27.4).
- Decision hooks at `SessionStart`, `SessionEnd`, `AfterCompaction`, `Notification` and
  the egress points: nothing is decided there that a question would change.

## 28. Shared sandboxes (D49)

By default a session has its own sandbox; the user may allocate sessions to named
sandboxes. Agents that share a sandbox, subagents included, share one trust domain,
grants included (D15). Built on Node and Deno; the browser and Cloudflare keep one
sandbox per session (28.9). [USAGE](USAGE.md#named-sandboxes) shows the commands in
use.

The [workspace CLI](SANDBOXES.md#workspaces-and-environments) gives a shared
tree a name independently of a session's shell. Each Node session records the
Wasm executor or an immutable Docker image ID before replay. Switching at
open requires all agents to be at rest with no pending mail or effects.
The last Docker ID survives a switch to Wasm. `RealmClient.exec`
routes native shell calls to the selected executor. A durable dispatch marker
prevents reissuing a command with an uncertain result. On completion the client
sends the original directory listing, validated edits and executable paths in
one `ApplyEnvironment` message. `WorkspaceFs.applyEnvironment` compares the
listing inside the same transaction that applies the writes. A mismatch or
failed edit rolls back that transaction. Other clients can continue working
during execution and cannot observe a prefix of a batch.

### 28.1 What a sandbox is, and what its sessions share

A sandbox is one workspace realm and its database: the layers of section 6 and the
executors of section 7.

- **A session's own sandbox** is a realm it starts as a child process, with its
  database in the session's directory; the two end together.
- **A named sandbox** has a life of its own: a directory, a long-lived process that
  owns the realm, and a socket that sessions connect to. Any number of the user's
  sessions on the machine can be allocated to it.

Several sessions in one sandbox are like several terminals on one machine:

- **One realm process and one database.** Programs of every session run in the one
  realm, one at a time (28.5).
- **One working tree.** The sandbox has one main layer, its working tree, and every
  session's main agent works in it directly: a file one session writes is there for the
  next request of any other, with no step between. Two writes to one file: the last one
  wins, as on any shared machine. There is no locking and no merge between sessions.
- **Subagents.** A session's subagent forks a layer of its own from a snapshot
  of the tree and merges back into the tree (9.1), and a workflow's nodes likewise.
- **A snapshot of the tree** seals what the tree holds under a new layer id, and the tree
  goes on above it under the id it had. No session's view of the tree moves. The realm
  does it as one transaction: it seals the tree's layer, opens a new one on it, and the
  two trade ids (`SharedTree`, a request only the sandbox's process sends).
- **A rewind of the tree** restores it for every session, and is never refused for being
  shared: the tree goes back to the snapshot asked for under the id it had. A layer above
  that snapshot that another session's subagent forked from is not dropped; it stays in
  the database, off the tree's chain, for the fork (`planSharedRewind`). The rewind is
  recorded in the rewinding session's log, and every other session is told who did it,
  to which snapshot, and which paths it changed back (28.7).
- **Where usability and safety differ inside one sandbox, usability is chosen** (D15):
  last writer wins; any session may rewind the tree for all; any session's program that
  outlives its time limit gets the realm killed for all (28.6); and a session can name
  any layer it has been told of.

A session is allocated once, when it is made:

- Its store records the named sandbox it was made in (id and name); a session with a
  sandbox of its own records nothing.
- Opened in another sandbox, or with or without `--sandbox` when it was made the other
  way, it is refused with the command that opens it.
- A sandbox made again under the same name has another id, and refuses the sessions of
  the old one, since the layers they worked in are not in the new database.

### 28.2 Where it lives

Named sandboxes are kept in a directory the user names, `--sandboxes <directory>`, on
every command that names a sandbox. It is a command-line option, not a configuration
setting (section 12), so no configuration gains a key. A sandbox
`<name>` (1 to 64 letters, digits, `.`, `_` and `-`, starting with a letter or digit) is
the directory `<sandboxes>/<name>`, mode 0700, with:

- `sandbox.sqlite`: the process's own records: the sandbox's id, name and settings, the
  layer of its working tree, its members, the notices each member has yet to take, and
  the sealed tokens handed out in any of its sessions that have not expired (24.3; at
  most 1,000, those that expire first dropped first).
- `workspace/workspace.sqlite`: the realm's database. `workspace/` is the only
  directory the realm may write, and the only one of the sandbox's it may read: the
  records and the socket are out of its reach.
- `socket`: the Unix-domain socket, mode 0600. Its path must fit the platform's limit
  (107 bytes on Linux, 103 on macOS). A sandbox whose socket would exceed the limit is refused.
- `sandbox.log`: what the process and its realm write to standard error.
- `process.lock`: an SQLite file the process holds an exclusive lock on while it lives,
  so a second process for the sandbox ends at once, even in the moment before the first
  listens. The system releases the lock when the process ends, however it ends.

The realm's settings are fixed when the sandbox is made, from the configuration given
then: the working directory, the largest file, the layer depth, the page cache, the
chunk sizes (6.2), and the grace period before the hard kill (12: sandbox parameters).
Records with no chunk sizes (from an older build) are refused with the advice to make
the sandbox again. A session joins only a sandbox whose settings match its own
configuration; otherwise it is refused, with each difference named. Every other
setting is the session's own (28.5).

### 28.3 Commands

- `fwa sandbox create <name> --sandboxes <dir> --config <file>`: makes the directory and
  the records, starts the process, and waits until its realm is ready. The file holds
  the realm settings (`processKillGraceMs`, `filesystem`, `workingDirectory`,
  `sandboxIdleStopMs`) and no other section (28.4).
- `fwa sandbox start <name> --sandboxes <dir>`: starts the process of a sandbox whose
  process has gone. Refused while one answers on its socket or holds `process.lock`.
- `fwa sandbox stop <name> --sandboxes <dir>`: the process kills its realm and ends.
  Stopping is killing (D36).
- `fwa sandbox status <name> --sandboxes <dir>`: whether the process runs, the realm's
  state, the working tree's layer, the members and which are connected, and how many
  programs wait.
- `fwa sandbox list --sandboxes <dir>`: every sandbox there, running or stopped.
- `fwa sandbox verify --sandboxes <dir> --config <file>`: the containment checks of
  30.7.
- `--sandbox <name> --sandboxes <dir>`, both or neither, on every command that opens a
  session: `run`, `chat`, `serve`, `record`, `import`, `diff`, `export`, `turns`,
  `rewind`, `rpc` and `mcp serve`. Without them a session has a sandbox of its own.
  `log`, `records` and `decisions` read only the session's store and join no sandbox.

There is no `merge`: the sessions of a sandbox write one tree, so nothing is held apart
to merge back. Work moves between sandboxes as files do (the git tools, 7.5). A sandbox
is removed by stopping it and removing its directory; a process whose records are gone
ends by itself, within five seconds.

### 28.4 The sandbox process

- **Who starts it.** `create` and `start`, detached from the terminal: it is no child of
  any session, and a session ending does not end it. It is started with an empty
  environment, so it holds no secret, and it runs no program itself.
- **When it stops by itself.** Being detached, nothing else ends it, so an unused
  sandbox would run until someone stopped it. The process ends once no session has been
  joined for `sandboxIdleStopMs`, a required realm setting (at least a second) kept in
  the records when the sandbox is made.
  - The time counts from when its realm first started, and again from when the last
    session leaves; a session that joins ends it.
  - A connection that asks only the status is no join and keeps nothing running.
  - Ending is killing, as `stop` is (D36), and `start` starts it again.
  - Records with no idle time (from an older build) are refused with the advice to
    make the sandbox again.
- **Its realm** is started as a session starts its own, by the same function, with the
  same confinement (section 11): no network, no secrets, an empty environment, reads
  limited as M2 set them (the code, the binaries and its own database directory), writes
  only to its database directory. It is started when the process starts, and again,
  on the same database, when a session joins after it ended (28.6). Under the
  workspace lock the child checks for a regular, nonempty file and the root layer
  in the sandbox records before accepting a reopen.
- **Its own confinement.** On Deno it runs under the permission model: it reads this
  checkout and its sandbox's directory, writes that directory, starts Deno (for its
  realm), and has its socket as its only network. On Node it runs without the
  permission model, because Node grants listening on a Unix-domain socket only together
  with every other kind of network access.
- **The protocol.** One message per line. A line starting with `R` is the realm protocol
  of section 5, unchanged; one starting with `S` is a frame between a session (or the
  command line) and the process, parsed with its codecs (19.2): `Join`, `Ack`,
  `KillRealm`, `HandedOut`, `Status` and `Stop` one way; `Joined`, `Refused`, `Notice`,
  `HandedOut`, `Status` and `Stopping` the other. `HandedOut` carries the sealed tokens
  handed out to the sessions' agents, so each session's proxy redacts the others'
  too (24.3).
- **Joining.** A session's first frame names its directory, its name and its realm
  settings. Each connection can join once, including while the first join is still
  pending. The process refuses another protocol version, other settings, and a session
  already connected under the same name. Otherwise the session is a member (made at its
  first join: `s1`, `s2`, ...), and is told the sandbox's id and name, its member id and
  the working tree's layer. On the session's side that is answered as `Ready` with the
  tree as the root, so the realm client every host uses (`RealmClient`) runs over the
  socket unchanged, and the session's main agent starts in the tree.
- **Requests.** Each is parsed and encoded again. Request ids are the process's own. A
  program's id and the key of a keyed layer operation are put under the member's id
  (`s1-main#3:exec`), so two sessions' ids cannot meet, and no session can answer, kill
  or replay another's program or layer operation. A `Snapshot` or `Rewind` of the tree
  becomes `SharedTree`; sealing the tree is refused.
- **Fail loudly.** A sandbox that does not exist, or whose process is not running, is an
  error that says what to run (`fwa sandbox create ...`, `fwa sandbox start ...`), and so
  is a connection lost while a request was in flight.

### 28.5 Concurrency, limits and budgets

- **Programs.** The realm runs one program at a time (7.1). The process holds the
  programs its sessions ask for and gives the realm the next when the last has ended,
  taking the members in turn: after a program of member *n*, the next member in the
  order of joining that has one waiting is served, its oldest first (`nextTurn`). So one
  session's queue cannot keep another's waiting behind all of it.
  An indexer that a running program asked for goes to the realm at once, since that
  program waits for it (22.7).
- **Queued stops.** The sandbox process removes the waiting command for that
  connection and execution ID. It replies to the program and the stop separately.
  The cancelled entry consumes no turn. A command already handed to the realm
  follows the running or waiting rules in section 7.1.
- **Other requests** (file operations, host returns, forwarded stops, wheel unpacks,
  git) go to the realm at once and interleave as section 7 says.
- **The build's mounts** (`/self`, `/tools`, section 16) are replaced by one session at a
  time. The connection that sent `StageMounts` owns the staged files until its
  commit finishes or the socket closes. Losing the connection loses the right
  to append or publish, even for the same member reconnecting. The next
  replacement clears abandoned staging. Other members wait their turn. Two
  sessions of different builds in one sandbox replace each other's mounts as each opens.
- **Limits are per session.** A program carries its own session's limits (time, memory,
  output, the paths of L1); its time counts from when it starts, so waiting does not
  count. The hard kill (7.1) is armed by the session's realm client, which asks the
  process to kill the realm, and also by the process itself, with the
  sandbox's grace, so a program whose session has gone still ends.
- **Budgets are per session.** Run bounds and egress budgets are each session's own;
  the sandbox has none. A session can delay another by the time its programs
  run, bounded by its time limits and by the turns.
- **A session that leaves** (its connection ends) has its running program killed and its
  waiting ones dropped.

### 28.6 Kill, crash and recovery

- **A hard kill of the realm** (any session's time limit, or the process's) ends every
  session's running program. The process closes every member's connection; each session
  sees its program `Killed` and its other requests fail, as when its own realm is
  killed, and joins again at its next request. The process starts a new realm on the
  same database, so nothing committed is lost (S4).
- **The process killed** (SIGKILL or a crash): its realm reads the end of its input and
  ends. Each session's next request fails, saying to run `fwa sandbox start`. Started
  again, the process opens its records and the realm's database and finds the working
  tree and the members where they were; each session joins again at its next request.
- **A session restarted** (killed, or a new process) joins as the member it was, finds
  its main agent's layer (the tree) and its subagents' layers in the database, and its
  keyed operations answered under its member id (6.2). A shared snapshot
  moves the tree's public ID to the writable layer. The broker requires that
  specific writable layer on recovery. It reconciles pending rewinds before
  admitting new members. Notices a member had not taken are sent again.

### 28.7 What each session's log records

- **Joining.** The first time a session joins a sandbox, its main agent's log gets a
  `sandbox_notice` event: the sandbox, the other sessions in it so far, and that files
  may change under it. Membership and this notice commit in one transaction
  before the process answers `Joined`. Joining again adds nothing.
- **A rewind of the tree.** The rewinding agent's tool call, its result and
  `layer_changed`, and a `sandbox_notice` that the rewind changed the tree for
  every session, naming those told. Every other member gets a `sandbox_notice` naming
  the session that rewound, the snapshot, and the paths changed back (up to 50, with
  their number).
- **Rewind recovery.** Before forwarding a shared rewind the broker saves
  its member-scoped key and target. The workspace commits the changed paths
  and keyed reply in the same transaction as the rewind. The broker queues all
  notices and marks the key notified in one transaction before answering.
  After a crash the broker asks the realm for the saved outcome of each
  unfinished key (`LookupSharedRewind`). A missing outcome cancels the intent.
  A saved outcome completes publication. The lookup never moves a layer.
  Retries of a notified key cannot enqueue another batch, even after every
  recipient has acknowledged the previous one.
- **Delivery.** The process keeps each notice until the member acknowledges it, and
  sends it while the member is connected, or when it next joins. The session puts it in
  its main agent's log, then acknowledges it, so a notice is in the log at least once.
  The process keeps the latest 100 for a member that does not come back.
- **What a notice is.** An agent message (`SandboxNotice`) recorded as an event whatever
  the agent is doing. It opens no turn; the model reads it as a note in its next
  request, in the current turn if one is running.
- **Forking** is the `spawn` event, with the child's layer and its base.
  **Merging into the base** does not happen between sessions: their main agents work in
  the tree itself. A subagent's merge into the tree is its parent's `merge_child` call.

### 28.8 Security

- **The socket is the boundary** between the sessions and the sandbox's process. Only
  processes of the user who made the sandbox, and the superuser, can connect: the
  directory is mode 0700 and the socket 0600. The process does not check the peer's
  credentials: Node has no portable call for them, and the file modes are the check.
- **The realm keeps every confinement it has** (section 11). The process's records and
  the socket are outside what it may read or write, so a program that leaves its
  interpreter cannot change who is a member or what they are told.
- **Nothing a session sends widens another's paths or layers.** Paths travel with each
  program's request and bind that program alone; the realm settings are the sandbox's;
  program ids and keys are kept apart per member; and no frame changes another member.
- **One trust domain inside the sandbox** (D15, 28.1): a program that leaves its
  interpreter can affect every later program in the realm.

### 28.9 The other hosts

Built for Node and Deno only. The browser and Cloudflare keep one sandbox per session,
and nothing is built for them:

- **Browser.** A named sandbox would be a realm in a `SharedWorker` on the sandbox
  origin, which every tab of the user's sessions reaches with a `MessagePort` carrying
  the same frames; same-origin isolation of the sandbox origin takes the socket's place
  as the boundary.
- **Cloudflare.** A named sandbox would be a Durable Object of its own holding the
  workspace facet, which each session's agent object reaches over RPC with the same
  frames; the account's bindings take the socket's place as the boundary.

### 28.10 Private worker placement

Each private Node conversation owns its workspace. Its agent host starts a realm
locally, over a batch SSH command or through a worker service. Only the operator
selects that transport. The address, worker identity and scaling commands are
outside the tool catalogue. A remote worker belongs to the same trust domain as
a local workspace operator. The supervisor can read the entire workspace.
Confinement still applies to every program and all model calls stay on the agent
host. A remote session cannot silently fall back to local placement.

A worker connection carries one realm. Idle release waits for an empty request
map. Requests arriving during shutdown wait for the link to close and share
one reopen of the same database. The agent records the base layer ID in the
session store before installing mounts. Local realms verify it under the workspace
lock. For remote placement the agent checks the replica against that ID before
connecting to a worker. The remote S4 commit point
is the agent-side SQLite transaction recording a verified workspace delta.
The checksum seals a candidate inside that transaction. At startup a matching
`Ready` must confirm creation or reopening and the expected root layer if known.
Later replies must match a live request and its protocol. The agent commits
before forwarding each such reply. The worker's temporary file is disposable.
If a link fails the workspace client fails outstanding work, preserving the existing
unknown-outcome rule for interrupted effects. There is no shared SQLite file
across machines. See [deployment and bounds](SANDBOXES.md).


## 29. Modularity and interoperability (I1 to I6, D53, D54)

The harness is a set of parts joined at ports (5.2) and protocols. Any part can be
replaced, used alone, or combined with another harness's parts.

### 29.1 How the harness is assembled

Clients reach the runtime through the client protocol (version 3). The runtime drives
the pure core and performs its effects through ports: store, workspace channel, hooks,
decisions, timers, telemetry and model providers. The providers' SDKs are given the
egress proxy's `fetch`, so every request leaves through the proxy (E10). A host package
(`hosts/*`) reads the configuration, makes the store, workspace channel, egress proxy
and providers for its platform, and gives them to the shared `assembleSession`. Section
7.3 lists what differs per host; [HARNESS.md](HARNESS.md#the-parts) draws the parts and
the path of a turn; [ARCHITECTURE.md](ARCHITECTURE.md) follows the loop, the actors and
recovery through the code.

### 29.2 The parts and their seams

| Part | Package directory | Seam | Can be used alone |
|---|---|---|---|
| Pure core | `agent/core`, `agent/codec` | `step`/`apply`, `makeAgent` | Yes: another loop can drive it (I6). `examples/foreign-loop` does, with `@fwa/core` as its one dependency |
| Ports | `agent/ports`, `agent/git` | The port interfaces of 5.2; the workspace channel's protocol and its codecs | Yes: needs `core` and `codec` only |
| Runtime | `agent/runtime` | The ports of 5.2, from `agent/ports` | With any implementation of the ports. It still brings `tools`, `egress`, `facts`, `self` and `python` (and so Pyodide) |
| Tools | `agent/tools`, `agent/ext`, `agent/codemode` | Tool definitions; MCP | As an MCP server (I3), through `fwa mcp serve` of the Node host. The package needs `egress` and `facts` |
| Sandbox | `sandbox/*`, with its channel's protocol in `agent/ports` | The workspace channel; MCP | As an MCP server, or a named sandbox (28) that `fwa sandbox create` makes from a file of the realm's settings only. `workspace-host` needs no session; it brings Pyodide |
| Egress proxy | `egress/egress` | HTTP | As a reverse proxy (I5). `fwa relay` takes a file of the egress and browser settings only |
| Providers | `providers/*` | `ModelProvider`, from `agent/ports` | Behind the egress proxy. Each needs `core`, `codec` and `ports`, not the session or Pyodide |
| Decision models | `agent/core`, `agent/runtime` | One HTTPS request (27.2) | Any service speaking that request |
| Hooks | `agent/core`, `agent/ext` | `Hooks` port; hooks file | Declarations only |
| Hosts | `hosts/*` | Configuration and the CLI | Each is one assembly |
| UI | `ui/*` | Client protocol v3 | Against any server speaking it |

A part that cannot yet be used alone is marked so in [STATUS](STATUS.md), with the
reason.

### 29.3 Entry points for other programs

| Entry point | Protocol | What it gives | Boundary kept |
|---|---|---|---|
| `fwa rpc` | Client protocol v3 as JSON lines over stdio | Everything the web UI can do | The session's own |
| `fwa run --events jsonl` | One JSON line per event | A run's events for scripts | The session's own |
| `fwa acp` | ACP v1 over stdio | The agent in an ACP editor | Never sends a permission request (D50); never uses the editor's file or terminal methods |
| pi's RPC dialect (`fwa rpc --dialect pi`) | pi's JSON lines commands | The agent behind pi's front ends | Commands with no counterpart fail with a reason |
| `fwa mcp serve` | MCP over stdio, revision 2026-07-28 and the `initialize` handshake of 2025-11-25, 2025-06-18 and 2025-03-26 | The sandbox's tools to another agent | Each call is checked against one declared role's policy, hooks and bounds, and recorded |
| `fwa egress serve` | HTTP reverse proxy for `POST /anthropic/v1/messages` and `/openai/v1/responses`, streamed or not | Keys, rules, hooks, scanning, redaction and budgets for another agent's model calls | Protects keys and budgets only: the other agent's own tools are not contained |
| `fwa export --pi-session <file>` | pi's session JSONL, version 3 | A session read by pi | One way |

**`fwa mcp serve --config <file> --role <role> --dir <dir>`**, optionally with
`--sandbox <name> --sandboxes <dir>` and `--project <dir>`, opens one session in `<dir>`
whose root agent has the declared role, and lists that agent's tools as its model would
see them.

- Each `tools/call` is one turn of that agent: an in-process stand-in for the model
  answers with exactly the call the client asked for, then ends the turn with the
  result. So the call takes the agent's own path (policy, `BeforeToolCall` and
  `AfterToolCall` hooks, bounds, the realm's containment) and the log shows a user
  message, a model call, the tool call and its result.
- The stand-in's two answers count as two model turns against the role's bounds and
  spend no tokens. No key is needed.
- Calls run one at a time in arrival order; `notifications/cancelled` drops a waiting
  call or stops the running one.
- A role that may spawn agents is refused: a spawned agent would need a real model.
- The server records the role in `<dir>/mcp-serve-role` under the session lock before
  creating the database. A fork inherits the role. Both directories refuse a different role.
- With `--sandbox`, the realm is a named sandbox (section 28), so several clients, or a
  client and a session of this harness, share one working tree.
- With `--project <dir>`, the directory is imported (30.1) before the first call, once: a
  session whose latest import is that directory is served as it is, one whose latest
  import is another is refused. `fwa export --to` takes the changes back.
- A session `fwa import` made is refused: its agent has the configuration's root role,
  which may hold `spawn`, and serving it under another role would give one log two roles.

**`fwa egress serve --config <file> --role <role> --dir <dir> --listen <host:port>
--token-env <variable> --max-request-bytes <n> --max-concurrent <n>`** is a reverse
proxy for another agent's model calls, on the same egress proxy as a session (section
11), as the declared role:

- It listens on loopback only and refuses a request with an `Origin` header, so a web
  page cannot use it. The other agent gives the token (at least 32 characters, from the
  named variable) in place of its API key, in `x-api-key` or `Authorization: Bearer`;
  it is compared by digest in constant time and never forwarded. Only a fixed list of
  the client's headers is forwarded.
- Each call goes to `https://api.anthropic.com/v1/messages` or
  `https://api.openai.com/v1/responses` through the role's egress rules, the secret
  scan, the `BeforeEgress` and `AfterEgress` hooks (whose agent is `edge`) and the
  role's budgets. The role's binding attaches the key, and every secret is redacted
  from the answer as it streams back. Errors come back in the vendor's shape.
- A call must name a model the configuration prices and set an output limit,
  `max_tokens` (Anthropic) or `max_output_tokens` (OpenAI). For a call without one,
  `egressServe.missingOutputLimit` says, per role and route, `Refuse` or `Insert` a
  number of tokens; every role needs an entry. When the configuration is read, an
  inserted number requires the role to reach the route with a rule and a key, and must
  not exceed the output limit of any priced model of that vendor. The pure decision is
  `decideOutputLimit`; the field is added to the body, the rest kept byte for byte, and
  the ledger records `OutputLimitInserted`. This is how Codex CLI, which sends no limit,
  works.
  - Usage is read from the answer as it passes, from the streamed events (Anthropic
    `message_start` and `message_delta`; OpenAI `response.completed`,
    `response.incomplete` and `response.failed`) or the JSON body, and priced as the
    provider adapters price it.
  - Unreadable usage (a stream cut short, a body that does not parse) is charged the
    upper bound: the request's bytes at the dearest input price plus the output limit at
    the output price.
  - A refused call or a non-2xx answer is not charged. Only tokens count: a vendor-side
    tool billed per use is not.
- Each call, what was sent, each hook's verdict and the spend go to
  `<dir>/egress-ledger.jsonl`, one line at a time, each synced before the next step. A
  restart continues the budgets from it; a call sent with no recorded end is charged its
  upper bound. A failing `AfterEgress` hook stops the proxy and is recorded, so it does
  not start again on that ledger.

It protects the keys and the budgets, and nothing else. The other agent's own tools run
with that agent's permissions on the host: they can reach the network and read any file
it can, including the keys if they are in its environment. To contain the other agent,
give it only the tools of `fwa mcp serve` and keep the keys out of its environment
([INTEROP.md](INTEROP.md#the-boundaries) sets out each combination's boundary).

### 29.4 Mixing with pi

pi (github.com/earendil-works/pi) is a small coding-agent harness with an RPC mode, an
SDK, JSONL session trees and extension events. The useful combinations:

- **pi's front ends on this agent.** pi's RPC dialect is served over our core, so pi's
  TUI and integrations talk to an agent in our sandbox.
- **pi's loop with our sandbox.** pi is an MCP client; `fwa mcp serve` gives it one
  role's tools (files, shell, JavaScript and Python), contained in the realm. With
  `"exposure": "direct"` in pi's `mcp.json` they are declared to the model like pi's
  own; with `--no-builtin-tools` they are the only ones.
- **pi's loop with our egress proxy.** pi's `models.json` `baseUrl` points at `fwa egress
  serve` (`http://127.0.0.1:<port>/anthropic` for `anthropic-messages`, `.../openai/v1`
  for `openai-responses`) and its `apiKey` is the token. pi's own tools still run on the
  host.
- **Other agents** combine the same way. Claude Code: `ANTHROPIC_BASE_URL` points at the
  proxy, `ANTHROPIC_API_KEY` is the token, and `.mcp.json` starts `fwa mcp serve`.
  opencode, Qwen Code and Codex CLI each have a settings file for both.
- **Sessions.** A session exported to pi's format opens in pi for reading (29.5).

`examples/interop/` has files for pi, Claude Code, opencode, Qwen Code and Codex CLI,
and a script that runs each against scripted vendors; [INTEROP.md](INTEROP.md) gives the
versions run and what was and was not verified. None was run against a real vendor.

pi as a model provider is not built: models come only from the Claude and OpenAI SDKs
(D13).

### 29.5 The interfaces for other programs, as built (F3)

Each drives the same session as `chat` and `serve`, through the client protocol's
service (`ClientService`): a `LocalChannel` makes a WebSocket client's calls and reads
the same frames. There is no second loop and no second way in, so each goes through the
session's policy, sandbox, egress proxy, hooks and bounds, and adds no grant. They run on
the Node host only ([STATUS](STATUS.md#deno) says why). Standard output carries the
protocol alone; what the session would print, and the process's own errors, go to
standard error.

**`fwa rpc --dialect fwa`** is client protocol version 3, one JSON value per line: each
line in a channel call (`client.channelCall`), each line out a channel reply
(`client.channelReply`), with the WebSocket channel's codecs (21.4).

- The first line out is `Welcome`. A `Hello` is refused: whoever started the process
  already has the session's directory.
- A line that does not parse is refused with id 0 and the reason, and reading goes on.
- The end of standard input ends the process once the running turn has stopped.
- `Models` lists the main agent's model and those it can switch to (the models the
  roles name, of any provider its role may reach, 9.3); `ChangeModel` switches between
  turns (30.6), to a model named bare or as `provider/model`.

An exchange, start-up events left out (`>` a line in, `<` a line out):

```
> {"kind":"Follow","id":1,"conversation":"main","from":0}
> {"kind":"Send","id":2,"request":{"text":"Say hello.","images":[],"priority":"Next"}}
< {"kind":"Welcome","info":{"protocol":3,"identity":{...},"main":"main","directory":"directory","sandbox":{"kind":"Own"}}}
< {"kind":"Answer","id":1,"answer":{"kind":"Following"}}
< {"kind":"Answer","id":2,"answer":{"kind":"Sent"}}
< {"kind":"Frame","id":1,"frame":{"kind":"CaughtUp","conversation":"main","next":0}}
< {"kind":"Frame","id":1,"frame":{"kind":"Event","conversation":"main","event":{"kind":"Agent","event":{"kind":"user_message","seq":0,...,"text":"Say hello."}}}}
< ...
< {"kind":"Frame","id":1,"frame":{"kind":"Delta","conversation":"main","text":"Done."}}
< {"kind":"Frame","id":1,"frame":{"kind":"Event","conversation":"main","event":{"kind":"Agent","event":{"kind":"stopped","seq":12,...,"reason":{"kind":"Completed"}}}}}
> {"kind":"Models","id":3}
< {"kind":"Answer","id":3,"answer":{"kind":"Models","models":{"current":{...},"choices":[...]}}}
```

**`fwa run --events jsonl`** writes the frames a client following the main conversation
receives (`client.frame`: `Event`, `Delta` and `Fault`), one a line, in order. Other
output goes to standard error; the exit codes are `run`'s (30.5). It does not combine
with `--json-schema`, which needs standard output for the answer.

**`fwa acp --config <file> --dir <directory of sessions> --follow-queue <frames>`** is an
Agent Client Protocol agent, version 1, over standard input and output, with JSON-RPC 2.0
framing written here (`interop/acp/json-rpc.ts`). Each ACP session is an fwa session,
the directory `acp-<uuid>`, so `--session acp-<uuid>`, `fwa sessions` and every other
command work on it. Several can be open in one process until it ends.

| ACP | What this agent does |
|---|---|
| `initialize` | Answers protocol version 1, `loadSession: true`, prompt capabilities image and embedded context (not audio), no MCP transports, no `authMethods`, and `agentInfo`. Any other request before it is refused (-32600). The client's capabilities are read and not used. |
| `session/new` | Makes a session. `cwd` must be absolute and is not used: the agent works in its own workspace. `mcpServers`, `additionalDirectories` and a `systemPrompt` other than null are refused (-32602): the tools and instructions are the configuration's. |
| `session/load` | Opens the session of that id, sends its main conversation as updates (`user_message_chunk`, `agent_message_chunk`, `tool_call`, `tool_call_update`), then answers. An unknown id is -32002. |
| `session/prompt` | Text, `resource_link` (as a Markdown link), embedded text resources (as `Contents of <uri>:` and the text) and images become one user message. Audio and blob resources are refused (-32602). Updates stream while the turn runs: `agent_message_chunk` from the model's streamed text; `tool_call`, pending, with a `kind`, a title of the tool's name and its path, URL or pattern, and `rawInput`; `tool_call_update`, in progress when the call starts and completed or failed with the result's text. A policy denial or unknown outcome closes the call as failed. The answer is the stop reason: `end_turn`; `max_tokens` for the model's output limit or the session's token bound; `max_turn_requests` for another bound; `refusal`; `cancelled`. A loop, a failed hook, a failed model call, a core fault or a failed recovery is a JSON-RPC error with the reason. One prompt at a time per session: a second while one runs is -32600. |
| `session/cancel` | Stops the running turn; the prompt is answered `cancelled`. |
| `authenticate`, `logout` | Refused (-32601): the editor started the process, and the keys are the egress proxy's. |
| `session/set_mode`, `session/set_config_option` | Refused: what the agent may do is its configured grants, which a client does not change. |
| `session/set_model` | Refused: the user switches the model with `chat` or `fwa rpc`. |
| `session/list`, `session/fork`, `session/delete`, `session/resume`, `session/close` | Refused, each with the command that does it (`fwa sessions list`, `fwa sessions fork`, removing the directory, `session/load`), or because a session has no close. |
| `session/request_permission`, `fs/*`, `terminal/*` | Never sent. The agent does not ask (D50), and it works in its sandbox, not in the editor's files or terminals; `fwa import` and `fwa export` move files (30.1). |

The editor is shown what following the conversation gives, as every client is. Live,
the user's own prompt is not echoed back; on `session/load` it is. The agent's own tool
calls at the start of a turn (reading its instruction files) are not shown. Tool calls
carry no `locations`: the paths are the workspace's, not the editor's. Prompt templates
are not offered as ACP commands.

**`fwa rpc --dialect pi`** speaks pi's RPC mode (pi's `docs/rpc.md`): JSON-line commands,
each answered with `{"type":"response","command":...,"success":...}`, and pi's events as
the session runs.

| pi | What this dialect does |
|---|---|
| `prompt` | Sends a user message (a `/name` line is a prompt template). While a turn runs it needs `streamingBehavior` `"steer"` or `"followUp"`, as in pi. |
| `steer`, `follow_up` | `Next` and `Later` priority (8.3, A2): a steering message goes to the running turn at its next step; a follow-up starts a turn of its own when the running one stops. `queue_update` reports both. |
| `abort` | Stops the turn, and is answered once the agent has settled. |
| `get_state`, `get_messages`, `get_last_assistant_text`, `get_session_stats`, `get_commands` | Read from the conversation as followed. `sessionId` and `sessionName` are the session's directory name. `sessionFile` and `contextUsage` are left out: there is no pi session file, and the context's size is the model's to report. |
| `get_available_models`, `set_model`, `cycle_model` | The models the configuration's roles name for the provider. After a turn the switch waits for a summary. If that fails, the command reports the failure and the original model stays selected. The summary stays outside the run. During the switch, `get_state` reports `isCompacting` and overlapping switches or prompts return an error. |
| `get_available_thinking_levels` | The configured effort of the current model, as pi's level (`max` is said `xhigh`, pi's highest). |
| Events | `agent_start`, `turn_start` and `turn_end` around each model step, `message_start`, `message_update` (each streamed piece of text), `message_end`, `tool_execution_start` and `tool_execution_end`, `queue_update`, `agent_end` and `agent_settled`. Policy denials and interrupted calls appear as tool errors in live events and history. |
| Refused, each with why | `set_thinking_level` and `cycle_thinking_level` (effort is part of the configured model), `set_steering_mode` and `set_follow_up_mode` (one behaviour each, reported by `get_state`), `clear_queue` (a message is in the log once sent), `compact`, `set_auto_compaction`, `set_auto_retry` and `abort_retry` (configured), `bash` and `abort_bash` (the user runs no shell in the session), `new_session`, `switch_session`, `fork`, `clone`, `get_fork_messages`, `get_tree` and `get_entries` (one session per process, with no branches inside it), `export_html` and `set_session_name`. |

pi's `Model` object gets what the configuration says: id, provider, API
(`anthropic-messages` or `openai-responses`), output limit and prices in dollars per
million tokens. Endpoint, context window and whether the model reasons are left out
rather than guessed.

**`fwa export --pi-session <file>`** writes the main conversation as a pi session file,
version 3: the header (`type: "session"`, a UUID made from the session's directory, the
first event's time, and the command's directory as `cwd`), then one entry per line,
each the child of the one before.

| In the log | In the pi file |
|---|---|
| A user message | A `user` message |
| An assistant message | An `assistant` message with `text` and `toolCall` blocks, its usage and cost and pi's stop reason |
| A tool result | A `toolResult` |
| A switch of model | A `model_change` |
| Images, reasoning blocks, the tool calls the agent makes for itself, the summaries made for compaction or a switch | Left out |

Entry ids are the log's sequence numbers in hex, so a session always exports to the same
file. It is one way: nothing reads a pi session into an fwa session.

**Observability.** Each interface writes the `server` component's signals (31), with
`fwa.server.protocol` set to `rpc`, `pi` or `acp`: a `Server` span per request (`rpc
<call>`, `pi <command>`, `acp <method>`, with `rpc.method` and the request's id), the
`fwa.server.requests` counter, a warning per refused line, and an error for anything
that fails while answering. A message sent without a trace continues the request's
span, so its turn is inside it. `fwa rpc` writes into its session's signal files; `fwa
acp` writes its own under the directory of sessions, and each session it opens writes
its own. `run --events jsonl` has `run`'s signals.

## 30. Working on a project (PJ1 to PJ9, D56)

[USAGE](USAGE.md#working-on-a-project) shows these commands in use.

### 30.1 A local checkout

- `fwa import <dir> --dir <session>` copies a host directory into a new layer of the
  session's workspace, under the working directory (in a named sandbox, its shared
  working tree, section 28). `fwa mcp serve --project <dir>` makes the same import (29.3).
- **What goes in.** Regular files only.
  - `.gitignore` files are read as git reads them: the top one and every nested one,
    each applying under its directory after those above, with negation, anchoring,
    directory-only rules and `**`. `.git` is never copied.
  - A symbolic link that leads out of the directory, or nowhere, refuses the whole
    import and is named; one inside is left out and listed, as are sockets, devices and
    pipes. Every file is opened without following links.
  - `project.import.maxFiles`, `maxFileBytes` and `maxTotalBytes` are required; going
    over one refuses the import and names the setting.
  - The owner execute bit selects 0755 or 0644 inside the workspace. The file
    and its mode are written in one operation.
- **The record.** The scan stores each file's size, SHA-256 and executable flag, and
  its sha256 is the import's hash summary. The import is a `workspace_moved` event
  (`Imported`) on the main agent with the source directory, summary, counts and layers,
  delivered as a message, so the agent's next context says what came from where.
- **Steps.** Record the move before sealing the current layer. Check each file
  against its scanned size, hash and executable flag as it is copied. A read error abandons the
  copy. The session records when every file is in. On recovery that durable
  marker determines whether to finish or discard. The message to the agent and
  the end of the move record commit together.
- **Private imports.** Copy into the newly opened layer. Seal the finished
  import and keep it with a fork of its own for diff and export. On failure,
  a keyed rewind drops the private draft and opens a clean layer on the
  previous snapshot. If the reply is lost, the session reuses the recorded
  layer. Recovery also accepts a recorded fork from an older rollback.
- **Shared imports.** The broker scopes the keys to the importing member.
  Copy into a separate fork of the snapshot from before the import. The live
  tree must still be the untouched writable child of that snapshot when
  `FinishSharedImport` publishes. A concurrent edit or snapshot causes a
  conflict, even on a different file. Discard only the staging fork and tell
  the agent `ImportAbandoned`. A successful transaction seals the imported
  layer, places the writable tree above it under its original ID, keeps a fork
  for diff and export, and records the result for replay. Replaying a lost
  response reads the original result, preserving later writes.
- **Comparison bases.** The workspace keeps one empty retention fork per
  session to hold its latest successful import. Creating a replacement and
  releasing that session's old empty fork commit together. The old snapshot
  stays available until normal compaction. A replay returns its recorded
  answer without changing the current base. On upgrade, paired import
  receipts identify legacy forks in event sequence order. Ambiguous forks,
  forks with files or children, and other sessions' current bases stay put.
  If active forks leave no room at the configured depth, a snapshot can
  still be refused. An unsuccessful copy cannot advance the comparison base.
- `fwa diff` shows the changes under the working directory since the latest import as a
  unified diff; `--stat` gives git's summary. Binary files are named, not shown.
- Both export commands check the ordered paths, content hashes and executable
  flags a second time while staging the output. A mismatch aborts publication.
- `fwa export --patch <file>` writes a patch that `git apply` accepts. It uses
  unified diffs for text, deflated literals and full blob IDs for binary data
  and Git mode headers even when only the executable flag changed.
- `fwa export --to <dir>` compares the destination with the import. Each
  changed file must match its original or intended version. Completed files
  are skipped. Existing files retain their read and write permissions. When
  adding execute permission, grant it to the owner and to classes that have
  read access. Removing it clears all three execute bits. Older manifests
  compare bytes only and leave permissions in place.
- An unlinked staging file holds the proposed bytes. Check destinations again
  after staging, then replace one file at a time by rename. The session records
  the temporary sibling's path, device, inode and creation time before writing
  data to it. On retry remove only the recorded single-link file with matching
  identity. An unrecorded file is treated as an ordinary checkout entry.
  These checks assume an idle destination during the final filesystem operations.
  There is no transaction spanning the directory.
- Only the CLI touches the host, on the user's command, and only the paths it names:
  under Deno the import gets read access to its directory, `--patch` write access to
  the patch's directory, `--to` both on its directory. The agent never reads or writes
  the host; the code that does is a protected path covering containment (18.4).
- **Protected paths.** `project.protectedPaths` is required: entries `{pattern, effect,
  roles}`, patterns relative to the project root (the working directory), matched as in
  18.4, in any letter case and Unicode composition: `.env` hides `.ENV` too, and a
  read-only `CODEOWNERS` is `codeowners` too, as on a case-insensitive file system. The
  paths a `diff` call asks for match as written. What to protect is the user's choice
  per project; nothing is protected unless listed. The shipped examples make
  `CODEOWNERS`, `.github/CODEOWNERS` and
  `docs/CODEOWNERS` read-only, and hide `.env` and `.env.*`, `*.pem`, `*.key`, `id_rsa*`,
  `.npmrc` and `.pypirc` anywhere; pipelines and the rest stay writable.
  - `roles` is `{kind: "All"}` or `{kind: "Only", names: [...]}`; an `Only` entry applies
    to those roles and the agents they start. A pattern that does not parse, an unknown
    role or a duplicate entry is refused when the configuration is read.
  - **`ReadOnly`.** For its roles, every write, rename, removal or mode change of a
    matching path by any tool or program is refused, as in 18.4, naming the path and the
    setting and saying to put the change in the final answer as a suggested diff.
    `git_fetch` and `git_push` are refused as in 7.5, `npm_install` as in 7.6.
  - **`Hidden`.** The roles must be `All`. `fwa import` leaves a matching file out and
    lists it on standard error, so the agent never sees it. `fwa export --to` never
    reads, writes or compares it, `--patch` leaves it out; both list what they left out.
    A file of that name made in the session stays there.
  - **The backstop.** `fwa export --to` and `--patch` write nothing, and say why, when
    the session changed a path an `All` entry makes read-only.
  - Rewinding and snapshots restore what was there, unchanged.
  - `fwa policy` lists each entry with its meaning, or says nothing is protected.

### 30.2 Instructions, skills and templates

- **Instructions.** AGENTS.md and CLAUDE.md files are named in configuration, with the
  rule for walking up from the working directory. Their text enters the system context
  as untrusted project text.
  - `instructionFiles` is required: `None`, or `WalkUp` with file names and a `root` at
    or above the working directory. The walk reads the working directory and each one
    above it up to `root`, never below.
  - The files are read at the start of each epoch, after `projectInstructions`:
    outermost directory first, and within one directory in the order of the names. A
    missing name is skipped.
  - Each file is a data item labelled with its path and the directory it covers, saying
    the deeper file applies where they disagree. Nothing of it goes into the system
    prompt.
  - Read once per epoch, the items stay the same bytes in the same place until the next
    compaction (C5), which reads them again (C6).
  - A name given twice, or a walked file also in `projectInstructions`, is refused when
    the configuration is read.
- **Skills.** A `SKILL.md` (Agent Skills) is loaded beside `skill.json`. One that
  declares no needs is instructions only. `allowed-tools` only narrows the role's policy.
  - A directory with only a `SKILL.md` is a skill whose front matter gives `name` (the
    directory's name) and `description`; it may also have `license`, `compatibility`,
    `metadata` and `allowed-tools`. Any other key is refused, and the skill is listed
    with the reason.
  - Beside a `skill.json`, a `SKILL.md` with front matter must give the same name; the
    manifest's needs stand and its `allowed-tools` applies.
  - `allowed-tools` is a list, or one line separated by spaces or commas, of tool names.
    A pattern such as `Bash(git:*)` is not a tool name and is refused.
  - Disclosure is progressive: the index lists names and descriptions; `skill_load`
    reads the body without its front matter.
  - Loading a skill with `allowed-tools` records `skill_loaded`. Until the turn ends, a
    call of a tool outside the list is denied (`ToolNotAllowedBySkill`) after the role's
    own check; two such skills allow only what both allow. `skill_index` and
    `skill_load` stay allowed. A child agent does not inherit the narrowing. A named tool
    the role does not hold stays unavailable, and the load result says so.
- **Templates.** Prompt templates are user commands (`/name args`) in chat, the web UI
  and RPC.
  - `promptTemplates` is required: `None`, or `Directory` with a workspace path. Each
    `<name>.md` there, the name of lower-case letters, digits, `-` and `_`, is `/name`.
  - Templates are read from the main agent's current layer whenever commands are listed
    or run, so one written in the session is found.
  - Front matter may give `description` and `argument-hint`; any other key makes the
    template unusable, listed with the reason. Without a description, the body's first
    line is shown.
  - `$ARGUMENTS` is the arguments as typed, `$1` to `$9` single arguments (a
    double-quoted run is one), `$$` a dollar sign. Too few arguments, or more than a
    template without `$ARGUMENTS` uses, is refused.
  - The expanded text is sent as the user's message; the agent never runs a template. An
    unknown command is refused with the list of commands. A line starting `//` is sent
    as text with one `/` removed.
  - The client protocol has `GET commands` and `POST commands` over HTTP, and `Commands`
    and `Command` on the channel and in the browser host's messages; `chat` and the web
    UI send a `/name` line this way.

### 30.3 Tools

- **Images** (PJ3). A user message can carry images: `--image <file>` on `run` and
  `chat` (once per image; `chat` sends them with its first message), the `images` of a
  client `send`, and the web composer. `read_file` of an image shows it to the model
  with the result.
  - An image is known by its first bytes (PNG, JPEG, GIF or WebP), not its name.
  - The `images` section names the media types taken, the largest image in bytes and
    the most images per message. A message outside them is refused before delivery,
    naming the image and the reason.
  - The log records an image as media type, SHA-256 and size. The bytes are stored
    once, in the store's blob table keyed by hash, noted against the actor that used
    them. On Cloudflare that table is in the agent object's SQLite, one row per image;
    the platform documents 2 MB as a row's maximum, so that host refuses, when a session
    opens, an `images.maxBytes` above 1,998,976 bytes.
  - Per request the provider adapter asks the session for the bytes
    (`ModelCallContext.image`) and sends them as the SDK's own content: an `image`
    block with a base64 source for Anthropic, an `input_image` data URL for OpenAI.
    Images go before a user message's text and inside the tool result that showed them,
    and leave through the egress proxy with the request.
  - User messages and successful tool results carry image references from wire
    version 5; older logs and messages are upgraded when read.
  - The web composer has an "Attach images" button (a file picker) and takes pasted
    images. It accepts only the types, sizes and counts `SessionInfo` gives, known by
    their bytes, and only what keeps the message within its connection's limit (1 MiB
    on the server's channel). A refused file is named with the reason in an alert
    beside the button. Waiting images are listed with thumbnail, name, type, size and a
    remove button. A message with images needs text, and a command carries none. The
    conversation says how many images a user message carried.
- **`apply_patch`** (PJ4). A unified diff of one or more files, as `diff -u` or `git
  diff` writes it: modify, create (`--- /dev/null`), delete (`+++ /dev/null`) and rename
  (`rename from`, `rename to`). It is parsed at the tool's boundary into a typed patch,
  which the workspace applies to one layer in one transaction; the parser and hunk
  applier are pure, in core. A hunk may sit a few lines from its header's position; one
  that does not apply fails the whole patch, naming the file and hunk. Needed
  directories are made. Every changed or deleted file is under read before write.
- **`typecheck`**. The TypeScript compiler the facts indexer loads (22.7) runs in the
  realm's JavaScript engine; a fixed guest program builds the program and returns its
  diagnostics.
  - It reads workspace files through synchronous host calls, under the caller's path
    rules, and the compiler's library files (`lib.es2023.d.ts` and the rest) from the
    host: Node and Deno grant each by name; the browser host serves them as one file the
    agent's Worker fetches at start with the compiler and hands unread to the realm,
    which decodes it at the first check (3.8).
  - The model gives `files` or `project`. `files` checks the named files and their
    imports with fixed settings: strict, ES2022, bundler resolution with `.ts` imports
    allowed, no ambient types. `project` names a tsconfig and checks what it includes,
    with its options.
  - It never emits, whatever the options. It is a `ReadOnly` tool.
  - The answer is data: per diagnostic the file, 1-based line and column, code,
    category and message; the counts of files, errors and diagnostics; and whether the
    check passed. The realm passes it through and the tool parses it with a codec
    (19.2).
  - The `typecheck` section bounds the source files per check, the diagnostics returned
    (all are counted), and the check's time and memory; the time must fit inside
    `deadlines.runTool` and `deadlines.workspaceOp`. A check over a limit fails, naming
    the setting.
  - It runs on Node, Deno and the browser. On Cloudflare the compiler and its library
    would not fit in the workspace Worker beside the interpreter, and the Wasmtime
    sandbox has no JavaScript engine. There it stays a tool with the same name and input
    (P7); its description begins with why it does not run, and every call fails with
    that reason, from the host profile (`HostProfile.typecheck`).
- **`diff`**. What the calling agent changed in its own layer, to review before saying a
  task is done or before a merge. It uses the same functions as `fwa diff`, the turn
  diffs and the client's layer diff (`Project.eachPair` walks two layers a changed file
  at a time, core's `fileDiff` gives hunks and counts); there is no second differ.
  - `against` is one of:
    - `Base`: where the agent's layer started. For the main agent, the latest import, or
      the empty workspace when none, so every file under the working directory counts as
      added. For a spawned agent, its parent's layer at the fork, as the agents view
      compares (32.3).
    - `Turn` n: the workspace as turn n opened, main agent only. A turn with no held
      snapshot is refused with the nearest turns that have one, as `fwa rewind` does.
    - `Snapshot` name: a snapshot the agent took with `snapshot`, by returned id or
      label, from its own log. A label on more than one is refused, with their ids.
  - `paths` narrows to workspace globs relative to the working directory; an absolute
    pattern must be under it. `format` is `Stat` (one line per file, as `fwa diff
    --stat`) or `Patch` (a unified diff each of whose files `apply_patch` takes, so its
    reverse undoes the change). Notes come first, as `#` lines the patch parser skips.
  - Binary files are named in the notes, not printed. Files a `Hidden` entry of
    `project.protectedPaths` matches are only counted, as are files the role may not
    read (the rule `read_file` is held to).
  - The `diff` section bounds one answer: `maxFiles` files and `maxBytes` bytes, both
    required and at least 1. Past either, each file left out is listed in the notes
    with its change and line counts, and the totals count every file. An answer over
    `offloadBytes` is offloaded like any tool output (C4).
  - It is a `ReadOnly` tool on the read tools' policy path, and only asks the workspace
    to stat, read and compare layers.
- **Read before write** (PJ5). An edit, write or patch of an existing file is refused
  when the agent has not read it in its layer, or it changed since that read. The
  refusal says which, and names the agent's own call and event when its record shows
  the cause; otherwise it says another agent, a merge or a hook changed the file.
  - The decision is pure, in core, from the log. A successful call records the content
    it showed the agent (`seen`). The agent's state keeps each known file's hash and the
    call that last changed it behind its back. A write carries a guard with that hash,
    which the workspace compares in the same transaction as the write.
  - A file the agent wrote counts as read, as does a partial read. A file a command
    made is unread until read. A rewind clears the records. Removing and moving are not
    guarded.
- **The notice at the end of a turn.** `turnEndNotice` is `None`, `Bell` (one BEL to the
  terminal) or `Command` with an argv, started with a one-line turn summary as its last
  argument and not waited for; if it cannot start, `chat` says so. Only `chat` gives
  the notice. The command is the user's, from their configuration, never the model's;
  the code that starts it is a protected path covering containment (18.4).

### 30.4 Rewind and goals

- **Turns.** `project.turnSnapshots` says when a root-agent turn opens with a snapshot of
  its workspace, a `TurnSnapshot` tool call the system (not the model) makes:

  | Setting | Snapshot taken |
  |---|---|
  | `{"kind": "Off"}` | Never (the browser examples) |
  | `{"kind": "EachTurn"}` | At every turn |
  | `{"kind": "Interval", "minIntervalMs": n}` | At a turn that opens at least `n` ms after the last snapshot (the other examples, every five minutes) |

  - The interval is decided from the log alone (the opening message's logged time
    against the last `TurnSnapshot`'s, both in the agent's state), never the clock, so a
    replay decides the same.
  - A turn stopped by a bound before its first model call takes no snapshot.
  - A turn's changes are the diff between its snapshot and the next (or the current
    layer, for the last); turns without a snapshot count with the snapshotted turn
    before them.
  - `fwa turns` lists every turn with its time, first message, snapshot (its size, or
    `no snapshot`, `compacted`, `merged`, `gone`), what it changed and whether it was
    undone, then what the snapshots hold in all; `fwa turns <n>` shows that turn's diff.
- **Rewind.** `fwa rewind <n>` puts the session back to the start of turn `n`.
  - The agent's layer is sealed first, so the undone turns can still be shown.
  - An own workspace forks a new layer from turn `n`'s snapshot; a sandbox's shared
    working tree is rewound in place, and every session in the sandbox is told.
  - The rewind is a `workspace_moved` event (`Rewound`). Context assembly leaves out the
    undone turns' events and keeps the rewind, so the model sees the conversation up to
    turn `n` and a note that it was rewound.
  - Undone turns stay in the log and in `fwa turns`, marked undone; a turn cannot be
    rewound to twice.
- **Recovery.** A rewind is recorded before any layer moves and its operations are
  keyed, like an import. Recovery runs before the agent takes a message.
  A private workspace finishes the fork on restart. On a shared tree the live
  session sends `RewindShared` in `Apply` mode. The same transaction checks
  that the writable layer is still an empty child of the snapshot just taken,
  changes the tree and saves the result. A changed parent or a local entry
  refuses the operation. On restart `Recover` mode can only return a committed
  result under the original member-scoped key. A missing result or a refused
  guard records `RewindAbandoned` and leaves the conversation intact.
  Ordinary tool rewinds to an explicit snapshot still use `Rewind` (28.7).
  If the first snapshot is refused, its transaction rolls back and the agent keeps
  working on the original layer. If taking that snapshot compacts away the target,
  the session records `RewindAbandoned` and continues on the snapshot's writable
  successor. The files and turn history survive, and no turn is marked undone.
- **Who may be running.** A rewind or import is refused, naming the cause, while the root
  agent is in a turn, waiting on a hook, or has subagents or workflows running or being
  cancelled: a child writes into layers forked from its parent's and would go on from
  files that no longer exist. While a move runs, the main agent is held and a message
  sent then waits.
- **Reach.** A turn can be rewound to while its snapshot is held. A turn with no
  snapshot is refused, naming the nearest kept turns before and after with one. A turn
  whose snapshot was compacted (6.3) or merged by `filesystem.maxLayerDepth` (6.2) is
  listed so, with its changes unknown, and a rewind to it is refused with that reason.
- **The protocol.** The client protocol has `Turns`, `TurnDiff` (cut at 256 KiB, marked
  incomplete) and `Rewind` on the channel, with the same refusals. The UI shows the move
  as a notice.

Goals (PJ7):

- A goal is an objective and one or more acceptance checks, written as a brief's (20.7),
  sent as a `UserGoal` message in place of a prompt, recorded as `goal_set`, lasting
  that one turn.
- At the model's final answer, the executable checks run read-only against the
  session's layer, then the judged ones, as for a task (MA12), with the judge shown the
  objective. While one fails, `goal_unmet` records the failures, the model is told, and
  the turn goes on, until every check passes or a run bound stops it.
- Only the root has a goal. One whose executable check needs a tool the root's role may
  not use is refused before any turn opens, as a brief would be at spawn.
- `fwa run --goal <file>` reads the checks from the file and makes the objective the
  prompt.

### 30.5 Unattended runs

- `run --json-schema <file>` asks for a final answer conforming to the schema; one that
  does not is a failed run. The schema is parsed before the session opens, and the
  model is asked for one conforming JSON value. The final answer goes to standard
  output, what the agent says before it to standard error.
- Each stop reason has its own exit code, documented in the usage. The codes are
  `RUN_EXIT_CODES`, typed against the closed set of stop reasons, so a new reason needs
  a code.

| Exit | Meaning |
|---|---|
| 0 | Completed |
| 1 | A refused prompt or goal, or a session that could not open |
| 2 | A usage error |
| 3 | Failed |
| 4 | A bound reached |
| 5 | A loop |
| 6 | A hook failed |
| 7 | Stopped |
| 8 | Cancelled |
| 9 | A core fault |
| 10 | Recovery failed |
| 11 | An answer that is not JSON, or does not conform to the schema |
| 12 | Blocked: the agent ended the task as blocked, and the reason is printed with the stop |
| 130 | A second Ctrl-C |

### 30.6 Chat

PJ9, as built (the turn-end notice is in 30.3):

- **Steering and follow-ups.** At a terminal:

  | Typed while a turn runs | Priority | Effect |
  |---|---|---|
  | A line | `Next` | Goes into that turn at its next step (8.3) |
  | `/interrupt <text>` | `Interrupt` | The tool calls the turn has not run yet are not run |
  | `/later <text>` | `Later` | Waits for the turn to end and starts the next one |
  | `/stop` | | Stops the turn, as Ctrl-C does |

  Input that is not a terminal is a script: each line waits for the turn before it.
  These names, with `/model` and `/usage`, belong to the command line: a prompt template
  with one of them is not reachable from `chat`.
- **`/model`** lists the choices of 9.3, and the models the roles name that are not
  offered, with why.
  - `/model <name>` (or `<provider>/<name>`) calls `Session.changeModel`, which only the
    user reaches, no tool (A8). It is refused while a turn runs.
  - Before the first turn it is an `epoch_start` at once; after one, the core summarizes
    the conversation for the new model (9.3) and the next line waits for that.
  - Role, tools, instructions, grants, egress rules and sandbox stay.
- **The cost line.** After each turn, `chat` writes to standard error the tokens of the
  turn's model calls (in, out, and cache when any) and their cost, then the same for the
  session, from the logged usage priced at each call's model: `# turn: 20 in, 4 out
  tokens, $0.0002; session: 40 in, 8 out tokens, $0.0003`. Every agent counts, children
  included. `/usage` writes it at any time.
- **Named sessions.**
  - `--session <name>` makes `--dir` a directory of sessions and works on the directory
    of that name, made when missing. A name is 1 to 64 letters, digits, `-` and `_`, so
    it cannot name a directory outside.
  - `fwa sessions list --dir <dir>` lists each session with whether a process has it
    open, whether its log ends mid-turn, and its last event.
  - `fwa sessions fork <name> <new> --dir <dir>` copies a session that is not open and
    not mid-turn: log, workspace with every layer and turn snapshot, and facts, each
    database copied whole by SQLite (`VACUUM INTO`). A private fork directory also
    receives the validated `--local` model selection and MCP role when present. The fork is at the latest turn, and
    its `turns` and `rewind` (30.4) work on its own copy. A session in a named sandbox is
    refused: its workspace is the sandbox's.
- **`run`'s prompt from standard input.** Given no prompt, `run` reads all of standard
  input as the prompt. Given a prompt and standard input with something on it (a pipe
  or a file), it refuses with exit 2 rather than guess. A terminal, `/dev/null` and the
  socket a parent leaves open are not read when a prompt is given, so a program that
  starts `run` without closing its standard input is not held up.

### 30.7 What replaces approval, made visible (Y2)

- `fwa policy --config <file>` prints, for each role: tools, path rules, what a spawned
  child gets, egress destinations, which secret goes where (by id), and bounds. It is a
  pure function of the configuration, and its summary heads `chat` and `serve`.
- Every denial names the rule or the missing grant (`describeDenial`), on the command
  line and in the web view, egress denials included.
- `fwa sandbox verify --sandboxes <directory> --config <file>` runs the containment
  checks against the deployed configuration. It starts a realm in a scratch directory
  inside the directory of sandboxes (which Deno's launcher already grants), with the
  configuration's realm settings and a session's flags, and runs a probe in place of
  the realm's code.
  - The probe must be able to read and write its own directory, and must not: make an
    HTTPS request, open a connection, listen, look up a name, have a worker reach the
    network, start a process, read the configuration or the repository beyond its code,
    list the filesystem, write outside its directory, see any environment variable or a
    secret's, or make code from text.
  - A check passes only when the permission model refused; a failure for another reason
    (no network here, no such file) is a failed check.
  - Then the realm is started as a session starts it and must be ready, and started
    without its confinement and must refuse (S6).
  - The scratch directory is removed; the command exits 1 if any check failed.

## 31. Observability (OB1 to OB6, D55)

Signals are written as OTLP JSON lines files, one set per process, in a directory the
configuration names; an OpenTelemetry Collector's `otlp_json_file` receiver can ship them
on. Spans keep the OpenTelemetry GenAI names (O5). A test per component checks that a
bound secret never appears in a signal.

- **One observer, three kinds of signal.** Every component writes through one
  observer: a log, a span begun and ended, or a span written whole, and a counter,
  gauge or histogram point. A counter is written as a delta and a histogram as one
  observation, so a process keeps no running sums and a crash loses nothing that was
  written. The core writes none (OB6): the session's shell turns its events and
  effects into signals.
- **The files.** Each process writes `<role>-<pid>-<started ms>.logs.jsonl`,
  `.traces.jsonl` and `.metrics.jsonl`.
  - Each line is one OTLP/JSON export request holding one signal: the resource names
    the process, the scope is `fwa.<component>` with the build's commit as its
    version, times are nanoseconds as decimal text.
  - A line is appended whole with one write and no file is held open.
  - The directory is made with mode 0700 and the files with 0600.
  - A relative `observability.directory` is under the directory of what writes: the
    session's, the named sandbox's, the relay configuration's, or the `--dir` of `fwa
    egress serve`.
  - A reader skips a last line not yet ended and fails on any other line that does
    not parse, naming the file and line.
- **Rotation.** When an append takes a file past `observability.maxFileBytes`, the
  file is renamed to the next numbered file of its kind
  (`<role>-<pid>-<started ms>.logs.1.jsonl`, then `.2`) and an empty file takes its
  name at once, so a Collector that listed the file just before the rename opens the
  new one.
  - A rotated file holds whole lines, so it may pass the limit by the line that took
    it past. Rotated names still end in `.jsonl`.
  - Past `observability.maxFiles` numbered files of a kind, the process deletes its
    oldest.
  - A reader, and so `fwa logs`, `traces` and `metrics`, reads each process's numbered
    files in number order and then the one being written. A numbered file that
    appears while it reads means a rotation moved lines under it: it reads again, and
    fails after eight tries in a row.
- **The configuration.** `observability` is required: the directory, the least log
  level of each of the twelve components, `on` or `off` for logs, traces and
  metrics, and the rotation's `maxFileBytes` and `maxFiles`, each at least 1. A level
  applies to logs only. A directory may not hold a comma, since
  Deno's permission lists are separated by commas.
- **Traces.** A trace is one turn of one agent: an `invoke_agent` span from its first
  effect to its stop, with a `chat <model>` span per model call, an `execute_tool
  <tool>` span per tool that is an effect, an `execute_code <language>` span per
  program run, and a span per egress request named for its method. The main agent's
  turn continues the trace a client request carried; a child's and a workflow node's
  continue the span of the turn that spawned them, kept in the agent's stored spec so
  a restart does not cut the trace.
- **Trace context across boundaries.**
  - In the client protocol (`/v3/`) a message may carry `trace`, a W3C
    traceparent, or come with a `traceparent` header over HTTP, and the body's wins.
    A prompt template command (`POST /v3/commands`, the channel's `Command`) carries
    `trace` as a message does, and its turn continues it.
  - A realm request may carry the traceparent of the span it is made in; the realm
    writes no signals and passes it on, and a named sandbox's process writes its run
    as a `Server` span in that trace.
  - A relay call may carry a `traceparent` header, which the relay allows across
    origins, and the relay's own spans continue it.
- **The entry points of section 29** (for `fwa rpc`, its pi dialect and `fwa acp`, see
  29.5).
  - `fwa mcp serve` writes each MCP request as a `Server` span of the `server`
    component, named and attributed as the OpenTelemetry conventions for MCP name it
    (`tools/call <tool>`, `mcp.method.name`, `jsonrpc.request.id`). A request whose
    `_meta` holds a `traceparent` continues that trace, and the turn a call runs in is
    inside the call's span. A malformed line is a warning, without what it held.
  - `fwa egress serve` writes its own files under its `--dir`, redacted by its own
    proxy's secrets. Each call is a `chat <model>` `Server` span of the `egress`
    component, in the trace of the caller's `traceparent` header, with the call's id
    as its egress request id, its hops and hook runs inside it, and its tokens and
    cost when it ends. A call refused before it is read is a warning and a denial,
    and the proxy stopping is an error.
  - A command hook's run (D52) is a `hook <name>` span with the realm run's id, and
    its program run carries the span to the realm as any other.
- **Checkout and rewind (30.1, 30.4).** An import and a rewind each move the main
  agent's workspace, and each is an `import` or `rewind` span of the session with the
  files and bytes imported or the turn asked for. A refused or failed move ends its
  span as an error with the reason the user is given. What the project commands print
  is command output, not a signal.
- **Redaction.** Every signal the configuration keeps passes the redaction of the
  egress proxy that holds the process's secrets before it is written or shown: every
  text in it, which is the message, the names and values of the attributes, a span's
  name and status, and a metric's name and unit. A process that holds no secret (a
  named sandbox, the Cloudflare agent object) passes signals through unchanged; what
  reaches it was redacted where the secrets are.
- **Faults.** A core fault is logged once, as an error of the session. What a host
  reports is a log of the component it is about. The command line prints its own
  output to the user; standard error shows warnings and errors as lines, and with
  `--trace` every signal as a line of JSON.
- **Hosts without files.** The browser host, the Cloudflare Workers and the wasmtime
  guest write each signal to the console as a line of JSON with the same fields, and
  keep the last ones in memory for `self_traces` and `self_metrics`.
- **The web UI's read side** is a client-protocol request: `POST /v3/signals` over
  HTTP and a `Signals` call on the WebSocket channel take a query (kinds, session,
  agent, component, level, times, and a limit from 1 to 10000) and return the
  signals as the flat JSON form, which is also what `--json` prints. The page's
  message protocol in the browser host has no such call yet.
- **Metrics.**
  - GenAI names: `gen_ai.client.token.usage`, `gen_ai.client.operation.duration`.
  - Cost and tools: `fwa.cost`, `fwa.tool.calls` by `fwa.outcome`,
    `fwa.tool.duration`.
  - Realm: `fwa.realm.runs`, `fwa.realm.duration`.
  - Egress and budgets: `fwa.egress.requests`, `fwa.egress.denials`,
    `fwa.budget.used`, `fwa.budget.remaining`.
  - Servers: `fwa.server.requests`, and `fwa.server.connections.refused` past
    `server.maxConnections` (21.4).
  - `fwa.mailbox.depth`, and `process.memory.usage`, sampled every ten seconds by a
    long-running process.
- **The agent's view.** `self_traces` returns the session's last spans in the flat
  form, and `self_metrics` adds the session's metric totals, summed by name and
  attribute set, to the counters it already gave.

## 32. The web UI (UI1 to UI7, D57)

### 32.1 Design system

UI1 and UI3, as built in `packages/ui/design` (`@fwa/design`):

- **Tokens** are CSS custom properties in `styles/tokens.css`: colours, and
  type, space, radius, elevation, motion, focus, the 24 pixel target size, and
  the 44 pixel target (`--target-touch`) that controls take under a coarse
  pointer.
  - The type scale runs from `--font-size-xs` to `--font-size-3xl`; the site's
    headings use `2xl` and `3xl`, and a graph's labels `--font-size-graph`.
    Sans is for text a person reads; mono is for ids, paths, commands and code.
  - Under a coarse pointer the components' controls and the web client's bar,
    tabs and composer take `--target-touch`. A link alone in a list of facts
    takes the 24 pixel size, as it is a target and not a word in a sentence.
  - The graph's edges have hues of their own (`--color-edge-*`), apart from the
    status tones, which are kept for what needs attention.
  - A `Tokens` story shows each scale.
  - Every colour is a `light-dark()` pair of hex values. The root's `color-scheme`
    is `light dark`, and `data-theme="light"` or `"dark"` on the root fixes one, so
    the system's choice is followed live with no script. Reduced motion sets the
    motion tokens to zero.
- **Contrast** is computed from the stylesheet itself (`src/pure/contrast.ts`).
  `src/pure/pairs.ts` lists the pairs of foreground and background, each text
  (4.5:1), large text or a UI part (3:1). A test checks every pair in both themes,
  and fails on a colour token that no pair covers unless it is listed as decorative
  with a reason (two borders are). Focus indicators are always visible.
- **Theme.** The theme button (`themeButton`) moves from the system's choice to
  light, to dark and back, and shows an apple, a sun or a moon. Its name says the
  choice and what a press does ("Theme: system. Switch to light"), and a change is
  said politely. It is the last control of every page's top bar. A host puts its
  own controls in the bar's `.host-slot` (the browser host's Keys menu) or in a
  group just before the button (the demo's Scripted badge and Clear data; a
  phone leaves the badge out, since "Use your API key" says the same). The
  choice is kept under `fwa.theme` in `localStorage`, inside `try`, and a choice
  made in another tab is followed. The boot script (`THEME_BOOT_SCRIPT` in
  `src/pure/boot.ts`) is inline in the head before any stylesheet, and the pages'
  policies name it by its hash. Graphs, diffs, code and the terminal draw with the
  same tokens. The terminal is dark in both themes, with its own tokens
  (`--color-term-*`), which are checked like the rest.
- **Components**, each its own module under `src/components`: buttons and icon
  buttons, status badges (a dot and the status in words), tags, the skip link,
  tabs, the tree, the graph (a drawing whose boxes are buttons, and the links as
  a list), the dialog, the announcer (polite and assertive live regions), toasts,
  split panes, toolbars, data tables, form fields, code and diff blocks, and the
  terminal.
  - A button comes in a regular and a large size (`fwa-button--large`); the
    large one is for the one main action of a page, such as the site's "Try it
    in your browser" and the gate's "Open the session".
  - A notice (`notice.ts`) is a message inside the page, not a toast: info,
    warning or error, with the tone in words for a screen reader as well as in
    its colour and icon. It may have one action and a "Details" disclosure for
    words most readers do not need, such as a provider's own error.
  - An empty state (`emptyState`) says what would be there and how to start,
    with at most one action.
  - The conversation's parts (`conversation.ts`): a chat message (the person's
    a bubble, the agent's plain prose), a tool line (a verb, its object in mono,
    the result, and an arrow to its run) that opens in place, and the turn
    divider with Diff and Rewind.
  - The workbench's parts (`workbench.ts`, `menu.ts`, `run-view.ts`): the
    activity strip, a side bar, sections that fold, the status bar, a state dot
    with its state in words, a count badge, the context ring, a menu button, a
    popover, a hover card, and the bottom panel's bar with the run and shell
    views. A count and a tooltip's keys are drawn from data attributes, so a
    control's name starts with the words it shows (WCAG 2.5.3).
  - Icons are inline SVG drawn with `currentColor` (`icons.ts`). An icon button
    is named by its tooltip (`tooltip.ts`, the APG tooltip pattern): it shows on
    hover and on keyboard focus, stays while the pointer is over it, hides with
    Escape without moving the focus, and is placed beside its control, never over
    it. A control that cannot be used stays in the tab order with
    `aria-disabled`, and its tooltip says why.
  - A table keeps its headers and numbers whole, with tabular figures, and
    scrolls sideways in a named region the keyboard reaches (`tableScroller`).
    Tab lists scroll sideways instead of wrapping.
  - They import only one another, so the server sends them as it sends the web
    client, with their types removed.
  - None writes a `style` attribute, which the pages' policies refuse; a computed
    size is set through the style object.
  - `keepFocus` and keyed redraws keep the focus on the same item when a view is
    drawn again.
- **The agent's prose** is Markdown read by a pure renderer
  (`ui-web/src/pure/markdown.ts`) into a tree of paragraphs, headings, lists,
  code, emphasis and links; `src/dom/markdown.ts` draws it with `createElement`
  and text nodes, never `innerHTML`. Markup and entities in the text stay the
  characters they are. A link is kept only for an http or https address, opens
  with `rel="noopener noreferrer"`, and shows its address in its title; any
  other keeps its words and loses its address. Numbers are written by
  `src/pure/format.ts` (thousands separated, sizes in KB and MB, metric units in
  words), with no locale, so every host shows the same text.
- **Storybook** (`@storybook/html-vite`, pinned, a development dependency only)
  has one story per component, with a toolbar that chooses light, dark or the
  system's theme. `pnpm run storybook:build` writes the static build to
  `build/storybook` for the site (32.4) to publish.
- **The web client is one workbench** (D59), as code editors arrange tool
  windows around the editor: a 40 pixel top bar, the activity strip, the
  Agents or Files side bar, the centre, the Review side bar and a 26 pixel
  status bar, as islands on a chrome ground. The centre has tabs: the chat,
  pinned, then a diff, a file, the graph, logs, traces or metrics. The bottom
  panel opens under the centre only. `#app`'s data attributes (`data-left`,
  `data-right`, `data-panel`, `data-surface`, `data-density`) drive the grid
  in `packages/ui/ui-web/static/style.css`. Labels are one to three words;
  help is in tooltips.

### 32.2 Accessibility

WCAG 2.2 AA and WAI-ARIA 1.2: landmarks, headings, labels, live regions for streamed
output, the tree pattern for file and agent trees, the grid or tree pattern for
graphs, visible focus, no keyboard traps, targets of at least 24 by 24 pixels, and
reduced motion honoured. Tests run axe-core on every view in both themes and
keyboard paths through each pattern, in Chromium.

As built:

- **Patterns.** Tabs follow the APG tabs pattern with automatic activation. The
  file tree follows the tree pattern: one item in the tab order, arrows, Home,
  End, type-ahead, `aria-expanded` on branches and `aria-selected` on the file
  shown. The graph is a group of buttons moved through with the arrows, Home and
  End. Each box is named by the text it shows, and the rest is read as its
  description. The links are also listed as buttons under the drawing, since a
  line cannot be reached by the keyboard. The dialog is the native `<dialog>`:
  Escape closes it and the focus returns to what opened it.
- **Landmarks.** The top bar is the banner, the strip a `nav` "Views", each side
  bar an `aside` named for its view, the centre `main`, the bottom panel a
  region "Terminal", and the status bar the content info. F6 and Shift+F6 move
  between them.
- **Focus.** Background work never takes the focus: a new run raises a badge.
  Ctrl+` puts the focus in a shell's prompt, and from there closes the panel and
  gives it back; Ctrl+Shift+` adds a shell. The arrow on a tool line focuses its
  run's tab, and Go to call focuses the line. A redraw gives the focus back to
  the item that had it; a view hidden while it has the focus gives it to the
  centre's tab. Rows in a scrolled list draw their focus ring inside.
- **Live regions.** "Message sent", "Working" and how a turn ended are said
  politely once the conversation has caught up, and failures assertively. The
  agent's replies are not read out as they come. A lost connection is said once.
  Runs and shells are logs with `aria-live="off"`; a shell's command is said as
  "sh 1: <command>, exit 0", without its output.
- **Reflow and forced colours.** Below 72rem the side bars narrow and Review
  starts closed. Below 40rem, or at 200% zoom, one surface shows at a time (Chat,
  Changes, Terminal, Files or a view), chosen in a bottom bar; the agent tree and
  More are modal sheets. In forced colours the state dots keep their colour and
  the current item is marked with `Highlight`.
- **Tests.** `pnpm run test:a11y` runs axe-core (pinned) against WCAG 2.0 to 2.2
  A and AA. It checks every story, and every view of the web client (the gate,
  the chat, each centre tab, the bottom panel with a run and a shell, the
  usage popover, the hover card, and the phone's surfaces), in the light and
  the dark scheme. Keyboard tests cover:
  - the tab order through each page and back, with no trap and the focus shown
    at every stop;
  - the skip link and F6;
  - the arrow keys in the tabs, the trees, the graph and the panel's two tab
    groups, and F2 to rename a shell;
  - Escape in the dialog and the popover, with the focus returned;
  - Ctrl+` and the panel's buttons;
  - the theme button, the tooltip and the phone's bottom bar.

  The web client is also checked at 1280 and 320 pixels with a tooltip shown
  and each surface open. Scripted checks
  (`design/test-a11y/support/checks.ts`) cover target sizes, the focus ring's
  contrast of 3:1, focusable elements hidden from assistive technology, text
  spacing (WCAG 1.4.12) and text at 200%.

  axe is put into the page through the debugging protocol, so each page is
  checked under its own content security policy. A test checks that the checker
  finds known faults. The CI job `a11y` builds Storybook and runs these tests.

### 32.3 Agents, workflows and navigation

UI4 to UI7, as built:

- **Computed in the pure core.** `packages/ui/ui-web/src/pure` computes each view;
  the DOM only draws it.
  - `agents.ts`: the agent tree and the path to the root.
  - `workflow-dag.ts`: a workflow's graph from its spec and its events. Each node
    has a state, attempts, its agents and a column and row. Each edge carries its
    payload, or waits.
  - `route.ts`: the address.
  - `jump.ts`: what the jump-to box can open, and the matching.
  - `unified.ts`: a unified diff read into files and lines.
  - `signals-view.ts`: log rows filtered by level, component and correlation id;
    span trees with their timing; metric totals.
  - `view.ts`: the conversation fold adds judgments, reports, merges, the last reply
    and how the agent stopped. It also covers the file operations Move, Snapshot,
    Rewind, DiffChild and MergeChild.
- **Layout.** A node's column is the length of the longest path to it, found by
  relaxation over the edges. Its row is its place among the nodes of that column,
  in the spec's order. There is no layout library, and the same events always give
  the same picture.
- **Agents (UI4).** The Agents side bar is a tree of every agent (tree
  pattern), each under the one that started it, a workflow's nodes under it. The
  session's own log is not an agent: a "Session log" button under the tree opens
  it (and Jump to's Views, and More on a phone). A row has a state dot with the
  state in words, the name and the role; the one open is `aria-selected`. Hover or
  focus shows a hover card: role, model, task, tokens and cost (a workflow's status). A running row
  has a stop, confirmed in a dialog. A child's chat has its own composer, which
  sends with `SendTo`. The usage popover in the status bar has each agent's tokens
  and cost, a total, and meters against the limits. Review's Changes list the open
  agent's layer against its base. Nothing on the page can change a sandbox, a
  grant or a policy.
- **Workflows (UI5).** The Graph tab of a workflow draws its nodes in layers with
  the design system's graph, each state in words as well as colour; choosing a
  node opens its agent. A table lists each node's state, attempts and agent, and
  each edge is listed with its payload.
- **Turns, diff and rewind.** Review's Turns list main's turns, the newest first,
  through the session's `turns`, `turnDiff` and `rewind`, which `fwa turns` and
  `fwa rewind` also use. A turn's divider and its row have Diff, which opens a
  diff tab, and Rewind, confirmed in a dialog ("Rewind to turn 1?") that returns
  the focus.
- **Navigation (UI6).**
  - Each agent and centre tab has an address, `#agent/<id>`, then `/graph`,
    `/logs`, `/traces`, `/metrics`, `/diff/<path>` or `/file/<path>`. Back and
    Forward show it again. An older address, `#c=<id>&v=<view>`, still opens:
    Graph, Logs, Traces and Metrics as tabs, the rest as the chat.
  - The top bar's APG breadcrumb runs from the root to the open agent, each crumb
    with the hover card. Alt+Up goes to the parent.
  - Jump to (Ctrl+K) is a dialog with the APG combobox pattern. It lists agents,
    files, views and actions with their keys.
  - Links run from parent to child, from child to parent and from node to agent.
- **Centre tabs.** The chat is pinned. A diff, a file, the graph, Logs, Traces
  and Metrics open as tabs that close with their button, Delete or Alt+W; "+"
  opens a view. They reset when another agent is opened.
- **Observability (UI7).** The Logs, Traces and Metrics views read the session's
  signals through the server's routes. The server reads them with the same reader
  as `fwa logs|traces|metrics`, across rotated files.
  - Logs are filtered by level, component and correlation id.
  - Traces are a span tree per trace: indentation for depth, start and duration as
    text, and a bar hidden from screen readers.
  - Metrics are a table whose bars show only numbers the table has.
  - A correlation id that names an agent opens it; the others filter the logs.
  - Where the host keeps its signals in memory only (`SignalSource` `Memory`, the
    browser host), the view says so and gives the reason.
- **Loading.** The Logs, Traces and Metrics views are loaded the first time they
  are shown, by a dynamic `import()`. The servers serve them as modules of their
  own. The browser host's bundle holds them, but their module is evaluated only on
  first use.
- **Components.** For these views the design system has a breadcrumb, a combobox, a
  span waterfall, a metric table and a usage meter. Each is its own module, with a
  story in both themes, and each honours reduced motion and forced colours. A
  tree's branch may be `aria-selected`, as an agent with children is. While the
  focus is outside a tree, its tab stop follows the selection, so Tab comes back to
  the item that is shown.
- **Tests.** `test:a11y` runs axe on these views with the rest of the client
  (32.2), in light and dark, at 1280 and 320 pixels. Keyboard tests cover the
  agent tree, the breadcrumb, Back and Forward and a reload of an address, the
  palette opening an agent, a workflow and a file, the workflow graph, and the
  rewind dialog's return of the focus.

### 32.4 The site

The project's site on GitHub Pages holds a presentation page, the documentation at
`/docs` and Storybook at `/storybook`. It is built and deployed on every push to
`main`, with actions pinned by commit.

As built, in `packages/ui/site` (`@fwa/site`):

- **Build.** `pnpm run site:build`, after `pnpm run storybook:build`, writes
  `build/site`: `index.html` from `content/home.html`; each document of `DOCUMENTS`
  (`src/pure/documents.ts`: the README, USAGE, HARNESS, ARCHITECTURE, INTEROP,
  CONTRIBUTING, this design, STATUS, CONTAINMENT and the security review) rendered
  under `docs/`; Storybook under `storybook/`; and under `assets/` the design
  system's `tokens.css` and
  `components.css`, the site's styles and script, and the diagrams' renderer. It
  refuses to replace a directory it did not write.
- **Rendering.** `marked` (pinned) with a renderer that gives headings the anchors
  GitHub gives them, rewrites a link to another document into a relative link to
  its page and a link to any other file of the repository into a link to it on
  GitHub, and shows raw HTML as text. Every path is relative, so the site works
  under the `/<repository>/` path Pages serves it at.
- **Diagrams** are Mermaid blocks in the documents, each with `accTitle` and
  `accDescr`. Mermaid (pinned) is served from the site, never a CDN, and loaded only
  by pages that have a diagram. The page's script draws each one with the tokens'
  colours, and again when the theme changes; the SVG's title and description are the
  diagram's `accTitle` and `accDescr`, and its source stays beside it as text. A
  drawing wider than the column scrolls and is in the tab order.
- **Pages.** Each has the theme's boot script, the design system's skip link and
  three-way theme toggle, and a policy that allows scripts only from the site and
  the boot script by its hash. Styles may be inline, since Mermaid writes style
  attributes into its SVG; nothing else on the site does.
- **Checks.** `test/site.test.ts` builds the site and checks every link and anchor
  between its pages, that nothing is loaded from elsewhere, and every relative link
  and anchor in the repository's Markdown. `test-a11y/site.test.ts` runs axe on the
  presentation page and on HARNESS, with its diagrams, in both themes, wide and at 320
  pixels, with no sideways scrolling; crosses both with the keyboard; and checks
  that each diagram is drawn with its title and description and drawn again when
  the reader picks a theme.
- **Deployment.** `.github/workflows/pages.yml` builds on every push to `main` and on
  request, uploads `build/site` with `actions/upload-pages-artifact` and deploys it
  with `actions/deploy-pages`, with only `contents: read`, `pages: write` and
  `id-token: write`, one deployment at a time. The `a11y` job of `ci.yml` builds the
  site on every push and pull request without deploying it.

### 32.5 Terminals (D58)

The bottom panel (D59) opens under the centre, so the chat stays in view above it. Its
bar has two tab groups, each an APG tablist. **Runs** are the agent's commands of 21.4,
read-only: a tab per command line, its runs stacked, newest tab first, each run with Go
to call back to its tool line; a shell tool line's arrow opens its run, marked.
**Shells** are the user's terminals, named "sh 1", "sh 2", renamed with F2 or a double
click and closed with their ×. Ctrl+` opens the panel on a shell with the focus in its
prompt, or a new one when there is none, and from inside it closes the panel and gives
the focus back; Ctrl+Shift+` adds a shell. New runs raise a badge on the strip's
Terminal button and never open the panel. The panel can be maximised over the centre.
On a phone it is the Terminal surface.

- **The shell.** A terminal runs the session's sandbox shell (7.4): the same command
  language and WASI tools as the agent's `shell` tool, in the realm, never on the
  host. It is line-oriented, not a PTY: a prompt, the command, then its output when it
  ends. Up and Down step through the terminal's history, and Ctrl+C stops the running
  command. A program that needs a real terminal (an editor, a pager, a prompt that
  reads the keyboard) is not supported: standard input is empty. A line typed while a
  command runs is shown as "queued: <line>" and runs when that command ends.
- **Who the user is to the sandbox.** A user's command is a program of the session,
  like the agent's, with the root role's program access and no tools: every tool call
  from it is refused, so it has no network and egress never sees it. It runs under
  the program limits (`processLimits`: time, memory, output), as the agent's runs do.
- **Which files.** The main agent's working tree: the layer the main agent works in
  now (in a named sandbox, the session's tree, 28), starting in `workingDirectory`.
  The user sees the agent's files, and the agent sees the user's changes. They are in
  the layer like the agent's own: in the turn's diff, in `fwa diff`, and undone by a
  rewind past them.
- **Protected paths.** The user's shell has the root role's program access, which the
  realm enforces: the read-only mounts (`/self`, `/tools`), the roles' protected zones
  and the project's read-only paths (30.1) are read-only to it, as to the agent. The
  token holder is a client of the server, not necessarily the owner, and an exported
  patch must not carry protected edits; the owner changes those files outside the
  sandbox.
- **Each shell's state.** A shell keeps its directory and its variables. They are set
  before each command and read back after it, behind a marker the server makes afresh
  for each run; `exit`, a limit or a stop keeps what the shell had before. `HOME` stays
  the directory the shell started in.
- **Stopping.** Ctrl+C asks the realm to kill the run. One that waits its turn ends
  before it starts. The shell runs synchronously and cannot hear a kill (nor, off
  Node, can Python or the indexers; 7.1), so one that runs and has not ended after
  `processKillGraceMs` is ended by ending the realm, as the hard limit does. Other
  programs waiting in the realm fail then, as at a hard limit; in a named sandbox,
  those of the other sessions too. The agent's kills
  (a call given up, a turn stopped) keep 7.1: such a program runs on to its hard
  limit, so a program the agent asks for next is not failed by them.
- **Alongside the agent.** The realm runs one program at a time, so a user's command
  and the agent's runs take turns. Whoever writes a file last wins in the layer. The
  agent's read-before-write check (PJ5) refuses an agent's write to a file the user
  changed after the agent read it, with `ChangedSinceRead`, so the agent reads it
  again; the user's shell has no such check. A command asked for while the agent's
  layer is sealed or moved (a snapshot, a rewind, an import) may fail with the error
  of a sealed layer; the user runs it again.
- **The record.** Every terminal and run is in a log of its own, `terminals`, in the
  session's store, which belongs to no agent. It holds each terminal opened, renamed
  and closed, each command before it runs and each end with its output, directory and
  variables, all marked as the user's. A reload folds this log, so each terminal's
  history comes back. On restart, a run with no end is ended as lost.
- **What the agent sees: nothing of it.** The runs are not in any model's context (a
  decision, D58): the agent's input stays what the user sends it, and running a
  command is not a message. The log is no conversation, so no `self` tool reads it
  (21.5), and no signal carries a command or its output, since an agent reads the
  signals through `self_traces` and `self_metrics`. The agent sees only the files the
  commands change. Sending a run to the agent is not built.
- **Containment.** Nothing the agent can do starts, types into or reads a terminal:
  the calls need the client token, which never reaches the sandbox or a model, and no
  tool or program reaches them. The other way round, D15 holds: a command can run what
  the agent wrote, and that runs in the realm, contained, as the agent's own runs do.
- **Setting.** `userShell`, `on` or `off`, is required and has no default. When it is
  off, or the host cannot run programs, the session answers with the reason, and the
  panel says it when a shell is asked for.
- **Protocol.** One call, `Terminal`, carries a `TerminalRequest`: `Log` (the shell's
  availability and a page of the log), `Open`, `Rename`, `Close`, `Run` (answered once
  the command is recorded), `Wait` (answered when that run ends) and `Stop`. Over HTTP
  it is `POST /v3/terminal`, with the same token as every call. The client folds the
  log in `ui-web/src/pure/terminals.ts`.

### 32.6 Sessions and workspaces (D60)

`fwa serve --sessions` serves every session of a directory of sessions, the one
`--session <name>` and `fwa sessions list` work on (30.6), rather than one session.
With `--sandboxes <directory>` it also offers that directory's named sandboxes (28) as
**workspaces**: a workspace is one working tree that its sessions share. Node only: the
Deno launcher grants one session directory.

- **Places.** Each session is served at `/sessions/<name>/`: its page there, its
  protocol under `/sessions/<name>/v3/` and its WebSocket at
  `/sessions/<name>/v3/channel`, each the same as a server of one session serves at
  `/`. A session is opened the first time a page or a call asks for it, and stays open
  until the server stops. At `/` the server serves the **home**: the list of its
  sessions. The page it sends is marked `data-home`, so the page knows which it is
  without asking.
- **The home's protocol.** `GET /v3/home` gives the sessions and workspaces;
  `POST /v3/home` asks for a new session (in a workspace or with a sandbox of its own),
  a new workspace, or a pin, and answers with the home after it, or `Refused` with the
  reason. Both need the token, as every call does (`client/home.ts`).
- **The token comes first.** A session's WebSocket reads the token before the session
  is opened, and a call is checked before it is, so a page without the token opens
  nothing, and asking for a session that is not there makes none.
- **What is listed.** Each session's name, the start of its first message, when its
  main agent was last at work, whether it ended at rest or mid-turn (as
  `fwa sessions list` says it), whether it is open here, in another process or
  nowhere, and its workspace. Only the ends of the main agent's log are read, read
  only, so a long session lists as fast as a short one. Each workspace says whether it
  is running.
- **Workspaces.** A new workspace is made with the realm settings of the server's
  configuration and started, as `fwa sandbox create` does. A session made in one is
  opened at once, so that it is recorded as one of the workspace's members before
  anything else opens it. A stopped workspace is started when one of its sessions is
  opened. A session made in a workspace opens only in it; on a server without
  `--sandboxes` it is refused with that reason.
- **Pins.** Sessions and workspaces are pinned and unpinned by the user, never by the
  agent. Pins are kept with the sessions, in `pins.json` in their directory, written
  whole and then moved into place, so every page of the same directory shows the same
  ones. A file that does not parse is reported and not believed, and the next pin
  writes it again. A pin can be taken off what is gone, but not put on what is not
  there.
- **The page.** The home page lists Pinned (workspaces with their sessions, then
  sessions), the other workspaces with their sessions, then the sessions with a sandbox
  of their own, most recent first. A session's page has the same list as the
  **Sessions** side bar (Alt+3, and Sessions in Jump to), with its own session marked
  as the current page. **New session** asks nothing: the session is named `chat-<n>`,
  one more than the highest such number, and opened; its first message titles it in
  the list. A workspace's own button makes one in that workspace. A name another page
  took meanwhile is passed over once, with the list read afresh. A new workspace is
  named in a dialog; Enter in the name does what Create does. On a phone, Sessions in
  Jump to goes to the home page.
  Each pin is a toggle button with `aria-pressed`, and what it did is said politely.
- **The demo.** The demo keeps many sessions in the browser, each with its own log
  directory in the origin private file system (`fwa-agent` for the first, called
  `main`, and `fwa-agent-<name>` for each other) and its own record of the stored
  workspace. It has no workspaces: a sandbox that sessions share is not built in the
  browser (28.9), so the list says so and a pin can only be put on a session. The page
  answers the same home protocol itself, from a list kept in `localStorage`, and the
  Sessions side bar is the same. `?session=<name>` opens a session, a visit without
  it opens the one opened last, and `?sessions` shows the list alone, as on a phone.
  Another session is shown in the same document, with no reload: the session shown is
  closed and its views removed (the web client's page puts `#app` back as the document
  had it and answers nothing more), and the address changes as a link would change it,
  so Back and Forward move between sessions. A started session's address names it. A
  new session is started as the one before it when nothing need be asked (the scripted
  demo, or a remembered key); otherwise the chooser starts it. The session's top bar
  offers the other way to get a model, in a new session, since a session keeps the way
  it was started. A session that cannot be resumed is removed whole and taken off the
  list. "Clear data" removes every session.
- **Not built.** Renaming, deleting or forking a session from the page
  (`fwa sessions fork` does the last), and a session's own title.

