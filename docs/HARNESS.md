# How the harness is assembled, and how its parts mix and match

For someone who wants to know what runs where: the packages, the ports between them, what each host
puts in which process or Worker, and which parts can be used alone or with another harness. DESIGN
[5](DESIGN.md#5-architecture), [7.3](DESIGN.md#73-host-profiles),
[8](DESIGN.md#8-agent-core-and-its-imperative-shell) and
[29](DESIGN.md#29-modularity-and-interoperability-i1-to-i6-d53-d54) specify them;
[STATUS.md](STATUS.md) says what is verified. [ARCHITECTURE](ARCHITECTURE.md) follows the loop and
recovery through the code, [USAGE](USAGE.md) gives the commands, and [INTEROP](INTEROP.md) the
set-up with other agents. `fwa` is `packages/hosts/host-node/src/cli/cli.ts`, run with `node` or the
[Deno launcher](USAGE.md#deno).

## The parts

Two halves never share a process or a thread (D2): the **agent** (the brain) decides, and the
**workspace realm** (the hands) runs code and holds the files. Between them is one message channel,
and the agent treats everything on it as untrusted. Every request that leaves the agent, model
calls included, goes through the **egress proxy**, the only part that holds secrets. The realm has
no network: a program reaches it only by calling `tools.web_fetch`, a host call that the agent
performs through the egress proxy like any other tool call. Git, npm and Python package downloads
are made by the agent the same way; the realm only unpacks what they fetched.

```mermaid
flowchart TB
  accTitle: Packages and ports
  accDescr: The web client and fwa rpc speak the client protocol to the runtime; fwa rpc with the pi dialect and fwa acp translate into it in process; fwa run and chat call the session directly. The runtime drives the pure core and performs its effects through ports. The providers, and the runtime for web_fetch, git and package downloads, send their requests through the egress proxy, which alone holds secrets. The realm runs the shell, QuickJS, Pyodide and WASI tools on a SQLite workspace and has no network; a program's web_fetch is a host call back to the runtime. A host package assembles all of these.
  subgraph clients["Clients"]
    protocol["ui/ui-web, fwa serve, fwa rpc --dialect fwa: client protocol v3"]
    dialects["fwa rpc --dialect pi, fwa acp"]
    cli["fwa run, fwa chat"]
  end
  subgraph host["A host package: hosts/*, the composition root"]
    subgraph agentSide["Agent: the brain"]
      core["agent/core: step, apply, policy, bounds, loop checks, workflows"]
      runtime["agent/runtime: actor runner, session, configuration"]
      tools["agent/tools, agent/ext: tools, hooks, MCP client"]
      ports["agent/ports: Store, Workspace, ModelProvider, PackageInstaller, Hooks, Decisions, Timers, Telemetry"]
    end
    providers["providers/*: official Claude and OpenAI SDKs"]
    egress["egress/egress: rules, secrets by destination, scanning, redaction, budgets"]
    subgraph realm["Workspace realm: the hands, no network, no secrets"]
      executors["sandbox/workspace-host: shell, QuickJS, Pyodide, WASI tools"]
      layers[("sandbox/workspace-core: SQLite layers and chunks")]
    end
  end
  protocol --> runtime
  dialects -- "translated in process" --> runtime
  cli -- "the session, directly" --> runtime
  runtime --> core
  runtime --> tools
  runtime --> ports
  ports -- "Workspace: one untrusted channel" --> executors
  executors --> layers
  executors -. "tools.web_fetch: a host call" .-> runtime
  ports -- ModelProvider --> providers
  providers -- "the proxy's fetch" --> egress
  runtime -- "web_fetch, git, npm, wheels, MCP" --> egress
  egress --> net(("Allowed hosts"))
```

| Component (`packages/`) | Packages | What it is |
|---|---|---|
| `agent/` | `core`, `codec`, `ports`, `git`, `npm`, `runtime`, `tools`, `ext`, `codemode`, `self`, `facts` | The pure core, the codecs, the port interfaces, the imperative shell every host shares, the tools, hooks and MCP client, code mode, the self-manifest and the fact graph |
| `sandbox/` | `workspace-core`, `workspace-host`, `python`, `wasm-tools` | The filesystem on SQLite (pure planning and the code that runs it), Pyodide, QuickJS and the WASI tools |
| `egress/` | `egress` | The egress proxy: a library, the relay for browsers, and the reverse proxy for other agents |
| `providers/` | `provider-anthropic`, `provider-openai` | The two model adapters, each on its vendor's official SDK |
| `hosts/` | `host-node`, `host-browser`, `host-cloudflare`, `host-wasmtime` | One assembly per platform |
| `ui/` | `design`, `ui-web`, `site` | The design system, the web client, and this site |
| `evals/` | `evals` | The scripted model, the end-to-end tests and the evaluation suite |

The pure code ([CONTRIBUTING](../CONTRIBUTING.md#house-rules)) does no I/O, reads no clock and uses
no randomness. The imperative shell performs what the core asks and decides nothing (D16).

### Ports

A port is an interface the imperative shell implements ([DESIGN 5.2](DESIGN.md#52-ports)). The core
never calls one: it returns effects as data, and the runtime performs them through the ports, in
`@fwa/ports` (`packages/agent/ports/src/ports/ports.ts`).

| Port | What it does | Implementations |
|---|---|---|
| `Store` | Event logs, mailboxes, outboxes, small state, search over history | SQLite file (Node, Deno), SQLite on OPFS (browser), the Durable Object's SQLite (Cloudflare), the host's `sql` import (wasmtime) |
| `Workspace` | File operations, programs, snapshots, forks, merges, diffs, and the file side of git, npm and wheels | A channel to the session's own realm, or to a named sandbox's socket ([28](DESIGN.md#28-shared-sandboxes-d49)) |
| `ModelProvider` | A streamed completion with tools, and its usage | `provider-anthropic`, `provider-openai`, the scripted model of `evals` |
| `PackageInstaller` | Resolves and downloads Python packages through the egress proxy, and has the realm unpack them | `runtime`'s wheel installer; one that refuses on a host without Python |
| `Hooks` | Runs a program hook in a QuickJS instance with no capabilities | `ext`'s hook runner |
| `Decisions` | One closed question to a decision service ([27.2](DESIGN.md#272-the-service-and-how-it-is-reached)) | `runtime/src/decisions` |
| `Timers` | Clock and deadline wakeups | In-process timers; Durable Object alarms |
| `Telemetry` | Logs, spans and metrics ([31](DESIGN.md#31-observability-ob1-to-ob6-d55)) | OTLP JSON lines files (Node, Deno); the console (browser, Cloudflare, wasmtime) |

The egress proxy (`EgressProxy` in `@fwa/egress`) and its secret store (`Secrets`) are given to the
session beside the ports. Conformance suites (`@fwa/runtime/conformance`) check each implementation
on Node, Deno, in the browsers and in local workerd, the workspace, Store, fact graph and egress
suites also under wasmtime; the package installer has none of its own
([STATUS](STATUS.md#conformance-suites)).

### The composition root of each host

A host opens what differs on its platform (store, realm, egress proxy, where the build's files are
read from) and passes it to `assembleSession` (`@fwa/host-node/assemble`,
`packages/hosts/host-node/src/session/assemble-session.ts`), which every host runs to wire the
tools, self-manifest, hook runner, project memory and wheel installer into one `Session`.

| Host | Composition root | The agent runs in | The realm runs in | The egress proxy runs in | Program hooks run in |
|---|---|---|---|---|---|
| Node, Deno | `packages/hosts/host-node/src/session/open-session.ts` | The main process | A child process under the runtime's permission model, or a named sandbox's process | The main process | A worker thread |
| Browser | `packages/hosts/host-browser/src/web/agent.ts` | A Worker on the app origin | A Worker on a second, sandbox origin, behind a policy with no network | The agent's Worker, or `fwa relay` (a Node process) when the model is reached through a relay | A Worker the agent's Worker starts |
| Cloudflare | `packages/hosts/host-cloudflare/src/agent/agent-object.ts` | A Durable Object per session, holding no secrets | A facet loaded by the Worker loader with outbound network disabled, reached over a WebSocket | A separate egress Worker, reached by a service binding | The Durable Object |
| wasmtime | `packages/hosts/host-wasmtime/src/guest/agent.ts` | A WebAssembly component | A second component without HTTP | The agent's component, over `wasi:http` | None: a configuration with one does not open |

[DESIGN 7.3](DESIGN.md#73-host-profiles) lists the rest, and [CONTAINMENT](CONTAINMENT.md) how
each realm is contained. Cloudflare is tested in local workerd only; wasmtime runs no programs (its
components' engine has no WebAssembly).

## The path of a turn

```mermaid
sequenceDiagram
  accTitle: The path of a turn and of an egress request
  accDescr: The runner puts the user's message in the mailbox, calls the pure step, and commits events and effects before handing any effect to the session. The session performs a model call through the provider, whose requests go through the egress proxy, which checks the rules, attaches the key and redacts the answer. A tool call goes to the realm. Every outcome comes back to the runner as a new message, until the core stops the turn.
  actor User
  participant Runner as Actor runner
  participant Core as Pure core
  participant Session
  participant Provider
  participant Egress as Egress proxy
  participant Model as Model API
  participant Realm
  User->>Runner: message, to the mailbox
  Runner->>Core: step
  Core-->>Runner: events, CallModel
  Note over Runner: commit events and effects (D17)
  Runner->>Session: perform CallModel
  Session->>Provider: call
  Provider->>Egress: fetch, placeholder key
  Note over Egress: rules, egress hooks, budget, key, scan
  Egress->>Model: HTTPS
  Model-->>Egress: stream
  Egress-->>Provider: redacted
  Provider-->>Session: answer
  Session-->>Runner: answer, as a message
  Runner->>Core: step
  Core-->>Runner: events, RunTool
  Note over Runner: commit
  Runner->>Session: perform RunTool
  Session->>Realm: tool call
  Realm-->>Session: result
  Session-->>Runner: result, as a message
  Runner->>Core: step: bounds, loops
```

A message reaches the main agent's durable mailbox from a client of client protocol v3 (WebSocket,
standard input or `postMessage`), or from `fwa run` and `chat`, which call the session directly. A
`CallModel` goes to the provider's SDK with the proxy's `fetch` and a placeholder key (E10); the
proxy attaches the destination's secret, records the request and redacts the answer
([DESIGN 24](DESIGN.md#24-egress-proxy)). A tool call passes policy and hooks, then runs in the
realm on the agent's layer, committed at its return. [ARCHITECTURE](ARCHITECTURE.md#the-loop)
follows each step through the runner and the core, and [recovery](ARCHITECTURE.md#recovery-from-a-crash)
from a crash at any of them; the same log drives the web client, `fwa log`, `fwa decisions` and the
graders.

## The sandbox

```mermaid
flowchart TB
  accTitle: The sandbox's layers
  accDescr: In the realm, with no network and no secrets, the executors share one filesystem on a chain of copy-on-write layers in SQLite. A turn's snapshot is the layer sealed as it opened. A subagent forks a layer from a sealed one and merges back. A rewind to turn 1 seals the agent's top layer and forks a new top from turn 1's snapshot, so nothing is dropped.
  subgraph realm["Workspace realm: no network, no secrets, its own database only"]
    direction TB
    exec["Shell built-ins, QuickJS, Pyodide, WASI tools"]
    fs["One synchronous filesystem API"]
    exec --> fs
    subgraph chain["A chain of copy-on-write layers in SQLite"]
      direction BT
      base["Base layer: the imported project"] --> s1["Snapshot: sealed as turn 1 opened"]
      s1 --> s2["Snapshot: sealed as turn 2 opened"]
      s2 --> top["Writable top: the main agent"]
      s2 --> child["Subagent's layer, forked from a sealed one"]
      s1 --> after["New writable top after a rewind to turn 1"]
    end
    fs --> chain
  end
  child -. "merge: the child's diff, all or nothing" .-> top
  top -. "rewind 1: seal the top, fork from turn 1's snapshot" .-> after
```

- **The realm** is the containment boundary (D10), with only its own database; where it runs on
  each host is in the table above.
- **Executors** (D8, D9, D12): the shell's built-ins, JavaScript in QuickJS, Python in Pyodide (a
  fresh interpreter for every run, D11), and WASI tools (`awk`, `diff`, `sqlite3`), on one
  synchronous filesystem over the SQLite handle of the realm's thread (D4).
- **Layers** ([DESIGN 6](DESIGN.md#6-filesystem)): stored as content-defined chunks, so a
  snapshot after a small edit stores only the chunks around it. A subagent's merge fails rather than
  merging in part. `fwa rewind <n>` puts the files back to turn `n`'s snapshot and undoes the
  conversation from it on; in a named sandbox it rewinds the shared tree in place. Retention thins
  old snapshots ([USAGE](USAGE.md#snapshots-and-rewind)).
- **Named sandboxes** ([DESIGN 28](DESIGN.md#28-shared-sandboxes-d49)): on Node and Deno, several
  sessions can share one realm.

## Decision models in the loop

A decision model answers a closed question with a probability and writes no text. It
sits at the hook points and at the acceptance judge, never in place of the model's choice of
action, and can only take something away: deny a call, add a notice, fail or pass a judged check.
[DESIGN 27](DESIGN.md#27-decision-models-dm1-to-dm9) has the diagram and the evidence for each use.

## Mix and match

Each part below can be used without the rest, or in place of the matching part of another harness.
[USAGE](USAGE.md#with-other-agents-and-programs) gives each command with its options, and
[INTEROP](INTEROP.md) combines the parts with opencode, pi, Qwen Code, Codex CLI and Claude Code,
both ways, with worked examples, what was verified, and the gaps.

| Part | How to use it alone | Tested |
|---|---|---|
| **The sandbox** | `fwa mcp serve` gives one role's tools (files, shell, JavaScript, Python) over MCP on standard input and output, each call checked against that role's policy, hooks and bounds and recorded in a session log. `fwa sandbox create` makes a named sandbox from the realm's settings alone. | `test-node/cli-mcp.test.ts` (with a containment test), `test/mcp-stdio-server.test.ts` on Node and Deno, `evals/test/sandbox-shared.test.ts` |
| **The egress proxy** | `fwa egress serve` is a local reverse proxy for `POST /anthropic/v1/messages` and `/openai/v1/responses`. It holds the keys and applies the role's rules, hooks, scanning, redaction and budgets; the other agent gets a token in place of a key. `fwa relay` serves a browser agent from a file of the egress settings alone (`examples/relay.json`). The library (`createEgressProxy` in `@fwa/egress`) depends only on `core` and `codec`. | `egress/test/edge.test.ts`, `test-node/cli-egress.test.ts` with fake vendors |
| **The tools** | Over MCP, through `fwa mcp serve` above. The `tools` package cannot be called without a session: a tool is a parser from arguments to an invocation that the session and the realm perform, and it needs `egress` and `facts`. | As for the sandbox |
| **The pure core** | `makeAgent(parameters, zero)` from `@fwa/core` returns an actor with `step` and `apply`; another loop performs its effects. `examples/foreign-loop` does this with `@fwa/core` as its only dependency, and its README states the effect performer's contract. | `evals/test/foreign-loop.test.ts` runs a turn and restarts it twice in the middle |
| **The decision service** | Any service that speaks one of the APIs of [DESIGN 27.2](DESIGN.md#272-the-service-and-how-it-is-reached) can be configured in place of the hosted one: System One (`POST <base>/v1/systemone`), OpenAI's Decisions API, a Hugging Face zero-shot classifier, or a language model told to answer in the decision schema through Messages, Responses or Chat Completions. The adapters live in `runtime` and are used inside a session only. | `evals/test/decisions.test.ts`, `evals/test/decision-apis.test.ts`, the `decisions` conformance suite |
| **The hosts** | Each host is one assembly of the same parts: `fwa` on Node and Deno, `fwa-browser serve` for the browser, local workerd for Cloudflare, `host.py` for wasmtime. The browser, Cloudflare and wasmtime hosts import `assembleSession` from `host-node`. | `test`, `test:deno`, `test:browser`, `test:cloudflare`, `test:wasmtime`, each a CI job |
| **The providers** | `anthropicProvider()` and `openaiProvider()` implement `ModelProvider` and need `core`, `codec` and `ports` only, not the session or Pyodide. They expect the egress proxy's `fetch`. | The `model-provider` conformance suite on Node, Deno and Chromium; `evals/test/parts-alone.test.ts` checks that they do not reach the session |
| **The UI** | `ui/ui-web` speaks client protocol v3 and works against any server that speaks it. `ui/design` is usable on its own, with its Storybook. | `evals/test-a11y/web-client.test.ts`, `ui/design/test-a11y` |
| **The store** | Behind the `Store` port. | The `store` and `sql-store` conformance suites on Node, Deno and Chromium |

`workspace-host` (it brings Pyodide), `runtime`, `tools`, `ext` and the session's configuration
sections cannot be used alone yet; [STATUS](STATUS.md#interfaces) lists why. Every package is
private: nothing is published to npm.

## Using it with pi

[INTEROP](INTEROP.md#pi) covers it: pi's loop with this sandbox and egress proxy, pi's front ends
through `fwa rpc --dialect pi`, and pi session files through `fwa export --pi-session` (one way).
Any other program can drive a session through `fwa rpc` (client protocol v3), `fwa run --events
jsonl`, or `fwa acp` for an Agent Client Protocol editor ([INTEROP](INTEROP.md)).
