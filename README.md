# fun-with-agents

A general-purpose agent, strongest at coding, that ships with its own WebAssembly
sandbox running JavaScript and Python. One TypeScript codebase is meant to run in the
browser, on Node and Deno, and on Cloudflare Workers.

The requirements and design are in [docs/DESIGN.md](docs/DESIGN.md). It is the source
of truth; [docs/STATUS.md](docs/STATUS.md) says which parts are implemented.

## Development

Requires Node 26 or newer and pnpm 10.

```bash
pnpm install
pnpm run check
```

`check` runs the type checker, the purity and type rules for the pure packages, and
the tests.

## Licence

MIT, copyright Adrian Mârza. See [LICENSE](LICENSE).
