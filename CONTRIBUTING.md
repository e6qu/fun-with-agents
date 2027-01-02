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
| Lean, Java, curl | Lean 4.36.0 and JDK 21 | [Formal checks](#formal-checks-for-recovery) |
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
| `bash scripts/test-sandbox-aws.sh` | Same ECS and EC2 scaling contract on sockerless-cloud and Floci, using Docker and AWS CLI v2 | `sandbox-aws` |
| `bash scripts/test-sandbox-image.sh` | Run the worker container and restore a file across two connections | `check` |
| `pnpm run formal` | [Lean proofs and TLA+ recovery checks against SQLite](#formal-checks-for-recovery) | `formal` |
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

## Formal checks for recovery

Run `pnpm run formal` from the repository root after `pnpm install --frozen-lockfile`.
On macOS or Linux, install [Elan](https://lean-lang.org/install/manual/), a JDK (21 in CI)
and curl. Elan selects the version in [lean-toolchain](scripts/formal/lean-toolchain).
To prepare for an offline run, run these once with network access.

```sh
elan toolchain install "$(cat scripts/formal/lean-toolchain)"
(cd scripts/formal && lean --version)
java -version
pnpm run formal
```

The [formal job](.github/workflows/ci.yml) runs separately from `pnpm run check` on every
push and pull request. It verifies the SHA-256 of the Linux Lean archive.
[check.ts](scripts/formal/check.ts) fetches [TLC](https://github.com/tlaplus/tlaplus/releases/tag/v1.7.4)
into `.toolchains/tla2tools-1.7.4-<sha256>.jar` on first use and verifies the digest on every run.
CI caches the verified JAR by the [TLC pin](scripts/formal/tlc-toolchain.ts).
A cache on a feature branch may be unavailable to a new branch. Use a
tagged release whose reviewed JAR stays downloadable on a cold runner.
The v1.8.0 asset has repeatedly been replaced by rolling builds. Keep
the checksum check active even on a cache hit.

Check the [release metadata](https://api.github.com/repos/tlaplus/tlaplus/releases/tags/v1.7.4)
when changing versions. Compare the SHA-256 from the release URL and the
asset ID endpoint with the published digest when present. For older
assets GitHub may omit the digest. Verify `X-Git-Tag` and `X-Git-Revision`
in the JAR manifest against the upstream source. Review the change
before updating the pin in `scripts/formal/tlc-toolchain.ts`. Record the
asset ID, build URL and manifest revision there. Keep local and CI checks
on the same build. Each TLC invocation uses its own `-metadir` because
separate mutation runs can start in the same second and leave behind
identically named state directories.
For upgrades, change the Lean pin and CI archive digest together,
or the TLC version and digest together. Review changes in diagnostic output.
All inputs are scripted. No model credentials, inference, user prompts or production data
are involved. Temporary databases and generated TLA+ files live under `scripts/with-temp.ts`.

### What the checks establish

| Question | Evidence | Limit |
|---|---|---|
| Can replay start at the last checkpoint without changing the state (K8)? | A Lean theorem for any finite list of modeled events | A checkpoint replaces the whole state and ordinary events are total, deterministic functions |
| Which rows must be read (K8)? | Two Lean proofs of the exact selected suffix, with and without a checkpoint | Relies on ordered events and correct checkpoint tags |
| What if a successful write reply arrives after expiry (K4)? | Lean checks the first relevant message and counts every later write reply over arbitrary finite message lists | Notices are projected onto one non-replayable write |
| Can a crash or deadline lose a write obligation or dispatch it twice (K2, K3, K4, D17)? | TLC explores the reachable states of the write protocol and checks safety and deadlocks | One actor, one request, one workspace write, at most one successful reply and one timeout |
| How far can recovery trust a damaged log (K7)? | Lean characterizes the longest consecutive usable prefix. The runner must apply exactly that many rows | A row's readability is supplied independently by a fault fixture |
| Does a repeatedly failing actor halt and report once (K7)? | A second TLC model checks the stop, marker, pending report and receipt against SQLite | One broken actor, one retry, one directory report, simulated directory receipt |
| What survives a model retry, timeout or duplicate delivery (K2, K4, R1, E9)? | Lean checks the outstanding call and first final charge. TLC checks recovery, delivery and budget accounting | One call, scripted provider and deadline. TLC bounds the replies to two. Lean takes arbitrary finite lists |
| When may a worker restore replace a saved workspace (S4)? | TLC checks publication and acknowledgement against rows recovered after killing the agent-side test process | One connection, two changed blocks and a previously saved root |
| Which comparison base should survive repeated imports (30.1)? | Lean checks the latest distinct publication for each member against SQL fork ancestry | Arbitrary finite successful publication histories including replays. The SQL fixtures use one private session or two shared members |
| Can a failed import replace a shared tree or undo another member's edits (30.1)? | TLC checks visible files, staging, the retained snapshot and publication receipt after process death | Two files, one partial transfer, one peer edit, discard or publication, duplicate finish |
| Can a shared turn rewind erase a peer edit on restart or lose its notices (28.7)? | TLC checks recovery across the sandbox records and workspace SQLite databases | One key, two members, two acknowledgement orders, no notice eviction |
| Can a stopped program run after a worker wakes (7.1, K4)? | TLC compares stop timing with actual dispatch, notices, completion and a second caller sharing the wake | One program, one mount request, at most one stop and one interruption |
| Can a permission change affect the original snapshot? | TLC compares both layers, the executable bit and physical chunk references against SQLite | One inherited file, a peer edit, a rejected batch, undo and replacement |
| Do these abstractions describe the code we ship? | Observations from the production runner, agent, codecs and SQLite, compared on every run | Finite conformance tests. There is no machine-checked refinement proof of TypeScript, SQLite or the OS |

[observe.ts](scripts/formal/observe.ts) uses the [same binding as Session](packages/agent/runtime/src/session/agent-binding.ts),
[ActorRunner](packages/agent/runtime/src/session/runner.ts) and the [Node SQLite host](packages/hosts/host-node/src/session/sqlite-store.ts)
over the [shared SQL store](packages/agent/runtime/src/store/sql-store.ts). It sends a user message,
answers the model call with a scripted write, and controls when the workspace answers.
The agent makes the decisions, including [how to resume](packages/agent/core/src/agent/agent.ts).
A second SQLite connection observes committed rows. The runner's port records actual dispatches.
`hold` and `release` separate commits from mailbox processing. A restart discards the old
runner and reopens the file. The harness also throws after individual writes inside the
transaction and checks that rollback preserved the projected state.

### Keeping the claims independent of the proofs

Start review with [Contract.lean](scripts/formal/Contract.lean), [Audit.lean](scripts/formal/Audit.lean)
and [Safety.tla](scripts/formal/Safety.tla). State what should fail before reading how the
algorithm works. For example, an implementation that reads the entire log can reconstruct
state perfectly and still violate the checkpoint read requirement. Similarly, a model
that never enables expiry cannot exhibit a late reply. These need independent checks.

[check-lean.ts](scripts/formal/check-lean.ts) builds the contract first in a fresh directory.
It contains the event semantics and the expected outcome of a message sequence. It cannot
call the candidate scan or message transition. The seven proof modules import that contract.
The audit imports the proofs and requires all nine results at fixed types without additional
hypotheses. Lean checks the proofs and reports the transitive dependencies of the required
results with [`#print axioms`](https://lean-lang.org/doc/reference/latest/Axioms).

**The allowed axiom list is empty**, including standard Lean axioms. Warnings are errors.
The driver also rejects common escape hatches such as `sorry` and `native_decide`. After
checking the real modules, it deliberately corrupts temporary copies in two ways. A proof
using an imported false axiom must compile and fail the dependency audit. A proof requiring
an impossible extra premise must fail to type-check against the unchanged contract. Neither
copy supplies evidence. We trust the Lean kernel, compiler, driver and observation code.
Review any change to these checks, definitions or guards separately from the candidate fix.
A zero-axiom report alone cannot detect an incorrect definition or an irrelevant theorem.

### Lean and checkpoint integrity

`replay` folds every event. [Checkpoint.lean](scripts/formal/Checkpoint.lean) implements
`retain`, which scans in order and discards the prefix on a checkpoint. `scan` proves
the accumulator law by induction. `checkpointRecovery` specializes it to an empty accumulator.
The statement quantifies over the state type, starting state and log with no premises.
`keepChanges` proves the no-checkpoint case. `latestCheckpoint` proves that any prefix
followed by a checkpoint and arbitrary ordinary changes selects exactly the checkpoint
and those changes. Together these rule out the trivial scan that keeps everything.

**Assumptions.** The meaning of an event is a modeling decision. We assume a
readable log in sequence order and successful decoding. The model represents the checkpoint
as its replacement state after advancing the sequence and resetting the checkpoint counter.
A proof of suffix replay alone would still pass if a producer saved a corrupt state.

To check that boundary, the harness compares each saved state with the full prefix fold,
checks [applyEvent](packages/agent/core/src/agent/agent-apply.ts) from both fresh and accumulated
states against the expected replacement, and compares the runner's restored state field by
field with full replay before processing `Resumed`. For each restart it sends Lean a line of
event tags (`C` for a checkpoint, `.` otherwise). Lean runs the proved scan and returns how many
rows should be read. The driver compares this with the actual `readEvents` window selected
by `recoveryLog` and `latestOfKind` and checks each returned row against the log suffix. For example, `..C..C.` must read two rows.

### Lean and late replies

[Write.lean](scripts/formal/Write.lean) processes one message at a time. `writeResolution`
proves by induction that folding `acceptNotice` agrees with `expected`, a separate scan for
the first relevant input and the number of successful replies in its tail. A timely reply
gives success. A deadline or restart with an unanswered write gives an unknown outcome.
A subsequent successful reply must be reported as late and preserve the original outcome.

**Assumptions.** This projection covers one write and its matching effect ID. Each `W` is a
successful workspace reply in the fixture, `T` a deadline, `R` an unanswered ID in `Resumed`
and `.` unrelated input. The proof covers arbitrary finite lists of these tags. A failure
of a different kind, a stop or a new operation needs its own interpretation. The harness
reads the mailbox row by ID before deletion and includes its tag only after commit. For
each observed prefix it compares Lean's predicted success, unknown and late counts against
the committed events. In particular `T.W` must give `0 1 1`. The inputs contain no result
counts. Use `pnpm run formal --trace` to see the cases.

### Lean and damaged logs

[Prefix.lean](scripts/formal/Prefix.lean) checks a sequence of optional row indices. For
every start, length `k` and row list, the scanner accepts at least `k` rows if and only if
the first `k` rows exactly equal the consecutive indices beginning at the start. The
forward direction rules out crossing a gap or unreadable row. The reverse direction rules
out discarding readable history. A scan that always returns zero fails this contract.

[The fault fixture](scripts/formal/halt/observe.ts) encodes real agent decisions and then
damages a checkpoint, JSON body, row sequence, timestamp or kind, or removes a row.
It labels the chosen damage independently of the parser. For example, `P6,6,7,X,9` starts
at 6 with an unreadable third row. `P6,6,7,9` has a gap. Both must give two successful
applications. The driver also compares the entire halted state with the original intact
prefix. If the checkpoint itself is unreadable, a halt report uses readable history before
that checkpoint. Normal startup still fails at it.

**Assumptions.** Lean reasons about indices and the supplied unreadable marks. It does
not verify decoding, detect arbitrary changes to well-formed data or authenticate the log.
The runner checks the selected recovery window, normally the latest checkpoint and its
tail. It refuses a newer schema before counting an attempt. Corrupt outbox metadata and
newer versions have separate [runner tests](packages/hosts/host-node/test/runner.test.ts).

### TLA+ and crash recovery

[Recovery.tla](scripts/formal/Recovery.tla) defines the initial state and possible steps without
access to observations. Start with one durable model reply requesting a non-replayable write.

| Model step | Corresponding operation | What changes |
|---|---|---|
| `Issue` | `pump` commits the decision | Consume the reply, append the tool call and record the pending effect. Prepare one dispatch |
| `Dispatch` | `dispatch` calls the workspace port | Consume the volatile entry and count the send |
| `Recover` | `start` sees an unanswered effect | Lose volatile work, settle the outbox row and queue its ID in `Resumed` |
| `ReportUnknown` | `onResumed` handles that write | Consume the recovery message and record `tool_outcome_unknown` |
| `Answer` | `answer(..., true)` | Settle the outbox row and queue the workspace answer together |
| `Complete` | `pump` handles the durable answer | Consume the answer for a running slot and record the successful result |
| `Expire` | `expireAfter` fires | Settle the effect and queue `DeadlineExceeded` together |
| `HandleTimeout` | `onSlotAnswer` handles failure | Record the deadline error and the unknown write outcome |
| `LateReply` | The port answers after expiry | Queue the reply before or after processing the deadline |
| `RecordLate` | `onAnswer` finds no running slot | Consume the reply and record `LateAnswer` |

`Recovery.tla` defines transitions without importing the safety predicates. It routes replies
by the running tool slot. The harness observes that slot by folding real events. The port and
timer supply the reply and expiry inputs independently of the logged outcomes.
`Safety.tla` checks three properties. `Conservation` accounts for the original request,
running slot and durable obligation. `DispatchSafety` bounds sends by calls and answers by
sends. `ResponseSafety` accounts for each reply and expiry in the queue or log and forbids
both timeout failure and successful completion. A crash before dispatch can legitimately
produce an unknown outcome with zero sends. A durable answer must survive restart.
Only completed states have an explicit idle loop. Deadlock checking stays enabled.

**Axioms and assumptions.** There are no TLA+ `ASSUME` or `AXIOM` declarations, fairness
conditions, state constraints or disabled invariants. [Conformance.cfg](scripts/formal/Conformance.cfg)
selects `Init`, `Next` and all five [TLC invariants](https://docs.tlapl.us/using:tlc:config_file).
The bounds and environment live in `Initial` and `Steps`. We assume atomic durable SQLite
transactions, one active runner, no messages from a dead process and FIFO delivery within
`Next` priority. The environment can offer at most one successful workspace reply and one
expiry for this dispatch. Both orders are tested, including both messages waiting across
restart. Timers are driven explicitly. Real elapsed time, competing requests and crash-loop
halt are outside the model.
A restart that changes none of the tracked fields is a stutter. Detached notifications,
other model calls and empty recovery messages are outside the projection. This checks safety
within those bounds. It gives no guarantee of progress, physical disk survival, exactly-once
external execution, or recovery of replayable programs and other tools.

[Conformance.tla](scripts/formal/Conformance.tla) imports both the model and the generated
`Observations.tla`. `Conforms` checks that each trace starts at the initial state, follows
legal steps or stutters, and ends with an outcome. `Covered` requires an observed pair for
every reachable model transition in `Steps`. The driver also checks the reachable state count.
The current cases use checkpoint intervals 1, 4 and 1000, crashes before and after dispatch,
restart with an answer queued, a second restart with recovery pending, normal completion and
faults after append, effect insert, dequeue, settlement and enqueue. The expiry rollback
case verifies that `workStarted` can still arm a deadline for queued work.
Negative checks drop an outbox insert, leave a dispatch ready, omit a deadline or late
error, remove all expiry witnesses and corrupt the observed send count. Each must fail
for its intended invariant. A syntax error or timeout cannot pass as a counterexample.

### TLA+ and durable halt reports

The [halt model](scripts/formal/halt/Recovery.tla) follows one actor at a fixed unreadable
log position. With one retry allowed, two starts fail. The next attempt writes a stop
event, the durable halt marker and the directory report in one transaction. Reopening a
halted actor can deliver a pending report. A receipt and its settlement commit together.
[HaltIntegrity and ReportIntegrity](scripts/formal/halt/Safety.tla) check the timing of the
halt and reconcile independent counts from the event log, recovery key, outbox and mailbox.
The model uses the marker to decide whether to restart. It never uses the stop count as
a guard against a duplicate stop.

**Bounds and assumptions.** The count saturates at three attempts. The runner and
`agentHalt` are real. The harness replaces the directory with a mailbox receipt and runs
each fault with no crash, with rollback of the halt, with a crash after the halt or with
rollback of delivery. It restarts again to check that delivery stays settled. It assumes
one active runner and atomic SQLite transactions. This covers the durable receipt and
leaves actual directory processing, physical storage faults and eventual delivery outside
the claim. There are no added axioms, fairness assumptions or state constraints.
The [halt configuration](scripts/formal/halt/Conformance.cfg) uses the same trace and
coverage checks as the write model. Negative controls halt too early, omit the marker,
lose the pending report or leave a delivered report pending.

### Model recovery and budget accounting

Start with [the input contract](scripts/formal/Contract.lean). Project the mailbox onto
one issued call. A timeout ends the wait, while the provider can still return a bill.
A final failure closes the call for zero spend. A completion closes it for the amount
in its usage receipt. The first final result wins even if a later one disagrees.

- `firstReceipt` searches the entire input for the first final result. `balance` turns
  that result into an outstanding flag and spend. [Charge.lean](scripts/formal/Charge.lean)
  independently folds one message at a time, adding cost to a running total.
  `requiredCharge` equates the two for every finite list, including empty lists,
  zero costs, timeouts and any number of duplicates. It has no premises or axioms.
- [The observer](scripts/formal/model/observe.ts) reads the actual mailbox row before
  deletion and adds its tag only after commit. A line beginning with `B` contains
  comma-separated tags. A dot means no final result and a number means a final cost.
  For example, `B.,0,1019` must yield `0 0` because the provider failed first.
  The observer computes the tags from the raw replies at fixed rates of one and
  two microdollars per input and output token. It compares Lean's output at each
  prefix with the replayed agent's open calls and spend. It also checks
  [modelSpend and recordedEgress](packages/agent/runtime/src/session/usage.ts)
  against the agent, including session and role budgets.
- [Recovery.tla](scripts/formal/model/Recovery.tla) starts after dispatch. Recovery
  trades the pending outbox row for a queued `Resumed` instruction and then
  reissues the call. A timeout and a later reply may both be queued. Another
  completion can arrive before or after processing the first. [Safety.tla](scripts/formal/model/Safety.tla)
  derives the expected charge from the offered replies, their first outcome and
  the remaining mailbox depth. It checks the outstanding flag separately, so a bug
  that leaves the call open cannot justify a second charge. Negative controls lose
  the retry, leave a call open, omit a late network request or bill a duplicate.
- The [TLC configuration](scripts/formal/model/Conformance.cfg) uses the same
  bidirectional trace checks as the write model. The 24 scenarios combine checkpoint
  intervals 1 and 1000, no timeout or a queued or consumed timeout, success or failure,
  and two reply delivery orders relative to processing. The harness changes the default
  price on restart and compares the entire reissued effect with the original. It
  restarts with a retry queued, with answers queued and after consumption.
  [Core tests](packages/agent/core/test/model-recovery.test.ts) also cover summary
  retries, unknown IDs and late tool traffic.

**Assumptions and limits.** One runner acts at a time. SQLite transactions are atomic
and messages of equal priority are FIFO. The model uses a single 18-byte exchange
per result, a first completion of 100 input and 10 output tokens or a failure,
and a conflicting completion with 999 input tokens. It adds no axioms, fairness
or state constraints. Lean takes the projected fees as inputs. Neither check proves
the provider honored an idempotency key, the remote invoice was correct, or a request
lost before its receipt reached the mailbox was free. Current policy and live fact
queries still apply when assembling a retry. The checked identity is the committed
`CallModel` effect. The checks do not compare serialized HTTP bodies.

### Remote workspace recovery (S4)

[Recovery.tla](scripts/formal/replica/Recovery.tla) models startup with an existing
image and the first command after a successful restore. Two blocks can arrive in order, followed by a matching or corrupt seal.
The worker can disconnect or claim success even before sending all the data.
[Safety.tla](scripts/formal/replica/Safety.tla) derives permission to replace the
image from the **offered inputs** alone. Both blocks and the manifest must change
together, only after a valid seal and either an `Opened` reply with the saved root
during restore or a matching `Done` during a command. An unchanged command may
finish without any transfer. A matching `Fault` must leave the old image intact.
It checks acceptance and rejection separately. A failure to notify the client
can leave the right bytes on disk and still violate the protocol.

[observe.ts](scripts/formal/replica/observe.ts) uses the real
[remote starter](packages/hosts/host-node/src/sandbox/fleet/client.ts) and
[replica](packages/hosts/host-node/src/sandbox/fleet/replica.ts) with a scripted
transport. For each distinct input prefix it seeds a fresh SQLite file, sends the
frames and kills the child process with `SIGKILL`. At a reply it kills the child
inside the delivery or failure callback, so committing after delivery is visible.
The parent reopens SQLite and reads both byte strings, the manifest and the root
directly. The 30 traces reuse 38 independently measured prefixes. This assumes
the same input prefix produces the same result on each run.

Run `pnpm run formal --trace` to see the schedules. `L` and `R` replace blocks,
`S` seals them and `X` supplies the old seal. Digits 1–6 offer a valid reopen,
unexpected creation, a different root, a malformed reply, a startup fault or a
disconnect. `C` first reopens the original image, sends `CommitMounts` through
the production transport and lets the send queue run. Inputs 7–9 offer a
matching success, matching fault or success for another request. In `CLRS8`
the client sees both changed blocks and a valid seal before the worker faults.
The parent must recover both original blocks and the original manifest. A
mutation that treats that fault as a successful reply must fail `AtomicImage`.

To add a failure, extend the input map, schedules and projection in
`observe.ts`, add the action to `Steps` and check its required outcome separately
in `Safety.tla`. Inspect the state count and controls in
[checkReplicas](scripts/formal/check.ts). They force early publication, a torn
image, acceptance of invalid replies and a lost rejection. The
[configuration](scripts/formal/replica/Conformance.cfg) also checks every observed
step and requires witnesses for every modeled transition.

**Assumptions and limits.** No new axioms, fairness or state constraints. One
writer starts from a valid replica. The harness shares the wire digest helper and
checks the recovered bytes independently. It exercises SQLite process recovery
on the test filesystem. It does not prove power-loss durability, authentication,
worker honesty, digest correctness or the contents of the opaque workspace.
[Integration tests](packages/hosts/host-node/test-node/fleet-recovery.test.ts)
cover first creation, older replicas without a saved root, concurrent wakeups,
deadlines, stale callbacks and repeated failures outside this model. The
command branch uses a single outstanding request with an ordered link. It
does not establish general exactly-once execution across external systems.

### Cancellation while waking a worker (7.1, K4)

[observe.ts](scripts/formal/cancel/observe.ts) creates a workspace with the
[remote starter](packages/hosts/host-node/src/sandbox/fleet/client.ts), closes
its link, then calls `exec` and `commitMounts` on the same
[RealmClient](packages/agent/runtime/src/realm/realm-client.ts). Each schedule
uses a fresh SQLite replica. A scripted transport records actual outbound
programs and stops, answers mount and stop requests, and lets the test choose
when to report readiness, start, completion or disconnection. The harness counts
start callbacks and reads both promise outcomes. It requires exactly one new
connection. Each trace starts with both callers waiting for that connection.

Run `pnpm run formal --trace`. The 12 schedules use `K` for an agent stop,
`R` for readiness, `S` for starting, `E` for normal exit, `F` for a queued
cancellation and `D` for disconnect. For example, `KR` must complete the stopped
program before the worker is ready, send no program or kill and still complete
the other request. In `RKSE` the worker can already have started the dispatched
program and finish before it processes the stop.

[Recovery.tla](scripts/formal/cancel/Recovery.tla) permits each of these races.
[Safety.tla](scripts/formal/cancel/Safety.tla) computes the required traffic and
outcomes from the offered events, independently of observed sends or completions.
The [configuration](scripts/formal/cancel/Conformance.cfg) checks both directions
of trace conformance across 19 reachable states. To change the protocol, update
the event switch, schedules and observations together with the actions and
independent safety conditions. [checkCancellation](scripts/formal/check.ts)
must detect dispatch after a stop, a missing kill, a failed peer request and a
missing cancellation result.

**Assumptions and limits.** No new axioms, fairness or state constraints. Each
input is followed by a turn of the event loop. The worker immediately acknowledges
control requests on an open connection. The check covers one cooperative stop,
a single wake and ordered delivery. It does not prove process scheduling,
wall-clock deadlines, executor interruption or filesystem effects.
[Real realm tests](packages/hosts/host-node/test/realm-kill.test.ts) exercise both
stop modes and check for writes. [Socket tests](packages/hosts/host-node/test-node/sandbox-process.test.ts)
cover another member with the same execution ID and a shared queue.

### Publishing a shared import (30.1)

Start with an interrupted copy. The agent should be able to retry, edit a
file, restart and export against the last successful import. A peer can edit
at any time. If the peer gets there first the import must fail, even on a
different file. If the peer edits after publication, a lost reply must be
recoverable without undoing that edit or changing the comparison base.

[Recovery.tla](scripts/formal/imports/Recovery.tla) starts after the broker
has created a staging fork. The host can discard at any prefix and can
attempt publication after only one byte of the second file arrives. The model
distinguishes edits before and after the first finish, a competing fork at
depth two, and a duplicate finish. [Safety.tla](scripts/formal/imports/Safety.tla)
computes the expected decision from input history. The draft file count,
visible files, peer edit, receipt, retained fork and actual reply are separate
observations. The second finish must return the original result. There are
no axioms or fairness assumptions.

[observe.ts](scripts/formal/imports/observe.ts) kills a writer after each step
and immediately before a publication commit. Its parent follows the live
tree's ancestry in SQL to count visible files and reads the receipt and fork
independently. The harness supplies the completed inputs and captures the
return value before process death. [check.ts](scripts/formal/check.ts)
checks coverage in both directions and tests mutations including a lost
retry response, a missing staged file, a stale upload marker and publication
despite an unfinished file or a depth refusal. The 11 SQLite traces cover
27 reachable states. SQL observations check the second file's bytes and
chunk reference counts separately from the reply.

The fixture assumes atomic SQLite commits, one serialized writer, distinct
names without tombstones and a host that knows the planned files. It can
reject unfinished files that have started. Only the host knows if a file
was omitted entirely. It covers selected orderings of one edit or one
competing fork. The check concerns the workspace transaction. The
[two-session scenarios](packages/evals/evals/test/sandbox-shared.test.ts)
also exercise the agent, broker, file reader and restart after a lost reply.

### Streaming an import

Use `project.importFiles(importSource(scan))` with a successful
[Node scan](packages/hosts/host-node/src/project/scan.ts). A programmatic
`ImportSource.read` may resolve to a byte array or a synchronous or
asynchronous iterable of byte arrays. Use an iterator for large files.
[Project](packages/agent/runtime/src/project/project.ts) verifies the
manifest before moving the workspace and exhausts each iterator, including
its final file checks. Small byte arrays retain the single-write path.

`ImportPiece` carries a private draft key, file path, offset, total size,
executable status, raw SHA-256 and up to 256 KiB. The broker prefixes the
key with the member ID. [WorkspaceFs](packages/sandbox/workspace-host/src/fs/workspace-fs.ts)
checks the opening receipt and appends to the draft, recutting only the
last storage chunk. One file can be in progress per draft. The last piece
and deletion of its `import_piece:` marker commit together after hashing
the stored bytes in order. A crash before completion leaves the marker in
SQLite. A private rewind or a shared discard removes it with the draft.

Keep the range checks, hash interoperability tests and restart tests in
[checkout.test.ts](packages/evals/evals/test/checkout.test.ts) and
[node.test.ts](packages/sandbox/workspace-host/test/node.test.ts). TLC
checks publication and recovery. It assumes correct hash comparisons and
does not establish the behavior of a concurrently changing host filesystem.

### Lean and comparison bases (30.1)

For each member, find the last successful import after removing repeated
requests for the same key. [Contract.lean](scripts/formal/Contract.lean)
searches backwards, skipping requests with an earlier occurrence.
[Import.lean](scripts/formal/Import.lean) processes the history forwards with
a receipt list and one current base. `pinExact` proves agreement for every
member and finite history, even out of numerical order. Each pair identifies
one member and import. Only successful publication requests, including
replays, enter this projection. The proof does not establish whether a
publication should succeed, or prove SQLite cleanup or legacy migration.

`observePins` in [observe.ts](scripts/formal/imports/observe.ts) runs private
and shared histories. A separate SQL reader finds the parent of each
writable fork other than the live tree. It rejects extra forks and maps
each parent back to its input key without reading the retention index.
[Audit.lean](scripts/formal/Audit.lean) reads `I<member>,<owner>:<key>,...`
in dispatch order. [check-lean.ts](scripts/formal/check-lean.ts) compares
every prefix with Lean and checks the theorem's dependencies.

When changing imports, keep the input schedule and SQL observations in sync
with the implementation. Review the user-visible rules separately. Run
`pnpm run formal`, the two-session scenarios, the [checkout tests](packages/evals/evals/test/checkout.test.ts)
and the [workspace upgrade tests](packages/sandbox/workspace-host/test/node.test.ts).

### Retrying a checkout export

Run `pnpm run formal` after changing the [exporter](packages/hosts/host-node/src/project/export.ts).
[Contract.lean](scripts/formal/Contract.lean) describes a destination with one
row per planned file. A row holds the imported, observed and proposed version
IDs. Zero represents absence. Equal IDs must mean equal bytes and owner
execute status. The model assumes a complete plan and accurate observations.
It makes no assumption that a file is safe to replace.

[Export.lean](scripts/formal/Export.lean) proves by induction that the recursive
decision accepts exactly when every observed version equals the imported or
proposed version. The latter allows a retry after some renames succeeded.
[Audit.lean](scripts/formal/Audit.lean) checks the required type and the axiom
audit rejects any dependencies. Keep the per-file rule independent of the
implementation when modifying the decision.

[The fixture](scripts/formal/environment/exports.ts) imports two files, changes
their contents and flips their executable flags in opposite directions. It runs
the real exporter on all 36 pairs of six destination versions, then repeats
the matrix with one removal and one creation. The fixture reads the files
back to check both successful writes and unchanged refusals.
[The runner](scripts/formal/check-lean.ts) compares each decision with Lean.
Extend both the version table and the readback check when adding metadata.

For a patch, [publication.ts](packages/hosts/host-node/src/project/publication.ts)
checks two names just before rename. The output must match its initial version
and the temporary file must still be the one we wrote. `replacementExact`
specializes the same decision to two rows with identical first and last IDs
in each row. This removes the retry alternative. The theorem quantifies over
all four IDs without assuming either equality. Keep `requiredReplacement` in
the axiom audit when changing this rule.

The patch fixture pauses the actual export at the second `exportFiles` call.
It crosses two initial states with three destination actions and four staging
actions. It assigns version IDs from independently observed bytes, mode, device,
inode and link count, then reads both names after the operation. Extend this
matrix and the independent observations together. The 24 cases assume stable
filesystem observations between injections. The host also checks timestamps
and uses bounded reads and SHA-256 for content equality.

Lean proves the decision over IDs. The finite comparison cannot establish
correctness of every TypeScript path, filesystem identity or hash comparison.
It assumes a single writer during the last synchronous checks and rename,
and makes no guarantee of power-loss durability or multi-file atomicity.
The [checkout tests](packages/evals/evals/test/checkout.test.ts) separately
kill a writer during its second replacement and distinguish a genuine prefix
of the proposed file from an unrelated edit before retrying.

### Reading a consistent export

`DiffFiles` in [WorkspaceFs](packages/sandbox/workspace-host/src/fs/workspace-fs.ts)
captures the two sides of each changed file in one transaction. Keep its
[codec](packages/agent/codec/src/wire/domain.ts) and
[Project](packages/agent/runtime/src/project/project.ts) in sync. The
[export plan](packages/hosts/host-node/src/project/export-plan.ts) filters
protected paths before reading any contents. Each byte range must match
the path, version hash, size, mode and requested length. Check the original
list again after the last read to catch late changes and path additions.
This relies on the workspace supplying the bytes of the version it reports.
The check does not lock the workspace during host publication.

The copy-on-write version identifies a list of storage chunks. For comparison
with disk, use the SHA-256 of raw bytes from the verified import manifest or
compute it incrementally. Directory export writes an unlinked staging file
and verifies the staged bytes again during replacement. Git patch export uses a private sibling file.
[The patch writer](packages/hosts/host-node/src/project/stream-patch.ts)
hashes Git blobs in pieces and rereads the checked result under zlib
backpressure. Keep partial groups between compressor chunks so only the
last Git base85 line can contain fewer than 52 input bytes. Keep the range and drift tests in
[checkout.test.ts](packages/evals/evals/test/checkout.test.ts) separate from
the Lean destination check. They inject short reads, simultaneous edits,
mode changes and a new path after the last read.

### Reviewing workspace changes

`Project.review` uses the same version checks as export. Against an empty
base it gets metadata with one recursive `List`. For a new consumer,
implement `DiffReview.select` to skip a path with `undefined`, request counts
with `0` or limit patch text in UTF-16 code units. Buffer `accept` results
until the final version check succeeds. The tool asks for one extra unit
and checks UTF-8 bytes before including a whole patch. The API asks for one
extra unit to distinguish an exact fit from a truncated answer.

[Review](packages/agent/runtime/src/project/review.ts) assumes ordered
metadata and stable chunk hashes for a given version. It reads at most
256 KiB per request. Use `Slice` for an internal byte transfer. It touches
only the covering storage chunks and marks partial coverage as `PartialBytes`.
Keep `Bytes` for reads that need the total line count. The agent tool codec
does not accept `Slice`. Upgrade the broker and workers together for sandbox
protocol 11.

[Large edits](packages/agent/runtime/src/project/window.ts) validate UTF-8
and count lines in a forward scan. A reverse pass matches the common suffix
without crossing the last complete line of the common prefix. This trades
extra reads for less memory. Every pass checks the planned version. A
single-line replacement, insertion or deletion needs only the requested
prefix of each part of the hunk. For distant edits, [LinePages](packages/agent/runtime/src/project/line-pages.ts)
records one cumulative newline count per 256 KiB and caches three pages per
version. Cached pages include a 32-bit offset for each newline. On a miss
the checked reader reloads the planned version. The index and cache are
local to a single file comparison.

The [Myers search](packages/agent/core/src/project/patch.ts) asks for exact
matching runs. Its two drivers compare decoded lines in memory or validated
UTF-8 bytes from pages. A final unterminated line only matches at both
ends of file. Keep the ordering of insertions and deletions stable. Above
1,000 edits, replace the changed span as before. The renderer requests
only the runs it will display, with up to three lines of context. Its
output budget uses UTF-16 code units. For unlimited CLI and Git output, `hunkParts` yields the same
layout. `LinePages.visit` feeds bytes directly to the staging writer.
Carry the start-of-line flag across page boundaries. A split UTF-8
character must reach the output byte for byte. `publishDiff` waits for the
final metadata check before sending the unlinked session file to stdout,
then waits for each write before reusing its buffer. Use `stageDiff` only
with a sink that can discard everything on failure. Callers explicitly
requesting a complete string or file pair still pay for that allocation. The [paging test](packages/agent/runtime/test/line-pages.test.ts)
generates a million-line gap on demand and fails any whole-span read.

The final check catches a changed comparison, including changes to
filtered paths. It does not lock out later edits. The
[checkout tests](packages/evals/evals/test/checkout.test.ts) compare full
and limited results and inject an edit between passes. The
[storage test](packages/sandbox/workspace-host/test/node.test.ts) checks
the number of chunk lookups for a one-byte read across two snapshots.
The [core tests](packages/agent/core/test/checkout.test.ts) compare streamed
prefixes with the full renderer and check small edit scripts against an
independent longest-common-subsequence oracle. These tests are outside
the scope of the export and recovery proofs.

### Saving native shell changes

Run `pnpm run test:docker` with `alpine:latest` installed locally or set
`FWA_TEST_IMAGE` to a compatible local Linux image. CI reuses the worker
image in `scripts/test-sandbox-image.sh` with a scripted provider. No model
key is needed. When changing the container protocol, update `bridge` in
[the launcher](packages/hosts/host-node/src/sandbox/environment/docker.ts),
[the decoder](packages/hosts/host-node/src/sandbox/environment/tree.ts) and
the malformed response tests in `test-node/environment.test.ts` together.
The same [authenticated program test](packages/evals/evals/test/program-egress.ts)
drives the Wasm and Docker routes. The scripted HTTPS service reflects both
raw and encoded test credentials. Check what it received separately from the
program response, model inputs and event log. The Docker suite also reopens
one conversation under both executors and restores the original image by ID.

The large-file Docker test writes 18 MiB plus a short suffix in a container
limited to 16 MiB. It compares binary checksums across two containers,
instruments range reads and uploads, and checks that an unchanged file
adds no bytes to the second publication. Both directions use 256 KiB
workspace requests. The Node diagnostics channel `fwa.docker.transfer`
reports `responseBytes` for the result stream after its header, `reusedBytes`
for whole-file and block references and `cachedBytes` for input reads avoided by
reusing a warm volume. It carries no paths, contents or digests.

For large inputs, [the loader](packages/hosts/host-node/src/sandbox/environment/checkout-cache.ts)
and the launcher share [container settings and the bounded reader](packages/hosts/host-node/src/sandbox/environment/docker-process.ts).
The loader writes numeric slots. Records `C` and `Y` select a slot for a
regular or executable file. Verify the copied size, raw digest and path-bound digest
before `PREPARED`. The host persists the execution marker before sending
`RUN`. Keep fallback to ordinary streaming strictly before that boundary.
The Docker test injects an absent volume source and a wrong digest, checks
the streamed result and retries the same execution ID to verify refusal.
It also places an unexpected dotfile in a test volume and requires the
bridge to reject that mount before the program runs.

**Updating cached slots.** The loader accepts one request at a time.
[The slot planner](packages/hosts/host-node/src/sandbox/environment/cache-plan.ts)
assigns exact path and version matches first, then matches remaining
readable versions by workspace hash and size. Process old slots in order.
`DROP` removes unmatched files and `MOVE` compacts to the left or rebinds
a path in place. Check the raw digest before accepting a new path-bound
digest. `COPY` writes an independent file for another matching path so a
later `PATCH` cannot affect its sibling. `LOAD` receives missing versions
from checked workspace reads. Recheck the whole manifest after any plan.
A failed launch retires the base because the old command
might still see the mount. Keep writes serialized with container lifetimes.

Call `refresh` only after a successful `Patched` reply. For a partial write,
match the old workspace hash with `Modified.before`. Send `PATCH` with the
slot number, new size, encoded path prefix and old path-bound digest.
The loader checks the old file, verifies each changed block before writing
it and reports the final digest. Match that with the command's independently
computed digest before recording `Modified.after`. The command's digest
alone cannot authorize reuse. Only replace the host manifest after all
acknowledgments. On failure discard the entire volume and preserve the
committed result. The Docker suite corrupts the second block sent to
the loader and checks a fresh checkout, replay refusal and Wasm readback.

**Whole-volume access.** An agent can read every mounted slot, even one
the bridge never copies. [The contract](scripts/formal/Contract.lean)
requires consecutive slot numbers starting at zero and a readable version
equal to the stored version at every slot's assigned path in the final manifest. `slotAt` looks
up the row by list position independently of its declared number. [Cache.lean](scripts/formal/Cache.lean) proves both directions
of the recursive decision for lists of any length with no premises or
axioms. [The fixture](scripts/formal/environment/cache.ts) assigns version
numbers independently of the TypeScript `compatible` guard. It runs that
guard on all 81 pairs of unchanged, mode-only, hidden, moved, directory,
resized, replaced, aliased and out-of-range entries. [The audit](scripts/formal/check-lean.ts)
compares each decision with Lean and checks the four permitted pairs.

When adding a version field, update the contract, the fixture's independent
version mapping and the guard together. The abstraction assumes complete
slot enumeration, accurate policy filtering, normalized paths and faithful
version IDs for size and content hash. Missing or unreadable files have no
version. Mode travels separately. The proof covers compatibility of the final manifest only. Slot planning and physical moves are tested separately.
It does not prove hash properties, Docker isolation, expiration, the
dispatch protocol or equivalence of the full TypeScript implementation.

When changing the return format, keep the launcher and decoder in sync.
For each file at least 256 KiB, checkout records SHA-256 over the UTF-8
relative path, a NUL and the bytes. A matching `R` record can retain only
that visible file. The decoder charges its full size against the tree limit.
The executable bit travels separately. The workspace transaction checks
the original tree, write guard and policy before updating any mode.
Keep tests for same-size edits, missing or duplicate references and a
concurrent edit between the command and publication.

**Copies and renames.** The `L` record carries the result kind, relative
destination, decimal length and SHA-256 of the bytes. The host resolves
the digest against the current checkout's visible cached files only. Charge
the logical size for every destination. A path or digest supplied by a
program must never select a file from the unfiltered workspace listing.
Send `ApplyEnvironmentCopies` with the host-selected source path and
workspace hash, plus any block edits. Reserve the upload batch even if
there are no payload bytes. After comparing the original tree, retain all
source chunk references in scratch before applying the first edit. This
ordering handles swaps and deletion of a source. The SQLite restart test
in `workspace-host/test/node.test.ts` checks rollback and reference counts.

**Partial native writes.** Keep `ENVIRONMENT_BLOCK_BYTES` in
[the realm protocol](packages/agent/ports/src/realm/realm-protocol.ts)
in sync with both sides of the bridge. The host hashes each input block
while loading the base volume and supplies one 64-digit SHA-256 plus a
newline per block. The bridge consults this list only after the whole-file
check fails. A `P` record names a regular or executable file and its final
size and carries a whole-file checksum for cache refresh. In order,
each block supplies either `R` plus its digest or `B` plus
its digest and raw bytes. Only the final block can be short. Check every
reference against the host's own manifest at the same path, offset and
length. Treat the container's copy of that manifest as untrusted.

Stage changed bytes contiguously, using an empty completed file for pure
truncation. `ApplyEnvironmentRanges` carries final sizes and destination
offsets. Its distinct tag prevents a worker that understands only full
writes from silently replacing a file with just its changed blocks.
[Range validation](packages/sandbox/workspace-host/src/fs/environment-ranges.ts)
checks alignment, order, exact byte counts and coverage of any growth.
[WorkspaceFs](packages/sandbox/workspace-host/src/fs/workspace-fs.ts)
copies inherited chunk references into the writable layer and overlays
the staged bytes as it recomputes content-defined chunks. Keep validation,
the guarded write, mode changes and staging cleanup in the same transaction.
Test a block boundary that falls inside a storage chunk, a short tail,
a failed later edit and a restart with the sealed version still readable.

[Workspace tests](packages/sandbox/workspace-host/test/node.test.ts)
check deduplication across a sealed snapshot, cache high water, incomplete
uploads, interrupted cleanup and superseded batch IDs. The restart test opens
the store while a separate writer still holds an exclusive lock. On normal
exit the realm closes the store before releasing ownership. After a kill
[SQLite WAL cleanup](https://sqlite.org/wal.html#sometimes_queries_return_sqlite_busy_in_wal_mode)
can overlap startup. The Node and Deno store installs a two-second
[busy timeout](https://sqlite.org/c3ref/busy_timeout.html) before its first
journal query. No transaction or command is replayed by this wait. The worker tests
exercise [replication](packages/hosts/host-node/src/sandbox/fleet/worker.ts)
with a disk backup and also close the link during transfer.

`pnpm run formal` checks [the publication model](scripts/formal/environment/Recovery.tla)
against [SQLite observations](scripts/formal/environment/observe.ts). Start
with one writable layer and a three-block file. The fixture replaces
the middle block, creates two files and saves the original under a
new name in one transaction. An optional
peer can insert a file. One variant requires the second new file to exist.
Other variants try a duplicate offset, an unfinished upload and a stale copy hash. Further
schedules kill the writer during staging, before the durable
commit or after the reply. A separate process opens the database and discards
unpublished chunks before a new upload. The fixture repeats a filesystem
operation. It never automatically replays the native command.

The parent reads visible entries, execute bits and staging rows separately.
It walks the committed chunk rows in order and checks every byte in each
block of the original and the copy. `FileContents` derives the expected values from the requested edit
and peer action independently of the success flag.
Positive layer keys identify workspace files. Key zero belongs to mount
staging and minus one to native uploads. Check chunk reference counts after
cleanup. [Safety.tla](scripts/formal/environment/Safety.tla) derives visibility
from the requested operations independently of the reply. The harness requires
complete transition coverage and rejects partial publication, overwriting
a peer, retaining staging on restart, dropping executable status, ignoring
the second failure, changing a neighboring block, accepting invalid ranges,
copying the new bytes, ignoring a stale source and lying about success. Update the schedules and mutations
in `scripts/formal/check.ts` together with changes to the protocol.

This bounded model assumes SQLite transactions and a single native upload
with one optional peer edit. It checks visibility, fixed block contents
and cleanup over eleven states and eight SQLite traces. The implementation
tests separately exercise competing uploads, varied offsets and memory bounds.
The model does not establish daemon isolation, arbitrary crash timing or
durability under hardware failure. No new Lean assumptions are needed.

### Verifying copy-on-write permission changes

[The reuse model](scripts/formal/reuse/Recovery.tla) starts with one sealed
file and a writable child. The file fits in one chunk. A peer can replace
it after checkout. A permission change may be denied by policy or followed
by a failing removal in the same transaction. After a successful change,
clear the executable bit or replace the live bytes. Neither operation
should change the sealed file.

[The observations](scripts/formal/reuse/observe.ts) drive `applyEnvironment`
and inspect bytes, mode and reference counts through a second SQLite
connection. [Safety.tla](scripts/formal/reuse/Safety.tla) derives the
expected values from the requested actions and peer schedule independently
of the returned status. Update the schedules and mutations in
[scripts/formal/check.ts](scripts/formal/check.ts) when adding transitions.
Run `pnpm run formal` to check every model transition against the traces.

This model assumes atomic SQLite transactions, a two-layer tree and distinct
fixture contents. It does not assume correct reference counts or successful
publication. The Docker and decoder tests cover how a file is selected for
reuse. The model starts at the workspace operation and makes no claim about
digest collisions or unbounded schedules.

### Recovering shared rewinds (28.7)

[Recovery.tla](scripts/formal/rewind/Recovery.tla) separates recording a key,
committing a workspace change, publishing notices and acknowledging them.
[Safety.tla](scripts/formal/rewind/Safety.tla) requires every changed workspace
to retain a journal entry. Publication requires a committed change. Each
member must have one notice pending or acknowledged after publication.
`Protection` compares the peer write requested by the harness with the
peer file still present in SQLite. It also checks that a session lost before
commit cannot initiate a new rewind on recovery. These properties are checked
independently of the transition definitions. No axiom or fairness assumption
supplies a successful recovery.

[observe.ts](scripts/formal/rewind/observe.ts) kills a child with `SIGKILL`
after **each** operation. The next step opens both stores anew. The parent
reads the changed file, rewind record, publication marker, pending rows and
SQLite notice sequence independently. The harness counts requested
acknowledgements. Replaying a published key and failing the second notice
insert must leave the observed state unchanged. The traces exercise recovery
before dispatch and after commit, with both acknowledgement orders.

For turn rewinds, [Project](packages/agent/runtime/src/project/project.ts)
uses `RewindShared`. The [broker](packages/hosts/host-node/src/sandbox/sandbox-process.ts)
scopes the key to the member. [WorkspaceFs](packages/sandbox/workspace-host/src/fs/workspace-fs.ts)
looks for the saved reply before testing the live tree. Only `Apply` may
change the tree, and only while the snapshot is still its immediate parent
and no paths have been written over it. In the schedules, `I` records the
key, `P` writes a peer file, `H` marks the loss of the live session before
commit, `W` attempts a guarded rewind, and `D` requests the saved result.
`L` creates an older committed receipt to check upgrades. The harness tracks
`P` and `H` independently of the observed file and commit marker. The eight
traces cover all transitions among 13 reachable states. Mutations in
[check.ts](scripts/formal/check.ts) must expose a dropped intent, a false
publication, a missing recipient, excess issuance, a lost acknowledgement,
an ignored peer write and a destructive retry after interruption.

The model assumes atomic SQLite transactions, surviving files, a single writer
per store, stable membership and unique operation keys. It bounds the scenario
to one rewind, one peer creation after the pre-rewind snapshot and two
members below the retention limit. File presence suffices for this creation
case. The [shared scenario](packages/evals/evals/src/drivers/sandbox-driver.ts)
also checks actual contents, an intervening snapshot, history, restarts on
both sides of commit and the notice count through the real broker. The model
does not prove eventual delivery. [Socket tests](packages/hosts/host-node/test-node/sandbox-process.test.ts)
exercise the broker and realm together, including refusal of a sealed tree,
first-join rollback, reconnection, a late member and an interrupted batch.
When changing the journal, update the SQL observations, schedules, model,
independent invariants and mutations together. Run `pnpm run formal` and
`node scripts/with-temp.ts node --test packages/hosts/host-node/test-node/sandbox-process.test.ts`.

### Adding a restartable component

Follow the [crash-only architecture](docs/ARCHITECTURE.md#recovery-from-a-crash).
Name the durable store, its writer, the supervisor and what is lost if the
component disappears. Put the commit before the acknowledgement. Mark the old
instance unavailable before closing it. Make repeated starts safe and bound
restart attempts. Describe what happens when the store is absent or unreadable.
Only retry operations whose replay is safe, with their original identities.

Exercise a real crash before and after the commit and inside the delivery
callback. Restart from the same store and check durable contents independently
of what the component reported. Include a second crash during recovery, a late
reply and a concurrent caller. Verify the failure case without running any
shutdown hooks. For a workspace change run `pnpm run formal` plus the runner,
workspace and fleet tests below.

```sh
node scripts/with-temp.ts node --test --test-concurrency=1 \
  packages/hosts/host-node/test/runner.test.ts \
  packages/sandbox/workspace-host/test/node.test.ts \
  packages/hosts/host-node/test-node/fleet-recovery.test.ts
```

### Changing a contract or investigating a failure

1. Write down the concrete loss or duplication that must be impossible, a valid example
   and a failing example. Name the production functions and exactly what is observed.
   List each premise, axiom, bound, ignored field, failure mode and trusted component here
   and beside the model. Explain why the implementation satisfies each premise or add a test.
2. For a new checkpoint rule, change the event interpretation, prove the accumulator step
   and run `pnpm run formal`. Update the independent replacement checks and add a
   log that distinguishes the new rule. For a new crash boundary, add a `scenario` in
   `observe.ts` and capture it through the real runner. For example, a new durable queue
   needs a field in `snapshot` and `Initial`, a step describing its transaction, and a term
   in the conservation equation. For a new protocol, follow `scripts/formal/halt/`. Provide
   `Recovery.tla` with `Initial`, `Steps`, `Done`, `Init` and `Next`, a separate `Safety.tla`,
   a `Conformance.cfg` and observed traces. Register the model and negative controls in
   `check.ts`. For a Lean result add its independent specification to `Contract.lean`, its
   required type and axiom query to `Audit.lean`, and the proof module, expected report
   and implementation comparison to `check-lean.ts`.
3. Run `pnpm run formal`. Add `--trace` to print the case names, read windows and state
   tables. For a Lean mismatch compare the last checkpoint position with the row count.
   For a TLC failure compare adjacent snapshots with `Steps`. A `Covered` failure needs
   a concrete witness or a correction to the model. A `Conforms` failure needs an explanation
   of the observed behavior. Keep the smallest reproducer as a regression test. Change the expected state count or configuration
   guard only after accounting for the difference and rerunning the negative controls.
4. Review the property separately from the proof, especially for AI-generated changes.
   Reject a new premise that states the goal, an impossible precondition, a guard that
   filters out the failure, or a test that takes its expectations from the code under test.
   Require a reachable witness and a deliberate defect that breaks the property. The source
   checks catch common mistakes and cannot decide whether a specification is meaningful.
   The contracts and driver are under the existing protected `scripts/**` rule.

### Research behind these checks

- [Lean's proof validation guide](https://lean-lang.org/doc/reference/latest/ValidatingProofs/)
  distinguishes checking a term from checking what the statement means. The arXiv audit
  [Faults in Our Formal Benchmarking](https://arxiv.org/abs/2606.29493) found vacuous
  theorems and unsound assumptions in Lean benchmarks. This motivates reviewing the type,
  auditing transitive dependencies and exercising concrete examples independently.
- [SysMoBench](https://arxiv.org/abs/2509.23130) and the authors' [ACM SIGOPS account](https://www.sigops.org/2026/can-llms-model-real-world-systems-in-tla/)
  describe how plausible generated TLA+ can miss behaviors and invariants.
  [Validating Traces of Distributed Programs Against TLA+ Specifications](https://arxiv.org/abs/2404.16075)
  relates recorded executions to specifications. Here the observation is small enough to
  check adjacent states directly and to require coverage in the other direction.
- The Hacker News discussions on [Lean's trust boundary](https://news.ycombinator.com/item?id=47759709)
  and [LLM-generated TLA+](https://news.ycombinator.com/item?id=48065254) raise practical
  review questions about omitted properties and readable models. Treat these as practitioner
  perspectives. The evidence for this repository comes from the checks above.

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
