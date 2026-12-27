# fun-with-agents

A general-purpose agent, strongest at coding, with its own WebAssembly sandbox that runs JavaScript
and Python. One strict TypeScript codebase runs on Node and Deno, in the browser, on Cloudflare
Workers (in local workerd) and under wasmtime.

[docs/DESIGN.md](docs/DESIGN.md) is the source of truth. [docs/STATUS.md](docs/STATUS.md) says what
is built, how it was checked, and what is not verified.

Try it in the browser: [the demo](https://e6qu.github.io/fun-with-agents/demo/), with your own key,
or a scripted demo agent with no key.

## What it does

- **Always unattended.** Policy allows or denies each action without an approval prompt. You can
  [set policy](docs/USAGE.md#setting-policy) directly or ask the agent to edit a configuration for
  a future run.
- **Shared workspaces and selectable environments.** Give conversations a shared
  project and separate histories. Run native tools in a local Docker image or
  use the built-in sandbox. Switch between them without losing history.
  [Use credentials through the proxy](docs/USAGE.md#authenticated-requests-from-programs).
  [Try two sessions](docs/SANDBOXES.md#workspaces-and-environments).
- **A sandbox with one way out.** By default tools and programs run in the workspace realm, a WebAssembly
  sandbox on a copy-on-write SQLite filesystem. Its only way to the network is the egress proxy,
  which applies per-role rules and budgets and is the only place secrets are attached. See [the
  sandbox](docs/HARNESS.md#the-sandbox) and [the egress proxy](docs/DESIGN.md#24-egress-proxy).
- **Private compute per conversation.** Release idle sandboxes and resume locally,
  through SSH or on managed workers in AWS, Google Cloud or Azure. See the
  [sandbox and inference deployment guide](docs/SANDBOXES.md).
- **A pure core.** Every decision is a function of the event log, so a session can be replayed,
  rewound and recovered after a crash. Agents, subagents and workflows are crash-only actors with
  durable mailboxes. See [how the code works](docs/ARCHITECTURE.md).
- **Decision models.** A small model answers closed questions with a probability per option. It can
  deny a tool call or settle an acceptance check without calling the judge, and can only take
  something away. See [DESIGN 27](docs/DESIGN.md#27-decision-models-dm1-to-dm9).
- **Mix and match.** The parts meet at typed ports. The sandbox, the egress proxy, the tools over
  MCP and the providers can serve another harness, and pi, Claude Code or an editor can drive this
  one. See [mix and match](docs/HARNESS.md#mix-and-match) and [INTEROP](docs/INTEROP.md).
- **Working on a project.** Import a repository, snapshot and rewind turns, export a patch, and keep
  protected paths out of the agent's reach. See [USAGE](docs/USAGE.md#working-on-a-project).

Every setting is required, and every failure is loud.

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
reads it. `examples/` has further configurations: OpenAI, a small model, decision models,
self-improvement and the browser. The [model setup guide](docs/USAGE.md#model-sources) covers
Kimi Code, GLM, Qwen, MiniMax, Amazon Bedrock, Google Vertex AI, Azure OpenAI and custom proxies.

For a [local model](docs/USAGE.md#local-models), start Ollama, LM Studio, MLX LM or
puny-local-ai, then run `fwa local` to see the available models. Use
`fwa run --local --dir ./local-session "Write hello.py"` to select one automatically.

## Using the command line

`fwa help` lists every command and its options. [docs/USAGE.md](docs/USAGE.md) covers them all: the
session commands, Deno, named sandboxes, the server, the other hosts, and the logs, traces and
metrics.

## Reading on

| Document | What it covers |
|---|---|
| [docs/USAGE.md](docs/USAGE.md) | Running it: the commands, the hosts, working on a project, reading what it did |
| [docs/HARNESS.md](docs/HARNESS.md) | How the harness is assembled from its packages and ports, and what runs where on each host |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | How the code works: the actors, the loop, subagents and mail, recovery from a crash |
| [docs/INTEROP.md](docs/INTEROP.md) | Using it with opencode, pi, Qwen Code, Codex CLI and Claude Code: set-up, what was verified, the gaps |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Set-up, house rules, layout, checks and CI |
| [docs/DESIGN.md](docs/DESIGN.md) | The requirements, the decisions and the design |
| [docs/STATUS.md](docs/STATUS.md) | What is built, what is verified, and what is not |
| [docs/CONTAINMENT.md](docs/CONTAINMENT.md) | How the sandbox is contained on each host |
| [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md) | The security review and its findings |

The project's site renders these documents, with Storybook for the design system; see
[CONTRIBUTING](CONTRIBUTING.md#the-site).

## Licence

MIT, copyright Adrian Mârza. See [LICENSE](LICENSE).
