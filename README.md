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
| `host-node` | The Node host: store, confined sandbox process, command line |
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

## Licence

MIT, copyright Adrian Mârza. See [LICENSE](LICENSE).
