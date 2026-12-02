# fun-with-agents

A general-purpose agent, strongest at coding, that ships with its own WebAssembly
sandbox running JavaScript and Python. One TypeScript codebase is meant to run in the
browser, on Node and Deno, and on Cloudflare Workers.

The requirements and design are in [docs/DESIGN.md](docs/DESIGN.md). It is the source
of truth; [docs/STATUS.md](docs/STATUS.md) says which parts are implemented.

## Layout

| Package (under `packages/`) | What it is |
|---|---|
| `agent/core`, `agent/codec` | The pure agent: domain types, `step` and `apply`, policy, run bounds, loop checks, context assembly, the directory and workflow actors; and the codecs for every wire shape |
| `sandbox/workspace-core`, `sandbox/workspace-host` | The filesystem on SQLite with copy-on-write layers, and the process runner for QuickJS, Pyodide and the WASI tools |
| `egress/egress` | The egress proxy: rules, secret attachment by destination, scanning, redaction, budgets |
| `agent/facts` | The fact graph: typed triples, a registered vocabulary, queries and the map view |
| `agent/codemode`, `agent/self` | Code-mode stubs and prelude; the self-manifest and bug records |
| `agent/ports`, `agent/git` | The port interfaces the runtime is given and the workspace channel's protocol; the pure git code (objects, packs, SHA-1, inflate) |
| `agent/runtime` | The imperative shell every host shares: actor runner, session, configuration |
| `agent/tools`, `agent/ext` | Built-in tools; the hook runner |
| `providers/provider-anthropic`, `providers/provider-openai` | The two model adapters, each on its vendor's official SDK |
| `sandbox/python`, `sandbox/wasm-tools` | Pyodide with a SQLite-backed filesystem; QuickJS and the WASI tools (`awk`, `sqlite3`) built from source, and the WASI host they run on |
| `hosts/host-node` | The Node and Deno host: store, confined sandbox process, named sandboxes that several sessions share, command line, HTTP and WebSocket server |
| `hosts/host-cloudflare` | The Cloudflare host: an agent Durable Object per session, the workspace as its facet with no network, the egress Worker; built and tested in local workerd, deployed nowhere. Also the spikes for its assumptions |
| `ui/ui-web` | The web client: a fold from events to what is shown, the graph layout, and the page |
| `hosts/host-browser` | The browser host: the agent in a Worker on the app origin, the sandbox on a second origin, and the server that builds and serves both |
| `hosts/host-wasmtime` | The wasmtime host (stretch, P5): the agent and the realm built as two WebAssembly components, a WIT world for what each imports, and a Python host that runs them on SQLite |
| `evals/evals` | The scripted model, the end-to-end tests, and the evaluation suite with its harness (`protected/`) |

The pure packages may not do I/O, read the clock, or use type assertions;
`scripts/check-core.ts` enforces that.

Inside a package, `src/` holds `index.ts` and one directory per concern:

| Package | Directories of `src/` |
|---|---|
| `core` | `base` (brands, results, hashes, shapes), `agent` (events, state, `step`, `apply`, context), `control` (policy, bounds, loop checks, hooks), `delegation` (briefs, the judge, workflows, the directory), `domain` (types of the workspace, egress, tools, parameters) |
| `codec` | `combinators` (the codec type and its combinators), `wire` (the codecs of the domain types, exported as `wire`), `client` (the client protocol), `json-schema` (writing and reading JSON Schema) |
| `codemode` | `stubs` (the typed `.d.ts` stubs), `prelude` (the `tools` object a program is given) |
| `ports` | `ports` (the port interfaces), `realm` (the workspace channel's messages and their codecs) |
| `git` | `objects` (SHA-1 and objects), `pack` (packs and inflate), `wire` (pkt-line), `model` (what is fetched and pushed, and its codecs) |
| `runtime` | `session`, `client`, `realm`, `config`, `store`, `improve`, `evaluation`, `decisions` (the decision service's adapter, section 27), `conformance` (a suite for each port that has one, for every host) |
| `tools` | `registry`, `workspace`, `agents`, `facts`, `git` |
| `workspace-core` | `paths`, `content`, `layers`, `shell` |
| `workspace-host` | `fs`, `shell`, `realm` |
| `host-node` | `cli`, `session`, `realm`, `hosts`, `sandbox` (named sandboxes and their process), `server`, `websocket`, `testing`, `evaluation` |
| `host-browser` | `node` (the server and the build), `web` (what runs in the browser), `messages` (what the page, the Workers and the frame say to each other) |
| `host-cloudflare` | `agent` (the agent object), `workspace` (the facet), `egress` (the egress Worker), `store` (the journaled block store, the object's databases), `platform` (the platform's shapes), `bundle` (the build and local workerd) |
| `host-wasmtime` | `guest` (what runs inside the components), `components` (the build); and `host/` beside `src/` for the Python host, `wit/` for the world |
| `egress` | `pure`, `proxy`, `relay` |
| `ext` | `extensions`, `hooks`, `mcp` |
| `self` | `manifest`, `protected-paths`, `proposal`, `review` |
| `python` | `runtime`, `install` |
| `wasm-tools` | `quickjs`, `plugin`, `wasi`, `wasm-api` (the WebAssembly API and the binary reader they share) |
| `facts` | `pure`, `indexers`, `store` |
| `evals` | `scripted`, `fixtures`, `drivers`; and `protected/` beside `src/` for the harness, graders and tasks |
| `ui-web` | `pure`, `dom` |

## Development

Requires Node 26 or newer and pnpm 10.

```bash
pnpm install
pnpm run check
```

`check` runs the type checker, the purity and type rules for the pure packages, and
the tests. The Python tests install the numpy, scipy and libopenblas wheels from a
local cache; fetch them once:

```bash
bash scripts/fetch-test-wheels.sh
```

### Classifying a new path

When the agent improves itself (`selfImprovement.mode` `propose`, section 18 of the
design), it may change a file of this repository only when the agent-writable list
(`packages/agent/self/src/protected-paths/agent-writable.ts`) covers it and the
protected-path list (`protected-paths.ts` beside it) does not. A file on neither list
is protected, so a new file is read-only to the agent until someone classifies it:

- If the agent may change it without the owner, add an entry to the agent-writable
  list with a sentence saying why that is safe. Only code that cannot widen the
  agent's authority belongs there: nothing that grants authority, checks access or
  verifies protected code, so no policy, containment, egress, hooks, budgets,
  configuration schema, evaluation harness, CI, dependencies, test helpers or
  conformance suites. Use the effect `CreateOnly` where the agent may add files but
  not change those that are there, as for tests.
- In a writable directory, give each file that makes an access decision (a path
  check, which role may do what, how a request is built before the egress gate,
  where a credential is kept or sent) its own entry on the protected-path list.
- If it belongs to one of those, add an entry to the protected-path list saying
  which, so it stays protected even when a wider writable pattern covers it.
- Add a test for the new entry (`agent-writable.test.ts` or `protected.test.ts` in
  `packages/agent/self/test`).
  Entries of the protected-path list are only added or widened, never narrowed.

Both lists are themselves protected, so a change to either needs the owner. Where the
agent wants a change it may not make, it records a report with a suggested diff
(`record_improvement`) for the owner to apply.

The CI check for protected paths (`.github/workflows/protected-paths.yml`) needs the
repository variable `FWA_AGENT_ACCOUNT`, the account the agent opens pull requests
with. Set it before the workflow reaches `main`: while it is unset, the check stops
with an error on every pull request.

## Running it

```bash
ANTHROPIC_API_KEY=... node packages/hosts/host-node/src/cli/cli.ts run --config examples/config.claude.json --dir ./session "Write hello.py and run it."
```

`chat` in place of `run` gives a prompt; `log` prints the session's events. The
configuration names the environment variable each secret is read from; only the
egress proxy reads it.

The example configurations read every `AGENTS.md` from the working directory
(`/workspace`) up to the walk's root (`instructionFiles`), as project text the agent
treats as data. A skill can be a directory with only a `SKILL.md`; its `allowed-tools`
limits what the agent may call until the turn ends. Each `<name>.md` in
`/workspace/prompts` (`promptTemplates`) is a command: typing `/name args` at the
`chat` prompt or in the web client sends the template, with `$ARGUMENTS` or `$1` to
`$9` filled in, as your message. An unknown command is refused with the list; start
a line with `//` to send it as text beginning with one `/`.

On Deno, a launcher works out the permissions from the configuration and starts the
same command line with them:

```bash
deno run --no-prompt --allow-read=examples/config.claude.json --allow-run="$(command -v deno)" packages/hosts/host-node/src/cli/deno-launch.ts run --config examples/config.claude.json --dir ./session "Add a test for parseDate"
```

To work on a project on disk, import it into a session, let the agent work, then look
at its changes and take them back out (section 30 of the design). The import leaves
out what `.gitignore` files name and refuses a symbolic link that leads out of the
directory; only these commands touch the directory, the agent never does. `export
--to` writes nothing if the directory changed since the import, and lists what did:

```bash
node packages/hosts/host-node/src/cli/cli.ts import ~/code/app --config examples/config.claude.json --dir ./session
ANTHROPIC_API_KEY=... node packages/hosts/host-node/src/cli/cli.ts chat --config examples/config.claude.json --dir ./session
node packages/hosts/host-node/src/cli/cli.ts diff --stat --config examples/config.claude.json --dir ./session
node packages/hosts/host-node/src/cli/cli.ts export --patch changes.patch --config examples/config.claude.json --dir ./session
node packages/hosts/host-node/src/cli/cli.ts export --to ~/code/app --config examples/config.claude.json --dir ./session
```

Which files of a project the agent may not change, or may not see, is your choice for
each project, set in `project.protectedPaths`. Nothing is protected unless it is
listed there. Each entry has a pattern relative to the project's root (`*` within one
path segment, `**` for any number of segments), an effect and the roles it applies
to:

- `ReadOnly`: no tool or program of those roles, or of the agents they start, may
  write, rename, remove or change the mode of a matching file. The agent is told to
  put the change in its final answer as a suggested diff, and `export` refuses to
  carry such a change should one get past.
- `Hidden`: `import` leaves a matching file out and lists it, and `export` never
  touches it, so the agent never sees it. Its roles must be `{"kind": "All"}`.

The examples protect only the `CODEOWNERS` files and hide secrets (`.env` files,
keys, `.npmrc`, `.pypirc`); the agent may change pipelines and everything else.
To lock the CI pipelines against every agent, add:

```json
{ "pattern": ".github/workflows/**", "effect": "ReadOnly", "roles": { "kind": "All" } }
```

or let only the lead change them by protecting them from the other roles:

```json
{ "pattern": ".github/workflows/**", "effect": "ReadOnly", "roles": { "kind": "Only", "names": ["implementer", "reviewer", "reader", "searcher", "test-runner"] } }
```

`fwa policy --config <file>` lists the protected paths with what each means.

`turnSnapshots` in the configuration's `project` section says when a turn of the
session starts with a snapshot of its files. The Node-host examples take one when a
turn starts at least five minutes after the last snapshot; the browser examples take
none, since that host has no `rewind`. To snapshot every turn, or none:

```json
"turnSnapshots": { "kind": "Interval", "minIntervalMs": 300000 },
"turnSnapshots": { "kind": "EachTurn" },
"turnSnapshots": { "kind": "Off" },
```

`retention`, in the same section, keeps the snapshots from piling up: the newest
`keepRecent` are kept as they are, the older ones are thinned to one in each
`olderEveryMs`, and the oldest are merged while all of them hold more than
`maxBytes`. The examples keep 8, then one an hour, within 1 GiB:

```json
"retention": { "keepRecent": 8, "olderEveryMs": 3600000, "maxBytes": 1073741824 },
```

Files are stored in chunks cut by their content, so a snapshot after a small edit
stores only the chunks around it. Their lengths are `chunking` in the `filesystem`
section, in bytes, powers of two with min < average < max:

```json
"chunking": { "minBytes": 16384, "averageBytes": 65536, "maxBytes": 262144 },
```

`turns` lists the turns, each with its snapshot's size (or `no snapshot`, or
`compacted` once retention merged it) and what it changed, then what the snapshots
hold in all; `turns <n>` shows that turn's diff, and `rewind <n>` puts the files and
the conversation back to the start of turn `n`. A rewind to a turn without a
snapshot is refused, naming the nearest turns that have one; a rewind to a compacted
turn is refused with that reason; and a rewind is refused while a turn, a subagent
or a workflow of the session is running:

```bash
node packages/hosts/host-node/src/cli/cli.ts turns --config examples/config.claude.json --dir ./session
node packages/hosts/host-node/src/cli/cli.ts turns 3 --config examples/config.claude.json --dir ./session
node packages/hosts/host-node/src/cli/cli.ts rewind 3 --config examples/config.claude.json --dir ./session
```

Through the Deno launcher, the same commands are given access to the directory or
file they name, and nothing else of the host.

Each session has a sandbox of its own unless it is put in a named one, which several
sessions can share like terminals on one machine: one realm, one database and one
working tree, so a file one session writes is there for the others at once, and a
rewind by one changes the tree for all and is announced to the rest (section 28 of the
design). A named sandbox is a long-lived process with its own socket, made from a
file of realm settings alone (`examples/sandbox.json` holds those of
`examples/config.claude.json`); the sessions in it must use the same settings:

```bash
node packages/hosts/host-node/src/cli/cli.ts sandbox create web --sandboxes ~/.fwa-sandboxes --config examples/sandbox.json
ANTHROPIC_API_KEY=... node packages/hosts/host-node/src/cli/cli.ts chat --config examples/config.claude.json --dir ./frontend --sandbox web --sandboxes ~/.fwa-sandboxes
ANTHROPIC_API_KEY=... node packages/hosts/host-node/src/cli/cli.ts chat --config examples/config.claude.json --dir ./backend --sandbox web --sandboxes ~/.fwa-sandboxes
node packages/hosts/host-node/src/cli/cli.ts sandbox status web --sandboxes ~/.fwa-sandboxes
node packages/hosts/host-node/src/cli/cli.ts sandbox list --sandboxes ~/.fwa-sandboxes
node packages/hosts/host-node/src/cli/cli.ts sandbox stop web --sandboxes ~/.fwa-sandboxes
node packages/hosts/host-node/src/cli/cli.ts sandbox start web --sandboxes ~/.fwa-sandboxes
```

A session stays in the sandbox it was made in. On Deno the launcher runs the same
commands; give it read access to the sandboxes directory as well:
`deno run --no-prompt --allow-read=examples/config.claude.json,$HOME/.fwa-sandboxes --allow-run="$(command -v deno)" packages/hosts/host-node/src/cli/deno-launch.ts sandbox list --sandboxes $HOME/.fwa-sandboxes`.

A decision model (section 27 of the design) can screen tool calls, tool output and
stops, and settle judged acceptance checks without a call to the judge model.
`examples/config.decisions.json` configures the hosted service with every decision
point in shadow mode, so answers are recorded and nothing changes; `decisions`
reports what was asked, decided and spent, and how shadow answers compare with the
judge, which is how thresholds are fitted before a point is switched to act:

```bash
node packages/hosts/host-node/src/cli/cli.ts decisions --config examples/config.decisions.json --dir ./session
```

On wasmtime (a stretch, design P5), the agent and its workspace realm are built as
two WebAssembly components and run by a Python host. Programs do not run there (the
engine inside the components has no WebAssembly); the file tools and the shell's
built-in commands do:

```bash
npm ci --ignore-scripts --prefix packages/hosts/host-wasmtime/toolchain
pip install --require-hashes -r packages/hosts/host-wasmtime/host/requirements.txt
node packages/hosts/host-wasmtime/src/components/cli.ts ./wasmtime-out
ANTHROPIC_API_KEY=... python3 packages/hosts/host-wasmtime/host/host.py session --build ./wasmtime-out --dir ./session --config examples/config.claude.json --session main --secret ANTHROPIC_API_KEY --send "List the files here."
```

`serve` runs the session behind an HTTP and WebSocket server and the web client, on
Node or, through the launcher, on Deno:

```bash
FWA_TOKEN=$(openssl rand -hex 24) ANTHROPIC_API_KEY=... node packages/hosts/host-node/src/cli/cli.ts serve --config examples/config.claude.json --dir ./session --listen 127.0.0.1:8080 --token-env FWA_TOKEN --follow-queue 10000
FWA_TOKEN=... ANTHROPIC_API_KEY=... deno run --no-prompt --allow-read=examples/config.claude.json --allow-run="$(command -v deno)" packages/hosts/host-node/src/cli/deno-launch.ts serve --config examples/config.claude.json --dir ./session --listen 127.0.0.1:8080 --token-env FWA_TOKEN --follow-queue 10000
```

Open `http://127.0.0.1:8080/` and give the page the token, or open
`http://127.0.0.1:8080/#token=<the token>`. The server speaks plain HTTP: put it
behind something that terminates TLS before listening anywhere but the loopback
interface.

Another agent with a loop of its own, such as pi or Claude Code, can use two parts of
this one (section 29 of the design). `mcp serve` gives it one role's tools over MCP on
stdio, in this harness's sandbox, each call checked against that role's policy, hooks
and bounds and recorded in the session in `--dir`. `egress serve` is a local proxy in
front of the Anthropic and OpenAI APIs that holds the keys and applies the role's
egress rules, hooks and budgets; the other agent gets a token in place of a key:

```bash
node packages/hosts/host-node/src/cli/cli.ts mcp serve --config examples/config.claude.json --role implementer --dir ./served
FWA_EDGE_TOKEN=$(openssl rand -hex 24) ANTHROPIC_API_KEY=... node packages/hosts/host-node/src/cli/cli.ts egress serve --config examples/config.claude.json --role implementer --dir ./edge --listen 127.0.0.1:8411 --token-env FWA_EDGE_TOKEN --max-request-bytes 4000000 --max-concurrent 4
```

The proxy protects the keys and the budgets only: the other agent's own tools still run
on the host with its permissions. `examples/interop/` configures pi and Claude Code for
both, and says what was verified.

A program can drive a whole session too (section 29.5 of the design), on Node. `rpc`
speaks the client protocol, or pi's RPC mode, one JSON message a line on standard
input and output; `acp` is an agent for an editor that speaks the Agent Client
Protocol, such as Zed; `run --events jsonl` writes each event of one turn as a line;
`export --pi-session` writes the conversation as a pi session file. `--session <name>`
works on a named session in a directory of sessions, which `sessions` lists and forks:

```bash
ANTHROPIC_API_KEY=... node packages/hosts/host-node/src/cli/cli.ts rpc --dialect pi --config examples/config.claude.json --dir ./sessions --session work --follow-queue 10000
ANTHROPIC_API_KEY=... node packages/hosts/host-node/src/cli/cli.ts acp --config examples/config.claude.json --dir ./sessions --follow-queue 10000
cat task.md | ANTHROPIC_API_KEY=... node packages/hosts/host-node/src/cli/cli.ts run --events jsonl --config examples/config.claude.json --dir ./sessions --session review
node packages/hosts/host-node/src/cli/cli.ts export --pi-session work.jsonl --config examples/config.claude.json --dir ./sessions --session work
node packages/hosts/host-node/src/cli/cli.ts sessions list --dir ./sessions
node packages/hosts/host-node/src/cli/cli.ts sessions fork work try-other --dir ./sessions
```

In `chat`, a line typed while a turn runs steers it; `/later <text>` waits for the
turn to end, `/stop` stops it, `/model <name>` switches to another model the
configuration names, and `/usage` gives the tokens and cost so far, which `chat` also
writes after each turn.

## Reading what it did

Every process (a session, a server, a named sandbox, a relay) writes logs, traces and
metrics as OTLP/JSON lines files in the directory the configuration's
`observability.directory` names. A relative one is under the directory of what
writes (a session's directory, a named sandbox's, or the relay configuration's), so
the session above writes to `./session/signals`. Nothing is sent anywhere. A file
that passes `observability.maxFileBytes` is renamed to the next numbered file
(`…logs.1.jsonl`, `…logs.2.jsonl`), and past `observability.maxFiles` of those the
oldest are deleted. To read them, across the numbered files in order:

```bash
node packages/hosts/host-node/src/cli/cli.ts logs --signals ./session/signals --limit 50 --level warn
node packages/hosts/host-node/src/cli/cli.ts traces --signals ./session/signals --limit 50 --agent main
node packages/hosts/host-node/src/cli/cli.ts metrics --signals ./session/signals --limit 100000 --since 2026-12-02T09:00:00Z
```

Each also takes `--session`, `--component`, `--until` and `--json`. A served
session gives the same through `POST /v3/signals`, and the agent reads its own with
`self_traces` and `self_metrics`. The browser and Cloudflare hosts write each signal
to the console as a line of JSON instead.

To ship the files to a tracing or metrics backend, run an OpenTelemetry Collector
(the contrib build) beside the agent with its `otlpjsonfile` receiver, which reads
the files as they are:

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

## Licence

MIT, copyright Adrian Mârza. See [LICENSE](LICENSE).
