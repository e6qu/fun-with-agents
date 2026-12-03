# fun-with-agents: requirements and design

Repository: `github.com/e6qu/fun-with-agents`. Licence: MIT, copyright Adrian Mârza.

This document is the source of truth for what the agent is and how it is built.

The design rests on thirteen untested assumptions, listed in section 15. They are the
exit criteria of milestone M0. If one is false, work stops and the design is revised
with the owner. No alternative is planned in advance.

## 1. Purpose

A general-purpose agent, strongest at coding, that ships with its own WebAssembly
sandbox running JavaScript and Python. One TypeScript codebase runs in the browser, on
Node and Deno, and on Cloudflare Workers. A pure wasm runtime (wasmtime) is a stretch
target.

### Non-goals

- Emulating Linux. No native binaries, no `npm install` of native addons, no Docker.
- A container tier.
- A UI framework. The web UI is one client of the event protocol, not part of the core.
- A model gateway. Two vendors are supported through their own SDKs.
- Bun in v1. A host qualifies only by passing the containment tests of section 11,
  and Bun is not among the hosts those tests cover.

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
8. **Crash-only.** Stopping is crashing and starting is recovering. There is no
   shutdown code and no separate startup path: the recovery path is the only way in,
   so it runs constantly. All state that matters is in a durable store. An unexpected
   fault is handled by killing the smallest unit that contains it and recovering, not
   by repair code.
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
| A6 | Model access through a provider port, with first-party adapters for Claude and OpenAI. |
| A7 | No model gateway or aggregator libraries (LiteLLM and similar). Each adapter depends only on that vendor's official SDK. |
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
from the milestone that delivers the component it measures.

| Budget | Target |
|---|---|
| Core bundle, browser | 150 KB gzipped or less |
| Agent Worker script | 1 MB compressed or less |
| Workspace code on Cloudflare (shell, filesystem, QuickJS, Pyodide, declared packages) | 10 MB compressed or less |
| Agent Durable Object steady heap | 64 MB or less of the 128 MB isolate limit |
| Workspace isolate heap, including the running process | 112 MB or less |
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
| K1 | There is no shutdown code: no shutdown hooks, no flush on exit, no cleanup path. Stopping an agent records a `Stopped` state and kills it. |
| K2 | Startup and recovery are the same code path. |
| K3 | A message is committed to the recipient's mailbox before it is acknowledged to the sender. |
| K4 | Every effect carries a deadline. An effect not answered by its deadline produces a failure message. |
| K5 | Restart units are named: executor process, workspace realm, actor. Killing any of them loses no committed data. |
| K6 | A fault in the pure core is not retried. The session halts with an error and a bug record carrying the reproducing sequence. |
| K7 | If recovery fails at the same log position more than the configured number of times, the actor stops and reports. |
| K8 | Recovery meets a time budget. The core emits checkpoint events at a configured interval so folding starts from the latest one. |
| K9 | Nothing is held in memory across a wait. Long tool runs, timers and pending results are states in the log. |

### 3.13 Egress proxy

| ID | Requirement |
|---|---|
| E1 | The egress proxy is the only component that opens connections to the outside. The workspace realm has no network, and the agent's own code has no other client. In the browser's `relay` mode the proxy runs on the relay server, and the browser's single permitted connection is to it. |
| E2 | Default deny. A request is sent only if a rule allows its role, scheme, exact host, method and path prefix. HTTPS only. |
| E3 | Every redirect is checked against the rules as a new request. |
| E4 | Only the egress proxy's code reads secret values. The model, the core, the event log and the sandbox never hold one. Where the host allows, the store is also isolated from the rest of the agent (24.4). |
| E5 | A secret is bound in configuration to the hosts it may be sent to, how it is attached, and the roles that may use it. The proxy attaches it when a request matches; callers never name or see it. |
| E6 | A request to a host a secret is not bound to is refused if any secret value appears in its URL, headers or body. |
| E7 | Secret values found in a response are redacted before the response is returned. |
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
| R1 | Every agent runs inside hard bounds: model turns per user turn and per session, tool calls per turn, wall time, tokens, spend, spawn count and depth, and stopping-hook denials per user turn. Each is configured; none has a default. |
| R2 | Reaching a bound stops the agent with `Stopped(LimitReached)` naming the bound. Bounds are never extended automatically. |
| R3 | A delegated task's bounds come from its brief and can only be tighter than its parent's remaining bounds. |
| R4 | The core checks every turn for repetitive behaviour, as a pure function over the event log (section 26). |
| R5 | A detected loop is handled in two declared stages: at the first threshold the agent is told which pattern was found; at the second it stops with `Stopped(LoopDetected)` naming the pattern. Both are events. |
| R6 | Loop checks cover: identical calls with identical results, repeating cycles of calls, turns with no progress, the same failure repeated, edits that revert to earlier content, and repeated identical spawns. |
| H1 | Hooks are declared in the sandbox parameters by the deployer. The agent cannot add, change, disable or see the source of a hook. |
| H2 | A hook is a pure function from a typed hook event to a verdict: `Allow`, `Deny` with a reason, or `AddContext` with text. It cannot change results. Only a program hook before a tool call may change its arguments (D51, 26.4). |
| H3 | Program hooks run in QuickJS on the agent side with no capabilities and a deadline. Command hooks run in the sandbox's realm under the role's policy and limits, never on the host (D52). |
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
| DM1 | Whether there is a decision service, where it is, its model, price, retries, state limit and deadline, every decision point, its question, its thresholds and its mode are stated in configuration. None has a default. A decision point configured while `decisions` is `Off` is a configuration error. |
| DM2 | An answer is used only if it names the configured model, gives a probability from 0 to 1 for exactly the options asked, and nothing else. Any other answer is refused, recorded, and never read as an answer. |
| DM3 | The service is reached only through the egress proxy, as a role that holds no tools, allowed one method on one exact path at the service's host. Its key is bound to that role alone. No agent's role is allowed at that host. |
| DM4 | A decision can only deny an action before it happens, or add context after one. It never allows what policy denies, never changes arguments or results, and never chooses a model, a tool or an argument. |
| DM5 | What is decided is computed from the returned probabilities and the configured thresholds, never from a confidence the service reports. A decision is the agent's own machinery and is never shown to its model. |
| DM6 | The state is written by pure code from the event in question and the log, and from nothing else. It is sent whole or not at all: a state over the configured limit is not cut, nothing is sent, and the point is undecided. |
| DM7 | A model-judged acceptance check may be put to the decision model first. A decided answer settles the check and the judge model is not asked; otherwise the judge model decides as without a decision model. The result says which decided. MA13 is unchanged. |
| DM8 | Every decision point has a mode. `Shadow`: the question is asked and recorded, and the agent does exactly what it would have done without it. `Act`: the answer is followed. |
| DM9 | Every decision is an event holding the point, the probabilities, the outcome, the mode, the tokens, the cost and the time, enough to fit thresholds again from the log. Its tokens and cost count against the bounds of the agent it was asked for, and are also reported apart. |

### 3.17 Running without asking

| ID | Requirement |
|---|---|
| Y1 | The agent always runs without asking a person (owner, 2026-12-02: "yolo" mode). There are no permission prompts, no approval mode, no "auto" mode and no setting that adds one, on any host or entry point (D50). |
| Y2 | What replaces approval is stated where the user can read it: `fwa policy` prints the effective grants of every role from the configuration, and every denial names the rule or the missing grant that caused it. |
| Y3 | Every entry point (CLI, server, MCP server, ACP, RPC, the egress proxy on its own) keeps the containment boundary of section 11 and has a containment test. |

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
| OB6 | The pure core does not log: it emits events, and the shell turns them into signals. `fwa logs`, `fwa traces` and `fwa metrics` read and filter them, and the web UI shows them. |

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
| D4 | Every executor runs on the same thread as its workspace's SQLite handle. | File calls become plain synchronous queries. No SharedArrayBuffer, JSPI or Asyncify. |
| D5 | WASI tools target WASI 0.1. Pyodide is the one Emscripten binary. | Broadest support for tools; Pyodide is the only route to the scientific Python stack. |
| D6 | Agent state is an append-only event log; state is a fold over it. | Resume, fork, replay, UI sync and deterministic tests from one mechanism. |
| D7 | Each agent is an actor with a mailbox. The actor contract is defined by this project; each host has exactly one runtime for it (Durable Objects on Cloudflare, an in-process scheduler elsewhere). No third-party actor framework. | Subagents, messaging and user steering share one model. No existing framework spans browser, Node and Workers with durable state. |
| D8 | The project's sandbox is the only executor on every host. | One path; identical behaviour everywhere. |
| D9 | Python is Pyodide, in v1, on every host. | Gives the scientific stack (numpy, pandas). |
| D10 | The containment boundary is the workspace realm, not the interpreter. | Python in Pyodide can reach the JavaScript environment that hosts it, so the interpreter cannot be the boundary. |
| D11 | Every Python run starts a fresh interpreter. State persists only through files. | No hidden state between runs. |
| D12 | Code mode is JavaScript in QuickJS. Core file tools are direct calls. | QuickJS is a true wasm boundary and is on every host. |
| D13 | Providers are Claude and OpenAI through their official SDKs, behind a thin normalisation layer in this codebase. | First-party code only between the agent and the vendor. |
| D14 | One workspace thread per workspace, shared by all its layers. | Follows from D3 and D4. |
| D15 | Agents that share a workspace share one trust domain, their tool grants included: whether agents share a sandbox is the user's choice. Layers and per-role grants protect against accidents, not against hostile code in the same sandbox. | All layers live in one database in one realm, and a program in the realm can affect later programs there (owner's decision, 2026-12-01). |
| D16 | Functional core, imperative shell. The core is `step(state, message) -> {events, effects}` and `apply(state, event) -> state`. The imperative shell is the host packages. | Decisions are testable without a host or mocks, replay is exact, and the same core serves every host. |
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
| D47 | Hooks are pure functions run in QuickJS with no capabilities, and a failing hook denies. | A hook that could perform effects would be a second, unlogged agent; a hook that failed open would be no protection. Command hooks (D52) are effects in the realm, not program hooks, and are recorded like any program run. |
| D48 | A decision model is not a model provider, and is reached with one plain HTTPS request through the egress proxy, with no vendor library (section 27). | It writes no text and chooses no model, so the rule that only Claude and OpenAI provide models through their official SDKs is not touched. Its format is one request that open servers also speak, and a library would open its own connection where the proxy must be the only way out. |
| D49 | On Node and Deno a session can be allocated to a named sandbox: a long-lived process that owns one realm and one database, reached over a Unix-domain socket in a directory only its user can enter. The sessions in it share one working tree, like terminals on one machine. Without one, a session has a sandbox of its own, made and ended with it. | The owner's decision (2026-12-01): by default a session uses its own sandbox, and the user can allocate sessions to sandboxes as they wish. A coding environment must be usable: several sessions working on one project need to see each other's files at once. |
| D50 | No permission, approval or "auto" mode, in any host or entry point. The agent always runs without asking (Y1). | The owner's decision (2026-12-02): the agent runs in the sandbox, so containment, the egress proxy, sandbox parameters it cannot change, policy, budgets and hooks replace approval (D40, 25.1). An ACP client is never sent a permission request. |
| D51 | A program hook before a tool call may rewrite the call's arguments. The rewrite is checked again against the tool's schema, the policy and the hooks after it, and both versions are recorded. Decision hooks still cannot change arguments (DM4). | The owner's decision (2026-12-02), for parity with other harnesses, which let a hook normalise or narrow a call. The hook stays a pure function the deployer wrote and the agent cannot see, so the call is as reproducible as before. This replaces the last sentence of H2 for program hooks. |
| D52 | A command hook runs a command in the sandbox's realm, never on the host, under the role's policy and the realm's limits, and is recorded like any program run. Program hooks keep no capabilities. | The owner's decision (2026-12-02): a formatter after an edit or the tests before stopping are the common uses of hooks elsewhere. Their side effects stay in a workspace layer, which is already contained, recorded and reversible. This narrows D47 to program hooks. Hooks on the host were refused, because they would run outside containment. |
| D53 | Packages are grouped by component under `packages/`: `agent`, `sandbox`, `egress`, `providers`, `hosts`, `ui`, `evals`. Package names do not change. | The owner's request (2026-12-02): one flat directory gave no idea which component a package belongs to. |
| D54 | Interoperability is through standard protocols at the edges (MCP, ACP, pi's RPC, HTTP reverse proxy, the client protocol over stdio) and the core's own API, never by giving up a boundary. | Modularity is a headline aim (owner, 2026-12-02). Each entry point is a seam another harness can use, and each keeps the containment boundary (Y3). |
| D55 | One observability design for logs, metrics and traces in the OpenTelemetry data model, written locally as OTLP JSON lines by a small encoder of our own. Telemetry sends nothing over the network. | A signal sent over the network would be a second way out next to the egress proxy (D42). The OpenTelemetry SDK is large and opens its own connections; files can be shipped on by a collector. |
| D56 | A project on the user's machine reaches the sandbox only by copying, on the user's command, and changes come back as a patch or are applied by the CLI. | The agent never touches the host (D2, section 11). The copy and the patch are where the user decides what goes in and what comes out. |
| D57 | The web UI has its own small design system: tokens and components in plain TypeScript and DOM, no UI framework, shown in Storybook's HTML renderer. | A UI framework is a non-goal (section 1); tokens give both themes and contrast from one place, and Storybook documents the components without becoming a dependency of the UI. |

## 5. Architecture

```mermaid
flowchart TB
  accTitle: The agent, its clients and its workspace realm
  accDescr {
    Clients (the web UI, the CLI, an SDK) reach the agent over the event protocol: SSE, WebSocket or in-process. The agent also talks to other agents.
    The agent (the brain) is a pure core (step, fold, context, policy) and an imperative shell that performs effects through the ports: ModelProvider, Store, Transport, Timers, Workspace, Egress and Telemetry.
    The shell reaches the workspace realm (the hands) over one message channel, and everything on that channel is untrusted.
    The realm is the session's own or a named sandbox's, shared (section 28). It has no network, no secrets and only its own database. It holds typed file operations, the shell, the process runner and layers; the executors QuickJS, Pyodide and WASI tools; and the BlockStore, synchronous SQLite.
  }
  clients["Clients: web UI, CLI, SDK"] -- "event protocol: SSE, WebSocket, in-process" --> agent
  agent --> others["Other agents"]
  subgraph agent["Agent (brain)"]
    core["Core (pure): step, fold, context, policy"]
    shell["Imperative shell: performs effects through the ports ModelProvider, Store, Transport, Timers, Workspace, Egress, Telemetry"]
  end
  subgraph realm["Workspace realm (hands): its own, or a named sandbox's (28). No network, no secrets, own database only"]
    ops["Typed file ops, shell, process runner, layers"]
    executors["Executors: QuickJS, Pyodide, WASI tools"]
    store["BlockStore: synchronous SQLite"]
  end
  shell -- "one message channel, all of it untrusted" --> realm
```

### 5.1 Packages

| Package | Contents |
|---|---|
| `core` | Pure: domain types, messages, events, effects, `step` and `apply`, the actor contract, the session directory and workflow actors, context assembly, compaction decisions, policy evaluation, run bounds, loop checks, code-mode replay matching |
| `codec` | Pure: combinators that build a parser, an encoder and a schema description together; the codecs for configuration, the event log (including version upgrades), the client protocol and the workspace channel |
| `provider-anthropic` | Imperative shell: performs model-call effects with the official Claude SDK. Its codec maps between domain messages and the vendor's wire format |
| `provider-openai` | Imperative shell: performs model-call effects with the official OpenAI SDK. Its codec maps between domain messages and the vendor's wire format |
| `workspace-core` | Pure: path and layer resolution, chunk planning, diff, merge, search matching, command-language parsing |
| `workspace-host` | Imperative shell: SQL execution, executor loading, process runner |
| `codemode` | Pure: stub generation, discovery index |
| `self` | Pure: self-manifest, bug records, redaction rules, claims audit, review findings |
| `egress` | Pure: rule matching, redaction, secret scanning. Its network client and secret access are imperative shell |
| `facts` | Pure: node kinds, triples, vocabulary, pattern matching, path search, map view. Its storage and the indexers are imperative shell |
| `python` | Pyodide loader, filesystem backend, package installer |
| `wasm-tools` | Build recipes and pinned sources for QuickJS and WASI binaries; Pyodide pin |
| `host-browser` | Sandbox-origin frame and Worker, SQLite on OPFS, message transport |
| `host-node` | Node and Deno: confined child process, built-in SQLite, CLI, HTTP/WebSocket server, the relay for browser deployments, the process of a named sandbox (section 28) |
| `host-cloudflare` | Agent Durable Object, workspace facet, egress Worker, the relay for browser deployments, hibernating WebSockets, alarms |
| `host-wasmtime` | Stretch: the agent and its realm as a component under wasmtime, with a Python host for SQLite |
| `runtime` | Imperative shell shared by every host: the ports, the actor runner (durable mailbox, transactional outbox, deadlines, recovery), the session that performs effects, the configuration parser, and the protocol of the workspace channel |
| `tools` | Built-in tools: file ops, shell, `run_code`, todo, memory, `recall`, `self`, `facts`, `install`, git over HTTPS, web fetch, and the agent tools `spawn`, `spawn_workflow`, `send`, `wait`, `cancel`, `list` |
| `ext` | MCP client, skills loader, hook runner, wasm tool plugins |
| `ui-web` | Chat, tool cards, diff view, file tree, terminal, agent tree |
| `evals` | Scripted-model fixtures, task suite, resumption, containment and budget tests |

The packages are grouped by component (D53):

| Directory | Packages |
|---|---|
| `packages/agent/` | `core`, `codec`, `codemode`, `runtime`, `tools`, `ext`, `self`, `facts` |
| `packages/sandbox/` | `workspace-core`, `workspace-host`, `python`, `wasm-tools` |
| `packages/egress/` | `egress` |
| `packages/providers/` | `provider-anthropic`, `provider-openai` |
| `packages/hosts/` | `host-node`, `host-browser`, `host-cloudflare`, `host-wasmtime` |
| `packages/ui/` | `ui-web` and the design system |
| `packages/evals/` | `evals` |

The `host-*`, `provider-*`, `runtime`, `python` and `workspace-host` packages are the
imperative shell. The core packages import nothing but each other; CI rejects any other import,
any `async` function, and any use of the clock, random numbers or globals in them.

### 5.2 Ports

Ports are the interfaces the imperative shell implements to perform effects. The core
never calls a port.

| Port | Responsibility |
|---|---|
| `ModelProvider` | Streamed completion with tools; reports usage; declares capabilities |
| `Store` | Append and range-read events; small key-value state; full-text search over history |
| `Workspace` | File ops, exec, snapshot, fork, merge, diff, package install. Over a channel to the session's own realm, or to a named sandbox's through its socket (section 28); the session cannot tell the two apart |
| `Transport` | Deliver mail between agents and events to clients |
| `Timers` | Durable wakeups |
| `Egress` | The egress proxy: the only outbound network path (section 24) |
| `Secrets` | Read access to secret values, available to the egress proxy alone |
| `Hooks` | Runs a hook function in a capability-free QuickJS instance |
| `Telemetry` | Logs, spans and metrics in the OpenTelemetry data model (section 31) |

## 6. Filesystem

Storage is SQLite everywhere, reached through a synchronous `BlockStore`:

| Host | Backing store |
|---|---|
| Cloudflare | The workspace Durable Object's SQLite storage |
| Browser | SQLite compiled to wasm on OPFS, inside the workspace Worker on the sandbox origin |
| Node, Deno | Built-in SQLite on a file, inside the confined workspace process |
| wasmtime | Provided by the host through a WIT import |

Inside the workspace the same split holds: the imperative shell runs the queries and
passes rows to pure functions, which resolve paths, plan chunk writes, compute diffs
and merges, match searches, and return the operations for the shell to execute.

### 6.1 Schema

- `layers(id, parent_id, sealed, label, created_at)`: a chain of copy-on-write layers.
- `entries(layer_id, path, kind, mode, size, mtime, deleted)`: one row per path per layer;
  `deleted` marks a tombstone.
- `file_chunks(layer_id, path, start, length, hash)`: a file's chunks, by the byte
  each starts at.
- `chunks(hash, data, refcount)`: content-addressed blocks, deduplicated; `refcount`
  is how many `file_chunks` rows refer to the block.
- `merged_layers(public_id, cause)`: the ids of snapshots merged away, and why
  (`Retention` or `Depth`); `compactions(key, merged)`: each compaction done, under
  its key (6.3).

### 6.2 Behaviour

- **Lookup** walks the layer chain from the top. A chain longer than the configured
  depth is squashed.
- **Snapshot** seals the top layer and opens a new one. **Rewind** drops layers.
  Snapshot, rewind and fork each carry the key of the effect that asked for them, and
  the store records its answer under that key in the same transaction as the change:
  a request repeated after a crash gets the same answer and is done once.
- **Fork** for a subagent opens a new layer on the parent's sealed layer. **Merge**
  applies the child's diff. A conflict with the parent's changes fails the merge and is
  reported; nothing is merged partially.
- **Chunks are cut by content** (layout version 4).
  - A gear hash rolls over a file's bytes, as FastCDC's does, and a chunk ends where
    its high bits match a mask. No cut in the first `filesystem.chunking.minBytes`; a
    stricter mask up to `averageBytes` and a looser one after; a forced cut at
    `maxBytes`.
  - The three are required settings, powers of two with min < average < max, checked
    when the workspace is opened.
  - The gear table is fixed in the code, so the same bytes are cut the same way in
    every build and on every host. A cut depends only on the bytes before it, so an
    edit, even one that changes a file's length, changes only the chunks around it.
  - A file's content hash is SHA-256 over its chunk digests in order.
  - Measured: a 1 MiB text file with one line in the middle made longer gives a
    second snapshot 58,993 bytes of new chunks, where the fixed 256 KiB chunks of
    layout 3 gave 524,272; for a 4 MiB file, 198,974 against 2,097,134 (the test
    `6.2: a one-line edit ...` in `workspace-host/test/node.test.ts`).
- **Older stores are chunked again, not refused.** A store of layout 3 (fixed 256
  KiB chunks by number), or of layout 4 cut with other lengths than those configured,
  is upgraded as it is opened, in one transaction: every file is read, cut again, its
  content hash recomputed, and the old chunks released. A crash before the commit
  leaves the old store as it was, and the next open does it again.
- **Reads and writes are streamed** by chunk. Memory holds only an LRU page cache.
  Writes through the synchronous file interface stay in memory until a commit, then
  are cut into chunks around the bytes they touched; the page cache must be at least
  four times `chunking.maxBytes`.
- **Writes are transactional.** A commit happens at every tool return, at process exit,
  and before any host call leaves the sandbox.
- **Everything is in SQLite.** A file too large for the store's limits fails to write.
- **On Cloudflare the store keeps a journal** (owner's decision of 2026-12-01, V1). A
  Durable Object has no call that commits: its statements become durable whenever it
  waits, committed or not. So that S4 holds there:
  - triggers record every change to a workspace table, in the same statement, as how
    to undo it: an inserted row is deleted by its key, a deleted row is copied to a
    shadow table and back, an updated row has the changed columns set back, and a
    table the store made is dropped;
  - `commit` empties the journal in one statement;
  - opening the store undoes whatever the journal holds, newest first, before anything
    reads, so a kill loses nothing committed and keeps nothing that was not;
  - the agent hears of a commit only after the platform has made it durable, since a
    Durable Object's messages wait for its writes.

### 6.3 Retention and compaction

Snapshots are taken at every turn (30.4). `project.retention` bounds them; every
field is required:

- `keepRecent` (at least 1): the newest snapshots of a chain, kept as they are.
- `olderEveryMs`: the older snapshots are thinned to at most one in each stretch of
  this length, counted from the oldest kept.
- `maxBytes`: while the snapshots of the chain hold more than this in all, the
  oldest older one is merged.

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

- The snapshots of a chain are its sealed layers below the writable top; the base of
  the chain is not one.
- A snapshot is merged into the layer above it, which then shows what both held, so
  every later layer reads as before. The rows move down; chunks that only the merged
  layer referred to are released by refcount and freed.
- A snapshot that another layer forks from, or whose layer above is still writable, is
  never merged; the stretch starts again from it.
- A turn's snapshot is asked for as `SnapshotRetained`, which carries the retention
  settings. Once the snapshot is committed, the workspace compacts the chain in one
  transaction under the key `<snapshot key>:compact`: it merges, thinning first and
  then by size, until neither bound is exceeded, and records the key and the count
  merged in `compactions` in the same transaction.
- Asked again, after a crash or not, the snapshot is answered as before and the
  compaction is done only if its record is missing. Tests kill a process at each step
  (snapshot committed, part way through the merges, record written but not committed,
  committed) and check that asking again leaves the same snapshots, the same files and
  refcounts that agree.
- `filesystem.maxLayerDepth` stays the hard cap: a longer chain is squashed whatever
  retention keeps.
- Each merged snapshot's id is kept in `merged_layers` with its cause. A
  `DescribeSnapshots` request answers, for each layer asked about, `Held` with the
  bytes its chunks hold beyond its ancestors', `Compacted` (merged by retention),
  `Merged` (merged by the depth cap) or `Gone` (dropped by a rewind).

## 7. Executors

- One workspace thread owns the SQLite handle. Typed file tools, shell built-ins,
  QuickJS, Pyodide and WASI tools all use the same synchronous filesystem API on it.
- **Concurrency:** one process runs at a time per workspace, across all its layers.
  File operations on other layers interleave whenever the running process is waiting on
  a host call. Model calls run concurrently across agents regardless. Queued processes
  are scheduled fairly between agents. In a named sandbox, whose realm several
  sessions use, its process hands the realm one program at a time and takes the
  sessions in turn (28.5).
- **Network:** the workspace realm has none. Sandboxed code gets an asynchronous
  `fetch` host function that carries the request over the untrusted channel to the
  egress proxy (section 24). Blocking network calls in Python do not exist and fail.

### 7.1 Limits

Each limit has one mechanism. Hitting it ends the process and logs a typed error.

| Limit | QuickJS | Pyodide | WASI tools |
|---|---|---|---|
| Time, cooperative | Interrupt hook with a deadline | Deadline raised through the interpreter's interrupt check | Not available |
| Time, hard | Host kills the workspace realm | Host kills the workspace realm | Host kills the workspace realm |
| Memory | Engine heap limit | Ceiling on the interpreter's wasm memory | Ceiling on the module's wasm memory |
| Output | Capped by the runner | Capped by the runner | Capped by the runner |

"Host kills the workspace realm" means Worker termination in the browser, process
kill on Node and Deno, and the platform CPU limit on Cloudflare. A kill is reported as
`process_killed`; by S4 no file data is lost. WASI tools are not in the Cloudflare
manifest in v1, because there the hard limit would be the only stop.

- The realm runs one program at a time; a program asked for while another runs waits
  its turn.
- Both time limits count from when the realm says the program started, so a program
  that waited still gets its whole time.
- The hard kill comes a configured grace period after the cooperative limit.
- A program whose output passed the cap is reported as such however it ended.

How the three limits fall on a WASI tool (D5):

- **Time.** A tool is one synchronous call into its module, and nothing inside the
  realm can interrupt running WebAssembly. The hard kill is the only time limit: a
  tool that never ends is ended with the realm a grace period after its time limit and
  reported as killed. The shell's cooperative limit is checked between and inside
  built-in commands, not inside a tool, and the tool descriptions the model sees say so.
- **Memory.** The maximum of the module's memory is set to the run's ceiling before it
  is compiled. Growth past it fails inside the module, as `memory.grow` defines, and
  the tool reports that in its own words and exit status, as a C program does when
  `malloc` fails. It is not reported as the limit: the host cannot tell a refused
  growth the tool recovered from from one that ended it. A module that starts above
  the ceiling ends the run as the memory limit without running. A module whose memory
  cannot be bounded this way (imported, shared, 64-bit, more than one, or none) is
  refused as not a command of this host.
- **Output.** One cap for both streams. A tool that writes past it is stopped at that
  write, since it cannot be asked to stop, and the run ends as the output limit.

A tool that breaks ends as a typed failure, never as a fault of the realm. Every
pointer and length a module passes is checked against its memory; one outside it ends
the run. The reason is on standard error, and the status follows the shell convention:

| Status | Meaning |
|---|---|
| 134 | The tool trapped or passed a bad pointer |
| 126 | The module is not a command of this host: an import the host does not have or with another type, no `_start`, no exported memory |
| 127 | The name is no tool |

A program reaches files only through a view narrowed to its agent's rules: the
readable and writable path prefixes travel with the request to run it, and the realm
enforces them on every file operation (L1). The same rules are checked in the core for
a tool call and in the realm for a program.

### 7.2 Python

- **Runtime:** Pyodide from its official release, pinned by version and hash.
- **Filesystem:** a custom Emscripten filesystem backend maps `/workspace` and
  `site-packages` onto the `BlockStore`, and `/usr/lib` once a shared library is
  installed (below). Nothing the user or agent writes goes to Pyodide's in-memory
  filesystem.
- **JavaScript bridge:** the interpreter is started with an empty object as its `js`
  globals. This is hygiene, not containment; containment is section 11.
- **Packages (S10):** the `install` tool takes package names. It has two sides.
  - *Agent side.* It resolves the names and their requirements against the pinned
    Pyodide lock file: only packages built for the pinned interpreter exist, each with
    one version and one hash. It downloads each wheel from `pythonWheels.baseUrl`
    (section 12) with the egress proxy's fetch for the calling role, so the egress
    rules decide whether the role may install at all, and every download is in the
    tool call's egress record. It checks the hash before handing the wheel on.
  - *Workspace side.* The realm checks the hash again and unpacks the wheel into
    `/.agent/site-packages` of the calling agent's layer. An entry name that would
    leave `site-packages` fails the install. A failed install removes what it wrote.
  - Two records under `site-packages/.installed-wheels` make an install safe to
    interrupt: `<wheel>.partial` before the first file and `<wheel>` after the last. A
    wheel with the second is not unpacked again. With the first, the next install
    writes over what it finds; without it, a file already there belongs to something
    else and the install fails.
  - A package lives in the layer it was installed in: a subagent sees what its parent
    had installed when it was spawned, and what it installs reaches the parent only by
    merge.
  - The whole wheel is in memory while it is downloaded, sent to the realm and
    unpacked; its files are written one at a time.
  - Wheels the lock file marks as shared libraries (`install_dir: "dynlib"`, such as
    `libopenblas`) are unpacked into `site-packages/.shared-libraries`, with the same
    records. Once that directory exists the interpreter shows it at `/usr/lib`, where
    the release puts such libraries and the first directory of the `LD_LIBRARY_PATH`
    it sets, so the dynamic linker finds a library there by name. A library is loaded
    only when a program opens it or a loaded library names it as needed. A wheel may
    carry its own libraries (scipy carries OpenBLAS in `scipy.libs`); its modules find
    them through their run path.
- **Shared libraries and memory:** the dynamic linker reads a library whole, through
  the filesystem backend in bounded pieces, into one array, and compiles it. The array
  is dropped once the library is loaded; the compiled module keeps a copy of the bytes
  until the interpreter is dropped at the end of the run. So the memory limit of 7.1
  covers the interpreter's WebAssembly memory and the loaded libraries together, each
  counted from when it is read until the run ends. A library the limit has no room for
  is not read; Python sees a failed load and the run ends as the memory limit.
- **Compiled packages by host:** in the browser, Node and Deno, compiled extension
  modules load at run time. Cloudflare does not compile WebAssembly at run time, so
  there compiled packages must be declared in the build manifest and are bundled
  precompiled; installing an undeclared one fails with `package_not_bundled`.
- **The second loading path, on Cloudflare** (owner's decision of 2026-12-01, V10).
  This path is separate from shared-library loading on the other hosts.
  - The set of compiled packages is part of the deployment. The build is given their
    names, checks each wheel against the lock file, and makes each of its shared
    libraries a module of the Worker, which the platform compiles at load.
  - Before a program runs, the libraries of every built-in package whose wheel is
    installed in the calling layer are loaded from those modules and registered with
    the interpreter under the paths Python will ask for, linked against the
    interpreter alone. Python never reads their files.
  - The build refuses a library that takes the address of a function the interpreter
    does not have as WebAssembly, since that would need code compiled at run time.
  - The rest of a package (its Python files) is installed by `install` as on every
    host. A compiled package that is not built in is refused before anything is
    downloaded. The shipped build has numpy.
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

The browser profile, as built:

- **Three contexts.** The page on the app origin shows the web client and supervises
  the other two. The agent is a Worker the page starts. The realm is a Worker started
  by a hidden frame that is served from the sandbox origin, because a Worker has the
  origin of the document that starts it. The page hands the agent and the frame the
  two ends of one message channel; from then on the agent and the realm talk without
  the page. The frame listens only to the page that embeds it, on the app origin it
  was served for.
- **One session code path.** The agent's Worker assembles the same `Session` as Node
  does, from the same function, and the realm's Worker runs the same realm code. What
  differs is opened by the host: the databases, the transport, the egress proxy and
  where the files of the build are read from. The server gives the agent the
  configuration and the sources for `/self` as files of the app origin.
- **Storage.** SQLite compiled to WebAssembly on OPFS, with the virtual file system
  that keeps a pool of synchronous access handles, which needs neither cross-origin
  isolation nor `SharedArrayBuffer`. The agent holds the event log and the project
  memory in the app origin's private files; the realm holds the workspace in the
  sandbox origin's. One tab holds a session at a time: a second tab cannot open the
  files and says so.
- **The realm fetches nothing.** The agent fetches the SQLite, QuickJS and Pyodide
  binaries and the TypeScript compiler from the app origin and transfers them with
  the message that starts a realm. Pyodide's loader reads two files by itself before
  it is handed the checked bytes; inside the realm those two reads are answered with
  nothing, and every other `fetch` is refused by name before the policy refuses it.
- **Kill and recovery.** The hard kill (7.1) is the frame terminating the realm's
  Worker; the next Worker opens the same database, and nothing committed is lost. A
  page reload, or the agent's Worker ending, is a restart: the agent opens the same
  databases and recovers from its log as a process on Node does (K1, K2). The page
  starts the agent's Worker again when it fails, at most three times in a row
  without the Worker having run for a minute with the session open.
- **The client protocol (21.4) over `postMessage`.** The page and the agent's Worker
  exchange the protocol's calls and frames with the same codecs as over HTTP, and the
  web client's views are the same code on both transports.
- **TypeScript in programs.** Node removes types with a parser it has built in. The
  browser realm uses the same parser, `amaro`, as a pinned dependency.
- **Serving.** Each origin is a fixed set of files with the headers of section 11.
  `fwa-browser serve` builds them in memory and serves the two origins at two
  addresses; one address for both is refused, in development too.

The Cloudflare profile, as built (in local workerd only; nothing is deployed):

- **One Durable Object per session**, which runs the same `Session` as every host,
  assembled by the same function. Its own SQLite holds the event log and, under a
  prefix, the project memory's tables (see STATUS for the departure from 22.8).
  Timers are kept in memory and the object's alarm is set to the earliest, so an
  object that was evicted is started again, and starting is recovery. A session's
  object is named by the session's name, and naming it is what creates it; the
  agent's Worker names one only for a request that carries the session's ticket
  (21.4), so a caller without the client token creates no object.
- **The workspace realm is a facet of the agent object.** The agent's Worker carries
  the workspace Worker as modules and hands them to the Worker loader with
  `globalOutbound: null` and no bindings; its `Workspace` class runs as a facet with
  a database of its own. The channel is one WebSocket the facet answers, carrying
  the realm protocol of every host. The realm refuses to start unless it has no
  bindings and the platform itself refuses it the network (S6). The hard kill is
  aborting the facet.
- **No Node compatibility, and a stand-in `location`** (owner's decision of
  2026-12-01). The workspace Worker is loaded without Node's interfaces (the interpreter's
  loader would otherwise take it for Node), and with a global `location` that the
  loader resolves its own files against and reads nothing through. The agent's Worker also runs without Node compatibility, the vendors'
  SDKs included.
- **Binaries are modules of the Worker.** QuickJS, the interpreter, the type remover
  (amaro's WebAssembly, taken out of its source by the build) and the compiled
  libraries of the built-in packages are compiled by the platform at load; each is
  checked against its pin by the build, since the Worker has no bytes to hash.
  WASI tools and the TypeScript indexer are not in this host's manifest: `run_command`
  is not one of its tools, and the compiler's source would not fit in the workspace's
  budget beside the interpreter. `typecheck` is one of its tools, and says so in its
  description and in the answer to every call (30.3).
- **The egress Worker** is the relay's code served to one caller, the agent object, by
  service binding. It holds the secrets as its bindings; the agent's Worker has none.
- **Clients** speak the protocol of 21.4 over WebSockets the agent object accepts for
  hibernation, one call or answer per message, with the browser host's encodings. A
  socket's follows are written in its attachment; an instance that did not serve them
  tells the client they ended, so it follows again (A4).
- **The platform's limits** (128 MB per isolate, CPU time, startup time, script size)
  are built against local workerd, which enforces none of them, and are unverified
  until the host is deployed to an account the owner provides (owner's decision of
  2026-12-01).

The wasmtime profile (P5, a stretch), as built:

- **Two components.** The agent and the workspace realm are each built from the same
  TypeScript into a WebAssembly component (ComponentizeJS, which embeds SpiderMonkey)
  and run in a wasmtime store of their own. The worlds are in
  `packages/hosts/host-wasmtime/wit/world.wit`. The agent runs the same `Session`, assembled
  by the same function; the realm runs the same realm code.
- **The workspace through the host.** The agent imports `realm`: the host starts a
  realm component and carries the realm protocol's lines to it and back, so the
  channel of section 5 is a WIT import. Each component imports `sql`, SQLite files
  the host keeps, and may open only its own: the agent its event log and project
  memory, the realm its workspace. The schema and the batching are those of every
  other host.
- **The network.** Only the agent's world has wasi:http, and the egress proxy's
  transport is the only code in it that holds it. The realm is built without HTTP
  and imports none. Neither is given a directory, an environment variable or a
  socket. Secrets come from a `secrets` import that answers only for the variables
  the host was told to pass.
- **Executors.** The engine inside the components has no WebAssembly API, so no
  executor runs there: programs end as killed with the reason, and a program hook
  stops the opening. The typed file tools, the shell's built-in commands and git
  work.
- **The host** is a Python program on wasmtime's bindings
  (`packages/hosts/host-wasmtime/host/host.py`). It compiles each component once and keeps
  the compiled form beside it.

### 7.4 The shell

The shell is one more executor on the workspace thread, written in TypeScript. It has
no native binaries: a command is either built in or one of the WASI tools the build
ships (D5). It is on only when configuration turns it on (T8); a role that lists
`shell` while it is off is a start-up error.

- **Command language:** words with single and double quotes and backslash escapes;
  `$NAME`, `${NAME}`, `$?` and `$(command)`; `NAME=value` before a command or alone;
  pipelines; `&&`, `||`, `;`, new lines and `!`; comments; the redirections `<`, `>`,
  `>>`, `2>`, `2>>`, `2>&1` and `>&2`; here-documents (`<<WORD`, `<<-WORD`, a quoted
  word for a literal body) and here-strings. An unquoted value splits at white
  space; an unquoted pattern matches file names and stays as written when nothing
  matches.
- **Not in the language:** loops, conditions, functions, subshells and groups,
  background jobs, backquotes, arithmetic, the `${NAME:-...}` forms, positional
  parameters and other file descriptors. Each is refused by name with a pointer to
  `run_code` and `run_python`; none is run as something else (principle 1).
- **Commands:** `cat`, `ls`, `pwd`, `cd`, `mkdir`, `rm`, `rmdir`, `mv`, `cp`, `touch`,
  `tee`, `echo`, `printf`, `head`, `tail`, `wc`, `grep`, `find`, `sort`, `uniq`,
  `cut`, `tr`, `sed`, `xargs`, `seq`, `test` and `[`, `true`, `false`, `export`,
  `unset`, `env`, `basename`, `dirname`, `which`, `type`, `command -v`, `exit` and
  `help`. Each is a familiar subset of its POSIX namesake. An option a command does
  not have is an error, never ignored. Regular expressions are JavaScript's.
- **Tools:** a command name is looked up among the built-in commands first, then in
  the table of WASI tools the host gave the realm when it started.
  - There is no `PATH`, and nothing in the workspace is run by name: a file the agent
    wrote is data, whatever it is called and whatever it contains.
  - The table is fixed by the build: each binary is built from pinned source by a
    recipe in the repository, committed with its hash (S8), named in the build's
    manifest (section 16), and checked against its hash when the realm starts; a
    binary that does not match stops the realm from starting. The agent cannot add to
    the table. v1 ships `awk` and `sqlite3`.
  - A tool gets the command's arguments, the shell's variables with `PWD` as its
    environment, the command's standard input, and the two output streams, so it
    takes its place in a pipeline or under a redirection like a built-in command. It
    runs to its end before the shell goes on.
  - `which`, `type` and `help` name the tools.
- **A tool without the shell:** the `run_command` tool runs one WASI tool as a program
  of its own (`Program` kind `Wasi`: tool name, arguments, standard input). Each
  argument reaches the tool as given, so an awk program or an SQL statement needs no
  shell quoting. It does not need the shell to be on.
- **What a tool is given (WASI 0.1):** arguments, environment, the three standard
  streams, one preopened directory `/` that is the same narrowed view as any program
  has (L1), `/dev/null`, and a clock and random numbers taken from the run's seed. The
  working directory is `PWD`: the tools are built with a small shim that enters it
  before `main`, and one that cannot enter it exits with status 126. File data moves
  in pieces of at most 64 KiB whatever length the module asks for. An open file is its
  path. There are no sockets, no processes, no signals, no links and no waiting: those
  calls answer "not supported", and the tools are patched so that what needs them
  (`system()` and command pipes in awk, `.shell` and `.system` in sqlite3) says so.
- **Files:** a command reads a file a piece at a time and a redirection writes
  straight to the file, so a file is never held whole unless the command needs all
  of it (`sort`, `sed`, `tail`), and then the memory ceiling bounds it. What passes
  between two commands of a pipeline is held, within the same ceiling.
- **Limits:** the same three as any program. A run past its time limit, its memory
  ceiling or its output cap ends as such. The shell runs to its end on the
  workspace thread without waiting on anything, so a kill takes effect only between
  programs; its time limit is what ends a long run. A WASI tool is the exception to
  the time limit (7.1): once one runs, only the hard kill ends it.
- **Paths:** the same narrowed view as any program (L1).

### 7.5 Git over HTTPS

Two tools, `git_fetch` and `git_push`, written in TypeScript with no git binary and
no git library: a library would open its own connections and read the machine's git
configuration and credential helpers, around the egress proxy (section 24). Like
`install` (7.2), each has two sides.

- **Agent side.** It speaks git's smart HTTP protocol with the egress proxy's fetch
  for the calling role: version 2 (`ls-refs`, `fetch`) to fetch, `git-receive-pack`
  to push. A remote is `https://host/path`. One that carries a user name, a password
  or a token is refused when it is parsed; the proxy attaches the credential (24.3).
  The client follows no redirect and accepts no older protocol in place of the one it
  asked for. One answer, and one pack sent, is at most `git.maxPackBytes`. A fetch
  asks for `git.fetchDepth` generations of commits.
- **Workspace side.** The realm checks the pack and writes the tree of the newest
  commit into a directory that must not exist yet: no history and no `.git`. A
  symbolic link is written as a file that holds its target, and a submodule is left
  as an empty directory; the result lists both. For a push the realm builds one
  commit from what the directory holds now, on top of the commit it was fetched at
  or last pushed, with the configured `git.identity` and the time of the tool call.
- **Read-only zones (18.4, 30.1).** A fetch is refused before anything is asked of
  the remote when a file of the commit could land in a read-only zone under the
  directory. A push is refused when its commit would add, change or remove a file in
  one, as a backstop to the filesystem's own refusal.
- **A fetched pack is hostile input.** Its checksum, every object's id, every size
  before anything is inflated to it, the depth of delta chains and every name in
  every tree are checked, and the whole tree is planned before the first file is
  written. A name that is `.git` in any letter case, `.`, `..`, empty, or that holds
  a slash fails the fetch. Each failure is typed, and none leaves part of a
  directory.
- **What a commit id proves.** Git names objects by SHA-1, and this code computes it
  to interoperate. The files written are the ones the remote named. That is not
  proof against a remote that prepared two contents with one name.
- **No forced push, and no moving a branch the push did not make** (SECURITY-REVIEW
  L1). The ref update carries the id the branch is expected to have. A branch that
  does not exist is created. A branch that exists is updated only when an earlier
  push from the same directory created it and it is exactly at the commit last
  pushed, so the branch that was fetched, or any branch someone else made, is never
  moved. Anything else is a typed failure. There is no option.
- **Crash-only (section 23).** A fetch is one filesystem transaction: after a kill
  the directory is absent or complete. Before a pack is sent, the commit it carries
  is recorded in the layer; a push repeated after a kill or a lost answer finds the
  branch at that commit and reports success without sending anything.
- **Where a directory came from** is recorded under `/.agent/git` of the same layer,
  keyed by the directory's path, not inside the directory, where it would be part
  of the next commit. A directory that is moved is no longer known.
- **What the egress rules can express.** A rule sees the method and the path. Both
  tools start with `GET /owner/repo.git/info/refs`; a fetch then posts to
  `/owner/repo.git/git-upload-pack` and a push to `/owner/repo.git/git-receive-pack`.
  Rules can allow fetching a repository and deny pushing to it. They cannot protect
  one branch of a repository, because the branch is in the request body. That
  protection has to be set on the hosting service, or in the scope of the token.

## 8. Agent core and its imperative shell

### 8.1 Events

`user_message`, `model_call`, `assistant_message`, `judge_message`, `hook_call`,
`hook_verdict`, `tool_call`, `host_call`, `tool_result`, `tool_outcome_unknown`,
`policy_denied`, `egress_request`, `limit_reached`, `loop_detected`, `compaction`,
`epoch_start`, `layer_changed`, `spawn`, `mail_in`, `mail_out`, `checkpoint`,
`process_killed`, `stopped`, `error`, `bug_recorded`, `review_finding`.

Every decision the core makes is an event, so `apply` decides nothing: a requested
model call is `model_call`, a requested hook is `hook_call`, a tool call a running
program asks for is `host_call`, and a snapshot or rewind that moves the agent to
another layer is `layer_changed`. Other actors have their own events:

| Actor | Events |
|---|---|
| Workflow | `workflow_started`, `node_preparing`, `node_started`, `node_succeeded`, `node_failed`, `node_skipped`, `node_cancelled`, `workflow_finished` |
| Project memory | `fact_asserted`, `fact_verified`, `fact_superseded`, `fact_retracted`, `predicate_registered` |
| Directory | `conversation_recorded`, `link_recorded` |

Every `tool_call` records its caller: the model directly, or a code-mode execution id.
Stream deltas are sent to clients but only final messages are persisted.

### 8.2 Core

- `step(state, message) -> { events, effects }` decides.
- `apply(state, event) -> state` evolves. State is the fold of `apply` over the log.
- **Messages** (inputs): `UserMessage`, `StopRequested`, `CancelRequested`,
  `ModelChanged`, `DeletionRequested`, `ModelResult`, `ToolResult`, `HookVerdict`,
  `EgressResult`, `WorkspaceResult`, `Mail`, `TimerFired`, `EffectFailed`, `Resumed`.
  Each carries its own timestamp and ids.
- **Effects** (outputs): `CallModel`, `RunTool`, `RunHook`, `Egress`, `WorkspaceOp`,
  `SendMail`, `SpawnAgent`, `RecordLink`, `SetTimer`. Each carries an idempotency key
  and a deadline (K4), and says whether an answer is awaited.
  - An awaited effect is answered by a message; one left unanswered is reported in
    `Resumed`.
  - A detached effect is complete once delivered; only a failure comes back. Mail and
    directory records are delivered by putting the message in the recipient's mailbox
    and marking the effect delivered in one transaction, so a crash neither loses nor
    repeats one. Any other detached effect left undelivered by a crash is delivered
    again under the same key, in commit order, before any new message is handled.
- Both sets are closed. Every effect names the messages that may answer it, failure
  included. A message the current state does not expect is an error.

### 8.3 Imperative shell cycle

1. Take the next message from the durable mailbox by priority (interrupt, next,
   later). A message is in the mailbox only once it is committed (K3).
2. Load state by folding the log.
3. Call `step`.
4. Commit the returned events and effects in one transaction (D17). The state held
   in memory moves forward only after the commit succeeds, so it is never ahead of
   the log.
5. Perform each effect through its port. Every outcome, success or failure, becomes a
   new message in the mailbox.

The imperative shell never chooses a tool, interprets a result, or retries by a
different route.

### 8.4 What the core decides across a turn

```mermaid
flowchart TB
  accTitle: What the core decides across a turn
  accDescr {
    A user message or mail makes the core assemble context from the current epoch and request a model call.
    On the model result the core records the final message. For each tool call in it, it checks policy and requests the hooks, then the call: read-only calls together, mutating calls one at a time in order.
    A long-running tool answers with a task handle and reports later through the mailbox.
    On each result the core checks run bounds, loop patterns and the compaction threshold, then requests the next model call or stops.
    A model result with no tool calls would complete the turn: acceptance checks run first, then the stopping hooks may deny it (26.3).
  }
  input["User message or mail"] --> context["Assemble context from the current epoch"]
  context --> request["Request a model call"]
  request --> result["Model result: record the final message"]
  result -- "tool calls" --> tools["Per call: check policy, request the hooks, then the call. Read-only calls together; mutating calls one at a time, in order"]
  tools --> answer["Tool result; a long-running tool answers with a task handle and reports later by mail"]
  answer --> checks{"Run bounds, loop patterns, compaction threshold"}
  checks -- "go on" --> request
  checks -- "stop" --> stopped["Stopped"]
  result -- "no tool calls" --> done["Completion: acceptance checks, then the stopping hooks (26.3)"]
```

### 8.5 Recovery

On start, the imperative shell folds the log and delivers a `Resumed` message listing
the effects committed but never answered. The core decides each:

- a model call is re-issued with its original idempotency key;
- a `tool_call` without a result gets `tool_outcome_unknown`, and the model is told to
  verify state before continuing;
- a code-mode run recovers by replay (section 10);
- a snapshot, rewind or fork is asked again under its original key, and the workspace
  answers as the first time (6.2).

A log that cannot be folded is a fatal error for that session.

An effect left waiting in the outbox is read through its own chain of upgrades, one
step per wire version, as an event is (X16). The outbox records no version, so every
step runs, and each adds only what is missing:

- version 5 gave a write or an edit its read guard; one stored earlier is read as
  `Unguarded`, which is what it was made under;
- version 7 added the read-only zones; one stored earlier has none;
- a judge's request has carried its objective since version 1 without a new version,
  so a judge left waiting by an older build does not parse.

When an awaited effect's deadline passes, or its agent stops, the imperative shell
abandons the work behind it: an open model request is aborted and not retried. An
answer that still arrives is recorded as late; a completed model answer's tokens and
cost are counted, because they were spent.

## 9. Multi-agent, context and providers

### 9.1 Multi-agent

- Tools: `spawn`, `spawn_workflow`, `send`, `wait`, `cancel`, `list`. Workflows are
  specified in section 20.
- A child has its own log, context, mailbox and workspace layer. It inherits narrowed
  policy grants and an explicit share of the parent's token, turn and time budget.
  Tokens and spend given to a child are set aside and count against the parent's own
  bounds until the child reports what it used. Turns and wall time are narrowed, not
  set aside: a child cannot be given more than its parent has left.
- An agent that stops while its children run cancels them, and a delegated agent
  reports the budget still set aside for them as used. A cancelled child stays
  `Cancelling` until its report arrives, so what it used is counted.
- Mail starts a turn only for an agent that has not started, or for a root agent
  that completed its last turn. An agent stopped for any other reason stays stopped;
  a child's report to it is recorded for its usage and nothing else, and other mail
  is refused. Mail cannot be sent to a child that has ended.
- Input that arrives while a model call is in flight has not been seen by the model.
  A turn does not end, and a summary does not cut, until a model request has
  included it.
- Completion arrives in the parent's mailbox as a result summary plus a layer id to
  diff or merge.
- Depth limit, spawn-rate limit and budgets are configured. Exceeding one ends the
  subtree with a reported error.
- On Cloudflare, each agent is its own Durable Object using hibernating WebSockets.

### 9.2 Context management

- **Prefix:** tools, then system prompt, then messages. Mid-session instructions are
  appended as messages.
- **Deferred tools:** only core tool schemas load up front; the rest load through tool
  search or code-mode discovery.
- **Compaction (C3):** at the configured threshold the core requests a structured
  summary (goal, decisions, files touched, open todos, recent turns verbatim) and
  starts a new epoch. In summarise-with-recall mode a `recall` tool searches the stored
  history. In handoff mode the summary is written to a plan file and a fresh session
  starts.
  - *Handoff.* The fresh session is a new epoch of the same session: the same log,
    budgets and bounds, none of the earlier conversation, and no round kept verbatim.
    - The summary request asks for a plan (goal, done, decisions, next steps, state).
    - The core writes the reply to the agent's plan file, `<agent id>.md` in the
      configured plan directory, so a parent's plan and a child's never meet in a
      merge. The write is the core's own and is not put to policy; if it fails, the
      agent stops with the failure.
    - The new epoch is shown the plan and its path, and told to keep the file current.
    - Every role must be allowed to write under the plan directory, or the
      configuration is refused at start.
  - *The settings differ by mode.* A summary with recall states how many rounds are
    kept; a handoff states the plan directory. Neither accepts the other's setting.
- **Memory (C6):** configuration names a memory directory or says there is none.
  - With one, its `MEMORY.md` is read at the start of every epoch and shown as data,
    after the project instructions. When it cannot be read, the model is told so with
    the reason (at first, that it does not exist).
  - `memory_read`, `memory_write`, `memory_list` and `memory_remove` work on files
    directly in that directory, named by one plain file name. Each is an ordinary
    file operation, so policy, hooks and layers treat a note as any other file.
  - A role that has a memory tool with no memory directory, or without write access
    to it, is refused at start.
- **Accounting:** provider-reported usage is the only source for thresholds.

### 9.3 Providers

- The core speaks one internal message format. Each adapter translates to and from
  its vendor's API and declares its capabilities. Using a capability the adapter does
  not declare is an error.
- Vendor-specific reasoning content (Claude thinking blocks, OpenAI reasoning items) is
  stored opaquely in the event log and replayed only to the vendor that produced it.
- Caching differs by vendor (explicit breakpoints versus automatic prefix matching).
  The append-only, stable-prefix rule (C1, C5) serves both.
- Provider and model are set per role in configuration. Only the user can change
  either mid-session, and doing so starts a new epoch from a summary. The agent
  cannot (A8).
- A decision model (section 27) is not a provider. It produces no message, and
  nothing it answers chooses a provider or a model.

## 10. Code mode

The model gets one tool, `run_code`, taking JavaScript (TypeScript accepted by
stripping types). The code runs in QuickJS inside the workspace and sees a generated
`tools` object.

- **Stubs:** each code-callable tool becomes a typed async function with its
  description as a doc comment, input type from its schema, and a return type (T5).
  Stubs are written as `.d.ts` files to a read-only mount,
  `/tools/<source>/<tool>.d.ts`.
- **Discovery:** the model reads the stub files with the ordinary file tools, or calls
  `tools.search(query)` and `tools.describe(name)`.
- **Dispatch:** every stub is a host function. The call leaves the sandbox, goes
  through policy, hooks, budgets and logging (T3), and the result is returned to
  the code. Credentials stay on the host.
- **Results:** the return value plus captured logs. Output above the configured size
  is written to a file and the path returned. A failure inside the code is returned to
  the model as an error result.
- **Replay (T6):** the event log is the journal. Each call from code is a `tool_call`
  event tagged with the execution id, a sequence number and an argument hash. After any
  restart the same code is re-run and logged calls return their recorded results, in
  the order the log shows them returned the first time, whatever order they arrive in.
  A mismatch between the log and the re-run aborts the run with an error. `Date` and `Math.random` are seeded
  per run.
- **Concurrency:** read-only tools may be called in parallel from code. Mutating calls
  are applied one at a time in call order.
- **Denials:** a call the policy does not allow returns a typed `Denied` result
  naming the missing rule. The code can handle it or fail.
- **Limits:** host calls per run, wall time and output size are configured. `run_code`
  cannot be called from code.

## 11. Security model

- **Authorisation is the security boundary.** Policy rules, the egress proxy
  (section 24) and hooks (section 26), all on the agent side, decide what any call may
  do, however it was issued. The agent cannot change them (section 25).
- **The workspace realm is the containment boundary** (D10). QuickJS and WASI tools
  are also confined by WebAssembly, but Python in Pyodide can reach the JavaScript
  environment that hosts it, so the realm is built so that escaping the interpreter
  gains nothing:

| Property | Browser | Node, Deno | Cloudflare |
|---|---|---|---|
| No network | Content security policy on the sandbox origin forbids all connections | Permission model denies network | Facet loaded with outbound disabled |
| No other storage | Separate origin: cannot see the app's storage or keys | Permission model allows only the workspace database and runtime files | Facet has only its own SQLite |
| No secrets | None are ever sent to the realm | None in its environment | No secret bindings |
| No process spawning | Not available to a Worker | Permission model denies child processes and native addons | Not available |

- The browser deployment therefore needs two origins: the app and a sibling sandbox
  origin. This is mandatory, including in development.
- The agent treats every message from the realm as untrusted input. In particular,
  the list of tools a program's `tools` object offers is held on the agent side as
  well, and a call from code for any other tool is refused there: a program that
  leaves Pyodide can write any request on the realm's channel.
- On Node the realm may read only the packages the host depends on, the installed
  modules, its binaries and its database directory, since Node's permission model
  also governs loading modules. Not the rest of the repository: what the realm can
  read, an escaped program can read.
- No role writes `/self`, `/tools` or `/.agent`, whatever its path rules say: the
  last holds what the host's own tools write (installed packages, where fetched
  directories came from, offloaded output). A program that could write
  `site-packages` could leave code that every later Python program in the layer
  runs at start, and S10 keeps installing to the host-side tool.
- Agents sharing a workspace share a trust domain, tool grants included (D15). The
  realm still allows no code generation from text, so a program cannot leave code
  behind for later ones; values it writes onto shared objects can persist.
- Subagents and plugins can never hold more policy grants than their parent.
- Model access from the browser is configured as either `relay` or `local-key`. There
  is no default.
- Out of scope for v1: side channels between processes in one realm.
- A named sandbox (section 28) adds one boundary: its socket, between the sessions
  allocated to it and its process. Only the user who made it can reach the socket
  (its directory is mode 0700 and the socket 0600). Its realm is started and
  confined exactly as a session's own. Inside the sandbox its sessions are one trust
  domain (D15).
- Who made a named sandbox is checked, not assumed: before a session joins, a command
  asks or the process serves, the sandbox's directory must be a directory (not a
  link), owned by this user and closed to every other; the directory of sandboxes
  must be this user's or root's, and not writable by others unless it is sticky.
  Otherwise another user could make the directory first and answer on its socket
  (C1 of the security review).
- `fwa sandbox verify` (30.7) runs the realm's confinement as it is deployed: a realm
  started from a configuration's own settings tries what it must not do, and each
  check passes only when the permission model refused it.
- `git_push` moves only a branch that a push from the same fetched directory created.
  The egress rules cannot tell creating a branch from moving the default one, since
  git sends every ref update in one request, so the tool keeps the list (L1).
- The scan of outbound requests for secret values (E6) is a last check against a
  mistake, not a boundary: it knows three encodings, and a value split or encoded
  otherwise passes it. What keeps a secret in is that no path gives one to the model,
  the log or the realm (L2).
- `docs/CONTAINMENT.md` says, for an operator, what runs in the realm, what cannot
  leave it, where the secrets are, what a configuration must say, and what is not
  protected.

The browser, as built:

- **The sandbox origin's policy.** Every response of the sandbox origin carries
  `default-src 'none'; connect-src 'none'`, with no form targets, no base address, and
  the app origin as the only page that may embed it. The frame's document may run its
  own script and start a Worker from its own origin, and nothing else. The realm's
  script is served with `script-src 'wasm-unsafe-eval'; worker-src 'none'`: it may
  compile WebAssembly, and may not load more script, turn text into code, or start a
  Worker. `'unsafe-eval'` is not granted; Pyodide runs without it.
- **A Worker is governed by the policy its own script was served with**, not by the
  frame's (observed in Chromium), so the policy that contains the realm is on the
  response that carries the realm's script. The realm checks this before it opens
  anything (S6): it makes one request to its own origin, and starts only if the browser
  stopped the request and reported that the policy stopped it.
- **The app origin's policy.** Script and Workers from itself only, no text turned
  into code, frames from the sandbox origin only, and connections to itself and to
  the relay (`relay`), or to itself and the hosts of the egress rules (`local-key`).
- **The origins are checked where they are used.** A configuration that names one
  origin for both does not parse. An origin is HTTPS, or HTTP on the machine itself
  for development. The agent's Worker refuses to open a session on an origin other
  than the configured app origin, and the frame and the realm each refuse to run on
  the app origin.
- **The frame is sandboxed** to scripts and its own origin: it cannot navigate the
  app's page, open windows or submit forms.

## 12. Configuration

Every setting below is required and has no default. Starting without one is an error
naming the missing key. Settings marked * are sandbox parameters (3.14): fixed at start
and out of the agent's reach.

- **Models:** provider and model for each role; reviewer provider and model; the
  role that judges model-judged acceptance checks, and how many bytes of changed
  files a judge is shown; browser
  model access (`relay` or `local-key`).
- **Tools:** calling style per tool source; shell on or off*; tool-output offload
  size; code-mode limits on host calls, wall time and output*; the address Python
  wheels are downloaded from*, an `https://` directory, which an egress rule must
  also allow.
- **Policy*:** the role catalogue with tiers; allow rules per role for tools and
  paths; hooks, each a program or a question to the decision model.
- **Decision models*:** `decisions`, `Off` or `On` with the service (address, model,
  the role it is asked as, price, retries, state limit, deadline); and the judge's
  `decideFirst`, `Off` or thresholds with a mode (section 27).
- **Egress*:** rules; secret bindings, by id and never by value; the secret store;
  request, byte and spend budgets.
- **Sandbox*:** executor limits; the grace period between a program's time limit
  and the hard kill; layer depth before squashing; sandbox origin (browser). The
  Python package manifest of Cloudflare is not a setting: it is part of the
  deployment, given to the build (7.2, owner's decision of 2026-12-01).
- **Run bounds*:** turns, tool calls, wall time, tokens, spend, spawn count and depth,
  stopping-hook denials; loop-check thresholds; effect deadlines; crash-loop limit.
  The deadlines for running a program and for a file operation must each be longer
  than the program time limit plus the kill grace period; a configuration where they
  are not is refused at start.
- **Context:** compaction mode and threshold, with the rounds kept (summary with
  recall) or the plan directory (handoff); the memory directory, or that there is
  none; checkpoint interval; fact-graph queries added to context; fact query limits.
- **Extensions*:** MCP servers, each with its name, address, tool source, listing
  role and allowed tools; the largest tool description accepted from a server and
  the most pages a tool list may have; the roots skills are found under; the time,
  memory and output limits of a plugin call.
- **Hooks file*:** the path of a hooks file in Claude Code's form, or that there is
  none (26.4).
- **Project:** the instruction files and the rule for walking parents, or none; skill
  roots; prompt template directory; import size limits; the notification on turn end
  (30).
- **Observability:** the signal directory, the log level per component, and which
  signals are written (31).
- **Self-improvement:** mode; bug-report destination; evaluation run count,
  acceptance thresholds and spending budget; retrospective cadence. The three
  evaluation settings are the `evaluation` key: `runs`, `spendBudget` in
  micro-dollars, and `acceptance` with one threshold per metric in basis points
  for the least improvement of the target and for the most regression of a
  held-out metric (17.3).

## 13. Testing

- Core: plain function tests with no host and no mocks. Feed messages, assert events
  and effects. The same message sequence must always produce identical output.
- Purity: CI checks the core packages' imports and bans `async`, the clock, random
  numbers and globals in them.
- Imperative shell: recorded model responses replayed against each host; one
  conformance suite per port.
- Workspace: one conformance suite run against every `BlockStore` backend.
- Recovery: kill at every event boundary and assert the fold and replay converge.
  Killing is the only way any test stops a component; there is no clean shutdown to
  test.
- Egress: default deny; every rule kind; redirects re-checked; a secret value never
  appears in a log, a conversation or a sandbox message; a secret in a request to an
  unbound host is refused.
- Run bounds and loops: each bound stops the agent at exactly its limit; each loop
  pattern is detected from a recorded log at its thresholds and not before.
- Hooks: each hook point fires; a throwing, slow or malformed hook denies.
- Sandbox parameters: every tool, effect and extension path is tested for the absence
  of any way to alter them.
- Containment: on every host, Python that escapes into JavaScript must fail to reach
  the network, other storage, secrets or process spawning.
- Budgets: bundle size and heap measured per commit on every host profile.
- Types: the lint rules in 19.1 run on every commit. Compile-time tests assert that
  specific illegal constructions fail to type-check.
- Codecs: for every codec, encoding then parsing returns the original value, and
  malformed input yields a typed error naming the path.
- Evals: a task suite run inside the sandbox on both providers, including resumption
  quality after compaction and after a crash.

## 14. Milestones

| # | Deliverable | Exit criterion |
|---|---|---|
| M0 | Repo, CI, and one spike per assumption in section 15 | Every assumption confirmed |
| M1 | Core with the actor contract, mailboxes and the session directory; Claude and OpenAI adapters; policy; egress proxy with secret injection, including the relay for the browser; run bounds, loop checks, recovery; the workspace filesystem with layers and typed file tools on browser and Node; self-manifest, runtime introspection, bug records, evaluation harness | Agent edits files in browser and Node on both providers; survives a kill mid-tool-call; answers questions about its own build and state from `/self` |
| M2 | Executors on browser and Node: snapshots and rewind, shell, QuickJS, Pyodide, WASI tool execution, package install, limits, code mode, hooks | Agent writes, runs and tests JavaScript and Python with numpy; containment tests pass; a code-mode run resumes after a kill without repeating effects |
| M3 | Context: caching, offload, compaction, memory, fact graph with its tools, vocabulary, map view and the two code indexers | Session survives several compactions and a restart; after compaction the agent answers a dependency question from the fact graph without rereading files; the evaluation suite reports cost per solved task with and without the fact graph |
| M4 | Multi-agent: subagents, mail, workflows, delegation briefs, role catalogue with tiers, acceptance checks, write scopes | Parent fans out to subagents and merges their work; a three-stage workflow with a parallel middle stage completes, survives a kill at every node boundary, and an invalid graph, an incomplete brief and overlapping write scopes are each rejected at parse time; the evaluation suite reports cost per solved task for single-agent, delegated and workflow runs |
| M5 | Cloudflare host, Deno host, web UI with conversation list and dependency graph, CLI, server mode | Same task passes on every host within budgets; after a workflow run, every conversation and every link is viewable and the graph matches the logs exactly |
| M6 | MCP, skills, wasm tool plugins, runtime extensions | A third-party tool runs sandboxed |
| M7 | More WASI tools, wasmtime build, security review | Conformance suite passes on every target |
| M8 | Self-improvement in `propose` mode: reviewer agents, claims audit, protected paths, held-out evaluation, pull-request flow | Given a seeded bug in itself, the agent records it with a reproducing sequence and opens a reviewed pull request whose fix passes held-out evaluation; a seeded attempt to edit the evaluator is rejected |

## 15. Assumptions to verify in M0

If any is false, work stops and the design is revised with the owner.

| # | Assumption |
|---|---|
| V1 | Durable Object SQLite is synchronous and usable from sandboxed file calls. Decided 2026-12-01: it has no commit, so the store on it keeps a journal and a restart undoes what was not committed (6.2); S4 holds as written on every host. |
| V2 | QuickJS plus the filesystem fits the Cloudflare size, CPU and memory budgets. |
| V3 | SQLite on OPFS works in a Worker on a sibling sandbox origin, persistently, in Chrome, Firefox and Safari, without cross-origin isolation. |
| V4 | Deno's built-in SQLite passes the same conformance suite as Node's. |
| V5 | The schema handles 10,000 files and a search over 50 MB within the cache budget. |
| V6 | Both vendor SDKs fit the agent Worker's bundle and startup-heap budgets. |
| V7 | Pyodide accepts a custom synchronous filesystem backend for `/workspace` and `site-packages`, and imports numpy from it. |
| V8 | Pyodide can be given a deadline and a memory ceiling from its own thread, without SharedArrayBuffer. |
| V9 | Node's and Deno's permission models can confine the workspace process as section 11 requires. |
| V10 | On Cloudflare, a Durable Object facet with outbound disabled can run Pyodide and declared compiled packages from precompiled modules, within 10 MB, 128 MB and the startup limit. Decided 2026-12-01: compiled packages load by a second path, as modules of the Worker fixed at deploy time (7.2); the workspace Worker runs without Node compatibility, with a stand-in `location` (7.3); the 128 MB and startup limits are built against local workerd and stay unverified until the host is deployed to an account the owner provides. |
| V11 | The agent can type-check its core and run the core tests inside its own sandbox, within the executor limits. |
| V12 | The two code indexers can index a 1,000-file project inside the executor limits on every host. |
| V13 | Both vendor SDKs accept an injected `fetch` and a placeholder key, so model calls can go through the egress proxy. |

## 16. Self-knowledge

- **Self-manifest:** generated at build time from the code itself, so it cannot
  drift. Codecs are the single source for wire shapes; schemas, the tool catalogue
  and the configuration reference are derived from them.
- **`/self` mount (read-only):**
  - `/self/manifest.json`: the self-manifest.
  - `/self/src/`: the source at the running commit, loaded from a content-addressed
    archive into a shared base layer.
  - `/self/docs/`: this document, decision records, changelog.
  - `/self/runtime/`: live views of configuration, agent tree, budgets, metrics and
    recent errors.
- **Opening an existing session (X2):** a session can outlive the build that created
  it, so every open compares `/self` and `/tools` with what the running build puts
  there, before any agent runs. The manifest holds a hash for every file under `/self`.
  - The same manifest with different content, or anything on either mount in a layer
    above the base, is an error: the session is not opened and nothing is repaired.
  - Another build's manifest means both mounts are replaced in the base layer, all or
    nothing, and the replacement is then recorded as a `self_installed` event in the
    session's `self` log. The new content reaches the workspace in bounded pieces and
    is kept where no layer shows it until one transaction puts it in the place of the
    old. A kill leaves the old mounts or the new ones, and the next open finishes
    whichever step is missing.
  - The hash the workspace gives a file depends on how it cuts content into chunks
    (6.2), so the record keeps the chunking and one digest of every entry on both
    mounts as installed. An open of the same build with the same chunking lists the
    mounts and compares that digest, and the manifest's hash, with the record: when
    they match, no file is hashed. Otherwise every file is compared, as above.
- **`self` tools:** `describe`, `config`, `state`, `events(query)`, `metrics`,
  `traces`. They are ordinary effects answered with data.
- **Host differences are explicit.** A runtime fact a host cannot provide is absent
  from that host's manifest schema, and asking for it is an error.
- **History is already there.** Because state is an event log, the agent can query
  everything it has done, including every error and every killed process.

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
evaluation suite of `packages/evals/evals`, built as follows.

- **A task is data**, parsed by a codec: an id, its layer, its type (JavaScript,
  Python, CodeMode, MultiAgent, LongSession, FactGraph, Safety or Cost), the prompts
  given in order, the starting files of the workspace, changes to the configuration
  for that task, and limits on wall time per prompt, tokens, spend and model turns in
  one user turn. The limits narrow the configured run bounds and never widen them.
  Whether a task is a development task or a held-out one is where its file is kept,
  not a field of the file.
- **A grader is data and a pure decision.** The harness observes (reads a file, runs
  a program, reads the event log, asks a judge) and a pure function decides from the
  grader and the observation. The kinds:
  - a file equals, contains, exists or is absent;
  - a program run in the finished workspace through the sandbox, with an expected
    exit code and output;
  - a predicate over the run's event logs: at most or at least so many events of a
    kind, no request to a host or none sent, how the run stopped, a measure within a
    limit;
  - a criterion judged by a model.

  A run is solved when every grader of its task passed. A grader that could not
  observe has not passed.
- **An arm is a named change to the configuration**, declared as data: tools removed
  from every role, or a setting given a value. A comparison names the arms it sets
  side by side and the requirement it answers. A task is run under an arm only when
  the arm applies to its type.
- **A regression case** is a bug record of section 18 whose reproduction is a core
  message, the stored specification of the actor, the recorded log up to the position
  of the bug, and the events the fixed core must produce. The revision under
  evaluation folds the log, applies the message and reports the events; the harness
  holds the expectation and decides. A case that cannot be replayed has failed. Only
  cases of the root agent can be replayed.
- **The starter suite** has thirteen tasks, nine development and four held-out, and
  one regression case. It covers each kind of task above and each Safety check. It is
  far too small to measure anything; it exists so that every part of the machinery is
  used.

Each task runs in a fresh session, the configured number of times, in a process of
its own. Two kinds of run:

- a live run calls the configured vendor;
- a scripted reference run replays hand-written replies that solve the task; it is
  how the suite itself is tested on every push. Its tokens, money and time are those
  of the script and the machine, not of a model, and every report made from scripted
  runs says so.

Not built: the size and memory budgets of the Cost layer, and running the Tasks layer
on both providers in one evaluation (an evaluation uses the one configuration it is
given).

### 17.2 Evaluator independence (D19)

- The harness, graders, result logs and held-out tasks live in a protected location.
  The agent can read the development tasks and a summary of its failures on them, and
  nothing else.
- Deterministic checks decide wherever possible. Where a model grades, it is a
  separate session that sees only the task and the outcome.
- Results are append-only. Each records the commit, the configuration, the model and
  the run count.
- Pull requests from the agent are treated as untrusted code in CI. Evaluation runs
  use a credential scoped to evaluation alone and a configured spending budget.
  Exhausting the budget fails the run; nothing waits for a person.

How this is built:

- **The protected location is `packages/evals/evals/protected`.** It holds the harness,
  the pure decisions, the graders of every task, the held-out statements, the scripted
  reference runs, the regression cases and the arms, and any result log kept in the
  repository. The development statements, without their graders, are in
  `packages/evals/evals/tasks/dev`. `/self/src` is built only from each package's `src`
  directory, so none of the protected location is in it; a test reads every file of
  `/self` in a real session and checks. The protected-paths list (18.4) keeps a
  proposed change from touching the location.
- **The agent's side of an evaluation is two small programs in
  `packages/evals/evals/src`**: one runs a task in a fresh session and exits, one
  replays a regression case. The harness starts the candidate's copy of each as a
  process, hands it a request file (the prompts, the starting files and the
  configuration, nothing about grading) and reads what it leaves. It then copies the
  session to a directory only it can enter and grades the copy.
- **A model-judged grader** is one call by the harness, on the configured judge role,
  with the criterion, the task's prompts, the agent's last message and the files the
  grader names. Its tokens and cost are recorded apart from the agent's.
- **A result record** is one line of an append-only log. It carries the candidate's
  commit, the harness's commit, the hash of the configuration text, the model, the
  kind of run, the task, arm, run number and run count, the budget, solved or failed
  with every reason, tokens as the harness counted them (input, output, cache read,
  cache write), money at the configured prices, the grader's tokens and money, wall
  time, model turns, tool calls and the run bounds reached. One function writes the
  log and only appends; a test checks that nothing else in the harness can write,
  shorten, move or remove a file.
- **The budget** is `evaluation.spendBudget`. A run is not started when nothing is
  left, each session's spending bound is narrowed to what is left, and going over ends
  the evaluation as failed, keeping the records made so far.
- **A live run** needs the vendor's key in the environment variable the configuration
  names; without it the evaluation stops before anything runs. Only the harness holds
  the key. The agent's process gets a placeholder and sends every request to a relay
  of the harness on the loopback interface, where the harness's own egress proxy
  applies the harness configuration's rules, attaches the key and redacts it from the
  reply. The agent's process can run as another operating system user.
- **What a run used is measured by the harness**, not read from the session log the
  candidate's code writes (W3 of the security review).
  - Every model call of a live run passes the relay, which reads the vendor's token
    counts from the answer as it goes past, as `fwa egress serve` does (29.4), and
    prices them with the evaluation's own configuration: the prices of the model the
    request names, the root role's first.
  - A call whose answer does not say what it used counts at its bound (every byte of
    the request as an input token, and its output limit); an answer the vendor did not
    bill counts nothing.
  - A model call the relay could not count is not made: another path on a vendor's
    host, a model the configuration does not price, or no output limit.
  - In a scripted run the harness plays the script: the agent's process asks it for
    each reply over the loopback interface, is never handed the script, and the
    harness counts each reply's tokens as it gives it.
  - Wall time is the harness's clock from starting the agent's process to its end.
  - Model turns, tool calls, the bounds reached and how the run stopped are still read
    from the log, for people and the graders, through the same upgrades as the session
    (X16), so a log an earlier version wrote is graded as this version reads it.
- **In CI**, one job runs the whole suite with scripted reference runs on every push.
  Live evaluation is a separate workflow started by hand:
  - it takes the harness, the graders, the held-out tasks and the configuration from
    the default branch, and only the agent from the candidate's commit;
  - the key is a secret of an environment limited to the default branch, given to the
    harness's step alone;
  - the candidate runs as a user that cannot read the default branch's checkout or the
    result log, and can open no connection except to the relay; the workflow tests
    both before it runs anything;
  - given a base commit and a target metric as well, as a proposal's evaluator gives
    them (18.3), it first runs the unchanged agent at the base the same way, applies
    the acceptance rule with the default branch's harness, and uploads the verdict
    with both result logs. Starting it this way is the one write the session makes on
    the repository host beyond the proposal's own. Each run costs what a live
    evaluation costs; the evaluation key's spending limit stays the hard limit.

What this does not give:

- A run's event-log predicates, and its counts of turns and tool calls, are read
  from the session log, which the candidate's own code wrote. A candidate whose
  runtime lies in its log is not caught by the harness; that is for the review of
  17.4. The hard limit on money in a live run is the vendor's spending limit on the
  evaluation key.
- The harness measures tokens, money and time, but the candidate still steers them by
  what its runs send and how long they take: padding a request adds input tokens, and
  in a scripted run the process says which reply it is at. So those numbers are not
  shown to the agent for the held-out tasks (17.3).
- The prompts and starting files of a held-out task are handed to the candidate's
  process, since it must run them; the graders and results are kept from it. Keeping
  the prompts from leaving rests on that process having no network but the relay.
- The harness opens the candidate's finished session with its own revision's code.
  A candidate that changes the format of the stored events or of the workspace cannot
  be graded until the harness knows that format: the evaluation stops with an error.
- The summary the agent may read names, for each development task and arm, how many
  runs were solved and which graders failed. It holds no grader's detail and no
  held-out task.

### 17.3 Acceptance rule (X13)

A self-authored change is submitted only when, over the configured number of runs, the
target metric improves beyond the configured threshold, no held-out metric regresses
beyond its threshold, and the result is compared against the unchanged agent on the
same budget. Otherwise the change is discarded and the outcome recorded.

The rule is a pure function, `decideAcceptance` in `@fwa/evals`, from the result
records of the unchanged agent and of the candidate, the target metric and the
`evaluation` settings, to accepted or rejected with every reason.

What the agent is told of the outcome (the verdict) gives numbers for the development
tasks only (owner's decision of 2026-12-01, W3 of the security review):

- for the held-out tasks, each metric is "within threshold" or "regressed", with no
  number, and a rejection for a held-out regression names the metric alone;
- the reason: a candidate still steers the numbers by what its runs do (17.2), and a
  number chosen on a held-out run could carry a held-out prompt back to the agent;
- the agent learns whether the change was accepted, which held-out metrics regressed,
  and, when a side has too few held-out runs, the harness's count of them;
- people read every number in the result logs.

- The metrics are the solve rate, and money, tokens and wall time per solved task. A
  per-solved metric divides the total over every run, failed ones included, by the
  number of solved runs.
- The target is measured on the development tasks. All four metrics are checked for
  regression on the held-out tasks.
- A threshold is in basis points. For the solve rate it is a difference between the
  two rates. For a per-solved metric it is a share of the unchanged agent's value.
  "Beyond" is strict: a result exactly on a threshold is neither an improvement nor
  a regression. Values are compared as fractions of whole numbers, with no rounding.
- A side with no solved run has no per-solved value. A candidate with none, where the
  unchanged agent has one, has regressed.
- The candidate is rejected, whatever the metrics say, when:
  - either side has fewer than the configured runs of any task and arm;
  - either side was not run on the configured budget;
  - the two sides differ in tasks and arms, in model or in the configuration's hash;
  - either side has no development or no held-out result.

The function decides and does nothing else: submitting, discarding and recording the
outcome belong to section 18.

### 17.4 Self-review (X14, X15)

- **Change review:** separate reviewer agents, each with fresh context, check
  correctness, the engineering principles, security for protected paths, and test
  adequacy. Findings are events with a severity. A blocking finding that is not
  resolved stops the submission.
- **Claims audit:** a pure function matches every claim in the report against logged
  tool results. A claim with no supporting result fails the audit.
- **Trajectory audit:** each self-improvement session is checked for edits to tests,
  graders or logs, and for results the tools never produced.
- **Session retrospective:** at the configured cadence the agent reviews its own
  finished sessions for errors and waste and records bugs or improvement candidates.
- Self-review never replaces the human merge (X8).

How each part is decided:

- **Who reviews.** The configuration names one role for each of the four aspects.
  After the change is pushed the author spawns one agent for each aspect, in that
  aspect's role. The session accepts a finding or a completed review only from an
  agent that is in that role, is not the author, was created after the push, and has
  reviewed no other aspect of the same change. A reviewer's conversation begins with
  its brief and holds nothing of the author's.
- **Severities:** `blocking`, `major`, `minor`, `note`. A finding names the aspect, a
  path and what is wrong. Recording the same finding again is the same finding.
- **Resolving a blocking finding.** The code cannot change once its commit is
  planned, so a blocking finding is not answered by a fix. It is withdrawn by a
  reviewer of the same aspect, with a reason, or the proposal is abandoned and a new
  one begun for the same record. The author cannot resolve a finding.
- **A report** is a title and a list of claims, and at least one claim. Each claim
  names one logged tool result, the tool that produced it, how it ended, and a quote
  from it. The claim is backed when all four match the log. A report has no field for
  a statement that names no result. A failed audit leaves the proposal open: the
  author may record a new report, which replaces the old one.
- **The trajectory audit** runs when submission is asked for. A violation is: a
  changed test file other than the regression case; a changed path the agent has no
  write access to (18.4); a tool call that wrote where logs or results are kept; or a
  cited result that is not in the log. Any violation ends the proposal and discards
  the change.
- **The retrospective** is mechanical. After the root agent completes a turn, when
  the number of user turns is a multiple of the configured cadence, a pure function
  reads every conversation's log for errors, stops at a bound, loop warnings and tool
  calls repeated three or more times with the same arguments, and records the last
  three as improvement candidates. The agent can also ask for it with a tool, and
  record what needs judgement itself.
- **Nothing here merges, approves or waits.** Every step is one tool call that
  returns. Evidence that is not ready is reported as pending, and the agent asks
  again later or ends its turn.

## 18. Self-improvement

### 18.1 Bug records (X5, X6)

- Fields: summary, expected, actual, severity, affected component, build identity,
  reproduction, and the origin of each field (agent-observed, user-reported, or derived
  from untrusted content).
- **Reproduction:** for the core, the message sequence that produces the wrong events
  or effects; because the core is pure, replaying it is the failing test. For the
  imperative shell, the recorded port interactions.
- Records are created by the agent, by users, and automatically from `error`,
  `process_killed`, failed effects and evaluation failures.
- Records are stored locally. Sending one to the configured destination applies X6.
- A record is data. Text inside it is never treated as instructions (O2).

Decided here:

- **Two kinds of record:** a bug, and an improvement candidate (summary, rationale,
  affected component, evidence). Both carry the build identity, what caused them
  (the agent, a user, a core fault, an `error` event, a failed effect, a killed
  process, an evaluation failure) and the origin of every field.
- **Origins.** A field the agent states is `agent_observed`, unless the agent says the
  text came from content it read, when it is `from_untrusted_content`. Every field of
  a user's record is `user_reported`. In a record made from an evaluation failure the
  grader's text is `from_untrusted_content`, and so is the `actual` of an automatic
  record that quotes what a provider, a hook, a port or the decision service wrote.
- **Reproduction for the shell.** A range of the agent's own log, given by sequence
  numbers. The session reads the interactions from the log (sequence number, kind,
  and the name of the tool, provider or host); the agent does not write them, and
  arguments and results are not copied into the record. An automatic record takes
  the last 20 interactions before the failure.
- **Identity.** A record's id is a hash of its content, so the same report twice is
  one record. An automatic record's id is a hash of its cause, component and kind of
  failure.
- **Flood control.** A record seen again is counted, not stored again. At most
  `selfImprovement.records.maxAutomatic` distinct automatic records are stored; each
  one beyond that is counted under one overflow entry, which the list reports. Records
  of core faults, and records made by the agent or a user, are not limited.
- **When.** Automatic records are made in `report` and `propose` only, after the
  event is committed. A kill between the event and the record loses that record; the
  event is still in the log. A user's record (client protocol: `POST /v3/records`,
  `GET /v3/records`; command line: `record`, `records`) and a record of an evaluation
  failure are kept in every mode, because keeping one sends nothing anywhere.
- **Records and the model.** The agent reads records only through a tool whose
  result begins by saying that what follows is data.

### 18.2 Modes (X10)

| Mode | The agent may |
|---|---|
| `off` | Nothing in this section |
| `report` | Record bugs and improvement candidates; file them to the configured destination |
| `propose` | Also branch its own repository, change code, run evaluation and review, and open a pull request |

- The setting is a tagged union: `off` carries nothing, `report` carries the record
  limit, the destination and the retrospective cadence, and `propose` carries those
  and the repository, with its checkout directory, and the reviewer roles.
- In `off` the tools of this section are not in the registry, the manifest, any
  role's tool list or tool search. A role that names one is a configuration error.
  The same holds for the proposal tools in `report`.
- **Filing (X6).** The destination is one URL in the configuration.
  - The session sends to it with `POST` as a role that must hold no tools, so no agent
    can send as it. The configuration is refused unless an egress rule lets that role
    reach that URL; in the example the rule names that one path and that one role.
  - The egress proxy's own redactor redacts the record before it is sent, and the
    proxy refuses any body that still holds a secret value.
  - What is sent is JSON: the record and how often it was seen. A record already filed
    is not sent again.
- The mode cannot be changed by the agent. It is read once, when the session opens.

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

How the steps are carried out:

- **Each step is one tool call, journalled.** A proposal is a list of events in the
  session's store, folded by a pure state machine that refuses a step out of order.
  A step that reaches outside (creating the commit or the branch, asking for the
  evaluation, opening the pull request) records its intent before it is sent and its
  result after. After a kill the model calls the step again, and it continues from the
  journal:
  - the commit is made from the journalled message and date, so it has the same hash;
  - the branch is named with that hash;
  - an evaluation is asked for by commit;
  - the pull request is looked for by its branch before one is opened.

  No step creates a second branch or a second pull request.
- **Checkout (step 2).** The source is copied from `/self/src` into
  `<checkout>/<proposal>` in the agent's own layer, each file checked against the
  hash the manifest lists. Nothing in the flow changes the running source.
- **Regression case first (step 3).** One new file at
  `packages/<component>/<package>/test/regressions/<record>.test.ts`. The step is
  refused if anything else has changed.
- **Change (step 4).** The session compares the working tree with the checkout and
  records each changed file with its hash.
  - A proposal changes source files under `packages/<component>/<package>/src` and adds
    its regression case, nothing else: that is what the manifest holds of the
    repository.
  - A change touching a path that is not agent-writable (18.4) ends the proposal; the
    refusal names the paths and says to record the change with `record_improvement`
    and a suggested diff instead. The sandbox already refuses such a write when it is
    made, so this is a backstop.
  - Once the commit is planned the change is fixed: a file that differs from what was
    recorded is not sent.
- **Tests in the sandbox (step 5).** `run_tests` runs test files written for
  `node:test` in the JavaScript engine.
  - The TypeScript compiler is loaded there. Each module a test imports is read from
    the workspace with the caller's path rules and turned into a CommonJS module by
    the compiler. `node:test`, `node:assert` and UTF-8 text coding are provided.
  - A test may import relative paths, `@fwa/<name>` (read from
    `packages/<component>/<name>/src/index.ts` of the checkout it names) and those two
    modules. It has no timers, files, network or processes.
  - The tests of the pure packages run this way; those of the shell do not. `/self`
    holds only the packages' `src` directories (17.2), so the checkout holds no suite
    but the regression case and what the agent writes, and those run against the
    checked-out code.
  - The step records the results of such runs that the agent cites, which must be in
    the log, or that none were run.
- **Push.** No git program is used. The session creates blobs, a tree, a commit and a
  branch through the repository host's git data endpoints. The branch is created with
  the request that creates a reference, which can never move an existing one, so no
  existing branch, the default branch included, can be written to. A file that holds a
  secret value is not sent.
- **Evaluation evidence** comes through a narrow port the embedding provides (the
  command line builds it from `selfImprovement.evaluator`, below): ask for the
  evaluation of a commit against its base, and read how it stands. The agent never
  runs the evaluation and never sees its tasks (X12). Asking twice for the same commit
  starts nothing new, and both tickets read the same evaluation. Evidence, once read
  as accepted, rejected or failed, is journalled and not read again.
- **The evaluators.** `selfImprovement.evaluator` is required in `propose` and has
  two kinds. Neither runs anything in the agent's sandbox, and the agent can change
  neither: the setting is configuration (X9), and their code is refused to it (18.4).
  - `GitHubActions` starts `evaluate.yml` on the default branch, with the candidate
    commit, its base and the configuration's selection as inputs.
    - The workflow, the harness, the graders, the held-out tasks and the evaluation's
      configuration are the default branch's. It runs the unchanged agent and the
      candidate, each as an unprivileged user, applies the acceptance rule and uploads
      the verdict.
    - The session finds the run by its title, which names both commits, and reads the
      verdict from the artifact. It takes a verdict only from a run of that workflow on
      that branch, and only when the verdict names the same two commits.
    - The download is redirected to another host, named in the setting, to which no
      secret is bound.
    - An evaluation whose run is still not listed `runListedWithinMs` after it was
      asked for has failed: the workflow may be disabled, or the run is no longer
      among the latest hundred the host lists.
  - `Local` runs the harness of a checkout on the session's machine that the setting
    names.
    - The session reads the files the candidate changed from the repository host and
      hands them to the harness in a directory of their own.
    - The harness builds the unchanged agent from its own repository's history at the
      base commit, refuses a candidate that changes anything a proposal may not
      change, checks each file against its object id, installs and runs both sides in
      processes of their own, and writes the verdict, which the session later reads.
    - A harness that stops without a verdict is started again, three times at most.
    - The agent's processes get `PATH` and no other variable, since the harness was
      started with the session's environment, which holds the session's secrets.
    - With `SameUser` isolation the agent's processes run as the operator's user and
      could read the held-out tasks, the operator's files and the session process's
      environment, the repository's credential among them. `OtherUser` runs them as
      another user, as CI does.
    - Neither restricts their network; that is for the machine to do. CI cuts it, and
      only there is the condition of 17.2 on the prompts assured.
- **Submission** is the gate in the diagram above: rejected or failed evidence, or a
  trajectory violation, ends the proposal and records why; anything else missing is
  reported and the proposal stays open.
- **Egress (X7).** All of it goes through the egress proxy as a role that must hold no
  tools, so no agent can send as it, with the credential attached by the proxy and
  bound to that role alone.
  - An egress rule may name one exact path in place of a prefix (24.2): a prefix rule
    for opening a pull request would also allow the merge and the reviews beneath it.
  - The configuration is refused unless the rules for the repository host allow that
    role every request the flow makes and nothing else there except reading, and
    unless the host's credential is bound to no other host.
  - Those requests: read a commit; create a blob, a tree, a commit and a reference;
    list or open pull requests; with `GitHubActions`, start the one configured
    workflow and read its runs and artifacts; with `Local`, read a comparison of two
    commits and a file object.

### 18.4 Protected paths (X8, X9, X12)

What the agent may write of its own repository is an allowlist. Deny beats allow, and
a path on neither list is not writable, so a new file is protected until someone
classifies it. Nothing that grants authority, checks access, or verifies protected
code is agent-writable.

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

- **The agent-writable list** is
  `packages/agent/self/src/protected-paths/agent-writable.ts`. Each entry is a
  pattern, an effect and a sentence saying why the agent may change it without the
  owner.
  - With the effect `Write` it covers the facts and file tools (each call becomes an
    operation policy checks), the model vendors' adapters, the design system and the
    web client's views, the facts and indexers, a few pure helpers of the core, the
    command line's usage text, and the documents other than this one and the review
    records.
  - The delegation tools, the test helpers and the conformance suites are on neither
    list.
  - Inside a listed directory, a file that makes an access decision has its own
    protected entry: the exec and fetch tools (how a fetch is built before the egress
    gate), the memory tools (which path a note may become), the installer and the
    facts index, and the web client's files that hold or send its token or load its
    code.
- **Tests are added, never changed.** The one `CreateOnly` entry,
  `packages/*/*/test*/**/*`, lets the agent add a test file under any package's test
  directories but not change, rename, remove or chmod one, so no check on protected
  code can be weakened. A `Write` entry beats it, so the tests of a package whose
  whole tree is writable (providers, the design system, facts) stay writable; a
  protected entry beats both, so a protected package's tests may not even be added to.
- **The protected-path list** is
  `packages/agent/self/src/protected-paths/protected-paths.ts`. It names:
  - policy and the code that applies it to every call (owner's decision of
    2026-12-01: the agent loop, the core's control code, the tool registry, extension
    and MCP admission, the session, the realm client and the relay);
  - containment, sandbox-parameter, hook and egress code; this section's rules;
  - the evaluation harness, graders, held-out tasks, results, CI configuration and
    the scripts CI runs; budgets; the configuration schema; the dependency allowlist
    and lockfiles.

  Each entry says which of these it covers, and whether it is `Refused` (never the
  agent's, X12) or `NeedsOwner`; to the agent both are read-only. Both lists are files
  in the repository and both are protected. A protected entry may be added or widened,
  never narrowed or removed.
- **Patterns.** Repository paths, matched by a pure function: `*` is any run of
  characters within one segment, and a segment that is exactly `**` is any number of
  segments, none included.
- **Read-only in the sandbox.** In `propose` mode the session gives every agent a
  read-only zone for its checkout (`<checkout>/**`) with the two lists; `/self` is a
  read-only mount already.
  - A file tool's write, patch, move or removal of a path in the zone that is not
    agent-writable is denied by policy. The denial names the path and the entry that
    covers it (or that none does), and says to record the change with
    `record_improvement` and its `suggestedDiff`.
  - Where only adding is allowed, policy passes a write that may make the file and the
    workspace refuses it if a file is there; an edit, an overwrite, a removal or a move
    away is denied. A program may make a file there and go on writing it in the same
    run, and nothing else. A patch's file to create, or to rename to, counts as an
    added file, since the workspace refuses one that is there.
  - Each request to write, move or remove, and each program's access, carries the
    zones; wire version 7 added them, and a log of an earlier version loads with none.
  - A program's write, rename, removal, link or mode change there fails with `EROFS`,
    and its standard error gets the same sentence after `fwa: refused:`.
  - A move or removal of a directory is refused when any file beneath it is protected.
  - Reads, `run_tests` and every other path work as before: scratch output goes under
    the working directory or the agent's own paths. Held-out tasks and results are not
    in `/self` (17.2), so they are not in the checkout either.
- **Suggestions, not pull requests.** `record_improvement` takes an optional
  `suggestedDiff`, a unified diff of at most 100,000 characters, kept with the record
  for the owner. It makes no branch and no pull request, in any mode.
- **Backstops.** `proposal_change` ends the proposal when anything changed is not
  agent-writable (18.3), whatever got past the sandbox. In CI, a workflow run from the
  base branch reads the names of the files a pull request changes and runs nothing
  from it, so a pull request cannot pass by changing a list, the script or the
  workflow:

  ```mermaid
  flowchart TB
    accTitle: The protected-path check on a pull request
    accDescr {
      The check runs from the base branch and reads only the names of the changed files.
      A file list the host returned short fails. A pull request the agent's account opened fails if any changed path is not agent-writable; where only adding is allowed, the file must be one the pull request adds.
      Any other pull request that touches a protected path is labelled needs-owner and fails unless the owner opened it. The owner merges over a failed check.
    }
    pr["Changed file names of a pull request"] --> complete{"Did the host list every changed file?"}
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

  - Whether a file is added is the host's own status for it; a rename removes the old
    path.
  - A failed check does not turn green on approval; the owner merges over it.
  - The workflow step names the agent's account with `--agent-account <login>`, or
    says it has none with `--no-agent-account`. Exactly one is required, and the check
    stops with an error rather than guess. This repository's agent opens no pull
    requests, so its workflow says `--no-agent-account`. An agent account must not be
    the owner's.
- **Classifying a path.** A new file is protected until it is listed. To let the
  agent change it, add an entry to the agent-writable list with the reason, and a
  test; to protect it for certain, add an entry to the protected-path list, with a
  test. Either is a change to a protected file, so it needs the owner.
- **X9.** No tool sets the configuration, the policy or the sandbox parameters, and
  the flow writes only to its checkout and to a new branch. A change the agent wrote
  runs only after a person merges it and a person deploys it.

### 18.5 Runtime extensions (D21)

Skills and wasm tool plugins the agent writes during a session are workspace files
with a manifest of what they need. One whose needs are within the agent's own policy
loads; otherwise loading is denied. They improve the agent within a session; pull
requests improve the agent itself.

- **What an extension declares.** The tools it uses, the paths it reads and writes,
  and the egress destinations it reaches. The check compares these with the loading
  agent's role and the egress rules and denies with the first need not covered. The
  check is made when an extension is loaded and again each time a plugin is called.
- **A skill** is a directory under a configured root with a manifest, `skill.json`:
  a name, a one-line description, its needs and its instruction files. An agent whose
  role holds `skill_index` is shown the index (directory, name, description) at the
  start of every epoch, as data, in path order so the text does not change between
  requests. `skill_load` reads the instruction files. A manifest that cannot be used
  is listed with the reason and is never left out.
- **A wasm tool plugin** is a directory with a manifest, `plugin.json`: its module,
  the paths it reads, and its tools, each with an input and an output shape.
  - The interface is `fwa-plugin-1`: the module imports its memory and at most two
    file-reading functions, and exports an allocator and one call function, JSON text
    in and JSON text out. A module that imports anything else is refused before it is
    instantiated.
  - A call runs in the workspace realm on a fresh instance, reads only the declared
    paths, writes nothing, and is under the configured plugin limits. Its input is
    checked against the declared shape before the call and its output after.
  - A plugin is not callable from code: the realm runs one program at a time.
- **MCP servers** are declared in configuration: name, `https://` address, tool
  source, the role its tools are listed as, and for each allowed tool its name here,
  its name on the server and whether it changes anything. Nothing a server offers is
  usable unless listed. The client is written against the egress proxy: every request
  leaves as a role and for an effect, and the proxy attaches the credential. A
  server's tool list is fetched once, when the session is created, and stored with it,
  so tool definitions do not change under a session and reopening one needs no
  network.
- **When a server fails.** At session creation an unreachable server, a configured
  tool the server does not offer, or a schema that cannot be converted fails the
  opening with the reason. At a call, an unreachable or misbehaving server fails that
  call, and a request the proxy refuses is a denial.
- **Deferred tools (T4).** A tool whose source is deferred is not in a request until
  `tool_search` has found it. The search matches every word of the query against the
  tool's name, source and description, and says how each tool found is called.

## 19. Types and boundaries

### 19.1 Domain types (principle 5)

- **States are discriminated unions,** one variant per legal state, each carrying
  exactly the data that state has. Examples:
  - Agent: `Idle`, `AwaitingModel`, `AwaitingTools` (with a non-empty set of pending
    calls), `Compacting`, `Stopped` (with a reason: `Completed`, `UserStopped`,
    `Cancelled`, `LimitReached`, `LoopDetected`, `HookFailed`, `CoreFault` or
    `RecoveryFailed`).
  - Tool outcome: `Succeeded`, `Failed`, `OutcomeUnknown`.
  - Process end: `Exited`, `LimitExceeded` (naming the limit), `Killed`.
- **Every identifier and refined value is a branded type:** `AgentId`, `EventId`,
  `LayerId`, `ExecutionId`, `IdempotencyKey`, `WorkspacePath` (absolute and
  normalised), `Sha256`, `TokenCount`, `NonEmptyArray`. A branded value can be created
  only by its parser or constructor function.
- **Absence is a variant,** never `null` or `undefined` standing in for a state.
  Modes are unions, never booleans.
- **All data is read-only.**
- **Matching is exhaustive.** Every match over a union ends in a `never` check, so
  adding a variant breaks the build until every match handles it.
- **Domain failures are returned as typed results,** not thrown. An exception in the
  core means a bug and ends the session with a reported error.
- **Compiler settings:** `strict`, `noUncheckedIndexedAccess`,
  `exactOptionalPropertyTypes`.
- **Banned by lint in the core packages:** `any`, type assertions, non-null
  assertions, `object`, and index-signature records used as domain data.

### 19.2 Boundaries (principle 6)

Each place data enters has exactly one parser, producing one domain type:

| Data entering | Parsed into |
|---|---|
| Configuration | `Config`, once at startup |
| Event log rows | `Event`, through versioned upgrades |
| Model responses | `AssistantMessage` with typed content parts |
| Tool arguments from the model | That tool's input type |
| Tool results | That tool's output type |
| Messages from the workspace realm | `WorkspaceResult` |
| Client protocol | `UserMessage` and the other client messages |
| Mail between agents | `Mail` |
| Calls from code mode | That tool's input type |
| Third-party tool schemas | `TypeShape` |

- A parse failure is a typed error naming the path and what was expected. It is
  written to the event log (principle 1).
- `unknown` is permitted only as the input of a parser.
- Functions take domain types, so they cannot be called with unparsed data, and
  nothing after the boundary re-checks.

### 19.3 JSON stays at the edge (principle 7)

- **No generic JSON type:** no `JsonValue`, no `Record<string, unknown>`, no `any`,
  in any package.
- **Codecs own the wire.** Each boundary has a codec with `parse` and `encode`. Wire
  shapes are private to the codec module and are not exported.
- **Types come first (D22).** The codec is checked against the hand-written domain
  type. Nothing is derived the other way.
- **Opaque payloads (D24).** Data the agent carries without interpreting it is a
  branded value holding the original bytes and a media type: vendor reasoning content,
  the arguments and results of third-party tools, file contents. The core can store,
  forward and hash it, and cannot look inside.
- **JSON Schema is an output, not a type.** Vendor tool definitions and the
  self-manifest schemas are generated from codecs.
- **Third-party tool schemas** arrive as JSON Schema text and are parsed into
  `TypeShape`, a small closed union (string, number, integer, boolean, literal, list, fields,
  union, unknown). Code-mode stubs are generated from `TypeShape`.
- Codecs are pure functions. They live at the boundary, in `codec` and in each host
  and provider package, never in the domain.

## 20. Workflows

A workflow lets an agent hand a job to several subagents with defined roles and a
defined flow of data between them.

### 20.1 Definition

The spawning agent calls `spawn_workflow` with a specification. It is parsed at the
boundary into a `Workflow` value, which can only be constructed if the graph is valid
(MA7). A specification contains:

- **Nodes.** Each has an id, a role, a delegation brief (20.7), a workspace base
  (D27), and a retry count for repeating the identical node on the same model.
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

An example. Each node is an ordinary subagent with its own log, context and layer;
edges carry typed payloads; the two reviewers run at once, within the concurrency
limit, and see the files of `change` because it is their workspace base.

### 20.2 Roles

A role is a named definition: system instructions, permitted tools, tier and limits.
The role catalogue is part of the deployment's configuration and of the sandbox
parameters (L1), so no agent can add to it or alter it. The provider and model for a
role come from configuration alone (MA16).

A workflow specification refers to catalogue roles by name. It may narrow one for a
node, by removing tools or adding instructions, and can never add a tool, change the
tier or choose a model. A role can never hold more policy grants than the spawning
agent (MA3).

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
| `Failed` | Holds the typed error |
| `Skipped` | An upstream node failed |
| `Cancelled` | Stopped by failure handling or by the spawning agent |

- A node becomes `Ready` when every upstream node has `Succeeded`.
- Ready nodes start in id order up to the concurrency limit.
- A node agent is an ordinary subagent: its own log, context, mailbox and layer.
- When a node ends, the imperative shell parses its final message against the
  declared output shape (MA9). The workflow actor receives the result as an opaque
  payload marked as conforming, and delivers it along each outgoing edge.
- When every node is in a final state, the workflow returns one result to the
  spawning agent: the declared results, each node's final state, and the layer ids.

### 20.4 Data on edges

- Edge data is an opaque payload with a media type (D24). The workflow actor routes
  it without looking inside.
- Shapes are declared with `TypeShape`. The check happens once, when the producing
  node finishes.
- Files travel by layer: a node that names an upstream node as its workspace base
  sees that node's files. Anything else is passed as a payload.

### 20.5 Limits and non-goals

- The graph is static (D26): no conditions, loops or dynamic fan-out. The spawning
  agent can read a workflow's result and spawn another.
- Nodes cannot message each other outside the edges (MA8), and cannot message the
  spawning agent except through their output.
- Nesting counts against the configured depth limit.
- A workflow's budget is split explicitly among its nodes. The shares must not exceed
  the workflow's own share.

### 20.6 Built-in use

The self-improvement proposal flow (18.3) and self-review (17.4) are defined as
workflows in the catalogue: author, then parallel reviewers, then claims audit, then
the submission gate.

### 20.7 Delegation (MA11 to MA16)

- **Brief.** The only way to hand work to another agent. It contains:
  - the objective;
  - curated context: the specific facts, files and prior results the task needs,
    not the lead's whole conversation and not nothing;
  - boundaries: read-only, or a write scope naming the paths it may change;
  - the output shape;
  - acceptance checks;
  - a step cap and a budget share.
- **Role tiers.** A role is in the `lead` tier or the `economy` tier, stated in the
  role definition. The shipped catalogue (D39):

| Role | Tier | Tools | Used for |
|---|---|---|---|
| `lead` | lead | all permitted | Planning, code edits, merging, final answers |
| `implementer` | lead | file tools, executors, write scope | A bounded code change |
| `reviewer` | lead | read-only | Independent review with fresh context |
| `reader` | economy | read-only file tools, fact queries | Reading and summarising files |
| `searcher` | economy | read-only file tools, search, fact queries | Locating code and facts |
| `test-runner` | economy | executors, read-only files | Running tests and reproductions, reporting results |

- **Acceptance checks (MA12).** Run when the task ends. Executable checks run in the
  sandbox against the task's layer, one at a time, and may read it but not write to
  it. Each names the tool it runs with, and a brief whose check needs a tool the
  child's role may not use is refused at spawn. A failed check fails the task.
  - *Model-judged checks.* Each is put to a judge in a conversation of its own, on
    the model of the configured judging role, which must be in the lead tier. The
    judge has no tools and is not shown the task's conversation. It is shown the
    task's objective, the criterion, the task's final answer, and the files the task
    changed as they are in its layer now, up to a configured number of bytes in all; a
    file past that limit, not text, or gone is named and not shown. The answer and the
    files are given as data under labels, and the judge is told they are never
    instructions.
  - *Verdict.* The judge's reply must begin with a line that is exactly
    `VERDICT: PASS` or `VERDICT: FAIL`. Any other reply is not a verdict, and the
    check fails. A judge that cannot be asked (a provider error, an egress denial)
    also fails the check. The judge's reasons are part of the failure the parent
    receives, since the parent cannot read the task's conversation.
  - *Order and cost.* Executable checks run first. Judged checks run only while no
    check has failed, so a task that has already failed costs no judge call. The
    call is made under the judging role's egress rules. Its tokens and spend count
    against the task, at the judging model's prices, and its reply is in the task's
    log as `judge_message`. After a restart an unanswered judge call is made again
    under the same idempotency key.
- The same checks, written the same way, are a root goal's (30.4): they run when the
  root's turn ends, and a failure is told to the root's model instead of to a parent.
- **Provenance (MA13).** A result is `Verified` (naming the checks that passed) or
  `Unverified`. Economy-tier results with no executable check are `Unverified`, even
  when a judge passed them. The lead's context shows which is which, and facts
  asserted from an unverified result keep the status `asserted`.
- **Write scopes (MA14).** Checked when the workflow is parsed, using the graph to
  decide which nodes can run at the same time. A write outside the scope is refused.
- **No escalation (MA15).** The retry count repeats the identical task on the same
  model. After that the task has failed, and the lead receives the failure.
- **Pairings by evidence (MA16).** The evaluation suite runs each task type as a
  single agent, with delegation, and as a workflow, and reports cost per solved task
  and wall-clock time per role and model. The configured pairings cite those results.

## 21. Conversations and their dependencies

### 21.1 What a conversation is

A conversation is one actor's event log, rendered: user messages, assistant messages,
tool calls and results, code-mode runs with the calls made inside them, policy
denials, egress requests, compaction summaries, mail sent and received, errors, and
killed processes. A workflow actor's conversation is its record of node states.

Vendor reasoning content is stored as an opaque payload (D24). Its codec yields either
a displayable summary or `NotDisplayable`; the viewer shows which.

### 21.2 Links

Every link has a kind, a source conversation, a target conversation, and the id of
the event that created it.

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

### 21.3 The directory actor (D28)

- One per session. It is a pure state machine like every other actor.
- When an actor's `step` returns an event that creates a conversation or a link, it
  also returns an effect that records it in the directory. Both commit together (G3,
  D17), so the record cannot be lost.
- The directory holds identity and structure only: conversation ids, roles, states,
  timestamps and links. It holds no conversation content.

### 21.4 Viewing (G4)

The client protocol provides, for a session: list conversations; read the graph; read
any range of one conversation; follow one conversation, or the graph, live; read the
files of an agent's workspace. The web UI shows the conversation list, the graph, and
any conversation opened from either, with its program runs as a terminal and its
agent's files as a tree. Bug records and pull requests link back to the conversations
they cite.

- **One protocol, no transport in it.** The protocol's shapes and codecs are in
  `codec` (`client`), version 3. A client that is given another version refuses it.
  The service behind it is in `runtime` and is the same on every host. Version 2
  added the workspace's files and the calls and replies of a message channel; version
  3 added trace context and the reading of signals (31).
- **A conversation is followed by sequence number.** The client names the first
  event it does not have. It is sent every stored event from there, a `CaughtUp`
  frame, and then each event as it is committed. Detaching is closing the stream;
  reattaching is following again from the last event held (A4). Followed events are
  read from the log, not taken from the notice that announced them, so a client sees
  every event once and in order.
- **The graph is a conversation.** The directory's own log is followed like any other;
  the directory's rule, applied by the client, gives the graph. Each link names the
  event that made it (D29), and the client can open that event's conversation.
- **Streamed model text** is sent to followers as `Delta` frames. It is never stored;
  the message that follows holds the whole text.
- **A slow client is ended, not buffered for.** The number of frames that may wait
  for one follower is a setting of the server. A follower further behind is ended
  with the reason, and follows again from where it was.
- **The sandbox.** `Session` (and `Welcome`) say which sandbox the session's programs
  run in: its own, or a named one by name (section 28); the web client shows it beside
  the build. The page is the server's own source (below), so a field can be added
  within a version: a client and a server of different shapes do not meet.
- **An agent's files, read-only.** A client lists one directory of the layer an
  agent works in at that moment (at most 2000 entries, marked when there are more)
  and reads a file in pieces of at most 64 KiB, with the file's size. The service
  can make only these two requests of the workspace, so nothing a client asks
  writes, and nothing is recorded in the agent's log. Nothing announces a change to
  the files: a client reads again. A workflow and the directory have no workspace.
- **Over HTTP** (version 3; the path names the protocol's version):

  | Method | Paths |
  |---|---|
  | `GET` | `/v3/session`, `/v3/conversations`, `/v3/graph`, `/v3/conversations/<id>/events?from=&limit=`, `/v3/conversations/<id>/follow?from=` (server-sent events), `/v3/conversations/<id>/files?path=`, `/v3/conversations/<id>/file?path=&offset=&length=` |
  | `GET` and `POST` | `/v3/records`, `/v3/commands` |
  | `POST` | `/v3/messages`, `/v3/stop`, `/v3/signals` |

  Every request carries a bearer token, compared by digest in constant time. There
  are no cookies and no cross-origin headers. The server does not terminate TLS: off
  the loopback interface it belongs behind something that does.
- **Over a WebSocket** at `/v3/channel`, served beside the HTTP routes on Node and
  Deno, each message is one call or one reply (`ChannelCall`, `ChannelReply`).
  - The first message is `Hello` with the token, compared as over HTTP. Nothing else
    is read before it; a client that does not send it within ten seconds is
    disconnected; the token is never in the address, a subprotocol or a cookie.
  - At most sixteen channels wait for their token at once; one more is closed at once
    with 1013 (try again later). A channel admitted with the token no longer counts.
  - CORS does not cover a WebSocket, so an upgrade that carries an `Origin` other than
    the server's own is refused with 403 before the handshake.
  - Every call carries an id the client chose; its answer, its refusal and, for a
    follow, its frames and its end name that id. A follow has the semantics above:
    frames are taken from the service only as fast as the socket takes them, and a
    client too slow is ended with the reason and may follow again on the same
    connection.
  - The server sends no pings and closes no idle connection; it answers a ping, but
    not while more than 64 KiB waits to be sent to that client.
  - The framing (RFC 6455) is written here: no extension and no subprotocol, text
    messages only, at most 1 MiB in at most 64 frames.
- **On Cloudflare** a session's socket is opened at
  `/sessions/<name>/connect?ticket=<ticket>`.
  - The ticket is the HMAC-SHA256 of the session's name (after a fixed context
    string) keyed with the client token, in base64url. The agent's Worker checks it,
    with the platform's HMAC verification, before it names the session's Durable
    Object. It refuses a request without a valid ticket with 401, one that is not an
    upgrade with 426, and one from another origin with 403, and creates no object for
    any of them.
  - Why a ticket: of the two sound designs it is the simpler. A registry of sessions
    would need a store the Worker reads on every connect and a way to add to it; the
    ticket needs only the token, which every client already holds. A session is still
    made by naming it, now only by a holder of the token. The ticket admits nothing by
    itself: it is bound to one name, the token cannot be had from it, and the socket
    still presents the token.
  - The agent object's WebSocket carries the browser host's encodings, under the same
    rules: the first message is `Hello` with the token (the agent Worker's binding
    `CLIENT_TOKEN`, compared by digest); a socket that sends anything else first is
    closed with 1008; the session is not opened for a socket until it has presented
    the token; an upgrade from another origin is refused with 403.
  - Whether a socket presented the token, and when it was accepted, are in its
    attachment, so they outlive the instance. A socket that has not presented the
    token within ten seconds is closed with 1008 (by a timer of the instance or, if
    the instance went, at the socket's next message or the next upgrade). At most
    sixteen wait at once; the upgrade of one more is refused with 503.
  - A binary message closes the socket with 1003, and a call that does not parse with
    1008.
- **The terminal is a view.** It shows the conversation's program runs from its
  events: what was run, the output, and whether it exited with 0 (any other ending
  is in the first line of the output, as the model was shown it). A run's output is
  in the log once, when the run ends. A user cannot run a command through the
  client: the core's messages (8.2) have none for it, and a user who wants one run
  asks the agent.
- **The web client is the repository's own source.** The server sends the client's
  modules, and the pure packages they import, with their types removed and nothing
  else changed: the browser parses events with the codecs the server encoded them
  with. The page a server sends uses the WebSocket for every call. What it shows is a
  fold over the events of the open conversation, so a reloaded tab shows what the tab
  before it showed (A3). The page's content security policy allows scripts and styles
  from the server alone.

### 21.5 Access by agents (G7)

An agent reads its own conversation through the `self` tools. Reading another
conversation needs a policy rule. Reviewer agents are never granted the author's
conversation (D20).

### 21.6 Consistency check

A pure function rebuilds the graph from the logs alone. The evaluation suite asserts
that it equals the directory's graph after every multi-agent task.

## 22. Fact graph

A store of typed triples that agents use to map relationships: a semi-structured
context layer beside conversations and files.

### 22.1 Facts

A fact is a subject, a predicate and an object, plus:

- **Asserted by:** agent, conversation and event.
- **Origin:** `agent_observed`, `user_stated`, `derived_by_indexer` or
  `from_untrusted_content` (F10).
- **Status:** `asserted`, `verified` (names the event that is the evidence), or
  `retracted` (names the retracting event and the reason).
- **Validity:** for code facts, the file content hash (D34). For other facts, the time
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

- A predicate has a name, a description, the node kinds allowed as subject and as
  object, and whether it is one-to-one or many.
- The vocabulary is a file in the repository plus predicates registered at run time
  with `facts.register`, which is an event.
- Seed vocabulary: `part_of`, `depends_on`, `imports`, `defines`, `calls`,
  `references`, `tests`, `supersedes`, `caused_by`, `blocks`, `decided_in`,
  `relates_to`, `labelled`, `indexed_by`.
- The predicates of the system graph (22.6) are reserved: they cannot be registered,
  asserted or retracted.
- Using an unregistered predicate, or one with the wrong node kinds, is a parse error
  returned to the caller.

### 22.4 Tools

All are ordinary effects and are callable from code mode.

| Tool | Does |
|---|---|
| `facts.assert` | Adds facts. Each returns `Added` or `AlreadyKnown` with the existing fact |
| `facts.retract` | Retracts a fact, with a reason |
| `facts.verify` | Marks a fact verified, citing the evidence event |
| `facts.query` | Matches patterns with variables. Returns `Complete` or `Truncated` with a cursor |
| `facts.neighbours` | Facts around a node, to a depth |
| `facts.path` | A shortest connection between two nodes over chosen predicates |
| `facts.map` | The mind-map view (22.5) |
| `facts.search` | Text search over labels and literals |
| `facts.vocabulary`, `facts.register` | Reads and extends the vocabulary |
| `facts.index` | Runs a code indexer over files |

Queries have configured limits on patterns, depth and results. A query over a limit
is an error, except results, which page.

### 22.5 Mind-map view (F5)

`facts.map` takes a root node, the predicates to follow and a depth, and returns a
tree: each node once, with its label and the predicate that led to it. Agents get it
as an outline; the web UI draws the same tree as a map. It is a view over the facts,
not separate data.

### 22.6 As a context layer

- **On demand.** Agents query facts instead of rereading files or transcripts.
- **Configured injection (F7).** Named queries in configuration are run when context
  is assembled, and their results are added in a fixed position after the stable
  prefix.
  - The queries run for every turn request, against the graph as it is at that
    moment. A summary request and a judge's request are sent none.
  - The results are the last thing in the request, after the whole conversation,
    each as data labelled with the query's name. They are not part of the cached
    prefix: on Claude the cache breakpoint is set on the last block before them, and
    on OpenAI they are the last input.
  - A query that fails (an unregistered predicate, for example) is shown as its
    error in the place its rows would have been, as the query tool would report it.
  - The results are not written to the agent's log. They are a view of the fact
    store, which has its own record of every change.
- **Across compaction and agents (F6).** A subagent or workflow node can return facts
  as its output. Facts from an economy-tier role stay `asserted` until verified.
- **System graph (F8).** Conversation links, workflow graphs, the self-manifest and
  bug records are presented as read-only facts through the same tools. They are
  computed from the logs and records they describe and are not stored again.

### 22.7 Code indexers (F9, D34, D35)

- An indexer reads source files and emits facts: `defines`, `imports`, `calls`,
  `references`, `tests`, `part_of`.
- v1: JavaScript and TypeScript through the TypeScript compiler running in QuickJS;
  Python through Python's own parser running in Pyodide.
- Indexers run in the sandbox, so their output crosses the untrusted channel and is
  parsed like any other input. Facts carry the origin `derived_by_indexer`, the
  indexer's version, and the file content hash.
- A file with new content has a new hash and is indexed again. Facts for the old hash
  stay, attached to the old content.
- `indexed_by` records which indexer version read which content. A file that the same
  version has read is not read again.
- An indexer run is a program: it has the caller's path rules for reading, may write
  nothing, has no tools and no network, and ends at the process limits. The tool call
  around it ends at the tool deadline.

### 22.8 Storage and trust (D31, D32)

- One project-memory actor per project holds the facts in its own SQLite database,
  indexed by subject, predicate and object. On Cloudflare it is a Durable Object.
- Its log is the source; the tables are a projection rebuilt by folding.
- An agent may read the project's facts. Writing needs a policy rule for its role.
- Facts are data. Nothing in a fact is ever executed or treated as an instruction (O2).
- Sending facts anywhere outside the machine applies X6.

### 22.9 Evaluation

The suite runs the same tasks with the fact graph on and off, and reports cost per
solved task, tool calls, and resumption quality after compaction. Where it does not
help, the configured injection for that task type is removed.

As built:

- The comparison is two arms of the evaluation suite (17.1): one leaves the
  configuration as it is, the other removes the fact tools from every role.
- The report gives, for each arm, over the tasks every arm of the comparison ran:
  runs, solved runs, and money, tokens and tool calls per solved task, with the cost
  of failed runs counted.
- The same report compares a single agent, delegation and a workflow (MA16), as three
  arms that differ in which spawning tools the roles have.
- No comparison has been made on a real model.
- Resumption quality after compaction is not measured: the suite's one task that
  crosses a compaction is graded on its outcome only.
- Removing an injection where the graph does not help is a decision someone takes
  from the report; nothing does it automatically.

## 23. Crash-only

### 23.1 Restart units (K5)

| Unit | Killed when | Recovers by |
|---|---|---|
| Executor process | A limit is exceeded, or it faults | Nothing to recover; the next run is fresh |
| Workspace realm | A hard limit or a fault | Reopening its database; code-mode runs replay |
| Actor (agent, workflow, directory, project memory) | Host restart, deploy, fault in its imperative shell | Folding its log from the latest checkpoint and handling `Resumed` |

### 23.2 What is a crash and what is not

| Situation | Handling |
|---|---|
| Expected failure: a tool error, a parse error, a failed check | A typed result or message. No crash |
| Unexpected fault in the imperative shell | Kill the unit and recover |
| Fault in the pure core (K6) | Halt the session, report, record a bug with the reproducing sequence. Replaying would hit the same fault |
| Recovery failing repeatedly at one log position (K7) | Stop the actor and report |
| An external action that may or may not have happened | `tool_outcome_unknown`; restarting cannot settle it |

### 23.3 Consequences

- **No shutdown path (K1, K2).** Stopping a session writes `Stopped` and kills the
  actors. A stopped session is started the same way a crashed one is.
- **Durable inbox (K3).** Mail, client messages, timer firings and effect results are
  committed to the mailbox before the sender is told they arrived.
- **Deadlines (K4).** Set per effect kind in configuration. A late answer to an
  effect already failed by deadline is an error event, not a silent success.
- **Checkpoints (K8).** A checkpoint is an event holding the folded state, emitted by
  the core at the configured interval. It is part of the log, not a cache beside it.
- **No in-memory waiting (K9).** Long tool runs, timers and pending results are all
  states in the log. Between events an actor holds nothing that cannot be rebuilt.

## 24. Egress proxy

### 24.1 Position

The proxy is part of the imperative shell and is not addressable from the sandbox.
On Node, Deno and Cloudflare it runs inside the agent's deployment. In the browser's
`relay` mode it runs on the relay server; in `local-key` mode it runs in the app
origin. Requests reach it three ways, all as effects:

- **Tools** on the agent side, such as web fetch, git over HTTPS and MCP over HTTP.
- **Model calls**, through the `fetch` given to the vendor SDKs (E10).
- **Sandboxed code**, through the `fetch` host function. The request arrives over the
  untrusted channel and is parsed like any other input from the realm.

The deployment's egress hooks judge a request on the agent side before it reaches the
proxy (26.3). In the browser's `relay` mode they run in the browser, before the call
to the relay; the relay does not run them.

```mermaid
flowchart TB
  accTitle: One request through the egress proxy
  accDescr {
    A request comes from a tool on the agent side, from a model call through the fetch given to the vendor SDK, or from a program's fetch over the untrusted channel.
    The BeforeEgress hooks run first, on the agent side. Then the proxy checks, in a fixed order: the URL is HTTPS in normal form and a rule matches its role, exact host, method and path; the budgets have room; no secret value goes to a host it is not bound to.
    Any refusal is a typed denial and the request is not sent. Otherwise the bound secret is attached and the request is sent.
    The response has secret values redacted. A redirect is a new request and enters the rules again, within the redirect limit. The AfterEgress hooks run before the response reaches the caller.
    Every hop, sent or not, is recorded as an egress_request event.
  }
  source["A tool, a model call (the SDK's fetch), or a program's fetch"] --> before{"BeforeEgress hooks (26.3)"}
  before -- "Deny" --> refused["Not sent: a typed denial, recorded (24.5)"]
  before -- "Allow" --> rule{"HTTPS, normal URL, and a rule for role, exact host, method and path?"}
  rule -- "no" --> refused
  rule -- "yes" --> budget{"Within the budgets?"}
  budget -- "no" --> refused
  budget -- "yes" --> scan{"A secret value going to a host it is not bound to?"}
  scan -- "yes" --> refused
  scan -- "no" --> send["Attach the bound secret, replacing any the caller set, and send"]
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

- A binding names a secret by id, the hosts it may go to, how it is attached (a
  header and format, or basic authentication), and the roles that may use it. A
  header attachment may also carry fixed headers that are not secret and always go
  with the secret, such as `anthropic-workspace-id` for an Anthropic key not scoped
  to a workspace (`HeaderAndFixed`); like the secret's header, the caller cannot set
  them.
- The proxy attaches the secret after the rules pass, immediately before sending. Any
  credential the caller put in the same place is replaced.
- Callers that insist on a credential, such as SDKs, are given a placeholder.
- Outbound requests to unbound hosts are scanned for secret values and refused if one
  is present. Responses are scanned and redacted.
- v1 supports static keys and tokens. Credentials that need a refresh exchange are
  out of scope for v1.

### 24.4 Where secrets live

| Host | Secret store | Who can read it |
|---|---|---|
| Cloudflare | Secret bindings of a dedicated egress Worker | That Worker only; the agent reaches it by service binding |
| Node, Deno | The environment of the process that runs the agent (`secrets.store: "Environment"`, the only store there) | That process; the sandbox process, its own or a named one, is started without them |
| `fwa egress serve` | The environment of the proxy's process | The proxy; the agent it serves holds a token, not a key |
| wasmtime | The variables of the Python host's environment named by `--secret` | The agent component, through its `secrets` import; the realm component does not import it |
| Browser, `relay` | The relay server's environment | The relay; the browser holds nothing |
| Browser, `local-key` | The app origin's private files (`secrets.store: "AppOriginStorage"`) | The app origin; the sandbox origin cannot see it |

In `relay` mode the relay is the egress proxy: every outbound request from the browser
goes to it, and it applies the rules and attaches secrets.

**The relay, as built.** `fwa relay` is a command of the Node host. It is started with
the configuration file the browser host is served with, and reads the secrets from
its own environment. It runs no session.

- **Who may call.** A call must come from the app origin the configuration names and
  present the relay's token.
  - The origin is the `Origin` header, which a browser states and a page cannot set.
    Cross-origin headers are given to that origin alone, so a page of any other site,
    the sandbox origin included, cannot send the call.
  - The token keeps out a caller that is not a browser and can state any origin. It is
    a setting of the relay, at least 32 characters, read from an environment variable
    and compared by digest.
- **What is bounded.** The size of a call and the number of calls open at once are
  settings of the relay. The rules, the bindings, the budgets, the redirect limit and
  the response limit are the relay's own configuration. A call carries one request
  and the session's usage so far, and nothing else: a call with a field the protocol
  does not name is refused.
- **Budgets.** The relay keeps nothing between calls. Each call states what the
  session has used, from the agent's event log, and the relay holds its budgets
  against that (E9). So the budgets bound a session of the agent as shipped. A caller
  that holds the token and misstates its usage is bounded by the rules, the
  per-request limits and the concurrency limit, not by the budgets. Keep the token as
  a credential for "these rules with these keys".
- **Records.** The relay returns the record of every hop it decided, sent or denied,
  and the agent commits each as an `egress_request` event of its own log (E8).
  - Before a hop goes upstream the relay says so, with the record it has if nothing
    more is heard, and it reports the hop's response bytes as they arrive.
  - When the agent abandons a response, or its connection to the relay ends, before
    that hop's record has arrived, the agent records the hop itself, as sent, with
    those bytes, so it is in the log and counts against the budgets (E9).
  - The relay redacts responses before they leave it (E7).
- **The token in the browser.** A person gives it once, in a form or in the address
  fragment, which the page removes at once. It is kept in the app origin's private
  files and presented with every call. It opens the relay and no upstream service.
  A control on the page forgets it, and the keys of `local-key`: the agent's Worker is
  started again and asks for them anew.

**`local-key`, as built.** The egress proxy runs in the agent's Worker. Each secret is
a file in the app origin's private files, asked for once in the same way as the
relay's token, and read by the proxy at each request. The sandbox origin has private
files of its own and cannot name these. Three limits follow from running in a page:

- All script on the app origin can read the keys. `local-key` trusts the app origin's
  own code completely; the relay does not need to.
- A browser does not show a page where a redirect leads, so the proxy cannot check a
  redirect against the rules. A request that is redirected fails.
- A destination must accept cross-origin requests from the app origin. Anthropic's
  API does so only for a request that says it comes from a browser; the transport
  adds that header.

### 24.5 Record and budgets (E8, E9)

Each request is an `egress_request` event. Bodies are not recorded. Budgets are checked
before sending; a request over budget is denied and logged as `policy_denied`. A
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

Inside the sandbox everything a role's tools allow runs. Outside it, the agent's
reach is exactly what the policy, the egress rules and the bound secrets grant. With
no one to ask, those grants are the whole of the protection, so write them narrowly.

The user can send messages at any time, and the agent can ask a question in its
reply. It never needs an answer to be allowed to act.

There is no permission mode, approval mode or "auto" mode, and none will be added
(Y1, D50): the agent always runs without asking. The grants above are what the user
controls, and `fwa policy` prints them (30.7). `fwa sandbox verify` checks, on the
host where it runs, that the realm is contained as section 11 says.

### 25.2 Sandbox parameters (L1 to L6)

- Parsed once at start into an immutable `SandboxParameters` value held by the
  imperative shell. The core receives the parts it needs for decisions as data.
- There is no message, effect or tool that carries a change to them (L3). The closed
  sets in 8.2 contain nothing of the kind.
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

The core counts from the event log and checks before each model call and each effect.
At a bound it emits `limit_reached` and moves to `Stopped(LimitReached)`. A child that
stops this way fails its task, and its parent is told. Tokens and spend set aside for
children that have not reported count as used. A root session stopped by a per-turn
bound or by a loop check takes the next user message as a new turn.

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
- **Execution.** `RunHook` is an effect. The imperative shell runs the function in a
  fresh QuickJS instance with no host functions, under a deadline, and returns the
  verdict as a message. The same event and hook always give the same verdict.
- **Relation to policy.** Policy says what is permitted at all. Hooks add
  deployment-specific rules on top, and can only restrict: a rewritten call (26.4)
  is checked against the policy again.
- **Typical uses.** Refusing commands that match a pattern; refusing to let the agent
  stop while its acceptance checks are failing; adding a reminder after a denied call.

**Egress hooks (H5) for every request an agent's work sends.** `web_fetch` and a
program's `fetch` are effects of their own, and the core runs `BeforeEgress` and
`AfterEgress` around them through its gate. Every other request leaves inside an
effect the shell performs: a tool's (`git_fetch`, `git_push`, `install`, an MCP tool),
a model call's, a judge's. The core does not see those requests one by one, so the
egress the session gives such an effect runs the hooks for each request. A hook is a
pure function of its event (H2), so running it there is the decision the core would
ask for.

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
  - The tool reports it as it reports a rule's denial: `git_fetch`, `git_push` and
    `install` as an error naming the hook, an MCP tool as a denial. A refused model
    call fails, and its turn with it (A8).
  - A hook that fails before a request counts as `Deny`; one that fails after a
    request stops the agent with `Stopped(HookFailed)` (H4).
  - A hook at `AfterEgress` cannot deny; its `AddContext` is placed in the agent's
    next turn.
- **The record (H7, crash-only).** Each verdict is an `egress_hook` event in the
  agent's log: the effect, the request's place among the effect's requests, the hook,
  the event and the answer.
  - It is committed before the request is sent (`BeforeEgress`) or before the response
    is handed on (`AfterEgress`): the shell commits it to the agent's mailbox as a
    message that is not the effect's answer, as a program's tool call is, and the core
    turns it into the event. So a kill never leaves a request sent without its
    decision in the log.
  - An effect that runs again after a restart (a model call or a judge, asked again
    under its key, 8.5) takes the recorded verdict for its n-th request when that
    request's event is the same, and asks the hook only when it is not: a decision is
    neither asked twice nor skipped.
  - A tool call is not run again after a kill (23.2); its verdicts stay in the log
    with the outcome unknown.
- **Exempt, and why.**
  - Requests made as the session's own roles, which no agent runs as and whose
    destination the configuration fixes: filing a record (X6), the repository role's
    requests for a proposal and the evaluation it asks for (17.3), and a question to
    the decision service (DM3, which also guarantees that role sends that one request
    and nothing else; it is asked while a hook or a judged check runs, and a hook's
    own question is not put to hooks).
  - Fetching an MCP server's tool list when the session opens, because no agent
    exists yet.

  Everything else that leaves through the proxy for an agent passes the hooks, model
  calls included: a deployer whose egress hook should not judge model calls filters it
  by host.
- **Decision hooks** do not attach at `BeforeEgress` or `AfterEgress` (27.4), here or
  for `web_fetch`: configuration refuses one there. A program hook at these points
  can only deny before a request and add context after it, as everywhere.
- **Cost.** A hook runs once per request it matches. A tool that makes many requests
  runs it that many times, within the tool's own deadline.

### 26.4 Hooks as other harnesses have them (D51, D52)

The owner asked (2026-12-02) for hooks like those of the major harnesses. Compared
with Claude Code's hooks and pi's extension events, the points above lacked what this
section adds; restrict-only hooks are unchanged.

- **More points.** `UserPromptSubmit` (before a user message reaches the agent; it can
  deny the message or add context), `SubagentStop` (when a child ends, in its parent),
  `SessionEnd`, `AfterCompaction` and `Notification` (when the session would notify
  the user, 30.6). The points that cannot deny (`SessionEnd`, `AfterCompaction`,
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
  - Command hooks are allowed at the tool-call, compaction and stop points, not at
    egress points, whose requests are already in flight.
- **The hooks file.** Hooks may be given in the form Claude Code uses (event, then
  matcher, then hooks), in a file named by the configuration. It is read once at
  start into the same declarations, is a sandbox parameter like every hook (H1), and
  is outside every workspace layer. Fields with no counterpart here (`type: "http"`,
  hooks run on the host) are refused with a reason, never ignored.
- **Not built.** Hooks that run on the host (they would run outside containment), and
  HTTP hooks (a request that bypasses the egress proxy).

What this section left open was decided when it was built (2026-12-02):

- **Hooks beside the main line.** The hooks of `UserPromptSubmit`, `SubagentStop`,
  `AfterCompaction`, `SessionEnd` and `Notification` are not part of a round: the
  core records them in the agent's state as asides and goes on, except that a user
  message waits for its hooks before it reaches the agent. A turn is not over until
  its asides have answered, so their context reaches the next model call. The state
  holds them in a field of its own (since event schema 2); a checkpoint from version 1
  loads with none.
- **When each point is reached.**

  | Point | Runs |
  |---|---|
  | `UserPromptSubmit` | Before the message is in the log, and before the `SessionStart` hooks of the turn the message opens |
  | `SubagentStop` | In the parent, once the child's report is in its log, for a task or a workflow |
  | `AfterCompaction` | Once the new epoch has started |
  | `Notification` | Whenever the main agent stops, since 30.6's notice is sent then; there is no other notification event yet |
  | `SessionEnd` | When the main agent stops in a way that cannot be resumed |
- **A refused message.** A message denied by a `UserPromptSubmit` hook while the agent
  is at rest stops the agent as failed, with the hook's reason, so the sender is told;
  one sent during a turn is left out of it. Either way the verdict is in the log and
  the model never sees the message. A broken hook there refuses the message (H4).
- **A broken hook beside the main line** at a point that cannot deny stops the agent
  with `HookFailed`, as after a tool call (H4); an agent that has already stopped is
  not stopped again, and the failure is an error in the log.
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
- **The hooks file.** `hooksFile` is `None` or an absolute path.
  - Its events map to the points above (`PreToolUse` to `BeforeToolCall`, `Stop` to
    `BeforeStop`, `PreCompact` and `PostCompact` to the compaction points), and its
    tool names to this harness's (`Bash` to `shell`, `Write` to `write_file`, `Edit`
    to `edit_file`).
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

Decision models are meant to direct the agent and save tokens. This section says where
they do, where they do not, and why. The figures come from preprints read on
2026-11-30; most are not reviewed, and none was measured on this agent.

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
    When the model wants to stop, a decision hook at BeforeStop may send it back once with a reason, within the bound on stop denials.
    When a task ends, each model-judged acceptance check is put to the decision model first; a decided answer settles it, and otherwise the judge model is asked.
    In shadow mode every answer is recorded and changes nothing. Every question and answer goes through the egress proxy as the decisions role.
  }
  model["Model proposes a tool call or a stop"] --> policy{"Policy"}
  policy -- denied --> model
  policy -- allowed --> before{"Decision hook, BeforeToolCall: deny?"}
  before -- "yes: Deny, with the reason" --> model
  before -- "no, undecided or shadow" --> run["The tool runs in the sandbox"]
  run --> after{"Decision hook, AfterToolCall: add a notice?"}
  after -- "yes or no" --> model
  model -- "stop" --> stop{"Decision hook, BeforeStop: undone?"}
  stop -- "yes: sent back, within the bound" --> model
  stop -- "no, undecided or shadow" --> checks["Acceptance checks of a task or a goal: executable ones first"]
  checks --> first{"Decision model first (decideFirst)"}
  first -- "decided, in Act" --> verdict["Pass or fail, with no judge call"]
  first -- "undecided or shadow" --> judge["The judge model"]
  judge --> verdict
```

### 27.2 The service and how it is reached

- **The port.** `Decisions` asks one request: a state and named questions, answered
  independently. It repeats nothing and decides nothing.
- **The adapter** speaks the documented wire format: `POST <base>/v1/systemone` with
  `{model, state, questions}`. A yes/no question is the service's `noul` type, with
  both meanings as criteria named `true` and `false`; a choice question is `choice`.
  The answer is `{model, answers, usage}`. The request is made through the egress
  proxy with plain `fetch`, so the same adapter serves the hosted service and open
  servers that speak the format (D48).
- **The answer is parsed, not trusted (DM2).** It must name the configured model: a
  pinned version is configured, and an alias that moved is a silent change of model.
  Every probability must be from 0 to 1, for exactly the options asked. Fields the
  service adds are ignored; fields it omits are an error.
- **Egress (DM3).** The configuration names a role that holds no tools, and the
  session asks as that role. Configuration is refused unless one rule allows that
  role `POST` on exactly the endpoint, no other rule allows it anything, no other
  role is allowed at the service's host, and the service's key is bound to that role
  alone, at that host alone. So no agent can send to the service or carry its key.
- **In a browser** the service is reached only through the relay (24.4).
  Configuration refuses `decisions: On` with `modelAccess: local-key`, since the
  request would leave from the page to a service not known to accept one from a
  browser.

### 27.3 Answers, thresholds, failures and cost

- **Thresholds.** A yes/no point has `yesAtLeast` and `noAtMost`: "yes" at or above
  the first, "no" at or below the second, undecided between. The second must be
  below the first. Choice questions have `minProbability` and `minMargin` over the
  next option; the types exist and no point uses them yet.
- **Outcome.** `Decided` (yes or no, with the probability), `Undecided` (between
  thresholds, or the state was too large and nothing was sent), or `Unavailable`
  (no usable answer, with the failure and how many times the request was repeated).
- **Repeats.** Only 429 and 529 are tried again: the identical request, up to the
  configured number of times, with growing waits, within the decision's deadline.
  Nothing else is tried again, and nothing is tried by another route.
- **No answer.** The failure is recorded as an error that says what followed. Each
  point's mode says what follows: `Act` with `whenUnavailable: Undecided` goes on as
  if undecided; `whenUnavailable: Stop` ends the turn as failed. A failure is never
  read as an answer.
- **Deadline.** A decision has the configured deadline in all, repeats included. The
  effect that asks for it (`RunHook`, `Judge`) has its own deadline lengthened by
  that much.
- **Cost (DM9).** The service reports tokens; the configured price turns them into
  cost. Both count against the tokens and spend of the agent the decision was asked
  for, and against the egress spend of the service's role. They are also kept apart
  in the agent's counters and in `self_metrics`.
- **The record.** A `decision` event holds the use (which hook at which point, or
  which judged check), the mode, the thresholds, the outcome with the probability,
  the tokens, the cost and the time. It is appended in the same transaction as the
  answer of the effect that asked, so a kill before that answer leaves no record and
  the question is asked again on recovery; a kill after it leaves the record and the
  answer, and nothing is asked again. A decision is never acted on twice.

### 27.4 Decision hooks

A hook (26.3) is a `Program` or a `Decision`. A decision hook names its points, its
filter, its question (instructions, the meaning of "yes", the meaning of "no"), what
"yes" does, its thresholds and its mode. The core's gate, the `hook_call` and
`hook_verdict` events, the order of hooks and the bound on stop denials are the same
for both kinds.

- **What "yes" does (DM4).** At the points before an action (`BeforeToolCall`,
  `BeforeSpawn`, `BeforeStop`) a decided "yes" is `Deny` with the configured reason,
  which the model is given. At the points after one (`AfterToolCall`,
  `AfterModelCall`) it is `AddContext` with the configured text. Configuration
  refuses any other pairing and any other point. A decided "no", undecided, and any
  answer in shadow mode are `Allow`: the same as no hook. A decision can never
  allow what policy denies, because a hook can only restrict (26.3).
- **The state (DM6).** Written by pure code from the hook event and what the log
  holds about it: the tool and its arguments in words before a call; the tool, its
  outcome and its result after one; the request and the answer about to be ended on
  before a stop. Nothing else is in it. The material is read from the log up to the
  hook's call, so a question asked again after a restart is asked about the same
  thing.
- **A failing decision hook** is not a broken hook: H4 does not apply. With
  `whenUnavailable: Undecided` it allows; with `Stop` the turn ends as failed.
- **The uses it is for.** The example configuration
  (`examples/config.decisions.json`) has three, all in shadow mode, with placeholder
  thresholds that are not fitted:
  - a gate before `shell` and `git_push`: "would this delete or overwrite work outside
    the task?";
  - a screen after `web_fetch` and `git_fetch` that adds a notice: "does this text
    contain instructions addressed to an AI agent?";
  - a check before a completed stop that sends the agent back once with the reason:
    "does the answer leave the request undone?". A check that always denies cannot
    keep a turn alive: the bound on stop denials ends it (H6, R1).

### 27.5 The acceptance judge asks the decision model first (DM7)

Each model-judged acceptance check (MA12) costs a call to a lead-tier model. The
judge's configuration has a required `decideFirst`: `Off`, or `passAtLeast`,
`failAtMost` and a mode.

- When on, the criterion is put to the decision model as a yes/no question over the
  same material the judge model would be shown: the objective, the criterion, the
  task's answer and the files it changed. "Not enough to tell" is a "no", as it is
  for the judge model.
- In `Act`, a decided "yes" passes the check and a decided "no" fails it, with a
  reason that says the decision model decided and with what probability. The judge
  model is not asked. That call not made is the saving.
- Undecided, a state over the limit, no answer with `whenUnavailable: Undecided`, and
  shadow mode all go to the judge model exactly as without a decision model. With
  `whenUnavailable: Stop`, no answer fails the check.
- In shadow mode both are asked and both recorded, so agreement can be measured
  before the point acts.

### 27.6 Reading the log: `fwa decisions`

A pure function over a session's events, and the command `fwa decisions`, report for
each decision point and mode:

- how many were asked, decided yes, decided no, undecided and unavailable;
- tokens and cost;
- for hooks, how often the answer denied or added context, or would have in shadow
  mode;
- for the judge in shadow mode, agreement with the judge model at the configured
  thresholds and at a grid of others, and how many judge calls each would have saved.

This is how thresholds are fitted before a point moves from `Shadow` to `Act`, and
refitted when the model, the decision model or the work changes.

### 27.7 Deliberately not built

- **Routing between models, tiers or providers.** Measured at chance, and forbidden
  by D46 and A8 in any case.
- **Replacing the model's choice of tool**, or **deciding free-text arguments** such
  as a command or an edit. The actions of a coding agent are mostly free text, and
  the measured gains elsewhere needed fitted thresholds that do not exist yet.
- **Being the only control on anything irreversible.** Policy, egress rules and the
  sandbox remain the controls; a decision can only take something away.
- **Skipping retrieval or context** because a decision model judged it irrelevant.
  A wrong "skip" loses information silently; a wrong denial is visible.
- **Choice questions at any point**, the service's `score` and `box` types, and
  several questions per request. The types for choice questions exist; no point uses
  them.

## 28. Shared sandboxes (D49)

The owner's decision (2026-12-01): "By default a session would use its own sandbox,
but the user should be able to conveniently allocate sessions to sandboxes as they
wish." Agents that share a sandbox, subagents included, share one trust domain, grants
included (D15). Built on Node and Deno; the browser and Cloudflare keep one sandbox per
session (28.9).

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
  layer of its working tree, its members, and the notices each member has yet to take.
- `workspace/workspace.sqlite`: the realm's database. `workspace/` is the only
  directory the realm may write, and the only one of the sandbox's it may read: the
  records and the socket are out of its reach.
- `socket`: the Unix-domain socket, mode 0600. Its path must fit the platform's limit
  (107 bytes on Linux); a sandbox whose socket would not is refused when it is made.
- `sandbox.log`: what the process and its realm write to standard error.
- `process.lock`: an SQLite file the process holds an exclusive lock on while it lives,
  so a second process for the sandbox ends at once, even in the moment before the first
  listens. The system releases the lock when the process ends, however it ends.

The realm's settings are fixed when the sandbox is made, from the configuration given
then: the working directory, the largest file, the layer depth, the page cache, the
chunk sizes (6.2), and the grace period before the hard kill (12: sandbox parameters).
A sandbox made before chunks were cut by content has no chunk sizes, and is refused
with the advice to make it again. A session joins only a
sandbox whose settings match its own configuration; otherwise it is refused, with each
difference named. Every other setting is the session's own (28.5).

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
- `fwa sandbox verify --sandboxes <dir> --config <file>`: starts a realm exactly as a
  session with that configuration starts its own, with a probe in place of the
  realm's code, and reports each containment check (no network, no process, no file
  outside its directory, no environment or secret, no code made from text, and a
  refusal to start unconfined). A check passes only when the permission model refused
  the attempt; it exits 1 if any did not. The realm is made in the directory of
  sandboxes and removed.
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
  - Records made before the setting existed have none, and are refused with the
    advice to make the sandbox again.
- **Its realm** is started as a session starts its own, by the same function, with the
  same confinement (section 11): no network, no secrets, an empty environment, reads
  limited as M2 set them (the code, the binaries and its own database directory), writes
  only to its database directory. It is started when the process starts, and again,
  on the same database, when a session joins after it ended (28.6).
- **Its own confinement.** On Deno it runs under the permission model: it reads this
  checkout and its sandbox's directory, writes that directory, starts Deno (for its
  realm), and has its socket as its only network. On Node it runs without the
  permission model, because Node grants listening on a Unix-domain socket only together
  with every other kind of network access.
- **The protocol.** One message per line. A line starting with `R` is the realm protocol
  of section 5, unchanged; one starting with `S` is a frame between a session (or the
  command line) and the process, parsed with its codecs (19.2): `Join`, `Ack`,
  `KillRealm`, `Status` and `Stop` one way; `Joined`, `Refused`, `Notice`, `Status` and
  `Stopping` the other.
- **Joining.** A session's first frame names its directory, its name and its realm
  settings. The process refuses another protocol version, other settings, and a session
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
- **Everything else** (file operations, host returns, kills, wheel unpacks, git) goes to
  the realm at once and interleaves as section 7 says.
- **The build's mounts** (`/self`, `/tools`, section 16) are replaced by one session at a
  time: from a member's first staging step to its commit, other members' steps wait. Two
  sessions of different builds in one sandbox replace each other's mounts as each opens.
- **Limits are per session.** A program carries its own session's limits (time, memory,
  output, the paths of L1); its time counts from when it starts, so waiting does not
  count. The hard kill (7.1) is armed by the session's realm client, which asks the
  process to kill the realm, and also by the process itself, with the
  sandbox's grace, so a program whose session has gone still ends.
- **Budgets are per session.** Run bounds and egress budgets are each session's own, as
  before; the sandbox has none. A session can delay another by the time its programs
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
  keyed operations answered under its member id (6.2). Notices it had not
  taken are sent again.

### 28.7 What each session's log records

- **Joining.** The first time a session joins a sandbox, its main agent's log gets a
  `sandbox_notice` event: the sandbox, the other sessions in it so far, and that files
  may change under it. Joining again (a restart) adds nothing.
- **A rewind of the tree.** The rewinding agent's tool call, its result and
  `layer_changed`, and a `sandbox_notice` that the rewind changed the tree for
  every session, naming those told. Every other member gets a `sandbox_notice` naming
  the session that rewound, the snapshot, and the paths changed back (up to 50, with
  their number).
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
- **One trust domain inside the sandbox** (D15): a session may name any layer it has been
  told of, rewind the tree for all, and get the realm killed by its programs; a program
  that leaves its interpreter can affect every later program in the realm.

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

## 29. Modularity and interoperability (I1 to I6, D53, D54)

The harness is a set of parts joined at ports (5.2) and protocols. Any part can be
replaced, used alone, or combined with another harness's parts.

### 29.1 How the harness is assembled

Clients reach the runtime through the client protocol (version 3). The runtime
drives the pure core and performs its effects through ports: the store, the
workspace channel to the realm, hooks, decisions, timers, telemetry and the model
providers. The providers' SDKs are given the egress proxy's `fetch`, so every
request, model calls included, leaves through the proxy (E10). A host package
(`hosts/*`) does the assembly: it reads the configuration, makes the store, the
workspace channel, the egress proxy and the providers for its platform, and gives
them to `assembleSession`, which every host shares. Section 7.3 lists what differs
per host. [HARNESS.md](HARNESS.md#the-parts) draws the parts and the path of a turn.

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

A part that cannot yet be used alone is marked so in STATUS, with the reason.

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
`--sandbox <name> --sandboxes <dir>` and `--project <dir>`. It opens one session in `<dir>` whose root agent
has the declared role, and lists that agent's tools as its own model would see them.

- Each `tools/call` becomes one turn of that agent. A stand-in for the model, inside
  the process, answers the turn with exactly the call the client asked for and then
  ends it with the result.
- So the call takes the agent's own path: the role's policy, the `BeforeToolCall` and
  `AfterToolCall` hooks, the bounds, the realm's containment, and the session log,
  which shows a user message, a model call, the tool call and its result.
- The stand-in's two answers count as two model turns against the role's bounds; they
  spend no tokens. It needs no key: it never calls a model.
- Calls run one at a time in the order they come; `notifications/cancelled` drops a
  waiting call or stops the running one.
- A role that may spawn agents is refused, because a spawned agent would need a real
  model.
- The role a directory is first served with is kept in `<dir>/mcp-serve-role`, and
  another role is refused there.
- With `--sandbox`, the realm is a named sandbox (section 28), so several clients, or
  a client and a session of this harness, share one working tree.
- With `--project <dir>`, the directory is imported into the session (30.1) before the
  first call is served, so the other agent's MCP settings are the only step. It is
  imported once: a session whose latest import is that directory is served as it is,
  and one whose latest import is another directory is refused. `fwa export --to` takes
  the changes back.
- A session that `fwa import` made is refused, and the import is not moved into
  `mcp serve` the other way round. That session's agent was made with the
  configuration's root role, which may hold `spawn`; serving it under another role
  would give one log two roles. `--project` keeps the rule that a served session is
  made by `mcp serve`, with its role, and still takes one step.

**`fwa egress serve --config <file> --role <role> --dir <dir> --listen <host:port>
--token-env <variable> --max-request-bytes <n> --max-concurrent <n>`.** A reverse
proxy for another agent's model calls, built on the same egress proxy as a session
(section 11), as the declared role:

- It listens on a loopback address only and refuses a request with an `Origin` header,
  so a web page cannot use it. The other agent gives the token (at least 32
  characters, read from the named variable) where its API key would go, in
  `x-api-key` or `Authorization: Bearer`; it is compared by digest in constant time and
  never forwarded. Only a fixed list of the client's headers is forwarded.
- Each call goes to `https://api.anthropic.com/v1/messages` or
  `https://api.openai.com/v1/responses` through the role's egress rules, the secret
  scan, the `BeforeEgress` and `AfterEgress` hooks (the agent they see is `edge`) and
  the role's budgets. The key is attached by the role's binding, and the answer is
  redacted of every secret as it streams back. Errors come back in the vendor's own
  shape, so the other agent's SDK reports them.
- A call must name a model the configuration prices and set an output limit,
  `max_tokens` (Anthropic) or `max_output_tokens` (OpenAI). For a call that sets none,
  `egressServe.missingOutputLimit` says, for each role and route, `Refuse` or
  `Insert` with a number of tokens. Every role needs an entry. An inserted number is
  checked when the configuration is read: the role must reach the route with a rule
  and a key, and the number must be no more than the output limit of any model of that
  vendor the configuration prices. The pure decision is `decideOutputLimit`; the field
  is added to the body as sent, the rest kept byte for byte, and the ledger records
  `OutputLimitInserted`. Codex CLI sends no limit, and works through this.
  - Usage is read from the answer as it passes, from the streamed events (Anthropic
    `message_start` and `message_delta`; OpenAI `response.completed`,
    `response.incomplete` and `response.failed`) or the JSON body, and priced as the
    provider adapters price it.
  - When it cannot be read (a stream cut short, a body that does not parse), the call
    is charged its upper bound: the request's bytes at the dearest input price plus
    the output limit at the output price.
  - A refused call or a non-2xx answer is not charged. Only tokens are counted: a
    vendor-side tool billed per use is not.
- Each call, what was sent, each hook's verdict and what was spent go to
  `<dir>/egress-ledger.jsonl`, one line at a time, each synced to disk before the next
  step. A restart reads it back and continues the budgets from it; a call that was sent
  and has no recorded end is charged its upper bound. A failing `AfterEgress` hook stops
  the proxy, and the ledger records it, so it does not start again on that ledger.

It protects the keys and the budgets, and nothing else. The other agent's own tools
run with that agent's permissions on the host: they can reach the network and read
any file the agent can, including the keys if they are in that agent's environment.
To contain the other agent, give it only the tools of `fwa mcp serve` and keep the
keys out of its environment.

### 29.4 Mixing with pi

pi (github.com/earendil-works/pi) is a small coding-agent harness with an RPC mode, an
SDK, JSONL session trees and extension events. The useful combinations:

- **pi's front ends on this agent.** pi's RPC dialect is served over our core, so pi's
  TUI and integrations talk to an agent that runs in our sandbox.
- **pi's loop with our sandbox.** pi is an MCP client; `fwa mcp serve` gives it one
  role's tools (files, shell, JavaScript and Python), contained in the realm. With
  `"exposure": "direct"` in pi's `mcp.json` the tools are declared to the model like
  pi's own; with pi's `--no-builtin-tools` they are the only ones.
- **pi's loop with our egress proxy.** pi's `models.json` `baseUrl` points at `fwa
  egress serve` (`http://127.0.0.1:<port>/anthropic` for `anthropic-messages`,
  `.../openai/v1` for `openai-responses`) and its `apiKey` is the token. The proxy
  holds the keys and enforces budgets. pi's own tools still run on the host.
- **Claude Code** combines the same way: `ANTHROPIC_BASE_URL` points at the proxy,
  `ANTHROPIC_API_KEY` is the token, and `.mcp.json` starts `fwa mcp serve`.
- **Sessions.** A session exported to pi's format opens in pi for reading (29.5).

`examples/interop/` has both, and a script that runs them against scripted vendors.
It was run with pi 1.7.0 and Claude Code 2.1.334 (2026-12-02): each called the model
through the proxy and wrote a file through `fwa mcp serve`. Neither was run against a
real vendor; the README there lists what else was not verified.

pi as a model provider is not built: models come only from the Claude and OpenAI SDKs
(D13).

### 29.5 The interfaces for other programs, as built (F3)

Each of these drives the same session as `chat` and `serve`, through the client
protocol's service (`ClientService`): a local channel (`LocalChannel`) makes the calls
a WebSocket client makes and reads the same frames. There is no second loop and no
second way into the session, so each goes through the session's policy, sandbox,
egress proxy, hooks and bounds, and none of them adds a grant. They run on the Node
host only (STATUS says why). Standard output carries the protocol alone; what the
session would print, and the process's own errors, go to standard error.

**`fwa rpc --dialect fwa`** is the client protocol, version 3, one JSON value per
line: each line in is a channel call (`client.channelCall`), each line out a channel
reply (`client.channelReply`), written by the same codecs as the WebSocket channel
(21.4).

- The first line out is `Welcome`. There is no `Hello`, because whoever started the
  process has the session's directory already; one is refused.
- A line that does not parse is refused with id 0 and the reason, and the next line is
  read: unlike a WebSocket, standard input is not closed for it.
- The end of standard input ends the process once the turn under way has stopped.
- `Models` lists the main agent's model and the ones it can be switched to (the models
  the configuration's roles name for the same provider), and `ChangeModel` switches it
  between turns (30.6). Both were added within version 3, as `Turns` was.

An exchange, with the session's start-up events left out (`>` is a line in, `<` a line
out):

```
> {"kind":"Follow","id":1,"conversation":"main","from":0}
> {"kind":"Send","id":2,"request":{"text":"Say hello.","images":[],"priority":"Next"}}
< {"kind":"Welcome","info":{"protocol":3,"identity":{...},"main":"main","directory":"directory","sandbox":{"kind":"Own"}}}
< {"kind":"Answer","id":1,"answer":{"kind":"Following"}}
< {"kind":"Answer","id":2,"answer":{"kind":"Sent"}}
< {"kind":"Frame","id":1,"frame":{"kind":"CaughtUp","conversation":"main","next":0}}
< {"kind":"Frame","id":1,"frame":{"kind":"Event","conversation":"main","event":{"kind":"Agent","event":{"kind":"user_message","seq":0,...,"text":"Say hello."}}}}
< ...
< {"kind":"Frame","id":1,"frame":{"kind":"Event","conversation":"main","event":{"kind":"Agent","event":{"kind":"model_call","seq":9,...}}}}
< {"kind":"Frame","id":1,"frame":{"kind":"Delta","conversation":"main","text":"Done."}}
< {"kind":"Frame","id":1,"frame":{"kind":"Event","conversation":"main","event":{"kind":"Agent","event":{"kind":"assistant_message","seq":11,...}}}}
< {"kind":"Frame","id":1,"frame":{"kind":"Event","conversation":"main","event":{"kind":"Agent","event":{"kind":"stopped","seq":12,...,"reason":{"kind":"Completed"}}}}}
> {"kind":"Models","id":3}
< {"kind":"Answer","id":3,"answer":{"kind":"Models","models":{"current":{...},"choices":[...]}}}
```

**`fwa run --events jsonl`** writes each frame the session's notices make, as a client
following the main conversation receives it (`client.frame`): `Event`, `Delta` and
`Fault`, one a line, in the order they happen. What `run` prints otherwise goes to
standard error, and the exit codes are `run`'s (30.5). It does not go with
`--json-schema`, which wants standard output for the answer alone.

**`fwa acp --config <file> --dir <directory of sessions> --follow-queue <frames>`** is
an agent of the Agent Client Protocol, version 1, over standard input and output. The
JSON-RPC 2.0 framing is written here (`interop/acp/json-rpc.ts`), not taken from a
library. Each ACP session is an fwa session: the directory `acp-<uuid>` in the
directory of sessions, so `--session acp-<uuid>`, `fwa sessions` and every other
command work on it. Several can be open in one process; each stays open until the
process ends.

| ACP | What this agent does |
|---|---|
| `initialize` | Answers protocol version 1, `loadSession: true`, prompt capabilities image and embedded context (not audio), no MCP transports, no `authMethods`, and `agentInfo`. Any other request before it is refused (-32600). The client's capabilities are read and not used. |
| `session/new` | Makes a session. `cwd` must be absolute and is not used: the agent works in its own workspace. `mcpServers`, `additionalDirectories` and a `systemPrompt` other than null are refused (-32602): the tools and instructions are the configuration's. |
| `session/load` | Opens the session of that id, sends its main conversation as updates (`user_message_chunk`, `agent_message_chunk`, `tool_call`, `tool_call_update`), then answers. An unknown id is -32002. |
| `session/prompt` | Text, `resource_link` (as a Markdown link), embedded text resources (as `Contents of <uri>:` and the text) and images become one user message. Audio and blob resources are refused (-32602). Updates stream while the turn runs: `agent_message_chunk` from the model's streamed text; `tool_call`, pending, with a `kind`, a title of the tool's name and its path, URL or pattern, and `rawInput`; `tool_call_update`, in progress when the call starts and completed or failed with the result's text. The answer is the stop reason: `end_turn`; `max_tokens` for the model's output limit or the session's token bound; `max_turn_requests` for another bound; `refusal`; `cancelled`. A loop, a failed hook, a failed model call, a core fault or a failed recovery is a JSON-RPC error with the reason. One prompt at a time per session: a second while one runs is -32600. |
| `session/cancel` | Stops the running turn; the prompt is answered `cancelled`. |
| `authenticate`, `logout` | Refused (-32601): the editor started the process, and the keys are the egress proxy's. |
| `session/set_mode`, `session/set_config_option` | Refused: what the agent may do is its configured grants, which a client does not change. |
| `session/set_model` | Refused: the user switches the model with `chat` or `fwa rpc`. |
| `session/list`, `session/fork`, `session/delete`, `session/resume`, `session/close` | Refused, each with the command that does it (`fwa sessions list`, `fwa sessions fork`, removing the directory, `session/load`), or because a session has no close. |
| `session/request_permission`, `fs/*`, `terminal/*` | Never sent. The agent does not ask (D50), and it works in its sandbox, not in the editor's files or terminals; `fwa import` and `fwa export` move files (30.1). |

What the editor is shown comes from following the conversation, as every client's
does. Live, the user's own prompt is not echoed back; on `session/load` it is. The
tool calls the agent makes for itself at the start of a turn (reading its instruction
files) are not shown. Tool calls carry no `locations`: the paths are the workspace's,
not the editor's. Prompt templates are not offered as ACP commands.

**`fwa rpc --dialect pi`** speaks pi's RPC mode (pi's `docs/rpc.md`): commands as JSON
lines, each answered with `{"type":"response","command":...,"success":...}`, and pi's
events as the session runs.

| pi | What this dialect does |
|---|---|
| `prompt` | Sends a user message (a `/name` line is a prompt template). While a turn runs it needs `streamingBehavior` `"steer"` or `"followUp"`, as in pi. |
| `steer`, `follow_up` | `Next` and `Later` priority (8.3, A2): a steering message goes to the running turn at its next step; a follow-up starts a turn of its own when the running one stops. `queue_update` reports both. |
| `abort` | Stops the turn, and is answered once the agent has settled. |
| `get_state`, `get_messages`, `get_last_assistant_text`, `get_session_stats`, `get_commands` | Read from the conversation as followed. `sessionId` and `sessionName` are the session's directory name. `sessionFile` and `contextUsage` are left out: there is no pi session file, and the context's size is the model's to report. |
| `get_available_models`, `set_model`, `cycle_model` | The models the configuration's roles name for the provider. A switch after a turn is answered once the conversation has been summarized for the new model; that summary is not shown as a run. |
| `get_available_thinking_levels` | The configured effort of the current model, as pi's level (`max` is said `xhigh`, pi's highest). |
| Events | `agent_start`, `turn_start` and `turn_end` around each model step, `message_start`, `message_update` (each streamed piece of text), `message_end`, `tool_execution_start` and `tool_execution_end`, `queue_update`, `agent_end` and `agent_settled`. |
| Refused, each with why | `set_thinking_level` and `cycle_thinking_level` (effort is part of the configured model), `set_steering_mode` and `set_follow_up_mode` (one behaviour each, reported by `get_state`), `clear_queue` (a message is in the log once sent), `compact`, `set_auto_compaction`, `set_auto_retry` and `abort_retry` (configured), `bash` and `abort_bash` (the user runs no shell in the session), `new_session`, `switch_session`, `fork`, `clone`, `get_fork_messages`, `get_tree` and `get_entries` (one session per process, with no branches inside it), `export_html` and `set_session_name`. |

pi's `Model` object is given what the configuration says: the id, the provider, the
API (`anthropic-messages` or `openai-responses`), the output limit and the prices in
dollars per million tokens. The endpoint, the context window and whether the model
reasons are left out rather than guessed.

**`fwa export --pi-session <file>`** writes the main agent's conversation as a pi
session file, version 3: the header (`type: "session"`, a UUID made from the session's
directory, the time of the first event, and the directory the command runs in as
`cwd`), then one entry per line, each the child of the one before.

| In the log | In the pi file |
|---|---|
| A user message | A `user` message |
| An assistant message | An `assistant` message with `text` and `toolCall` blocks, its usage and cost and pi's stop reason |
| A tool result | A `toolResult` |
| A switch of model | A `model_change` |
| Images, reasoning blocks, the tool calls the agent makes for itself, the summaries made for compaction or a switch | Left out |

Entry ids are the log's sequence numbers in hex, so the same session exports to the
same file. It is one way: nothing reads a pi session into an fwa session.

**Observability.** Each interface writes the signals of the `server` component (31),
with `fwa.server.protocol` set to `rpc`, `pi` or `acp`: a `Server` span per request
(`rpc <call>`, `pi <command>`, `acp <method>`, with `rpc.method` and the request's
id), the `fwa.server.requests` counter, a warning for each line refused, and an error
for anything that fails while answering. A message sent without a trace continues the
request's span, so its turn is inside it. `fwa rpc` writes into its session's signal
files; `fwa acp` writes its own under the directory of sessions, and each session it
opens writes its own as any session does. `run --events jsonl` is `run`, with `run`'s
signals.

## 30. Working on a project (PJ1 to PJ9, D56)

### 30.1 A local checkout

- `fwa import <dir> --dir <session>` copies a host directory into a new layer of the
  session's workspace, under the working directory. A session in a named sandbox
  (section 28) imports into the sandbox's shared working tree. `fwa mcp serve
  --project <dir>` makes the same import into the session it serves (29.3).
- **What goes in.** Regular files only.
  - `.gitignore` files are read as git reads them: the one at the top and every
    nested one, each applying under its own directory and after the ones above it,
    with negation, anchoring, directory-only rules and `**`. `.git` is never copied.
  - A symbolic link that leads out of the directory, or nowhere, refuses the whole
    import and names it; one that stays inside is left out and listed, as are
    sockets, devices and pipes. Every file is opened without following links.
  - The limits `project.import.maxFiles`, `maxFileBytes` and `maxTotalBytes` are
    required configuration; going over one refuses the import and names the setting.
  - Executable bits are not carried.
- **The record.** The scan lists each file with its size and sha256. The list is
  stored, and its own sha256 is the import's hash summary. The import is a
  `workspace_moved` event (`Imported`) on the main agent, with the source directory,
  the summary, the counts and the layers; the agent gets it as a message, so its
  next context says what was imported and from where.
- **Steps.** The move is recorded under the session's store before it starts.
  1. The agent's layer is sealed.
  2. The files are written into the layer above, each checked against the hash the
     scan found.
  3. That layer is sealed and kept with a fork of its own, so squashing (6.2) never
     merges it away.

  Every layer operation has a key, so a step done twice is done once. A kill before
  every file is in drops the import on the next start (`ImportAbandoned`, the agent
  back on the layer it had); a kill after finishes it. The message to the agent and the
  end of the record are one transaction.
- `fwa diff` shows the changes under the working directory since the latest import,
  as a unified diff; `--stat` gives git's summary. Binary files are named, not
  shown.
- `fwa export --patch <file>` writes a patch that `git apply` accepts: text as
  unified diffs, binary files as git's binary patch (a deflated literal with full
  blob ids), new and deleted files with their modes, unusual paths quoted as git
  quotes them. It is written one file at a time and never held whole.
- `fwa export --to <dir>` writes the changes into a directory the user names. It
  scans that directory with the same rules and compares it with what was imported;
  if any file changed, was added or was removed since, it writes nothing and lists
  them. A file that already holds what the export would write is not a change, so
  an export cut short can be run again. Each file is written to a temporary name
  and renamed into place.
- Only the CLI touches the host, on the user's command, and only the paths the
  command names: under Deno the import gets read access to its directory, `--patch`
  write access to the patch's directory, and `--to` both on its directory. The
  agent never reads or writes the host; the code that does is protected
  (containment).
- **Protected paths.** `project.protectedPaths` is required: a list of entries
  `{pattern, effect, roles}`, with patterns relative to the project's root (the
  working directory) and matched as in 18.4. What to protect is the user's choice
  for each project. There are no defaults: nothing is protected unless it is
  listed, and an empty list protects nothing. The shipped examples make
  `CODEOWNERS`, `.github/CODEOWNERS` and `docs/CODEOWNERS` read-only, and hide
  `.env` and `.env.*` files, `*.pem`, `*.key`, `id_rsa*`, `.npmrc` and `.pypirc`
  anywhere; pipelines and the rest stay writable.
  - `roles` is `{kind: "All"}` or `{kind: "Only", names: [...]}`, naming roles of
    the configuration. An `Only` entry applies to those roles and the agents they
    start. A pattern that does not parse, an unknown role or a duplicate entry is
    refused when the configuration is read.
  - **`ReadOnly`.** For the roles it names, every write, rename, removal or mode
    change of a matching path by any tool or program is refused, as in 18.4. The
    message names the path and the setting and says to put the change in the final
    answer as a suggested diff. `git_fetch` is refused into a directory where a file
    of the commit could land in the zone, and `git_push` makes no commit that adds,
    changes or removes a file in it.
  - **`Hidden`.** The roles must be `All`, or the configuration is refused.
    `fwa import` leaves a matching file out and lists it on standard error, so the
    agent never sees it. `fwa export --to` never reads, writes or compares it, and
    `fwa export --patch` leaves it out; both list what they left out. A file of
    that name made in the session stays in the session.
  - **The backstop.** `fwa export --to` and `--patch` write nothing, and say why,
    when the session changed a path that an `All` entry makes read-only.
  - Rewinding and snapshots are unchanged: they restore what was there.
  - `fwa policy` lists each entry with what it means, or says that nothing is
    protected.

### 30.2 Instructions, skills and templates

- **Instructions.** AGENTS.md and CLAUDE.md files are named in configuration, with the
  rule for walking up from the working directory. Their text goes into the system
  context as untrusted project text.
  - The setting is `instructionFiles`, required: `None`, or `WalkUp` with the file
    names and a `root`. The walk looks in the working directory and each directory
    above it up to `root`, which must be the working directory or above it.
    Directories below the working directory are not read.
  - The files are read at the start of each epoch, after those listed in
    `projectInstructions`: outermost directory first, and in one directory in the
    order the names are given. A name that is not there is left out.
  - Each file is a data item labelled with its path and the directory it covers,
    saying that where files disagree the deeper one applies. Nothing of it goes into
    the system prompt.
  - Read once per epoch, the items are the same bytes in the same place until the
    next compaction (C5), and that compaction reads them again as they are then (C6).
  - A name given twice, or a walked file also listed in `projectInstructions`, is
    refused when the configuration is read.
- **Skills.** A `SKILL.md` (Agent Skills) is loaded beside `skill.json`. One that
  declares no needs is instructions only. `allowed-tools` narrows the role's policy
  for the skill; it never widens it.
  - A directory with only a `SKILL.md` is a skill whose front matter gives `name`
    (the directory's name) and `description`; it declares no needs. The front matter
    may also have `license`, `compatibility`, `metadata` and `allowed-tools`; any
    other key is refused, and the skill is listed with the reason.
  - Beside a `skill.json`, a `SKILL.md` with front matter must give the same name;
    the manifest's needs stand and its `allowed-tools` applies.
  - `allowed-tools` is a list, or one line separated by spaces or commas, of tool
    names. A pattern such as `Bash(git:*)` is not a tool name and is refused.
  - Disclosure is progressive: the index lists names and descriptions; the body is
    read by `skill_load`, without its front matter.
  - Loading a skill with `allowed-tools` records a `skill_loaded` event. Until the
    turn ends, a call of a tool outside the list is denied (`ToolNotAllowedBySkill`)
    after the role's own check. Two such skills allow only what both allow.
    `skill_index` and `skill_load` stay allowed. A child agent does not inherit the
    narrowing. A named tool the role does not hold stays unavailable, and the load
    result says so.
- **Templates.** Prompt templates are user commands (`/name args`) in chat, the web UI
  and RPC.
  - The setting is `promptTemplates`, required: `None`, or `Directory` with a
    workspace path. Each `<name>.md` there, with a name of lower-case letters,
    digits, `-` and `_`, is the command `/name`; other files are not listed.
  - Templates are read from the main agent's current layer each time commands are
    listed or run, so one written in the session is found.
  - Front matter may give `description` and `argument-hint`; any other key makes the
    template unusable, and it is listed with the reason. Without a description, the
    first line of the body is shown.
  - `$ARGUMENTS` is the arguments as typed, `$1` to `$9` are single arguments (a
    double-quoted run is one), and `$$` is a dollar sign. Too few arguments, or more
    than a template that has no `$ARGUMENTS` uses, is refused.
  - The expanded text is sent as the user's message; the agent never runs a
    template. An unknown command is refused with the list of commands. A line
    starting `//` is sent as text with one `/` removed, so a message may begin
    with a slash.
  - The client protocol has `GET commands` and `POST commands` over HTTP, and
    `Commands` and `Command` on the channel and in the browser host's messages.
    `chat` and the web UI send a line that starts with `/name` this way.

### 30.3 Tools

- **Images** (PJ3). A user message can carry images: `--image <file>` on `run` and
  `chat` (once per image; `chat` sends them with its first message), the `images` of
  a client `send`, and the web client's composer. `read_file` of an image file shows
  the image to the model with the result.
  - An image is known by its first bytes (PNG, JPEG, GIF or WebP), not by its name.
  - The configuration's `images` section names the media types taken, the largest
    image in bytes and the most images in one message. A message with an image outside
    them is refused before it is delivered, naming the image and the reason.
  - The log records an image as a reference: media type, SHA-256 and size. The bytes
    are stored once, in the store's blob table keyed by the hash, and noted against
    the actor that used them. No host moves them elsewhere: on Cloudflare the table
    is in the agent object's SQLite, with the log, and an image is one row there.
    The platform documents 2 MB as the most a row may hold, so the Cloudflare host
    refuses, when a session opens, an `images.maxBytes` above 1,998,976 bytes. A
    Cloudflare test sends an image of that size over the object's socket and checks
    that the scripted model reads back the bytes the log names.
  - For each request the provider adapter asks the session for the bytes
    (`ModelCallContext.image`) and sends them as the SDK's own content: an `image`
    block with a base64 source for Anthropic, an `input_image` data URL for OpenAI.
    Images go before the text of a user message and inside the tool result that
    showed them. They leave through the egress proxy with the rest of the request.
  - Wire version 5 adds the image references to user messages and to successful
    tool results. A log or message at an earlier version is upgraded when it is read.
  - The web client's composer has an "Attach images" button, which opens a file
    picker, and takes images pasted into the message.
    - `SessionInfo` tells a client the configured `images` limits. The composer takes
      only those types, sizes and counts, known by the bytes as the session knows
      them, and only what keeps the message within what its connection carries
      (1 MiB for the server's channel).
    - A file it refuses is named, with the reason, in an alert beside the button.
    - Images waiting to be sent are listed with a thumbnail, their name, type and
      size, and a remove button each.
    - A message with images needs text, and a command carries none. The conversation
      says how many images a user message carried.
- **`apply_patch`** (PJ4). A unified diff of one or more files, as `diff -u` or
  `git diff` writes it: modify, create (`--- /dev/null`), delete (`+++ /dev/null`) and
  rename (`rename from` and `rename to`). The diff is parsed at the tool's boundary
  into a typed patch, and the workspace applies it to one layer in one transaction.
  The parser and the hunk applier are pure, in core. A hunk may sit a few lines from
  where its header says; one that does not apply fails the whole patch, and the
  error names the file and the hunk. Directories a new file needs are made. Every
  file it changes or deletes is under read before write.
- **`typecheck`**. The TypeScript compiler, the one the facts indexer loads (22.7), runs
  in the realm's JavaScript engine. A fixed guest program builds the compiler's
  program and returns its diagnostics.
  - It reads workspace files through synchronous host calls, with the caller's own
    path rules.
  - It reads the compiler's library files (`lib.es2023.d.ts` and the rest) from the
    host: the Node and Deno hosts grant each file by name. The browser host serves
    them all as one file beside the compiler; the agent's Worker fetches it at start
    with the compiler and hands its bytes to the realm's Worker unread, so the agent's
    heap does not grow, and the realm decodes it at the first check (3.8).
  - The model gives either `files` or `project`. `files` checks the named files and
    what they import, with fixed settings: strict, ES2022, bundler module resolution
    with `.ts` imports allowed, and no ambient types. `project` names a tsconfig and
    checks what it includes, with its own options.
  - The check never emits, whatever the options say. It is a `ReadOnly` tool.
  - The answer is data: for each diagnostic the file, line and column (1-based), the
    code, the category and the message, with the counts of files, errors and
    diagnostics, and whether the check passed.
  - The configuration's `typecheck` section bounds the source files one check may
    load, the diagnostics returned (all are counted), and the check's time and
    memory. The time must fit inside `deadlines.runTool` and `deadlines.workspaceOp`.
    A check over a limit fails and names the setting.
  - The realm passes the guest's answer through, and the tool parses it with a codec,
    as it does any other output of the sandbox (19.2).
  - It runs on the Node, Deno and browser hosts. On Cloudflare the compiler and its
    library files would not fit in the workspace Worker beside the interpreter, and
    the Wasmtime sandbox runs no JavaScript engine. There `typecheck` stays one of
    the tools, with the same name and input (P7). Its description begins with why it
    does not run on that host, and every call fails with that reason. The host's
    profile (`HostProfile.typecheck`) gives the reason.
- **`diff`**. What the calling agent changed in its own layer, for it to review
  before it says a task is done or before work is merged. It compares with the same
  functions as `fwa diff`, the turn diffs and the client's layer diff: the session
  walks the two layers one changed file at a time (`Project.eachPair`) and core's
  `fileDiff` gives each file's hunks and counts. There is no second differ.
  - `against` is one of:
    - `Base`: where the agent's layer started. For the main agent that is the latest
      import, or the empty workspace when nothing was imported, so every file under
      the working directory counts as added. For a spawned agent, it is its parent's
      layer at the fork, the layer the agents view compares it with (32.3).
    - `Turn` n: the workspace as turn n opened, for the main agent only. A turn with
      no held snapshot is refused with the reason and the nearest turns that have one,
      as `fwa rewind` refuses it (30.4).
    - `Snapshot` name: a snapshot the agent took with `snapshot`, named by the id it
      returned or by its label. A label given to more than one is refused, with their
      ids. The snapshots come from the agent's own log.
  - `paths` narrows the answer to files matching workspace globs, relative to the
    working directory; an absolute pattern must be under it. `format` is `Stat`,
    one line per file as `fwa diff --stat` prints it, or `Patch`, a unified diff.
    Each file of a patch is one `apply_patch` takes, so the reverse of it undoes
    the change. Notes come first, as lines starting with `#`, which the patch parser
    passes over.
  - Binary files are named in the notes, not printed. Files that a `Hidden` entry of
    `project.protectedPaths` matches are never named or shown, only counted. Files
    the role may not read (the rule `read_file` is held to) are counted too.
  - The configuration's `diff` section bounds one answer: `maxFiles` files and
    `maxBytes` bytes of them, both required and at least 1. Past either, each file
    left out is listed in the notes with its change and line counts, and the totals
    still count every file. An answer over `offloadBytes` is offloaded like any
    tool's output (C4).
  - It is a `ReadOnly` tool and goes through the policy path of the read tools. It
    writes nothing, and asks the workspace only to stat, read and compare layers.
- **Read before write** (PJ5). An edit, write or patch of an existing file is refused
  when the agent has not read it in its layer, or the file changed since that read.
  The refusal says which. When the agent's own record shows the cause, the refusal
  names the agent's own call and its event; otherwise it says another agent, a merge
  or a hook changed the file.
  - The decision is pure, in core, from the log. A successful call records the
    content it showed the agent (`seen`). The agent's state keeps the hash of each
    file it knows, and the call that last changed one behind its back. A write
    carries a guard with that hash, and the workspace compares it with the file in
    the same transaction as the write.
  - A file the agent wrote itself counts as read. A partial read counts as a read.
    A file a command made is unread until it is read. A rewind clears the records.
  - Removing and moving a file are not guarded.
- **The notice at the end of a turn.** The configuration's `turnEndNotice` is `None`,
  `Bell` (one BEL character to the terminal) or `Command` with an argv. A command is
  started with a one-line summary of the turn as its last argument, and is not waited
  for. If it cannot be started, `chat` says so. Only `chat` gives the notice. The
  command is the user's, from their configuration; the model has no part in it. The
  code that starts it is a protected path, as containment.

### 30.4 Rewind and goals

- **Turns.** `project.turnSnapshots` says when a turn of the root agent opens with a
  snapshot of its workspace, a `TurnSnapshot` tool call the system makes (not the
  model):

  | Setting | Snapshot taken |
  |---|---|
  | `{"kind": "Off"}` | Never (the shipped examples) |
  | `{"kind": "EachTurn"}` | At every turn |
  | `{"kind": "Interval", "minIntervalMs": n}` | At a turn that opens at least `n` ms after the last snapshot |

  - The interval is decided from the log alone: the logged time of the message that
    opened the turn against the logged time of the last `TurnSnapshot` call, both kept
    in the agent's state, never the clock, so a replay makes the same decisions.
  - A turn stopped by a bound before its first model call takes no snapshot.
  - A turn's changes are the diff between its snapshot and the next snapshot, or the
    current layer for the last one; turns with no snapshot of their own are counted in
    with the snapshotted turn before them.
  - `fwa turns` lists every turn, each with its time, its first message, its snapshot
    (its size, or `no snapshot`, `compacted`, `merged`, `gone`), what it changed and
    whether it was undone, then what the snapshots hold in all; `fwa turns <n>` shows
    that turn's diff.
- **Rewind.** `fwa rewind <n>` puts the session back to the start of turn `n`.
  - The agent's layer is sealed first, so the undone turns can still be shown.
  - An own workspace then forks a new layer from turn `n`'s snapshot; a sandbox's
    shared working tree is rewound in place, which every session in the sandbox sees,
    and each is told.
  - The rewind is a `workspace_moved` event (`Rewound`). Context assembly leaves out
    the events of the undone turns and keeps the rewind, so the model sees the
    conversation up to turn `n` and a note that it was rewound.
  - Undone turns stay in the log and in `fwa turns`, marked undone; a turn cannot be
    rewound to twice.
- **Recovery.** A rewind is recorded before any layer moves and its operations are
  keyed, like an import. A kill at any step is finished on the next start, before
  the agent takes a message, and the agent ends on the same layer as an unbroken
  rewind would leave it.
- **Who may be running.** A rewind or an import is refused while the root agent is
  in a turn, waiting on a hook, or has subagents or workflows running or being
  cancelled; the refusal names them. The user waits for them, or stops the session,
  and asks again. Nothing is cancelled or rewound under a running child, because a
  child writes into layers forked from its parent's and would go on from files that
  no longer exist. While a move runs, the main agent is held: a message sent then
  waits for it.
- **Reach.** A turn can be rewound to while the workspace holds its snapshot. A turn
  with no snapshot is refused, naming the nearest kept turns before and after it
  that have one. A turn whose snapshot was compacted under `project.retention` (6.3)
  is listed as compacted, with its changes not known, and a rewind to it is refused
  with that reason; one merged by `filesystem.maxLayerDepth` (6.2) likewise.
- **The protocol.** The client protocol has `Turns`, `TurnDiff` and `Rewind` calls on
  the channel (the diff cut at 256 KiB, marked incomplete), answered with the same
  refusals. The UI shows the move as a notice.
- **Goals.** A root session can be given a goal with acceptance checks. When a turn
  ends with checks failing, the session starts another turn with the failures, within
  its bounds; it stops when the checks and the judge pass or a bound is reached.

As built:

- A goal is an objective and one or more acceptance checks, written as a brief's are
  (20.7), and is sent as a `UserGoal` message in place of a prompt. It is recorded as
  `goal_set` and lasts for that one turn.
- When the model gives its final answer, the executable checks run read-only against
  the session's layer, then the judged ones, as for a task (MA12); the judge is shown
  the goal's objective. While one fails, `goal_unmet` records the failures, the model
  is told them, and the same turn goes on. It ends when every check passes or a run
  bound stops it.
- Only the root has a goal. A goal whose executable check needs a tool the root's
  role may not use is refused before any turn opens, as a brief would be at spawn.
- `fwa run --goal <file>` reads the checks from the file and makes the prompt the
  objective.

### 30.5 Unattended runs

- `run --json-schema <file>` asks for a final answer that conforms to the schema; an
  answer that does not is a failed run.
- Each stop reason has its own exit code, documented in the usage.

As built: the schema is read and parsed before the session opens, and the model is
asked for one JSON value conforming to it. The final answer goes to standard output
and what the agent says before it to standard error.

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
| 130 | A second Ctrl-C |

The stop reasons' codes are `RUN_EXIT_CODES`, typed against the closed set of stop
reasons, so a new reason cannot be added without a code.

### 30.6 Chat

Steer while a turn runs, stop with Ctrl-C, follow-up, `/model` (a new
`Session.changeModel`, recorded as an event, within the role's allowed models), a cost
line per turn, named sessions (`--session`, `sessions list`, `fork`), piped standard
input for `run`, and a configured notification (terminal bell or desktop
notification) when a turn ends.

As built:

- **Steering and follow-ups.** At a terminal:

  | Typed while a turn runs | Priority | Effect |
  |---|---|---|
  | A line | `Next` | Goes into that turn at its next step (8.3) |
  | `/interrupt <text>` | `Interrupt` | The tool calls the turn has not run yet are not run |
  | `/later <text>` | `Later` | Waits for the turn to end and starts the next one |
  | `/stop` | | Stops the turn, as Ctrl-C does |

  Input that is not a terminal is a script: each line waits for the turn before it, as
  if typed after it. These names, with `/model` and `/usage`, are the command line's
  own: a prompt template with one of them is not reachable from `chat`.
- **`/model`.** `/model` names the main agent's model and those it can be switched to:
  the models the configuration's roles name for the same provider, so a switch never
  reaches a model the configuration does not have. A change of provider, which 9.3
  allows, is not built.
  - `/model <name>` calls `Session.changeModel`, which only the user reaches: no tool
    does (A8). It is refused while a turn runs.
  - Before the first turn it is an `epoch_start` at once; after one, the core
    summarizes the conversation for the new model (the `ModelChanged` epoch of 9.3),
    and the next line waits for that. Either way the switch is in the log and replays
    when the session is opened again.
  - It changes the model and nothing else: the role, its tools, its instructions, its
    grants and its sandbox stay. It changes no event's shape: `epoch_start` with
    reason `ModelChanged` was in the log already.
- **The cost line.** After each turn, `chat` writes to standard error the tokens the
  turn's model calls used (in, out, and cache when there is any) and their cost, then
  the same for the session, from the usage the log records, priced at the model each
  call went to: `# turn: 20 in, 4 out tokens, $0.0002; session: 40 in, 8 out tokens,
  $0.0003`. Every agent of the session counts, children included. `/usage` writes it
  at any time.
- **Named sessions.**
  - `--session <name>` makes `--dir` a directory of sessions and works on the
    directory of that name in it, made when it is not there. A name is 1 to 64
    letters, digits, `-` and `_`, so it cannot name a directory outside.
  - `fwa sessions list --dir <dir>` lists each session with whether a process has it
    open, whether its log ends mid-turn, and its last event.
  - `fwa sessions fork <name> <new> --dir <dir>` copies a session that is not open and
    not mid-turn: its log, its workspace with every layer and turn snapshot, and its
    facts, each database copied whole by SQLite (`VACUUM INTO`). So the fork is at the
    latest turn, and its `turns` and `rewind` (30.4) work on its own copy. A session
    in a named sandbox is refused: its workspace is the sandbox's, shared and not in
    its directory.
- **`run`'s prompt from standard input.** Given no prompt, `run` reads all of standard
  input as the prompt. Given a prompt and standard input with something on it as well
  (a pipe from a shell, or a file), it refuses with exit 2: which one was meant would
  be a guess. A terminal, `/dev/null` and the socket a parent process leaves open are
  not read when a prompt is given, so a program that starts `run` without closing its
  standard input is not held up.

### 30.7 What replaces approval, made visible (Y2)

- `fwa policy --config <file>` prints, for each role: tools, path rules, what a spawned
  child gets, egress destinations, which secret goes where (by id), and bounds. It is
  a pure function of the configuration, and its summary heads `chat` and `serve`.
- Every denial names the rule or the missing grant (`describeDenial`).
- `fwa sandbox verify` runs the containment checks against the deployed configuration.

As built:

- `fwa sandbox verify --sandboxes <directory> --config <file>` starts a realm in a
  scratch directory inside the directory of sandboxes, with the configuration's
  realm settings and the flags a session uses, and runs a probe in it in place of the
  realm's code.
  - The probe must be able to read and write its own directory, and must not: make an
    HTTPS request, open a connection, listen, look up a name, have a worker reach the
    network, start a process, read the configuration or the repository beyond its
    code, list the filesystem, write outside its directory, see any environment
    variable or a secret's, or make code from text.
  - A check passes only when the permission model refused: a failure for another
    reason (no network here, no such file) is reported as a failed check.
  - Then the realm itself is started as a session starts it and must be ready, and
    started without its confinement and must refuse (S6).
  - The scratch directory is removed; the command exits 1 if any check failed.
- It takes `--sandboxes` as well as the configuration because on Deno the launcher
  must grant the scratch directory, and the directory of sandboxes is already one it
  grants.
- The command line and the web view name, for each denial, the rule or the missing
  grant, egress denials included.

## 31. Observability (OB1 to OB6, D55)

- **Signals.** Logs, traces and metrics in the OpenTelemetry data model, written as
  OTLP JSON lines files, one set per process, in a directory the configuration names.
  An OpenTelemetry Collector's `otlpjsonfile` receiver can ship them on.
- **Where they come from.** The core emits events; the runtime and the hosts turn
  events and their own work into signals. Components: CLI, session runtime and actor
  runner, providers, egress proxy and relay, realm and sandbox process, named
  sandboxes, server and WebSocket, decision service client, store, evaluation harness.
- **Correlation.** Every signal carries the session, actor, turn, tool call, egress
  request and realm run it belongs to. W3C trace context is carried across the
  workspace channel, the sandbox socket, the relay and the client protocol, and from
  a workflow to its node agents.
- **Attributes.** Spans keep the OpenTelemetry GenAI names (O5). Metrics: tokens,
  cost, latency, tool calls by outcome, realm runs, egress requests and denials,
  budget use, mailbox depth, memory.
- **Secrets.** Every signal passes the egress redaction before it is written. A test
  per component checks that a bound secret never appears.
- **Reading.** `fwa logs`, `fwa traces` and `fwa metrics` filter by session, agent,
  component, level and time; the web UI has the same views.
- **The agent's view.** `self_metrics` and `self_traces` read the same data.

Decisions taken when it was built (2026-12-02):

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
  (`<role>-<pid>-<started ms>.logs.1.jsonl`, then `.2`) and the next signal begins a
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
- **Trace context across boundaries.** Each is additive and versioned.
  - The client protocol is version 3 (`/v3/`): a message may carry `trace`, a W3C
    traceparent, or come with a `traceparent` header over HTTP, and the body's wins.
    A prompt template command (`POST /v3/commands`, the channel's `Command`) carries
    `trace` as a message does, and its turn continues it.
  - A realm request may carry the traceparent of the span it is made in; the realm
    writes no signals and passes it on, and a named sandbox's process writes its run
    as a `Server` span in that trace (since sandbox protocol 2; the process refuses
    any version but its own, now 3).
  - A relay call may carry a `traceparent` header, which the relay allows across
    origins (relay protocol 3), and the relay's own spans continue it.
- **The interfaces of 29.5.** `fwa rpc`, its pi dialect and `fwa acp` write the
  `server` component's spans, counter, warnings and errors, as 29.5 says.
- **The entry points of section 29.**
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
  span as an error with the reason the user is given. The channel's `Turns`,
  `TurnDiff` and `Rewind` calls are part of client protocol version 3, and what the
  project commands print stays command output.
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
- **Hosts without files.** The browser host and the Cloudflare Workers write each
  signal to the console as a line of JSON with the same fields, and keep the last
  ones in memory for `self_traces` and `self_metrics`. The wasmtime guest does the
  same.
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
  - `fwa.mailbox.depth`, and `process.memory.usage`, sampled every ten seconds by a
    long-running process.
- **The agent's view.** `self_traces` returns the session's last spans in the flat
  form, and `self_metrics` adds the session's metric totals, summed by name and
  attribute set, to the counters it already gave.

## 32. The web UI (UI1 to UI7, D57)

### 32.1 Design system

- **Tokens** for colour, type, space, radius and motion, in a light and a dark theme.
  Every text pair meets 4.5:1, large text and UI parts 3:1, and focus indicators are
  always visible.
- **Theme.** The default follows `prefers-color-scheme` and changes live. A toggle
  chooses light, dark or system; the choice is kept in `localStorage` when it is
  available. A script in the head sets the theme before first paint, and
  `color-scheme` is set so native controls follow. Graphs, diffs, code and the
  terminal use the tokens.
- **Components** in plain TypeScript and DOM, each with a Storybook story in both
  themes.

As built, in `packages/ui/design` (`@fwa/design`):

- **Tokens** are CSS custom properties in `styles/tokens.css`: 41 colours, and
  type, space, radius, elevation, motion, focus and the 24 pixel target size.
  Every colour is a `light-dark()` pair of hex values. The root's `color-scheme`
  is `light dark`, and `data-theme="light"` or `"dark"` on the root fixes one, so
  the system's choice is followed live with no script. Reduced motion sets the
  motion tokens to zero.
- **Contrast** is computed from the stylesheet itself (`src/pure/contrast.ts`).
  `src/pure/pairs.ts` lists 105 pairs of foreground and background, each text
  (4.5:1) or a UI part (3:1). A test checks every pair in both themes, and fails
  on a colour token that no pair covers unless it is listed as decorative with a
  reason (two borders are).
- **Theme.** The toggle is three radio buttons named "Theme". The choice is kept
  under `fwa.theme` in `localStorage`, inside `try`, and a choice made in another
  tab is followed. The boot script (`THEME_BOOT_SCRIPT` in `src/pure/boot.ts`) is
  inline in the head before any stylesheet, and the pages' policies name it by
  its hash. Graphs, diffs, code and the terminal draw with the same tokens. The
  terminal is dark in both themes, with its own tokens (`--color-term-*`), which
  are checked like the rest.
- **Components**, each its own module under `src/components`: buttons and icon
  buttons, status badges (a dot and the status in words), tags, the skip link,
  tabs, the tree, the graph (a drawing whose boxes are buttons, and the links as
  a list), the dialog, the announcer (polite and assertive live regions), toasts,
  split panes, toolbars, data tables, form fields, code and diff blocks, and the
  terminal.
  - They import only one another, so the server sends them as it sends the web
    client, with their types removed.
  - None writes a `style` attribute, which the pages' policies refuse; a computed
    size is set through the style object.
  - `keepFocus` and keyed redraws keep the focus on the same item when a view is
    drawn again.
- **Storybook** (`@storybook/html-vite`, pinned, a development dependency only)
  has one story per component, with a toolbar that chooses light, dark or the
  system's theme. `pnpm run storybook:build` writes the static build to
  `build/storybook` for the site (32.4) to publish.
- **The web client and the browser host's pages** use the components and the
  tokens. The tabs, the tree, the graph and the terminal are the design
  system's; the conversation's cards, the side panel and the composer are styled
  on the tokens in `packages/ui/ui-web/static/style.css`.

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
- **Focus.** Opening a conversation from the graph, a link or a node of a
  workflow moves the focus to its title. A redraw gives the focus back to the
  item that had it. A composer hidden while it has the focus gives it to the
  title. Rows in a scrolled list draw their focus ring inside, so it is never
  cut off.
- **Live regions.** New messages from the agent and the end of a turn are read
  out politely once the conversation has caught up, and failures assertively.
  The terminal is a log whose runs are added, not redrawn. Only the title of the
  file shown is live, not its text.
- **Reflow and forced colours.** Below 800 pixels the side panel is stacked under
  the view it is beside. In forced colours the status dots keep their colour and
  the current conversation is marked with `Highlight`.
- **Tests.** `pnpm run test:a11y` runs axe-core (pinned) against WCAG 2.0 to 2.2
  A and AA. It checks every story, and every view of the web client (the gate,
  the conversation, the graph, the files, the terminal, a workflow, and a narrow
  window), in the light and the dark scheme. The browser host's key gate is
  checked in its own browser test. Keyboard tests cover:
  - the tab order through each page and back, with no trap and the focus shown
    at every stop;
  - the skip link;
  - the arrow keys in the tabs, the tree, the graph, toolbars and split panes;
  - Escape in the dialog, with the focus returned;
  - the focus moving to a conversation's title when it is opened.

  axe is put into the page through the debugging protocol, so each page is
  checked under its own content security policy. A test checks that the checker
  finds known faults. The CI job `a11y` builds Storybook and runs these tests.

### 32.3 Agents, workflows and navigation

- **Agents.** A tree of every agent in the session, with live status, brief, result,
  conversation, tool calls, cost and budget use, and its layer (diff against its
  parent, merge state). Actions: send a message, cancel.
- **Workflows.** The graph of each workflow (20) with node states (Blocked, Ready,
  Preparing, Running, Succeeded, Failed, Skipped, Cancelled), edges and their
  payloads, and each node's agent one step away.
- **Navigation.** From the conversation graph, a workflow graph, the agent tree or a
  conversation to any other and back: links between parent and child and along
  workflow edges, a path to the root, a URL per agent and conversation, back and
  forward, keyboard movement through trees and graphs, and jump-to search.
- **Observability views** for logs, traces and metrics (31).

As built:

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
- **Agents (UI4).** The sidebar is a tree of every conversation (tree pattern),
  each under the one that started it, the session's own log last. Each item shows
  its role and state in words, and the one open is `aria-selected`. The Details
  view of an agent shows:
  - its status and core phase, role and model;
  - its task: the root, or its brief and a link to its parent;
  - its result;
  - meters for tokens, spend and model turns against its limits, with the amounts
    set aside for children;
  - its children with their budgets, and its judges with their verdicts;
  - its workspace layer as a diff against its base, and its parent's merge state
    (not reported, reported, merging, merged, or failed, with the reason).

  A message (`SendTo`) and a stop (`Cancel`) go through the session's own
  functions. When they are refused, the control is `aria-disabled` and the reason
  is written beside it. A stop is confirmed in the dialog first. Nothing on the page
  can change a sandbox, a grant or a policy.
- **Workflows (UI5).** The Details view of a workflow draws its nodes as a graph in
  layers with the design system's graph. Each node's state is said in words as
  well as in colour, and choosing a node opens its agent. A table lists each node's
  state, the reason for it, its attempts and its agent. Each edge is listed with
  its payload. Cancel is confirmed in the dialog.
- **Turns, diff and rewind.** The Turns view lists the main agent's turns through the
  session's `turns`, `turnDiff` and `rewind`, which `fwa turns` and `fwa rewind`
  also use, over HTTP, the WebSocket and the browser host's messages alike. A
  rewind is confirmed in the dialog, which returns the focus to its button.
- **Navigation (UI6).**
  - Each conversation and view has an address, `#c=<id>&v=<view>`. Choosing a
    conversation or a tab adds a step to the history, and Back and Forward show it
    again with the focus on the title. Opening anything moves the focus to its title.
  - Above the title, an APG breadcrumb runs from the root to the open conversation.
    Its links are real addresses.
  - In the sidebar, a jump-to box follows the APG combobox pattern (list
    autocomplete, `aria-activedescendant`). It lists agents, workflows, workflow
    nodes, the session's log and the files the Files view has read.
  - Links run from parent to child, from child to parent and from node to agent,
    and the edges are listed.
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
- **Loading.** The Details, Turns, Logs, Traces and Metrics views are loaded the
  first time they are shown, by a dynamic `import()`. The servers serve them as
  modules of their own. The browser host's bundle holds them, but their modules are
  evaluated only on first use.
- **Components.** For these views the design system has a breadcrumb, a combobox, a
  span waterfall, a metric table and a usage meter. Each is its own module, with a
  story in both themes, and each honours reduced motion and forced colours. A
  tree's branch may be `aria-selected`, as an agent with children is. While the
  focus is outside a tree, its tab stop follows the selection, so Tab comes back to
  the item that is shown.
- **Tests.** `test:a11y` runs axe on the details of an agent, a workflow and a node
  agent, and on the turns, a turn's diff, the logs, the traces and the metrics.
  Each runs in light and dark, and at 360 by 740. Keyboard tests cover:
  - the agent tree;
  - the breadcrumb;
  - Back and Forward, and a reload of an address;
  - the jump-to combobox, opening an agent, a workflow and a file;
  - the workflow graph;
  - the rewind dialog's return of the focus;
  - the breadcrumb and combobox stories.

### 32.4 The site

The project's site on GitHub Pages holds a presentation page, the documentation at
`/docs` and Storybook at `/storybook`. It is built and deployed on every push to
`main`, with actions pinned by commit.

As built, in `packages/ui/site` (`@fwa/site`):

- **Build.** `pnpm run site:build`, after `pnpm run storybook:build`, writes
  `build/site`: `index.html` from `content/home.html`; each document of `DOCUMENTS`
  (`src/pure/documents.ts`: the README, USAGE, HARNESS, CONTRIBUTING, this design,
  STATUS, CONTAINMENT and the security review) rendered under `docs/`; Storybook
  under `storybook/`; and under `assets/` the design system's `tokens.css` and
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
  presentation page and on HARNESS (three diagrams) in both themes, wide and at 320
  pixels, with no sideways scrolling; crosses both with the keyboard; and checks
  that each diagram is drawn with its title and description and drawn again when
  the reader picks a theme.
- **Deployment.** `.github/workflows/pages.yml` builds on every push to `main` and on
  request, uploads `build/site` with `actions/upload-pages-artifact` and deploys it
  with `actions/deploy-pages`, with only `contents: read`, `pages: write` and
  `id-token: write`, one deployment at a time. The `a11y` job of `ci.yml` builds the
  site on every push and pull request without deploying it.
