# Using fun-with-agents

How to run the agent, work on a project with it, and read what it did. `fwa help`
prints every command with its options; the design's sections 28 to 31
([DESIGN.md](DESIGN.md)) specify them.

Below, `fwa` stands for the Node host's command line:

```bash
alias fwa='node packages/hosts/host-node/src/cli/cli.ts'
```

## Running a session

```bash
ANTHROPIC_API_KEY=... fwa run --config examples/config.claude.json --dir ./session "Write hello.py and run it."
```

`chat` in place of `run` gives a prompt; `log` prints the session's events. The
configuration names the environment variable each secret is read from; only the
egress proxy reads it. `examples/` holds configurations for Claude, OpenAI, a small
model, decision models, self-improvement and the browser.

The example configurations read every `AGENTS.md` from the working directory
(`/workspace`) up to the walk's root (`instructionFiles`), as project text the agent
treats as data. A skill can be a directory with only a `SKILL.md`; its `allowed-tools`
limits what the agent may call until the turn ends. Each `<name>.md` in
`/workspace/prompts` (`promptTemplates`) is a command: `/name args` at the `chat`
prompt or in the web client sends the template, with `$ARGUMENTS` or `$1` to `$9`
filled in, as your message. An unknown command is refused with the list; start a line
with `//` to send it as text beginning with one `/`.

In `chat`, a line typed while a turn runs steers it; `/interrupt <text>` does too and
skips the tool calls the turn has not run yet; `/later <text>` waits for the turn to
end, `/stop` stops it, `/model <name>` switches to another model the configuration
names, and `/usage` gives the tokens and cost so far, which `chat` also writes after
each turn.

`run --goal <file>` makes the prompt a goal: when the agent finishes, the acceptance
checks in the file run, and while one fails the agent is told which and keeps working.
`run --json-schema <file>` asks for a final answer that is one JSON value conforming
to the schema. `run` exits with a code for each way a turn ends (`fwa help` lists
them).

### Deno

A launcher works out the permissions from the configuration and starts the same
command line with them. The commands that name a directory or a file are given access
to it and nothing else of the host:

```bash
deno run --no-prompt --allow-read=examples/config.claude.json --allow-run="$(command -v deno)" packages/hosts/host-node/src/cli/deno-launch.ts run --config examples/config.claude.json --dir ./session "Add a test for parseDate"
```

## Working on a project

Import a project on disk into a session, let the agent work, then look at its changes
and take them back out (section 30). The import leaves out what `.gitignore` files
name and refuses a symbolic link that leads out of the directory; only these commands
touch the directory, the agent never does. `export --to` writes nothing if the
directory changed since the import, and lists what did:

```bash
fwa import ~/code/app --config examples/config.claude.json --dir ./session
ANTHROPIC_API_KEY=... fwa chat --config examples/config.claude.json --dir ./session
fwa diff --stat --config examples/config.claude.json --dir ./session
fwa export --patch changes.patch --config examples/config.claude.json --dir ./session
fwa export --to ~/code/app --config examples/config.claude.json --dir ./session
```

### Protected paths

Which files of a project the agent may not change, or may not see, is your choice for
each project, set in `project.protectedPaths`. Nothing is protected unless it is
listed there. Each entry has a pattern relative to the project's root (`*` within one
path segment, `**` for any number of segments), an effect and the roles it applies to:

- `ReadOnly`: no tool or program of those roles, or of the agents they start, may
  write, rename, remove or change the mode of a matching file. The agent is told to
  put the change in its final answer as a suggested diff, and `export` refuses to
  carry such a change should one get past.
- `Hidden`: `import` leaves a matching file out and lists it, and `export` never
  touches it, so the agent never sees it. Its roles must be `{"kind": "All"}`.

The examples protect only the `CODEOWNERS` files and hide secrets (`.env` files, keys,
`.npmrc`, `.pypirc`). To lock the CI pipelines against every agent, or against all
roles but the lead:

```json
{ "pattern": ".github/workflows/**", "effect": "ReadOnly", "roles": { "kind": "All" } }
{ "pattern": ".github/workflows/**", "effect": "ReadOnly", "roles": { "kind": "Only", "names": ["implementer", "reviewer", "reader", "searcher", "test-runner"] } }
```

`fwa policy --config <file>` lists the protected paths with what each means. These
are a project's own; the paths of this repository that its own agent may not change
are a different list ([CONTRIBUTING.md](../CONTRIBUTING.md#classifying-a-new-path)).

### Snapshots and rewind

`turnSnapshots` in the configuration's `project` section says when a turn starts with
a snapshot of the files. The Node examples take one when a turn starts at least five
minutes after the last; the browser examples take none, since that host has no
`rewind`:

```json
"turnSnapshots": { "kind": "Interval", "minIntervalMs": 300000 },
"turnSnapshots": { "kind": "EachTurn" },
"turnSnapshots": { "kind": "Off" },
```

`retention`, in the same section, keeps the newest `keepRecent` snapshots as they
are, thins the older ones to one in each `olderEveryMs`, and merges the oldest while
all of them hold more than `maxBytes`. Files are stored in chunks cut by their
content, so a snapshot after a small edit stores only the chunks around it; their
lengths are `chunking` in the `filesystem` section, in bytes, powers of two with
min < average < max:

```json
"retention": { "keepRecent": 8, "olderEveryMs": 3600000, "maxBytes": 1073741824 },
"chunking": { "minBytes": 16384, "averageBytes": 65536, "maxBytes": 262144 },
```

`turns` lists the turns with each snapshot's size (or `no snapshot`, or `compacted`
once retention merged it) and what the turn changed; `turns <n>` shows that turn's
diff, and `rewind <n>` puts the files and the conversation back to the start of turn
`n`. A rewind is refused to a turn without a snapshot (naming the nearest that have
one), to a compacted turn, and while a turn, a subagent or a workflow is running:

```bash
fwa turns --config examples/config.claude.json --dir ./session
fwa turns 3 --config examples/config.claude.json --dir ./session
fwa rewind 3 --config examples/config.claude.json --dir ./session
```

## Named sandboxes

Each session has a sandbox of its own unless it is put in a named one, which several
sessions share like terminals on one machine: one realm, one database and one working
tree, so a file one session writes is there for the others at once, and a rewind by
one changes the tree for all and is announced to the rest (section 28). A named
sandbox is a long-lived process with its own socket, made from a file of realm
settings alone (`examples/sandbox.json` holds those of `examples/config.claude.json`);
the sessions in it must use the same settings, and a session stays in the sandbox it
was made in:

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
`examples/config.decisions.json` configures the hosted service with every decision
point in shadow mode, so answers are recorded and nothing changes. `decisions`
reports what was asked, decided and spent, and how shadow answers compare with the
judge, which is how thresholds are fitted before a point is switched to act:

```bash
fwa decisions --config examples/config.decisions.json --dir ./session
```

## Other hosts

**The web client.** `serve` runs the session behind an HTTP and WebSocket server and
the web client, on Node or, through the launcher, on Deno:

```bash
FWA_TOKEN=$(openssl rand -hex 24) ANTHROPIC_API_KEY=... fwa serve --config examples/config.claude.json --dir ./session --listen 127.0.0.1:8080 --token-env FWA_TOKEN --follow-queue 10000
```

Open `http://127.0.0.1:8080/` and give the page the token, or open
`http://127.0.0.1:8080/#token=<the token>`. The server speaks plain HTTP: put it
behind something that terminates TLS before listening anywhere but the loopback
interface.

The sidebar lists every agent as a tree, with a jump-to box above it. Each
conversation has the Conversation, Details, Files, Terminal and Turns views. The
session as a whole has the Graph, Logs, Traces and Metrics views. Each view has an
address of its own, `#c=<agent>&v=<view>`, so Back and Forward work and a view can
be bookmarked.

**The browser host.** `fwa-browser serve` (`packages/hosts/host-browser/src/node/cli.ts`)
builds the agent's Worker and the sandbox's origin and serves both, with the key held
in the page (`examples/config.browser-local-key.json`) or by a relay that holds it
for the browser (`fwa relay`, `examples/config.browser-relay.json` and
`examples/relay.json`).

**wasmtime** (a stretch, design P5). The agent and its realm are built as two
WebAssembly components and run by a Python host. Programs do not run there (the engine
inside the components has no WebAssembly); the file tools and the shell's built-in
commands do:

```bash
npm ci --ignore-scripts --prefix packages/hosts/host-wasmtime/toolchain
pip install --require-hashes -r packages/hosts/host-wasmtime/host/requirements.txt
node packages/hosts/host-wasmtime/src/components/cli.ts ./wasmtime-out
ANTHROPIC_API_KEY=... python3 packages/hosts/host-wasmtime/host/host.py session --build ./wasmtime-out --dir ./session --config examples/config.claude.json --session main --secret ANTHROPIC_API_KEY --send "List the files here."
```

**Cloudflare.** The host is built and tested in local workerd (`pnpm run
test:cloudflare`) and deployed nowhere.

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

`mcp serve` gives another agent one role's tools over MCP on standard input and
output; `egress serve` is a local proxy in front of the Anthropic and OpenAI APIs that
holds the keys. `rpc` speaks the client protocol, or pi's RPC mode; `acp` is an agent
for an editor that speaks the Agent Client Protocol, such as Zed. `--session <name>`
works on a named session in a directory of sessions, which `sessions` lists and forks.
These run on Node.

## Reading what it did

Every process (a session, a server, a named sandbox, a relay) writes logs, traces and
metrics as OTLP/JSON lines files in the directory the configuration's
`observability.directory` names. A relative one is under the directory of what writes
(a session's directory, a named sandbox's, or the relay configuration's), so the
session above writes to `./session/signals`. Nothing is sent anywhere. A file that
passes `observability.maxFileBytes` is renamed to the next numbered file
(`…logs.1.jsonl`, `…logs.2.jsonl`), and past `observability.maxFiles` of those the
oldest are deleted. The readers go across the numbered files in order:

```bash
fwa logs --signals ./session/signals --limit 50 --level warn
fwa traces --signals ./session/signals --limit 50 --agent main
fwa metrics --signals ./session/signals --limit 100000 --since 2026-12-02T09:00:00Z
```

Each also takes `--session`, `--component`, `--until` and `--json`. A served session
gives the same through `POST /v3/signals`, and the agent reads its own with
`self_traces` and `self_metrics`. The browser and Cloudflare hosts write each signal
to the console as a line of JSON instead.

To ship the files to a tracing or metrics backend, run an OpenTelemetry Collector (the
contrib build) beside the agent with its `otlpjsonfile` receiver, which reads the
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

The Collector is the only thing that sends them; it is outside the agent and its
egress rules. A secret's value never reaches the files: every signal passes the
egress redaction first.
