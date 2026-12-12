# How the harness is assembled, and how its parts mix and match

How the parts fit together, and which you can use alone or with another harness. DESIGN 5, 7.3, 8
and 29 ([DESIGN.md](DESIGN.md)) specify them; [STATUS.md](STATUS.md) says what is verified. `fwa`
is `packages/hosts/host-node/src/cli/cli.ts`, run with `node` or the [Deno launcher](USAGE.md#deno).

## The parts

Two halves never share a process or a thread (D2): the **agent** (the brain) decides, and the
**workspace realm** (the hands) runs code and holds the files. Between them is one message channel,
and the agent treats everything on it as untrusted. Every request that leaves the agent, model
calls included, goes through the **egress proxy**, the only part that holds secrets.

```mermaid
flowchart TB
  accTitle: Packages and ports
  accDescr: Clients reach the runtime through the client protocol. The runtime drives the pure core and performs its effects through ports. The providers send their requests through the egress proxy, which alone holds secrets. The realm runs QuickJS, Pyodide and WASI tools on a SQLite workspace and has no network. A host package assembles all of these.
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

A port is an interface the imperative shell implements (DESIGN 5.2). The core never calls one: it
returns effects as data, and the runtime performs them through the ports, in `@fwa/ports`
(`packages/agent/ports/src/ports/ports.ts`).

| Port | What it does | Implementations |
|---|---|---|
| `Store` | Event logs, mailboxes, outboxes, small state, search over history | SQLite file (Node, Deno), SQLite on OPFS (browser), the Durable Object's SQLite (Cloudflare), the host's `sql` import (wasmtime) |
| `Workspace` | File operations, programs, snapshots, forks, merges, diffs | A channel to the session's own realm, or to a named sandbox's socket (28) |
| `ModelProvider` | A streamed completion with tools, and its usage | `provider-anthropic`, `provider-openai`, the scripted model of `evals` |
| `Hooks` | Runs a program hook in a QuickJS instance with no capabilities | `ext`'s hook runner |
| `Decisions` | One closed question to a decision service (27.2) | `runtime/src/decisions` |
| `Timers` | Clock and deadline wakeups | In-process timers; Durable Object alarms |
| `Telemetry` | Logs, spans and metrics (31) | OTLP JSON lines files (Node, Deno); the console (browser, Cloudflare) |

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

| Host | Composition root | The agent runs in | The realm runs in |
|---|---|---|---|
| Node, Deno | `packages/hosts/host-node/src/session/open-session.ts` | The main process | A child process under the runtime's permission model, or a named sandbox's process |
| Browser | `packages/hosts/host-browser/src/web/agent.ts` | A Worker on the app origin | A Worker on a second, sandbox origin, behind a policy with no network |
| Cloudflare | `packages/hosts/host-cloudflare/src/agent/agent-object.ts` | A Durable Object per session | A facet of that object with outbound network disabled |
| wasmtime | `packages/hosts/host-wasmtime/src/guest/agent.ts` | A WebAssembly component | A second component without HTTP |

DESIGN 7.3 lists the rest. Cloudflare is tested in local workerd only; wasmtime runs no programs
(its components' engine has no WebAssembly).

## The path of a turn

```mermaid
sequenceDiagram
  accTitle: The path of a turn and of an egress request
  accDescr: The runner puts the user's message in the mailbox, calls the pure step, and commits events and effects before performing any. A model call goes through the egress proxy, which checks the rules, attaches the key and redacts the answer. A tool call goes to the realm. Every outcome is a new message, until the core stops the turn.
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

1. A client sends the message over client protocol v3 (WebSocket, standard input or `postMessage`)
   into the main agent's durable mailbox.
2. The actor runner (`packages/agent/runtime/src/session/runner.ts`) takes the next message by
   priority, folds the log, calls `step`, commits events and effects in one transaction (D17), and
   only then performs the effects. Every outcome, success or failure, becomes a message.
3. A `CallModel` goes to the provider's SDK with the proxy's `fetch` and a placeholder key (E10).
   The proxy checks the role's rules, runs `BeforeEgress` hooks, counts the budget, attaches the
   destination's secret, scans and records the request, and redacts the answer (section 24).
4. A tool call passes policy and hooks, then runs in the realm on the agent's layer, committed at
   its return. A program's `fetch` goes back to the agent and out through the proxy.
5. After each result the core checks bounds, loop patterns and the compaction threshold.

**Replay.** State is the fold of the event log (D6). On recovery the runner delivers `Resumed` with
the effects committed and never answered; the core re-issues a model call under its idempotency key
and marks a tool call without a result `tool_outcome_unknown` (8.6). Code-mode programs resume by
replay (D37). The same log drives the web client, `fwa log`, `fwa decisions` and the graders.
[ARCHITECTURE](ARCHITECTURE.md) follows the loop and recovery through the code.

## The sandbox

```mermaid
flowchart TB
  accTitle: The sandbox's layers
  accDescr: In the realm, with no network and no secrets, the executors share one filesystem on a chain of copy-on-write layers in SQLite. A subagent forks a layer from a sealed one and merges back; rewind drops the layers above a turn's snapshot.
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

- **The realm** is the containment boundary (D10), with only its own database; where it runs on
  each host is in the table above. A program's `fetch` goes through the agent's egress proxy.
- **Executors** (D8, D9, D12): the shell's built-ins, JavaScript in QuickJS, Python in Pyodide (a
  fresh interpreter for every run, D11), and WASI tools (`awk`, `diff`, `sqlite3`), on one
  synchronous filesystem over the SQLite handle of the realm's thread (D4).
- **Layers** (section 6): stored as content-defined chunks, so a snapshot after a small edit stores
  only the chunks around it. A subagent's merge fails rather than merging in part. `fwa rewind <n>`
  restores files and conversation to turn `n`'s snapshot; retention thins old snapshots.
- **Named sandboxes** (section 28): on Node and Deno, several sessions can share one realm.

## Decision models in the loop

A decision model answers a closed question with a probability and writes no text (section 27). It
sits at the hook points and at the acceptance judge, never in place of the model's choice of
action, and can only take something away: deny a call, add a notice, fail or pass a judged check.
[DESIGN 27](DESIGN.md#27-decision-models-dm1-to-dm9) has the diagram and the evidence for each use.

## Mix and match

Each part below can be used without the rest, or in place of the matching part of another harness.
[INTEROP](INTEROP.md) combines them with opencode, pi, Qwen Code, Codex CLI and Claude Code, both
ways, with worked examples, what was verified, and the gaps.

| Part | How to use it alone | Tested |
|---|---|---|
| **The sandbox** | `fwa mcp serve --config <file> --role <role> --dir <dir>` gives one role's tools (files, shell, JavaScript, Python) over MCP on standard input and output, each call checked against that role's policy, hooks and bounds and recorded in a session log. `fwa sandbox create <name> --config examples/sandbox.json` makes a named sandbox from the realm's settings alone. | `test-node/cli-mcp.test.ts` (with a containment test), `test/mcp-stdio-server.test.ts` on Node and Deno, `evals/test/sandbox-shared.test.ts` |
| **The egress proxy** | `fwa egress serve --config <file> --role <role> --dir <dir> --listen 127.0.0.1:<port> --token-env <var> --max-request-bytes <n> --max-concurrent <n>` is a local reverse proxy for `POST /anthropic/v1/messages` and `/openai/v1/responses`. It holds the keys and applies the role's rules, hooks, scanning, redaction and budgets; the other agent gets a token in place of a key. `fwa relay` serves a browser agent from a file of the egress settings alone (`examples/relay.json`). The library (`createEgressProxy` in `@fwa/egress`) depends only on `core` and `codec`. | `egress/test/edge.test.ts`, `test-node/cli-egress.test.ts` with fake vendors |
| **The tools** | Over MCP, through `fwa mcp serve` above. The `tools` package cannot be called without a session: a tool is a parser from arguments to an invocation that the session and the realm perform, and it needs `egress` and `facts`. | As for the sandbox |
| **The pure core** | `makeAgent(parameters, zero)` from `@fwa/core` returns an actor with `step` and `apply`; another loop performs its effects. `examples/foreign-loop` does this with `@fwa/core` as its only dependency, and its README states the effect performer's contract. | `evals/test/foreign-loop.test.ts` runs a turn and restarts it twice in the middle |
| **The decision service** | Any service that speaks one of the APIs of DESIGN 27.2 can be configured in place of the hosted one: System One (`POST <base>/v1/systemone`), OpenAI's Decisions API, a Hugging Face zero-shot classifier, or a language model told to answer in the decision schema through Messages, Responses or Chat Completions. The adapters live in `runtime` and are used inside a session only. | `evals/test/decisions.test.ts`, `evals/test/decision-apis.test.ts`, the `decisions` conformance suite |
| **The hosts** | Each host is one assembly of the same parts: `fwa` on Node and Deno, `fwa-browser serve` for the browser, local workerd for Cloudflare, `host.py` for wasmtime. The browser, Cloudflare and wasmtime hosts import `assembleSession` from `host-node`. | `test`, `test:deno`, `test:browser`, `test:cloudflare`, `test:wasmtime`, each a CI job |
| **The providers** | `anthropicProvider()` and `openaiProvider()` implement `ModelProvider` and need `core`, `codec` and `ports` only, not the session or Pyodide. They expect the egress proxy's `fetch`. | The `model-provider` conformance suite on Node, Deno and Chromium; `evals/test/parts-alone.test.ts` checks that they do not reach the session |
| **The UI** | `ui/ui-web` speaks client protocol v3 and works against any server that speaks it. `ui/design` is usable on its own, with its Storybook. | `evals/test-a11y/web-client.test.ts`, `ui/design/test-a11y` |
| **The store** | Behind the `Store` port. | The `store` and `sql-store` conformance suites on Node, Deno and Chromium |

`workspace-host` (it brings Pyodide), `runtime`, `tools`, `ext` and the session's configuration
sections cannot be used alone yet; [STATUS](STATUS.md#interfaces) lists why. Every package is
private: nothing is published to npm.

## Using it with pi

[INTEROP](INTEROP.md#pi) covers pi's loop with this sandbox and egress proxy (pi 1.7.0, scripted
vendors), pi's front ends through `fwa rpc --dialect pi`, and pi session files through
`fwa export --pi-session` (one way), and
[what this harness does not take from others, and why](INTEROP.md#what-this-harness-does-not-take-from-others-and-why).
Any program can drive a session through `fwa rpc` (client protocol v3), `fwa run --events jsonl`,
or `fwa acp` for an Agent Client Protocol editor (`test-node/cli-rpc.test.ts`,
`cli-interop.test.ts`, `cli-acp.test.ts`).
