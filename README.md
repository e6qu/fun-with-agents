# fun-with-agents

A general-purpose agent, strongest at coding, with its own WebAssembly sandbox that runs JavaScript
and Python.

- One TypeScript codebase runs on Node and Deno, in the browser, on Cloudflare Workers (in local
  workerd) and, as a stretch, under wasmtime.
- The core is pure: every decision is a function of the event log, so a session can be replayed,
  rewound and recovered after a crash.
- Every setting is required, and every failure is loud.

[docs/DESIGN.md](docs/DESIGN.md) is the source of truth. [docs/STATUS.md](docs/STATUS.md) says what
is built, how it was checked, and what is not verified.

Try it in the browser: [the demo](https://e6qu.github.io/fun-with-agents/demo/), with your own key,
or a scripted demo agent with no key.

## What it does

- **A sandbox with one way out.** Tools and programs run in a WebAssembly realm on a copy-on-write
  SQLite filesystem: QuickJS, Pyodide, `awk`, `diff`, `sqlite3`, a shell and git over HTTPS. Its
  only way to the network is the egress proxy, which applies per-role rules and budgets and is the
  only place secrets are attached. See [the sandbox](docs/HARNESS.md#the-sandbox) and [the egress
  proxy](docs/DESIGN.md#24-egress-proxy).
- **Decision models.** A small model answers closed questions with a probability per option, in one
  pass, writing no text. It can deny a tool call, add a notice to a tool's output, send the agent
  back from a premature stop, and settle a judged acceptance check without calling the expensive
  judge, which is where it saves cost. It plugs in as a hook and as the judge's first step, starts
  in shadow mode, and can only take something away. See [DESIGN
  27](docs/DESIGN.md#27-decision-models-dm1-to-dm9) and [where it sits in the
  loop](docs/HARNESS.md#decision-models-in-the-loop).
- **Crash-only actors.** Agents, subagents and workflows are actors with durable mailboxes. Each
  step's events and effects commit before anything is performed, mail is delivered exactly once,
  and starting is recovering: a killed process picks up where its log ends. See [how the code
  works](docs/ARCHITECTURE.md).
- **Workflows.** A lead agent runs a directed acyclic graph of subagent tasks, each with a role, a
  brief and acceptance checks, with data passed along the edges and every step logged. See [DESIGN
  20](docs/DESIGN.md#20-workflows).
- **Mix and match.** The parts meet at typed ports. The sandbox, the egress proxy, the tools over
  MCP, the core and the providers can each serve another harness, and pi, Claude Code or an editor
  can drive this one. See [mix and match](docs/HARNESS.md#mix-and-match) and [using it with
  pi](docs/HARNESS.md#using-it-with-pi).
- **Hosts.** See [DESIGN 7.3](docs/DESIGN.md#73-host-profiles).
  - Node and Deno: command line, HTTP and WebSocket server, named sandboxes shared by several
    sessions.
  - The browser: the agent and the sandbox on two origins.
  - Cloudflare: a Durable Object per session.
  - wasmtime: two WebAssembly components.
- **Snapshots and rewind.** A turn can start with a snapshot of the files, stored in content-defined
  chunks; `rewind` puts the files and the conversation back. See [snapshots and
  rewind](docs/USAGE.md#snapshots-and-rewind).
- **Protected paths.** Per project, files the agent may not change or may not see; `export` refuses
  to carry a change to them. When the agent works on its own repository, an allowlist decides what
  it may change. See [protected paths](docs/USAGE.md#protected-paths) and
  [CONTRIBUTING](CONTRIBUTING.md#protected-paths-of-this-repository).
- **Observability.** Logs, traces and metrics as OTLP/JSON files, secrets redacted, read with `fwa
  logs`, `traces` and `metrics`, and shippable with an OpenTelemetry Collector. See [reading what it
  did](docs/USAGE.md#reading-what-it-did).
- **An accessible web UI.** The web client and its design system are checked for WCAG 2.2 AA with
  axe and keyboard tests, in light and dark. See [DESIGN
  32](docs/DESIGN.md#32-the-web-ui-ui1-to-ui7-d57).

## Quick start

Requires Node 26 or newer and pnpm 10.

```bash
git clone https://github.com/e6qu/fun-with-agents.git
cd fun-with-agents
pnpm install
alias fwa='node packages/hosts/host-node/src/cli/cli.ts'
ANTHROPIC_API_KEY=... fwa run --config examples/config.claude.json --dir ./session "Write hello.py and run it."
```

The configuration names the environment variable each secret is read from; only the egress proxy
reads it. `examples/` also has configurations for OpenAI, a small model, decision models,
self-improvement and the browser.

## Using the command line

```bash
fwa chat --config examples/config.claude.json --dir ./session        # a prompt; type while a turn runs to steer it
fwa log --config examples/config.claude.json --dir ./session         # the session's events
fwa import ~/code/app --config examples/config.claude.json --dir ./session
fwa diff --stat --config examples/config.claude.json --dir ./session
fwa export --to ~/code/app --config examples/config.claude.json --dir ./session
fwa turns --config examples/config.claude.json --dir ./session       # turns and their snapshots
fwa rewind 3 --config examples/config.claude.json --dir ./session
fwa serve --config examples/config.claude.json --dir ./session --listen 127.0.0.1:8080 --token-env FWA_TOKEN --follow-queue 10000
fwa help                                                             # every command and its options
```

[docs/USAGE.md](docs/USAGE.md) covers each of these, and Deno, named sandboxes, decision models, the
other hosts, `mcp serve`, `egress serve`, `rpc`, `acp`, and the logs, traces and metrics.

## Reading on

| Document | What it covers |
|---|---|
| [docs/USAGE.md](docs/USAGE.md) | Running it, working on a project, reading what it did |
| [docs/HARNESS.md](docs/HARNESS.md) | How the harness is assembled, and how its parts mix and match with other harnesses, pi among them |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | How the code works: the actors, the loop, subagents and mail, and recovery from a crash |
| [docs/INTEROP.md](docs/INTEROP.md) | Mixing and matching with opencode, pi, Qwen Code, Codex CLI and Claude Code: worked examples, what was verified, the gaps |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Set-up, house rules, layout, checks and CI |
| [docs/DESIGN.md](docs/DESIGN.md) | The requirements, the decisions and the design |
| [docs/STATUS.md](docs/STATUS.md) | What is built, what is verified, and what is not |
| [docs/CONTAINMENT.md](docs/CONTAINMENT.md) | How the sandbox is contained on each host |
| [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md) | The security review and its findings |

The project's site renders these documents, with Storybook for the design system; see
[CONTRIBUTING](CONTRIBUTING.md#the-site).

## Licence

MIT, copyright Adrian Mârza. See [LICENSE](LICENSE).
