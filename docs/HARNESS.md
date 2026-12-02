# How the harness is assembled, and how its parts mix and match

This page explains how the parts of fun-with-agents fit together, and which of
them you can use on their own or with another harness, pi among them. The
design's sections 5, 7.3, 8 and 29 ([DESIGN.md](DESIGN.md)) are the specification;
[STATUS.md](STATUS.md) says what is verified.

`fwa` below is the Node host's command line, `packages/hosts/host-node/src/cli/cli.ts`
(the package's `bin`). Run it with `node`, or through the Deno launcher
([USAGE.md](USAGE.md#deno)).

## The parts

The harness has two halves that never share a process or a thread: the **agent**
(the brain), which decides, and the **workspace realm** (the hands), which runs code
and holds the files (D2). Between them is one message channel, and the agent treats
everything on it as untrusted. Every request that leaves the agent, model calls
included, goes through the **egress proxy**, the only part that holds secrets.

```mermaid
flowchart TB
  accTitle: Packages and ports
  accDescr {
    Clients reach the runtime through the client protocol. The runtime drives the pure core and performs its effects through ports:
    a Store for the event log, a Workspace that is a channel to the realm, Hooks, Decisions, Telemetry, Timers and a ModelProvider.
    The providers send their requests through the egress proxy, which alone holds secrets and is the only way to the network.
    The realm runs QuickJS, Pyodide and WASI tools on a SQLite workspace and has no network.
    A host package assembles all of these for its platform.
  }
  subgraph clients["Clients: ui/ui-web, the CLI, fwa rpc, fwa acp, pi's RPC"]
    client["Client protocol v3"]
  end
  subgraph host["A host package: hosts/*, the composition root"]
    subgraph agentSide["Agent: the brain"]
      core["agent/core: step, apply, policy, bounds, loop checks, workflows"]
      runtime["agent/runtime: actor runner, session, configuration"]
      tools["agent/tools, agent/ext: tools, hooks, MCP client"]
      ports["agent/ports: Store, Workspace, ModelProvider, Hooks, Decisions, Timers, Telemetry"]
    end
    providers["providers/*: official Claude and OpenAI SDKs"]
    egress["egress/egress: rules, secrets by destination, scanning, redaction, budgets"]
    subgraph realm["Workspace realm: the hands, no network, no secrets"]
      executors["sandbox/workspace-host: shell, QuickJS, Pyodide, WASI tools"]
      layers[("sandbox/workspace-core: SQLite layers and chunks")]
    end
  end
  client --> runtime
  runtime --> core
  runtime --> tools
  runtime --> ports
  ports -- "Workspace: one untrusted channel" --> executors
  executors --> layers
  ports -- ModelProvider --> providers
  providers -- "fetch of the proxy" --> egress
  executors -. "fetch, as a host call" .-> egress
  egress --> net(("Allowed hosts"))
```

| Component (`packages/`) | Packages | What it is |
|---|---|---|
| `agent/` | `core`, `codec`, `ports`, `git`, `runtime`, `tools`, `ext`, `codemode`, `self`, `facts` | The pure core, the codecs, the port interfaces, the imperative shell every host shares, the tools, hooks and MCP client, code mode, the self-manifest and the fact graph |
| `sandbox/` | `workspace-core`, `workspace-host`, `python`, `wasm-tools` | The filesystem on SQLite (pure planning and the code that runs it), Pyodide, QuickJS and the WASI tools |
| `egress/` | `egress` | The egress proxy: a library, the relay for browsers, and the reverse proxy for other agents |
| `providers/` | `provider-anthropic`, `provider-openai` | The two model adapters, each on its vendor's official SDK |
| `hosts/` | `host-node`, `host-browser`, `host-cloudflare`, `host-wasmtime` | One assembly per platform |
| `ui/` | `design`, `ui-web`, `site` | The design system, the web client, and this site |
| `evals/` | `evals` | The scripted model, the end-to-end tests and the evaluation suite |

The pure packages (`core`, `codec`, `codemode`, `self`, `git`, `workspace-core`, and
the `pure` directories of others) do no I/O, read no clock and use no randomness;
`scripts/check-core.ts` enforces it. Everything that touches the world is in the
imperative shell, which performs what the core asks and decides nothing (D16).

### Ports

A port is an interface the imperative shell implements (DESIGN 5.2). The core never
calls one: it returns effects as data, and the runtime performs them through the
ports. The interfaces are in `@fwa/ports` (`packages/agent/ports/src/ports/ports.ts`).

| Port | What it does | Implementations |
|---|---|---|
| `Store` | Event logs, mailboxes, outboxes, small state, search over history | SQLite file (Node, Deno), SQLite on OPFS (browser), the Durable Object's SQLite (Cloudflare), the host's `sql` import (wasmtime) |
| `Workspace` | File operations, programs, snapshots, forks, merges, diffs | A channel to the session's own realm, or to a named sandbox's socket (28) |
| `ModelProvider` | A streamed completion with tools, and its usage | `provider-anthropic`, `provider-openai`, the scripted model of `evals` |
| `Hooks` | Runs a program hook in a QuickJS instance with no capabilities | `ext`'s hook runner |
| `Decisions` | One closed question to a decision service (27.2) | `runtime/src/decisions` |
| `Timers` | Durable wakeups | In-process timers; Durable Object alarms |
| `Telemetry` | Logs, spans and metrics (31) | OTLP JSON lines files (Node, Deno); the console (browser, Cloudflare) |

The egress proxy (`EgressProxy` in `@fwa/egress`) and the secret store it reads
(`Secrets`) are given to the session beside the ports. Every port that has a
conformance suite (`@fwa/runtime/conformance`) is checked against each
implementation on Node, Deno and Chromium; the workspace suite also passes under
wasmtime. The Egress port, Transport and the package installer have no suite yet.

### The composition root of each host

A host reads the configuration, opens what differs on its platform (the store, the
realm, the egress proxy, where the build's files are read from) and passes them to
`assembleSession`, which wires the tools, the self-manifest, the hook runner, the
project memory and the wheel installer to one `Session`. Every host runs that same
function, from `@fwa/host-node/assemble`
(`packages/hosts/host-node/src/session/assemble-session.ts`).

| Host | Composition root | The agent runs in | The realm runs in |
|---|---|---|---|
| Node, Deno | `packages/hosts/host-node/src/session/open-session.ts` | The main process | A child process under the runtime's permission model, or a named sandbox's process |
| Browser | `packages/hosts/host-browser/src/web/agent.ts` | A Worker on the app origin | A Worker on a second, sandbox origin, behind a policy with no network |
| Cloudflare | `packages/hosts/host-cloudflare/src/agent/agent-object.ts` | A Durable Object per session | A facet of that object with outbound network disabled |
| wasmtime | `packages/hosts/host-wasmtime/src/guest/agent.ts` | A WebAssembly component | A second component without HTTP |

Section 7.3 of the design lists the rest of what differs per host. The Cloudflare
host is built and tested in local workerd only; the wasmtime host runs no programs,
because the engine inside the components has no WebAssembly.

## The path of a turn

```mermaid
sequenceDiagram
  accTitle: The path of a turn and of an egress request
  accDescr {
    The user sends a message through a client. The session puts it in the main agent's mailbox.
    The actor runner folds the log, calls the pure step, and commits the events and effects in one transaction before performing any effect.
    A model call goes through the provider's SDK to the egress proxy, which checks the rules, attaches the key by destination, scans and records the request, and sends it to the model API.
    The answer streams back, redacted, and becomes a message. A tool call goes over the workspace channel to the realm, which runs it on its SQLite layer and commits at the tool's return.
    Every outcome is a new message, and the loop repeats until the core stops the turn.
  }
  actor User
  participant Session as Actor runner
  participant Core as Pure core
  participant Log as Event log
  participant Provider as Provider
  participant Egress as Egress proxy
  participant Model as Model API
  participant Realm as Realm
  User->>Session: message
  Session->>Log: to the mailbox
  Session->>Core: step
  Core-->>Session: events, effects
  Session->>Log: commit both
  Session->>Provider: CallModel
  Provider->>Egress: placeholder key
  Note over Egress: rules, hooks, budget, key, scan
  Egress->>Model: HTTPS
  Model-->>Egress: stream
  Egress-->>Provider: redacted
  Provider-->>Session: result
  Session->>Core: step
  Core-->>Session: RunTool
  Session->>Log: commit
  Session->>Realm: tool call
  Realm-->>Session: result
  Session->>Core: step: bounds, loops
```

1. A client sends the user's message through the client protocol (version 3: the
   web client over WebSocket, `fwa rpc` over standard input, the browser host over
   `postMessage`). The session puts it in the main agent's durable mailbox.
2. The actor runner (`packages/agent/runtime/src/session/runner.ts`) takes the next
   message by priority, folds the log into the state, and calls the pure `step`. It
   commits the events and effects in one transaction (D17), and only then performs
   the effects. Every outcome, success or failure, becomes a message.
3. A `CallModel` effect goes to the configured provider. The provider's SDK is given
   the egress proxy's `fetch` and a placeholder for the key (E10). The proxy checks
   the role's rules, runs the `BeforeEgress` hooks, counts the budget, attaches the
   secret bound to that destination, scans the request for secrets, records it,
   sends it, and redacts every secret from the answer as it streams back (section 24).
4. For each tool call in the answer the core checks policy and requests the hooks,
   then the call. The runtime sends it over the workspace channel to the realm,
   which runs it on the agent's layer and commits at the tool's return. A program's
   `fetch` is a host call back to the agent, which sends it through the egress proxy
   under the agent's role.
5. After each result the core checks the run bounds, the loop patterns and the
   compaction threshold, then requests the next model call or stops.

**Replay.** State is the fold of the event log (D6). A process that is killed starts
by recovering: the runner folds the log and delivers `Resumed` with the effects that
were committed and never answered; the core re-issues a model call under its
original idempotency key, and marks a tool call without a result as
`tool_outcome_unknown` (8.5). Code-mode programs resume by replay (D37). The same
log drives the web client, `fwa log`, the reports of `fwa decisions` and the
evaluation's graders.

## The sandbox

```mermaid
flowchart TB
  accTitle: The sandbox's layers
  accDescr {
    The realm is a process, Worker, facet or component with no network and no secrets.
    Inside it the shell, QuickJS, Pyodide and the WASI tools all use one synchronous filesystem on SQLite.
    The filesystem is a chain of copy-on-write layers: sealed snapshots below a writable top layer.
    A subagent forks a new layer from its parent's sealed layer, and its changes come back by a merge.
    Turn snapshots are sealed layers too; rewind drops the layers above one, and retention merges old snapshots.
  }
  subgraph realm["Workspace realm: no network, no secrets, its own database only"]
    direction TB
    exec["Shell built-ins, QuickJS, Pyodide, WASI tools"]
    fs["One synchronous filesystem API"]
    exec --> fs
    subgraph chain["A chain of copy-on-write layers in SQLite"]
      direction BT
      base["Base layer: the imported project"] --> s1["Snapshot: turn 1, sealed"]
      s1 --> s2["Snapshot: turn 2, sealed"]
      s2 --> top["Writable top: the main agent"]
      s2 --> child["Subagent's layer, forked from a sealed one"]
    end
    fs --> chain
  end
  child -. "merge: the child's diff, all or nothing" .-> top
  top -. "rewind n: drop the layers above turn n" .-> s1
```

- **The realm** is the containment boundary (D10). It has no network, no secrets and
  only its own database. On Node it is a child process under the runtime's permission
  model; in the browser a Worker on a second origin; on Cloudflare a facet with
  outbound network disabled; under wasmtime a component without HTTP. A program's
  `fetch` is a host call to the agent, which sends it through the egress proxy.
- **Executors** (D8, D9, D12): the shell's built-in commands, JavaScript in QuickJS,
  Python in Pyodide (a fresh interpreter for every run, D11), and WASI tools (`awk`,
  `sqlite3`). They share one synchronous filesystem on the SQLite handle of the
  realm's thread (D4).
- **Layers** (section 6): files live in a chain of copy-on-write layers, stored as
  chunks cut by their content, so a snapshot after a small edit stores only the
  chunks around it. A subagent works in its own layer, forked from its parent's
  sealed layer, and its changes come back by a merge that fails rather than merging
  in part. A turn's snapshot is a sealed layer; `fwa rewind <n>` puts the files and
  the conversation back to the start of turn `n`, and retention thins old snapshots.
- **Named sandboxes** (section 28): on Node and Deno, several sessions can share one
  realm, one database and one working tree, like terminals on one machine.

## Decision models in the loop

A decision model answers a closed question with a probability and writes no text
(section 27). It sits at the hook points and at the acceptance judge, never in place
of the model's choice of action, and it can only take something away: deny a call,
add a notice, fail or pass a judged check. [DESIGN 27](DESIGN.md#27-decision-models-dm1-to-dm9)
has the diagram and the evidence behind each use.

## Mix and match

Each part below can be used without the rest, or in place of the matching part of
another harness. Where a part cannot be used alone yet, the table says so.

| Part | How to use it alone | Tested |
|---|---|---|
| **The sandbox** | `fwa mcp serve --config <file> --role <role> --dir <dir>` gives one role's tools (files, shell, JavaScript, Python) over MCP on standard input and output, each call checked against that role's policy, hooks and bounds and recorded in a session log. `fwa sandbox create <name> --config examples/sandbox.json` makes a named sandbox from the realm's settings alone. | `test-node/cli-mcp.test.ts` (with a containment test), `test/mcp-stdio-server.test.ts` on Node and Deno, `evals/test/sandbox-shared.test.ts` |
| **The egress proxy** | `fwa egress serve --config <file> --role <role> --dir <dir> --listen 127.0.0.1:<port> --token-env <var> --max-request-bytes <n> --max-concurrent <n>` is a local reverse proxy for `POST /anthropic/v1/messages` and `/openai/v1/responses`. It holds the keys and applies the role's rules, hooks, scanning, redaction and budgets; the other agent gets a token in place of a key. `fwa relay` serves a browser agent from a file of the egress settings alone (`examples/relay.json`). The library (`createEgressProxy` in `@fwa/egress`) depends only on `core` and `codec`. | `egress/test/edge.test.ts`, `test-node/cli-egress.test.ts` with fake vendors |
| **The tools** | Over MCP, through `fwa mcp serve` above. The `tools` package cannot be called without a session: a tool is a parser from arguments to an invocation that the session and the realm perform, and it needs `egress` and `facts`. | As for the sandbox |
| **The pure core** | `makeAgent(parameters, zero)` from `@fwa/core` returns an actor with `step` and `apply`; another loop performs its effects. `examples/foreign-loop` does this with `@fwa/core` as its only dependency, and its README states the effect performer's contract. | `evals/test/foreign-loop.test.ts` runs a turn and restarts it twice in the middle |
| **The decision service** | Any service that speaks the request of DESIGN 27.2 (`POST <base>/v1/systemone`) can be configured in place of the hosted one. The adapter lives in `runtime` and is used inside a session only. | `evals/test/decisions.test.ts`, the `decisions` conformance suite |
| **The hosts** | Each host is one assembly of the same parts: `fwa` on Node and Deno, `fwa-browser serve` for the browser, local workerd for Cloudflare, `host.py` for wasmtime. The browser, Cloudflare and wasmtime hosts import `assembleSession` from `host-node`. | `test`, `test:deno`, `test:browser`, `test:cloudflare`, `test:wasmtime`, each a CI job |
| **The providers** | `anthropicProvider()` and `openaiProvider()` implement `ModelProvider` and need `core`, `codec` and `ports` only, not the session or Pyodide. They expect the egress proxy's `fetch`. | The `model-provider` conformance suite on Node, Deno and Chromium; `evals/test/parts-alone.test.ts` checks that they do not reach the session |
| **The UI** | `ui/ui-web` speaks client protocol v3 and works against any server that speaks it. `ui/design` is usable on its own, with its Storybook. | `evals/test-a11y/web-client.test.ts`, `ui/design/test-a11y` |
| **The store** | Behind the `Store` port. | The `store` and `sql-store` conformance suites on Node, Deno and Chromium |

What cannot be used alone yet, and why (STATUS keeps this list current):

- `sandbox/workspace-host` brings Pyodide: the realm runs Python, and it has no
  build without it.
- `agent/runtime` brings `tools`, `egress`, `facts`, `self` and `python`: the session
  renders tool results with the tools' code, runs egress hooks and holds the
  self-improvement service.
- `agent/ext` (hooks, MCP, extensions) depends on `runtime`.
- Only the realm's and the relay's settings have parsers of their own. The other
  sections of the configuration are checked against each other, so they are parsed
  as one session file.
- Every package is private: nothing is published to npm.

## Using it with pi

[pi](https://github.com/earendil-works/pi) is a small coding-agent harness with an
RPC mode, an SDK, JSONL session files and an MCP client. These combinations exist:

| Combination | How | What is verified |
|---|---|---|
| pi's front ends on this agent | `fwa rpc --dialect pi` speaks pi's RPC mode over standard input and output: `prompt`, `steer`, `follow_up`, `abort`, the state and message queries, model changes, and pi's events. Commands with no counterpart (`bash`, `fork`, `set_thinking_level` and others) fail with the reason. | Driven as a child process in `test-node/cli-interop.test.ts`; the records are checked against the shapes in pi's documentation. No pi front end was run against it. |
| pi's loop with this sandbox | pi's `mcp.json` starts `fwa mcp serve`. With `"exposure": "direct"` the tools are declared to the model like pi's own; with `--no-builtin-tools` they are the only ones. | `examples/interop/try.sh` ran pi 1.7.0 against fake vendors (2026-12-02): it wrote a file through `fwa mcp serve`. |
| pi's loop with this egress proxy | pi's `models.json` `baseUrl` points at `fwa egress serve` (`http://127.0.0.1:<port>/anthropic` or `.../openai/v1`), and its `apiKey` is the token. | The same run: pi called the model through the proxy. No real vendor was involved. |
| A session read by pi | `fwa export --pi-session <file>` writes the main conversation as a pi session file, version 3. One way only. | Checked against pi's documented format; no pi read the file. |
| Any program driving a session | `fwa rpc` (the client protocol v3, `--dialect fwa`), `fwa run --events jsonl`, and `fwa acp` for an editor that speaks the Agent Client Protocol. | `test-node/cli-rpc.test.ts`, `cli-acp.test.ts`, `cli-interop.test.ts` |

`examples/interop/` holds the files for pi and for Claude Code, which combines the
same way (`ANTHROPIC_BASE_URL` at the proxy, `.mcp.json` starting `fwa mcp serve`),
and a script that runs both against scripted vendors.

**What `fwa egress serve` does not do.** It protects the keys and the budgets, and
nothing else. pi's own tools (`bash`, `edit` and the rest) still run on the host with
pi's permissions. To contain pi, turn its own tools off and give it only those of
`fwa mcp serve`, and keep the keys out of its environment.

### What pi can take from this harness

- **The sandbox**, through MCP: JavaScript and Python in WebAssembly, copy-on-write
  layers, and no network but through the proxy.
- **The egress proxy**: keys out of pi's process, per-role rules, budgets that
  survive a restart (`<dir>/egress-ledger.jsonl`), scanning and redaction.
- **The pure core**, as `examples/foreign-loop` shows, for a loop that wants
  `step`/`apply`, policy, run bounds and loop checks as data.

### What this harness does not take from pi, and why

- **pi-ai, or any other library over many providers, as a model provider.** Models
  come only from Claude and OpenAI through their official SDKs (D13, A7). A gateway
  library would put third-party code between the agent and the vendor, and its own
  connections beside the egress proxy (D42).
- **pi, or any native agent, as a subagent.** A native process with its own network
  and secrets would break the separation of brain and hands (D2), the one executor
  (D8) and the one way out (D42).
- **Extensions that run in-process with no sandbox, and hooks with side effects on
  the host.** Hooks here are pure functions, or commands inside the realm (D47, D52).
- **Permission prompts or modes.** The agent always runs without asking (D50); the
  sandbox, the egress proxy, sandbox parameters the agent cannot change, policy,
  budgets and hooks are what make that safe.
- **Branches inside one session** (pi's session trees). A session here is one log;
  `fwa sessions fork` copies a whole session instead.
