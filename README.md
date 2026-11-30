# fun-with-agents

A general-purpose agent, strongest at coding, that ships with its own WebAssembly
sandbox running JavaScript and Python. One TypeScript codebase is meant to run in the
browser, on Node and Deno, and on Cloudflare Workers.

The requirements and design are in [docs/DESIGN.md](docs/DESIGN.md). It is the source
of truth; [docs/STATUS.md](docs/STATUS.md) says which parts are implemented.

## Layout

| Package | What it is |
|---|---|
| `core`, `codec` | The pure agent: domain types, `step` and `apply`, policy, run bounds, loop checks, context assembly, the directory and workflow actors; and the codecs for every wire shape |
| `workspace-core`, `workspace-host` | The filesystem on SQLite with copy-on-write layers, and the process runner for QuickJS and Pyodide |
| `egress` | The egress proxy: rules, secret attachment by destination, scanning, redaction, budgets |
| `facts` | The fact graph: typed triples, a registered vocabulary, queries and the map view |
| `codemode`, `self` | Code-mode stubs and prelude; the self-manifest and bug records |
| `runtime` | The imperative shell every host shares: actor runner, session, configuration |
| `tools`, `ext` | Built-in tools; the hook runner |
| `provider-anthropic`, `provider-openai` | The two model adapters, each on its vendor's official SDK |
| `python`, `wasm-tools` | Pyodide with a SQLite-backed filesystem; QuickJS built from source |
| `host-node` | The Node and Deno host: store, confined sandbox process, command line, HTTP server |
| `host-cloudflare` | Spikes for the Cloudflare assumptions, run in local workerd. No host yet |
| `ui-web` | The web client: a fold from events to what is shown, the graph layout, and the page |
| `host-browser` | So far only the storage spike for assumption V3 |
| `evals` | The scripted model and the end-to-end tests |

The pure packages may not do I/O, read the clock, or use type assertions;
`scripts/check-core.ts` enforces that.

## Development

Requires Node 26 or newer and pnpm 10.

```bash
pnpm install
pnpm run check
```

`check` runs the type checker, the purity and type rules for the pure packages, and
the tests. The Python tests install a numpy wheel from a local cache; fetch it once:

```bash
bash scripts/fetch-test-wheels.sh
```

## Running it

```bash
ANTHROPIC_API_KEY=... node packages/host-node/src/cli.ts run --config examples/config.claude.json --dir ./session "Write hello.py and run it."
```

`chat` in place of `run` gives a prompt; `log` prints the session's events. The
configuration names the environment variable each secret is read from; only the
egress proxy reads it.

On Deno, a launcher works out the permissions from the configuration and starts the
same command line with them:

```bash
deno run --no-prompt --allow-read=examples/config.claude.json --allow-run="$(command -v deno)" packages/host-node/src/deno-launch.ts run --config examples/config.claude.json --dir ./session "Add a test for parseDate"
```

`serve` runs the session behind an HTTP server and the web client (Node only):

```bash
FWA_TOKEN=$(openssl rand -hex 24) ANTHROPIC_API_KEY=... node packages/host-node/src/cli.ts serve --config examples/config.claude.json --dir ./session --listen 127.0.0.1:8080 --token-env FWA_TOKEN --follow-queue 10000
```

Open `http://127.0.0.1:8080/` and give the page the token, or open
`http://127.0.0.1:8080/#token=<the token>`. The server speaks plain HTTP: put it
behind something that terminates TLS before listening anywhere but the loopback
interface.

## Licence

MIT, copyright Adrian Mârza. See [LICENSE](LICENSE).
