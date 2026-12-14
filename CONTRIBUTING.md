# Contributing

For anyone changing this repository: how to set it up, the house rules, where code goes, the checks
and CI, and the rules for stored data, protected paths and pull requests.
[docs/DESIGN.md](docs/DESIGN.md) is the specification. A change that departs from it says so in
[docs/STATUS.md](docs/STATUS.md). [docs/HARNESS.md](docs/HARNESS.md) says how the packages fit
together, and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) how the code works.

## Setting up

| Tool | Version | Needed for |
|---|---|---|
| Node | 26 or newer | Everything. Node runs the `.ts` files directly, by type stripping |
| pnpm | 10.28.0 (`packageManager` in `package.json`) | Installing; `corepack enable` gives the pinned one |
| Deno | 2.9.6 | `pnpm run test:deno` and `pnpm run budgets` (on `PATH`) |
| Chromium | The build the pinned Playwright runs | `test:browser`, `test:a11y`, `budgets`. `FWA_BROWSER=firefox` or `webkit` runs `test:browser` in that engine, after `pnpm --filter @fwa/host-browser exec playwright install --with-deps firefox` (or `webkit`) |
| Python | 3.13 | `test:wasmtime` |
| OpenTelemetry Collector | 0.166.0, the contrib build for Linux x86-64, pinned with its hashes in `scripts/otelcol.json` | `test:otel`; `fetch-otelcol.sh` fetches it |
| git servers | 2.43.0 and 2.56.1, built from source pinned by commit and by the SHA-256 of its files in `scripts/git-servers.json`; the build needs a C compiler, make and the zlib headers (`zlib1g-dev`) | `test:git-server`; `fetch-git.sh` builds them |
| Network access to github.com | | `test:git-live` |
| Network access to registry.npmjs.org | | `test:npm-live` |

```bash
pnpm install
pnpm --filter @fwa/host-browser exec playwright install --with-deps --only-shell chromium
bash scripts/fetch-test-wheels.sh
bash scripts/fetch-otelcol.sh
bash scripts/fetch-git.sh
npm ci --ignore-scripts --prefix packages/hosts/host-wasmtime/toolchain
pip install --require-hashes -r packages/hosts/host-wasmtime/host/requirements.txt
```

For the Node suite on macOS or Linux, start with the locked install and a writable wheel cache.
The portable suite needs no separate operating system account. Run it from a checkout with
room for the temporary session databases (about 12 GiB on the macOS test machine).

```bash
pnpm install --frozen-lockfile
export FWA_PYODIDE_WHEEL_CACHE="$PWD/.toolchains/wheels"
bash scripts/fetch-test-wheels.sh
pnpm run test:portable
```

`fetch-test-wheels.sh` caches the numpy, scipy and libopenblas wheels the Python tests install
(`FWA_PYODIDE_WHEEL_CACHE` moves the cache). `fetch-otelcol.sh` puts the OpenTelemetry Collector
`test:otel` runs in `/opt/toolchains/otelcol/v<version>` (`FWA_OTELCOL_CACHE` moves it), after
checking the archive and the binary against their pins. `fetch-git.sh` fetches each pinned git
release from github.com with git, checks the commit and the files against their pins, and builds it
into `/opt/toolchains/git/v<version>` (`FWA_GIT_CACHE` moves it); it takes some minutes per release.
None of these tests downloads anything: a missing wheel, Collector or git build fails it, saying how
to fetch it. The last two lines are the wasmtime host's toolchain.
`.npmrc` saves exact versions, runs no install scripts and enforces the engines.

## House rules

The design's [engineering principles](docs/DESIGN.md#2-engineering-principles), as they apply to code:

- **TypeScript strict**, with `erasableSyntaxOnly`, `verbatimModuleSyntax`,
  `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`. Imports carry the `.ts` extension. No
  enums, parameter properties or namespaces.
- **Functional core, imperative shell.** The pure directories (`core`, `codec`, `codemode`, `self`,
  `git`, `npm`, `workspace-core`, and each `pure` directory) hold synchronous functions over
  immutable data: no `async`, clock, randomness, host globals, type assertions, `any`, `object`
  type, or JSON outside codecs, and imports of pure code only. `scripts/check-core.ts` enforces
  this; add a new pure directory to its list.
- **Fail loudly, no fallbacks.** An unmet precondition raises a typed error that is logged and
  shown. Each capability has one implementation per host; a failure is never answered by trying
  another mechanism, model, provider, store or executor.
- **No defaults.** Every setting is required, parsed by codecs in
  `packages/agent/runtime/src/config/config.ts`. A new one also goes into the example builder
  (`packages/evals/evals/src/fixtures/examples.ts`) and the test configurations
  (`packages/evals/evals/src/fixtures/config.ts`); then run `node scripts/write-examples.ts`.
- **Parse, don't validate.** Every boundary parses with a codec from `@fwa/codec` into domain types:
  tagged unions on `kind`, branded types, `Option` and `Result`.
- **Models only from Claude and OpenAI, through their official SDKs** (D13). No gateway library, no
  automatic switch of model or provider. Every request leaves through the egress proxy, the only
  holder of secrets.
- **Dependencies** need a reason, an exact version, and a hash where they are binaries. Prefer
  writing the small thing. **Comments** say why, briefly. **Tests** are named for the behaviour and
  the requirement id, and use the real components with the scripted model, not mocks.
  **Documents** are plain English, with no marketing words, and say what was verified and how.

## Layout

Packages are grouped by component (D53): `packages/agent/*`, `packages/sandbox/*`,
`packages/egress/egress`, `packages/providers/*`, `packages/hosts/*`, `packages/ui/*` and
`packages/evals/evals`. [docs/HARNESS.md](docs/HARNESS.md#the-parts) says what each holds. In a
package, `src/` holds `index.ts` and one directory per concern; a new file never goes directly under
`src/`. Tests are beside `src/`: `test/` runs on Node; `test-node`, `test-deno`, `test-browser`,
`test-workerd`, `test-wasmtime`, `test-otel` (the OpenTelemetry Collector), `test-git-live`
(github.com), `test-npm-live` (registry.npmjs.org), `test-git-server` (the pinned git builds) and
`test-a11y` each need what their name says.

| Package | Directories of `src/` |
|---|---|
| `core` | `base` (brands, results, hashes, shapes), `agent` (events, state, `step`, `apply`, context), `control` (policy, bounds, loop checks, hooks), `delegation` (briefs, the judge, workflows, the directory), `domain` (types of the workspace, egress, tools, parameters), `project` |
| `codec` | `combinators`, `wire` (the codecs of the domain types, exported as `wire`), `client` (the client protocol), `json-schema`, `front-matter`, `otlp` |
| `codemode` | `stubs` (the typed `.d.ts` stubs), `prelude` (the `tools` object a program is given) |
| `ports` | `ports` (the port interfaces), `realm` (the workspace channel's messages and their codecs) |
| `runtime` | `session`, `client`, `realm`, `config`, `store`, `improve`, `evaluation`, `decisions`, `project`, `terminal`, `observability`, `conformance` (a suite for each port that has one) |
| `git`; `tools`; `ext` | `objects`, `pack`, `wire` (pkt-line), `model`; `registry`, `workspace`, `agents`, `facts`, `git`, `npm`; `extensions`, `hooks`, `mcp` |
| `npm` | `semver`, `tar`, `manifest` (`package.json`, lock files, packuments), `layout` (places and tarball URLs), `plan` (the tree, from a lock or resolved), `install` (what an install changes), `model` (what crosses to the realm) |
| `self`; `facts` | `manifest`, `protected-paths`, `proposal`, `review`; `pure`, `indexers`, `store` |
| `workspace-core`; `workspace-host` | `paths`, `content`, `layers`, `shell`; `fs`, `shell`, `realm` |
| `python`; `wasm-tools`; `egress` | `runtime`, `install`; `quickjs`, `plugin`, `wasi`, `wasm-api`; `pure`, `proxy`, `relay`, `edge` |
| `host-node` | `cli`, `session`, `realm`, `hosts`, `sandbox`, `server`, `websocket`, `project`, `mcp`, `egress`, `interop`, `observability`, `testing`, `evaluation` |
| `host-browser` | `node` (the server and the build), `web` (what runs in the browser), `messages` |
| `host-cloudflare` | `agent`, `workspace`, `egress`, `store`, `platform`, `bundle` |
| `host-wasmtime` | `guest`, `components`; `host/` beside `src/` for the Python host, `wit/` for the world |
| `design`; `ui-web` | `pure` (tokens, contrast, the theme's boot script), `components`, `theme`, `dom`; `pure`, `dom` |
| `site` | `pure` (links between documents), `node` (the build), `web` (the page's script); `content/` and `styles/` beside `src/` |
| `evals` | `scripted`, `fixtures`, `drivers`; `protected/` beside `src/` for the harness, graders and tasks |

The browser host bundles `@fwa/evals`, `@fwa/runtime`, `@fwa/tools` and their imports: a module
that imports `node:` anything needs an entry of its own, out of reach of the bundled main entries.

## Checks

| Command | What it does | CI job (`.github/workflows/ci.yml`) |
|---|---|---|
| `pnpm run typecheck` | `tsc` over the Node code, and over the DOM code of the web client, the browser host, the design system, the site and the accessibility tests | `check` |
| `pnpm run lint` | `scripts/check-core.ts`: the rules for pure code above | `check` |
| `pnpm run test:portable` | The Node suite except `evaluator-local.test.ts`, which requires a dedicated user and a clean commit. The Linux job runs that test too. | `macos` |
| `pnpm run test` | Every `test/` and `test-node/` file, on Node, four at a time. `FWA_EVALUATION_USER` names a user of its own that `sudo -n` reaches, which the `Local` evaluator's end-to-end test runs the candidate as (W4), such as one made by `sudo useradd --system --no-create-home --shell /usr/sbin/nologin fwa-candidate`; every process of that user is killed after each run | `check` |
| `sha256sum --check` | The committed QuickJS and WASI tool binaries match their pins | `check` |
| `pnpm run budgets` | The budgets of [DESIGN 3.8](docs/DESIGN.md#38-budgets) (below) | `check` |
| `pnpm run fuzz` | Fuzzes the parsers of untrusted input, one target after another on one core, 60 s each (`--target`, `--seconds`, `--seed`, `--list`). It prints the seed, saves each finding with its input to `fuzz-findings/`, and `--replay` runs a saved one again. A few hundred inputs per target, with fixed seeds, run in `pnpm run test` (`test/fuzz.test.ts`) | None: run it by hand, for minutes per target, after changing a parser |
| `pnpm run test:deno` | The workspace, the Node host and the end-to-end tests on Deno | `deno` |
| `pnpm run test:cloudflare` | The Cloudflare host in local workerd | `cloudflare` |
| The scripted evaluation | Every task under every arm once, with a scripted model; must solve 19 of 19 | `evaluation` |
| `pnpm run test:browser` | The browser host in Chromium: the agent and the realm in Workers on two origins | `browser` |
| `FWA_BROWSER=firefox pnpm run test:browser`, and `webkit` | The same tests in Firefox and in WebKit, the engine of Safari. WebKit skips, saying why, the tests its storage quota cannot hold | `browser-engines` |
| `pnpm run storybook:build`, `demo:build`, `site:build`, `test:a11y` | Storybook, the demo and the site (built, not deployed), and the accessibility tests (below) | `a11y` |
| `pnpm run test:wasmtime` | The wasmtime host's components under the Python host | `wasmtime` |
| `pnpm run test:otel` | A real OpenTelemetry Collector reads the signal files of `fwa run`, also while they are rotated | `otel` |
| `pnpm run test:git-live` | The git tools against github.com: public repositories fetched and compared with real git, a pack over the limit, a redirect, a missing repository, and pushes GitHub refuses. Needs no secret, and fails, not skips, without the network | `git-live` |
| `pnpm run test:npm-live` | `npm_install` against registry.npmjs.org, under the shipped configuration and its egress rule: a pinned project, a scoped package among it, resolved and placed. Needs no secret, and fails, not skips, without the network | `npm-live` |
| `pnpm run test:git-server` | The git tools against `git http-backend` of each pinned git release: fetch, push, protocol version 0, wrong and missing credentials, redirects, and a pack near the limit over a throttled connection (about 2 minutes) | `git-server` (the builds are cached) |

Keep model API keys out of push and pull request checks. Use scripted model responses in CI
and run live provider smoke tests locally. The token counts in the scripted evaluation come
from the fixtures and incur no model charges.

`pnpm run check` runs type checking, lint and the full Node suite. `node scripts/with-temp.ts node --test <file>` runs one test
file in a temporary directory of its own, and removes it. Run as root, `pnpm run test` also checks
that another user cannot reach a named sandbox's socket (`host-node/test-node/sandbox-socket.test.ts`),
by starting Node as user 65534: Node must then be installed where that user can reach it. Other
workflows: `evaluate.yml`, the live evaluation against real models, started by hand only
([DESIGN 17.2](docs/DESIGN.md#172-evaluator-independence-d19)); `protected-paths.yml`, which checks
every pull request against the protected paths (below); `pages.yml`, which deploys the site.

### Budgets

`pnpm run budgets` measures every budget of [DESIGN 3.8](docs/DESIGN.md#38-budgets) and fails when one is over. It needs Deno on
`PATH` and Chromium. A limit is the design's, never raised to make a measurement pass. Two figures
depend on the machine and have baselines in `scripts/budgets-baseline.json`, and recording either
is a reviewed edit of that file: the startup heap of each host, where a regression fails
(`--record-heap-baseline`), and the recovery time, scaled by a fixed piece of work timed on the
reference machine (`--record-reference-machine`).

### Accessibility

Every user interface conforms to WCAG 2.2 AA (UI2) and uses the design system's components and
tokens (`packages/ui/design`, [DESIGN 32.1](docs/DESIGN.md#321-design-system)). `pnpm run test:a11y` needs the Storybook, demo and site
builds first. It runs axe-core against WCAG 2.0 to 2.2 A and AA on every Storybook story, every view
of the web client and the site's pages, in light and dark and in a narrow window, each under its own
content security policy (axe is put in through the debugging protocol); and keyboard tests: tab
order with no trap, focus shown, the skip link, and each component's keys. A user interface you
change keeps these passing; a new one adds its own, with `violations` and `describe` from
`@fwa/design/a11y-testing`.

## Changing what is stored

Event schemas are versioned (X16): a session written by an older build loads in a newer one. To
change the wire shape of an event, an effect or an agent message:

1. Raise `EVENT_SCHEMA_VERSION` in `packages/agent/codec/src/wire/domain.ts`.
2. Write a pure upgrade from the old version's JSON text to the new one's in
   `packages/agent/codec/src/wire/upgrades.ts`, and add it at the end of `EVENT_UPGRADES` in
   `domain.ts`. Add an entry at the end of `EFFECT_UPGRADES` and `MESSAGE_UPGRADES` there too
   (`unchanged` where effects or messages did not change): each list has one entry per version.
   An upgrade only adds what is missing, so text already at the new version passes through
   unchanged.
3. If effects waiting in an outbox changed, put the upgrade in `EFFECT_UPGRADES` in place of
   `unchanged`: an outbox entry carries no version.
4. Add a test in `packages/agent/codec/test/domain.test.ts` that encodes an event as the old version
   wrote it, shows it does not parse as the new version, and parses after `upgradedEventText`.

## Protected paths of this repository

When the agent improves itself (`selfImprovement.mode` `propose`,
[DESIGN 18.4](docs/DESIGN.md#184-protected-paths-x8-x9-x12)), it may change a file
of this repository only when the agent-writable list
(`packages/agent/self/src/protected-paths/agent-writable.ts`) covers it and the protected-path list
(`protected-paths.ts` beside it) does not. For any other change it records a report with a
suggested diff (`record_improvement`) for the owner. A project's own `protectedPaths` are a
different list ([docs/USAGE.md](docs/USAGE.md#protected-paths)).

```mermaid
flowchart LR
  accTitle: Which paths of this repository the agent may change
  accDescr: A path covered by the protected-path list is read-only to the agent, and a pull request that touches it needs the owner. Otherwise a Write entry of the agent-writable list makes it writable, a CreateOnly entry lets the agent add a file but not change one, and a path on neither list is read-only to the agent until classified, though a person's pull request that changes it does not need the owner.
  path["A path in the agent's checkout"] --> protected{"Covered by the protected-path list?"}
  protected -- "yes: Refused or NeedsOwner" --> readOnly["Read-only to the agent; a pull request touching it needs the owner"]
  protected -- no --> writable{"Covered by the agent-writable list?"}
  writable -- "yes: Write" --> write["The agent may change it"]
  writable -- "yes: CreateOnly (tests)" --> add["The agent may add a file, not change one"]
  writable -- no --> unlisted["Read-only to the agent until classified; a person's pull request needs no owner"]
```

### Classifying a new path

A new file is read-only to the agent until someone classifies it:

- If the agent may change it without the owner, add an agent-writable entry saying why that is
  safe. Only code that cannot widen the agent's authority belongs there: no policy, containment,
  egress, hooks, budgets, configuration schema, evaluation harness, CI, dependencies, test helpers
  or conformance suites. Use `CreateOnly` where the agent may add files but not change them (tests).
- A file of one of those kinds, or one in a writable directory that makes an access decision (a path
  check, which role may do what, how a request is built before the egress gate, where a credential
  is kept or sent), gets its own protected-path entry saying which, so it stays protected under a
  wider writable pattern.
- Add a test for the new entry (`agent-writable.test.ts` or `protected.test.ts` in
  `packages/agent/self/test`). Protected-path entries are only added or widened, never narrowed.
  Both lists are protected themselves: a change to either needs the owner.

## Commits and pull requests

- Commit messages have no trailers: no co-author lines, session links or "generated with" lines.
- A pull request that touches a protected path is labelled `needs-owner` and fails
  `protected-paths.yml` unless the owner opened it; the owner merges over the failure. The check runs
  the base commit's script and lists. A pull request can still edit the workflow itself, so
  `.github/CODEOWNERS`, written by `node scripts/write-codeowners.ts` from the same list, asks the
  owner to review every protected path; a test fails when the two differ.
- The agent opens no pull requests here, so the workflow passes `--no-agent-account`. For an agent
  account (never the owner's), put `--agent-account <login>` there instead; its pull requests then
  fail when they change anything the agent may not write.

## The site

`pnpm run storybook:build`, `pnpm run demo:build` and then `pnpm run site:build` write the site to
`build/site`: the presentation page (`packages/ui/site/content/home.html`), the documents of this
repository with their `mermaid` diagrams drawn in the page, Storybook, and the demo. `pages.yml`
deploys it on every push to `main` and when started by hand; the repository's Pages source must be
**GitHub Actions** (Settings, Pages, Build and deployment, Source). A document added to the site is
listed in `DOCUMENTS` in `packages/ui/site/src/pure/documents.ts`. A test checks every link and
anchor between the documents and in the built site.
