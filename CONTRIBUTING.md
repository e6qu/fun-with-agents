# Contributing

[docs/DESIGN.md](docs/DESIGN.md) is the specification. A change that departs from it
says so in [docs/STATUS.md](docs/STATUS.md).

## Setting up

| Tool | Version | Needed for |
|---|---|---|
| Node | 26 or newer | Everything. Node runs the `.ts` files directly, by type stripping |
| pnpm | 10.28.0 (`packageManager` in `package.json`) | Installing; `corepack enable` gives the pinned one |
| Deno | 2.9.6 | `pnpm run test:deno` and `pnpm run budgets` (on `PATH`) |
| Chromium | The build the pinned Playwright runs | `test:browser`, `test:a11y`, `budgets` |
| Python | 3.13 | `test:wasmtime` |

```bash
pnpm install
pnpm --filter @fwa/host-browser exec playwright install --with-deps --only-shell chromium
bash scripts/fetch-test-wheels.sh
```

- `fetch-test-wheels.sh` fetches the numpy, scipy and libopenblas wheels the Python
  tests install, once, into a local cache (`FWA_PYODIDE_WHEEL_CACHE` moves it).
- `.npmrc` saves exact versions, runs no install scripts and enforces the engines.
- The wasmtime host has a toolchain of its own:
  `npm ci --ignore-scripts --prefix packages/hosts/host-wasmtime/toolchain` and
  `pip install --require-hashes -r packages/hosts/host-wasmtime/host/requirements.txt`.

## House rules

The design's engineering principles (section 2), as they apply to code:

- **TypeScript strict**, with `erasableSyntaxOnly`, `verbatimModuleSyntax`,
  `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`. Imports carry the `.ts`
  extension. No enums, parameter properties or namespaces.
- **Functional core, imperative shell.** Decisions are pure, synchronous functions
  over immutable data. The pure directories (`core`, `codec`, `codemode`, `self`,
  `git`, `workspace-core`, and each `pure` directory) have no `async`, no clock, no
  randomness, no host globals, no type assertions, no `any`, no `object` type, and no
  JSON outside codecs, and import only other pure code. `scripts/check-core.ts`
  enforces this; a new pure directory is added to its list.
- **Fail loudly, no fallbacks.** An unmet precondition raises a typed error that is
  logged and shown; nothing is skipped or degraded. Each capability has one
  implementation per host; a failure is never answered by trying another mechanism,
  model, provider, store or executor.
- **No defaults.** Every configuration setting is required, parsed by codecs in
  `packages/agent/runtime/src/config/config.ts`. A new setting also goes into the
  example builder (`packages/evals/evals/src/fixtures/examples.ts`) and the test
  configurations (`packages/evals/evals/src/fixtures/config.ts`); then rewrite the
  examples with `node scripts/write-examples.ts` (a test fails when they differ).
- **Parse, don't validate.** Every boundary parses with a codec from `@fwa/codec` into
  domain types: tagged unions on `kind`, branded types, `Option` and `Result`.
- **Models only from Claude and OpenAI, through their official SDKs** (D13). No
  gateway library and no automatic switch of model or provider. Every request leaves
  through the egress proxy, the only holder of secrets.
- **Dependencies** need a reason, an exact version, and a hash where they are
  binaries. Prefer writing the small thing.
- **Comments** say why, briefly. **Tests** are named for the behaviour and the
  requirement id, and use the real components with the scripted model rather than
  mocks.
- **Documents** are in plain English, with no marketing words, and say what was
  verified and how.

## Layout

Packages are grouped by component (D53): `packages/agent/*`, `packages/sandbox/*`,
`packages/egress/egress`, `packages/providers/*`, `packages/hosts/*`, `packages/ui/*`
and `packages/evals/evals`. A new package goes in the component it belongs to.
[docs/HARNESS.md](docs/HARNESS.md#the-parts) says what each holds and how they fit.

Inside a package:

- `src/` holds `index.ts` and one directory per concern. A new file goes in the
  directory it belongs to, or a new one named for its concern, never directly under
  `src/`.
- Tests are beside `src/`. `test/` runs on Node; `test-node`, `test-deno`,
  `test-browser`, `test-workerd`, `test-wasmtime` and `test-a11y` each need what their
  name says.

| Package | Directories of `src/` |
|---|---|
| `core` | `base` (brands, results, hashes, shapes), `agent` (events, state, `step`, `apply`, context), `control` (policy, bounds, loop checks, hooks), `delegation` (briefs, the judge, workflows, the directory), `domain` (types of the workspace, egress, tools, parameters) |
| `codec` | `combinators`, `wire` (the codecs of the domain types, exported as `wire`), `client` (the client protocol), `json-schema` |
| `codemode` | `stubs` (the typed `.d.ts` stubs), `prelude` (the `tools` object a program is given) |
| `ports` | `ports` (the port interfaces), `realm` (the workspace channel's messages and their codecs) |
| `git` | `objects`, `pack`, `wire` (pkt-line), `model` |
| `runtime` | `session`, `client`, `realm`, `config`, `store`, `improve`, `evaluation`, `decisions`, `conformance` (a suite for each port that has one) |
| `tools` | `registry`, `workspace`, `agents`, `facts`, `git` |
| `ext` | `extensions`, `hooks`, `mcp` |
| `self` | `manifest`, `protected-paths`, `proposal`, `review` |
| `facts` | `pure`, `indexers`, `store` |
| `workspace-core` | `paths`, `content`, `layers`, `shell` |
| `workspace-host` | `fs`, `shell`, `realm` |
| `python` | `runtime`, `install` |
| `wasm-tools` | `quickjs`, `plugin`, `wasi`, `wasm-api` |
| `egress` | `pure`, `proxy`, `relay` |
| `host-node` | `cli`, `session`, `realm`, `hosts`, `sandbox`, `server`, `websocket`, `testing`, `evaluation` |
| `host-browser` | `node` (the server and the build), `web` (what runs in the browser), `messages` |
| `host-cloudflare` | `agent`, `workspace`, `egress`, `store`, `platform`, `bundle` |
| `host-wasmtime` | `guest`, `components`; `host/` beside `src/` for the Python host, `wit/` for the world |
| `design` | `pure` (tokens, contrast, the theme's boot script), `components`, `theme`, `dom` |
| `ui-web` | `pure`, `dom` |
| `site` | `pure` (links between documents), `build` (Node), `web` (the page's script); `content/` and `styles/` beside `src/` |
| `evals` | `scripted`, `fixtures`, `drivers`; `protected/` beside `src/` for the harness, graders and tasks |

The browser host bundles `@fwa/evals`, `@fwa/runtime`, `@fwa/tools` and what they
import, so a module that imports `node:` anything must not be reachable from a main
entry the browser bundles; give it an entry of its own.

## Checks

| Command | What it does | CI job (`.github/workflows/ci.yml`) |
|---|---|---|
| `pnpm run typecheck` | `tsc` over the Node code, and over the DOM code of the web client, the browser host, the design system, the site and the accessibility tests | `check` |
| `pnpm run lint` | `scripts/check-core.ts`: the rules for pure code above | `check` |
| `pnpm run test` | Every `test/` and `test-node/` file, on Node, four at a time | `check` |
| `sha256sum --check` | The committed QuickJS and WASI tool binaries match their pins | `check` |
| `pnpm run budgets` | The budgets of DESIGN 3.8 (below) | `check` |
| `pnpm run test:deno` | The workspace, the Node host and the end-to-end tests on Deno | `deno` |
| `pnpm run test:cloudflare` | The Cloudflare host in local workerd | `cloudflare` |
| The scripted evaluation | Every task under every arm once, with a scripted model; must solve 19 of 19 | `evaluation` |
| `pnpm run test:browser` | The browser host in Chromium: the agent and the realm in Workers on two origins | `browser` |
| `pnpm run storybook:build`, `pnpm run site:build`, `pnpm run test:a11y` | Storybook, the site (built, not deployed), and the accessibility tests (below) | `a11y` |
| `pnpm run test:wasmtime` | The wasmtime host's components under the Python host | `wasmtime` |

- `pnpm run check` runs the first three.
- `node scripts/with-temp.ts node --test <file>` runs one test file in a temporary
  directory of its own, and removes it.

Other workflows:

- `evaluate.yml`: the live evaluation against real models, started by hand only
  (DESIGN 17.2).
- `protected-paths.yml`: checks every pull request against the protected paths
  (below).
- `pages.yml`: builds and deploys the site.

### Budgets

`pnpm run budgets` measures every budget of DESIGN 3.8 and fails when one is over. It
needs Deno on `PATH` and Chromium installed. A limit is the design's, never raised to
make a measurement pass.

Two figures depend on the machine and have baselines in
`scripts/budgets-baseline.json`. Recording either is a reviewed edit of that file.

| Figure | How it is compared | Recorded with |
|---|---|---|
| Startup heap of each host | A regression fails | `--record-heap-baseline` |
| Recovery time | Scaled by a fixed piece of work timed on the reference machine | `--record-reference-machine` |

### Accessibility

Every user interface conforms to WCAG 2.2 AA (UI2) and uses the design system's
components and tokens (`packages/ui/design`, DESIGN 32.1). `pnpm run test:a11y` needs
`pnpm run storybook:build` first, and runs:

- axe-core against WCAG 2.0 to 2.2 A and AA, on every Storybook story, every view of
  the web client and the site's pages, in light and dark and in a narrow window. axe
  is put into the page through the debugging protocol, so each page is checked under
  its own content security policy.
- Keyboard tests: the tab order with no trap and the focus shown, the skip link, and
  each component's keys.

A user interface you change keeps these passing. A new one adds its own, with
`violations` and `describe` from `@fwa/design/a11y-testing`.

## Changing what is stored

Event schemas are versioned (X16): a session written by an older build loads in a
newer one. To change the wire shape of an event, an effect or an agent message:

1. Raise `EVENT_SCHEMA_VERSION` in `packages/agent/codec/src/wire/domain.ts`.
2. Add a pure upgrade from the old version's JSON text to the new one's at the end of
   `EVENT_UPGRADES`, and to `MESSAGE_UPGRADES` (`unchanged` where messages did not
   change). Put a new upgrade in `packages/agent/codec/src/wire/upgrades.ts`. An
   upgrade only adds what is missing, so text already at the new version passes
   through it unchanged.
3. If effects waiting in an outbox changed, make `upgradedEffectText` apply the new
   upgrade too: an outbox entry carries no version.
4. Add a test in `packages/agent/codec/test/domain.test.ts` that encodes an event as
   the old version wrote it, shows it does not parse as the new version, and parses
   after `upgradedEventText`.

## Protected paths of this repository

When the agent improves itself (`selfImprovement.mode` `propose`, DESIGN 18), it may
change a file of this repository only when the agent-writable list covers it and the
protected-path list does not. A project's own `protectedPaths` are a different list
([docs/USAGE.md](docs/USAGE.md#protected-paths)).

```mermaid
flowchart LR
  accTitle: Which paths of this repository the agent may change
  accDescr {
    A path is checked against the protected-path list first. If an entry covers it, it is Refused or NeedsOwner, and read-only to the agent either way.
    If not, it is checked against the agent-writable list. A Write entry makes it writable; a CreateOnly entry, the tests, lets the agent add a file but not change one.
    A path on neither list is protected, so a new file is read-only until someone classifies it.
  }
  path["A path in the agent's checkout"] --> protected{"Covered by the protected-path list?"}
  protected -- "yes: Refused or NeedsOwner" --> readOnly["Read-only to the agent; a pull request touching it needs the owner"]
  protected -- no --> writable{"Covered by the agent-writable list?"}
  writable -- "yes: Write" --> write["The agent may change it"]
  writable -- "yes: CreateOnly (tests)" --> add["The agent may add a file, not change one"]
  writable -- no --> unlisted["Protected until classified"]
  unlisted --> readOnly
```

- The agent-writable list is `packages/agent/self/src/protected-paths/agent-writable.ts`;
  the protected-path list is `protected-paths.ts` beside it.
- For a change it may not make, the agent records a report with a suggested diff
  (`record_improvement`) for the owner to apply.

### Classifying a new path

A new file is read-only to the agent until someone classifies it:

- If the agent may change it without the owner, add an entry to the agent-writable
  list with a sentence saying why that is safe. Only code that cannot widen the
  agent's authority belongs there: nothing that grants authority, checks access or
  verifies protected code. So no policy, containment, egress, hooks, budgets,
  configuration schema, evaluation harness, CI, dependencies, test helpers or
  conformance suites. Use the effect `CreateOnly` where the agent may add files but
  not change existing ones, as for tests.
- In a writable directory, give each file that makes an access decision (a path
  check, which role may do what, how a request is built before the egress gate,
  where a credential is kept or sent) its own entry on the protected-path list.
- If it belongs to one of those, add an entry to the protected-path list saying
  which, so it stays protected even when a wider writable pattern covers it.
- Add a test for the new entry (`agent-writable.test.ts` or `protected.test.ts` in
  `packages/agent/self/test`).

Entries of the protected-path list are only added or widened, never narrowed. Both
lists are protected themselves: a change to either needs the owner.

## Commits and pull requests

- Commit messages have no trailers of any kind: no co-author lines, no session links,
  no "generated with" lines.
- A pull request that touches a protected path is labelled `needs-owner` and fails
  `protected-paths.yml` unless the repository's owner opened it; the owner merges over
  the failure. The workflow runs from the base branch, so a pull request cannot pass by
  changing the lists, the script or the workflow.
- **Agent-authored pull requests.** The agent opens no pull requests here, so the
  workflow passes `--no-agent-account`. To give it an account of its own, replace
  that with `--agent-account <login>` in `.github/workflows/protected-paths.yml`; a
  pull request from that account then fails when it changes anything the agent may
  not write. The agent's account must not be the owner's.

## The site

`pnpm run storybook:build` and then `pnpm run site:build` write the site to
`build/site`:

- the presentation page (`packages/ui/site/content/home.html`);
- the documents of this repository, with their `mermaid` diagrams drawn in the page;
- Storybook.

`pages.yml` deploys it on every push to `main` and when started by hand. The
repository's Pages source must be **GitHub Actions** (Settings, Pages, Build and
deployment, Source). A document added to the site is listed in `DOCUMENTS` in
`packages/ui/site/src/pure/documents.ts`. A test checks every link and anchor between
the documents and in the built site.
