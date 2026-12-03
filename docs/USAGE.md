# Using fun-with-agents

How to run the agent, work on a project with it, and read what it did. `fwa help`
prints every command with its options; the design's sections 28 to 31
([DESIGN.md](DESIGN.md)) specify them.

Try it in the browser: [the demo](https://e6qu.github.io/fun-with-agents/demo/), with
your own key, or a scripted demo agent with no key.

Below, `fwa` stands for the Node host's command line:

```bash
alias fwa='node packages/hosts/host-node/src/cli/cli.ts'
```

## Running a session

```bash
ANTHROPIC_API_KEY=... fwa run --config examples/config.claude.json --dir ./session "Write hello.py and run it."
```

- `chat` in place of `run` gives a prompt; `log` prints the session's events.
- The configuration names the environment variable each secret is read from; only the
  egress proxy reads it.
- `examples/` holds configurations for Claude, OpenAI, a small model, decision models,
  self-improvement and the browser.

What the example configurations give the agent from the project:

- **Instruction files.** Every `AGENTS.md` from the working directory (`/workspace`)
  up to the walk's root (`instructionFiles`), read as project text the agent treats as
  data.
- **Skills.** A skill can be a directory with only a `SKILL.md`; its `allowed-tools`
  limits what the agent may call until the turn ends.
- **Prompt templates.** Each `<name>.md` in `/workspace/prompts` (`promptTemplates`) is
  a command. `/name args` at the `chat` prompt or in the web client sends the template
  as your message, with `$ARGUMENTS` or `$1` to `$9` filled in. An unknown command is
  refused with the list; start a line with `//` to send it as text beginning with one
  `/`.

In `chat`:

| Input | Effect |
|---|---|
| A line typed while a turn runs | Steers the turn |
| `/interrupt <text>` | Steers it, and skips the tool calls the turn has not run yet |
| `/later <text>` | Waits for the turn to end, then starts the next |
| `/stop` | Stops the turn |
| `/model <name>` | Switches to another model the configuration names |
| `/usage` | Tokens and cost so far; `chat` also writes them after each turn |

`run` options:

- `--goal <file>` makes the prompt a goal: when the agent finishes, the acceptance
  checks in the file run, and while one fails the agent is told which and keeps
  working.
- `--json-schema <file>` asks for a final answer that is one JSON value conforming to
  the schema.
- `run` exits with a code for each way a turn ends (`fwa help` lists them).

### Deno

A launcher works out the permissions from the configuration and starts the same
command line with them. A command that names a directory or a file is given access to
it and nothing else of the host:

```bash
deno run --no-prompt --allow-read=examples/config.claude.json --allow-run="$(command -v deno)" packages/hosts/host-node/src/cli/deno-launch.ts run --config examples/config.claude.json --dir ./session "Add a test for parseDate"
```

## Working on a project

Import a project into a session, let the agent work, then review its changes and take
them back out (section 30):

```mermaid
flowchart LR
  accTitle: Working on a project
  accDescr {
    fwa import copies the project directory into the session's workspace. The agent works there during chat or run.
    fwa diff shows what changed. fwa export --patch writes a patch; fwa export --to writes the changes back into the directory,
    unless the directory changed since the import, in which case nothing is written and the changed files are listed.
  }
  dir["Project directory"] -- "fwa import" --> ws["Session workspace"]
  ws -- "fwa chat or run" --> ws
  ws -- "fwa diff" --> review["Your review"]
  review -- "fwa export --patch" --> patch["A patch for git apply"]
  review -- "fwa export --to" --> changed{"Directory changed since the import?"}
  changed -- no --> dir
  changed -- "yes: nothing written, changes listed" --> review
```

- The import leaves out what `.gitignore` files name, and refuses a symbolic link that
  leads out of the directory.
- Only these commands touch the directory; the agent never does.

```bash
fwa import ~/code/app --config examples/config.claude.json --dir ./session
ANTHROPIC_API_KEY=... fwa chat --config examples/config.claude.json --dir ./session
fwa diff --stat --config examples/config.claude.json --dir ./session
fwa export --patch changes.patch --config examples/config.claude.json --dir ./session
fwa export --to ~/code/app --config examples/config.claude.json --dir ./session
```

### Protected paths

You choose, per project, which files the agent may not change or may not see, in
`project.protectedPaths`. Nothing is protected unless listed. Each entry has a pattern
relative to the project's root (`*` within one path segment, `**` for any number of
segments), an effect, and the roles it applies to:

| Effect | Meaning |
|---|---|
| `ReadOnly` | No tool or program of those roles, or of the agents they start, may write, rename, remove or change the mode of a matching file. The agent is told to put the change in its final answer as a suggested diff, and `export` refuses to carry such a change should one get past. |
| `Hidden` | `import` leaves a matching file out and lists it, and `export` never touches it, so the agent never sees it. Its roles must be `{"kind": "All"}`. |

The examples protect only the `CODEOWNERS` files and hide secrets (`.env` files, keys,
`.npmrc`, `.pypirc`). To lock the CI pipelines against every agent, or against all
roles but the lead:

```json
{ "pattern": ".github/workflows/**", "effect": "ReadOnly", "roles": { "kind": "All" } }
{ "pattern": ".github/workflows/**", "effect": "ReadOnly", "roles": { "kind": "Only", "names": ["implementer", "reviewer", "reader", "searcher", "test-runner"] } }
```

`fwa policy --config <file>` lists the protected paths with what each means. The paths
of this repository that its own agent may not change are a different list
([CONTRIBUTING.md](../CONTRIBUTING.md#classifying-a-new-path)).

### Snapshots and rewind

`turnSnapshots`, in the configuration's `project` section, says when a turn starts with
a snapshot of the files. The Node examples use `Interval`; the browser examples use
`Off`, since that host has no `rewind`:

```json
"turnSnapshots": { "kind": "Interval", "minIntervalMs": 300000 },
"turnSnapshots": { "kind": "EachTurn" },
"turnSnapshots": { "kind": "Off" },
```

- `Interval`: a snapshot when a turn starts at least `minIntervalMs` (five minutes in
  the examples) after the last.
- `retention`, in the same section, keeps the newest `keepRecent` snapshots as they
  are, thins older ones to one in each `olderEveryMs`, and merges the oldest while all
  of them hold more than `maxBytes`.
- Files are stored in chunks cut by their content, so a snapshot after a small edit
  stores only the chunks around it. The chunk lengths are `chunking` in the
  `filesystem` section: bytes, powers of two, min < average < max.

```json
"retention": { "keepRecent": 8, "olderEveryMs": 3600000, "maxBytes": 1073741824 },
"chunking": { "minBytes": 16384, "averageBytes": 65536, "maxBytes": 262144 },
```

| Command | What it does |
|---|---|
| `turns` | Lists the turns, each with its snapshot's size (or `no snapshot`, or `compacted` once retention merged it) and what it changed |
| `turns <n>` | Shows turn `n`'s diff |
| `rewind <n>` | Puts the files and the conversation back to the start of turn `n` |

A rewind is refused to a turn without a snapshot (naming the nearest that have one),
to a compacted turn, and while a turn, a subagent or a workflow is running.

```bash
fwa turns --config examples/config.claude.json --dir ./session
fwa turns 3 --config examples/config.claude.json --dir ./session
fwa rewind 3 --config examples/config.claude.json --dir ./session
```

## Named sandboxes

Each session has a sandbox of its own unless it is put in a named one (section 28).

- Several sessions share a named sandbox like terminals on one machine: one realm, one
  database and one working tree. A file one session writes is there for the others at
  once. A rewind by one changes the tree for all, and is announced to the rest.
- A named sandbox is a long-lived process with its own socket, made from a file of
  realm settings alone. `examples/sandbox.json` holds those of
  `examples/config.claude.json`.
- The sessions in it must use the same settings, and a session stays in the sandbox it
  was made in.

```bash
fwa sandbox create web --sandboxes ~/.fwa-sandboxes --config examples/sandbox.json
ANTHROPIC_API_KEY=... fwa chat --config examples/config.claude.json --dir ./frontend --sandbox web --sandboxes ~/.fwa-sandboxes
ANTHROPIC_API_KEY=... fwa chat --config examples/config.claude.json --dir ./backend --sandbox web --sandboxes ~/.fwa-sandboxes
fwa sandbox status web --sandboxes ~/.fwa-sandboxes
fwa sandbox list --sandboxes ~/.fwa-sandboxes
fwa sandbox stop web --sandboxes ~/.fwa-sandboxes
fwa sandbox start web --sandboxes ~/.fwa-sandboxes
```

On Deno, give the launcher read access to the sandboxes directory as well:
`deno run --no-prompt --allow-read=examples/config.claude.json,$HOME/.fwa-sandboxes --allow-run="$(command -v deno)" packages/hosts/host-node/src/cli/deno-launch.ts sandbox list --sandboxes $HOME/.fwa-sandboxes`.

## Decision models

A decision model (section 27) screens tool calls, tool output and stops, and settles
judged acceptance checks without a call to the judge model.

- `examples/config.decisions.json` configures the hosted service with every decision
  point in shadow mode: answers are recorded and nothing changes.
- `decisions` reports what was asked, decided and spent, and how shadow answers
  compare with the judge. Fit the thresholds from it before switching a point to act.

```bash
fwa decisions --config examples/config.decisions.json --dir ./session
```

## Other hosts

**The web client.** `serve` runs the session behind an HTTP and WebSocket server and
the web client, on Node or, through the launcher, on Deno:

```bash
FWA_TOKEN=$(openssl rand -hex 24) ANTHROPIC_API_KEY=... fwa serve --config examples/config.claude.json --dir ./session --listen 127.0.0.1:8080 --token-env FWA_TOKEN --follow-queue 10000
```

- Open `http://127.0.0.1:8080/` and give the page the token, or open
  `http://127.0.0.1:8080/#token=<the token>`.
- The server speaks plain HTTP. Put it behind something that terminates TLS before
  listening anywhere but the loopback interface.
- The sidebar lists every agent as a tree, with a jump-to box above it.
- Each conversation has the Conversation, Details, Files, Terminal and Turns views; the
  session as a whole has the Graph, Logs, Traces and Metrics views.
- Each view has an address of its own, `#c=<agent>&v=<view>`, so Back and Forward work
  and a view can be bookmarked.

**The browser host.** `fwa-browser serve` (`packages/hosts/host-browser/src/node/cli.ts`)
builds the agent's Worker and the sandbox's origin and serves both. The key is held
either by a relay (`fwa relay`, `examples/config.browser-relay.json` and
`examples/relay.json`) or in the page (`examples/config.browser-local-key.json`, no
relay needed):

```bash
node packages/hosts/host-browser/src/node/cli.ts serve --config examples/config.browser-relay.json --session main --app-listen 127.0.0.1:8787 --sandbox-listen 127.0.0.1:8788 --follow-queue 1000
RELAY_TOKEN=... ANTHROPIC_API_KEY=... fwa relay --config examples/relay.json --listen 127.0.0.1:8789 --token-env RELAY_TOKEN --max-request-bytes 4000000 --max-concurrent 8
```

The page at `http://127.0.0.1:8787/` asks for the relay's token once. The `browser`
setting names the two origins and the way to the model.

**wasmtime** (a stretch, design P5). The agent and its realm are built as two
WebAssembly components and run by a Python host. The file tools and the shell's
built-in commands run there; programs do not (the engine inside the components has no
WebAssembly):

```bash
npm ci --ignore-scripts --prefix packages/hosts/host-wasmtime/toolchain
pip install --require-hashes -r packages/hosts/host-wasmtime/host/requirements.txt
node packages/hosts/host-wasmtime/src/components/cli.ts ./wasmtime-out
ANTHROPIC_API_KEY=... python3 packages/hosts/host-wasmtime/host/host.py session --build ./wasmtime-out --dir ./session --config examples/config.claude.json --session main --secret ANTHROPIC_API_KEY --send "List the files here."
```

**Cloudflare.** Built and tested in local workerd (`pnpm run test:cloudflare`), and
deployed nowhere.

## Demo in the browser

https://e6qu.github.io/fun-with-agents/demo/ runs the browser host from static files,
with no server of its own. It has two modes:

- **Demo agent.** A fixed script plays the model, with no key and no network. It
  writes `hello.py`, runs it with Python and the shell, edits it and shows the diff.
  It is not a real model.
- **Your own key.** Claude or OpenAI, through their official SDKs. The key goes from
  the browser to `api.anthropic.com` or `api.openai.com` only. It is held in memory
  unless "remember on this device" is ticked, which keeps it in the browser's origin
  private file system. Any script the page runs can read a key given to a page, so use
  a key with low limits. For Claude, an optional "Workspace ID" is sent with the key
  as the `anthropic-workspace-id` header; find it at
  https://platform.claude.com/settings/workspaces.

The session is stored in the browser, so a reload continues it: with the demo agent or
a remembered key it opens without asking, and otherwise it asks for the key again. The
stored workspace has a size limit; past it the page says so and the session goes on in
memory until the next reload. "Clear stored data", at the top right of the page,
deletes the session, remembered keys and the demo's settings after asking.

Static hosting cannot send headers, so the demo differs from `fwa-browser serve`: the
sandbox is an opaque frame on the same site rather than a second origin, the page
rather than the sandbox stores its workspace, and the policy is a `<meta>` tag, which
cannot stop other sites from framing the page. `pnpm run demo:build` builds it into
`build/demo`, and `pnpm run site:build` copies it to `build/site/demo/`.

## With other agents and programs

[HARNESS.md](HARNESS.md#mix-and-match) explains each combination and what is verified.

```bash
fwa mcp serve --config examples/config.claude.json --role implementer --dir ./served
FWA_EDGE_TOKEN=$(openssl rand -hex 24) ANTHROPIC_API_KEY=... fwa egress serve --config examples/config.claude.json --role implementer --dir ./edge --listen 127.0.0.1:8411 --token-env FWA_EDGE_TOKEN --max-request-bytes 4000000 --max-concurrent 4
ANTHROPIC_API_KEY=... fwa rpc --dialect pi --config examples/config.claude.json --dir ./sessions --session work --follow-queue 10000
ANTHROPIC_API_KEY=... fwa acp --config examples/config.claude.json --dir ./sessions --follow-queue 10000
cat task.md | ANTHROPIC_API_KEY=... fwa run --events jsonl --config examples/config.claude.json --dir ./sessions --session review
fwa export --pi-session work.jsonl --config examples/config.claude.json --dir ./sessions --session work
fwa sessions list --dir ./sessions
fwa sessions fork work try-other --dir ./sessions
```

| Command | What it is |
|---|---|
| `mcp serve` | One role's tools, over MCP on standard input and output, for another agent |
| `egress serve` | A local proxy in front of the Anthropic and OpenAI APIs that holds the keys |
| `rpc` | The client protocol, or pi's RPC mode, on standard input and output |
| `acp` | An agent for an editor that speaks the Agent Client Protocol, such as Zed |
| `run --events jsonl` | The turn's frames as JSON lines on standard output |
| `export --pi-session` | The main agent's conversation as a pi session file |
| `sessions` | Lists and forks the sessions in a directory of sessions |

`--session <name>` works on a named session in a directory of sessions. `mcp serve`,
`egress serve`, `rpc`, `acp` and `sessions` run on Node only.

## Reading what it did

Every process (a session, a server, a named sandbox, a relay) writes logs, traces and
metrics as OTLP/JSON lines files. Nothing is sent anywhere.

- They go in the directory `observability.directory` names. A relative one is under
  the directory of what writes (a session's, a named sandbox's, or the relay
  configuration's), so the session above writes to `./session/signals`.
- A file past `observability.maxFileBytes` is renamed to the next numbered file
  (`…logs.1.jsonl`, `…logs.2.jsonl`); past `observability.maxFiles` of those, the
  oldest are deleted. The readers go across the numbered files in order.

```bash
fwa logs --signals ./session/signals --limit 50 --level warn
fwa traces --signals ./session/signals --limit 50 --agent main
fwa metrics --signals ./session/signals --limit 100000 --since 2026-12-02T09:00:00Z
```

- Each also takes `--session`, `--component`, `--until` and `--json`.
- A served session gives the same through `POST /v3/signals`, and the agent reads its
  own with `self_traces` and `self_metrics`.
- The browser and Cloudflare hosts write each signal to the console as a line of JSON
  instead.

To ship the files to a tracing or metrics backend, run an OpenTelemetry Collector (the
contrib build) beside the agent, with its `otlpjsonfile` receiver, which reads the
files as they are:

```yaml
receivers:
  otlpjsonfile:
    include: ["/path/to/session/signals/*.jsonl"]
    start_at: beginning
exporters:
  otlphttp:
    endpoint: https://otel.example.com:4318
service:
  pipelines:
    logs: { receivers: [otlpjsonfile], exporters: [otlphttp] }
    traces: { receivers: [otlpjsonfile], exporters: [otlphttp] }
    metrics: { receivers: [otlpjsonfile], exporters: [otlphttp] }
```

The Collector is the only thing that sends them, and it is outside the agent and its
egress rules. A secret's value never reaches the files: every signal passes the egress
redaction first.
