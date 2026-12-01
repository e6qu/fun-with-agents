# Security review (M7)

Reviewed on 2026-12-01, on the branch that starts from `d3b74c0` ("Merge decision
models"). The reviewer read the code, not `STATUS.md`'s account of what holds, and
tried each claim with real components: the realm process under its permission
model, the real egress proxy and relay handler, real sessions with the scripted
model (`packages/evals/src/scripted/scripted.ts`) and real configurations.

## The threat

A model that has read hostile text (a fetched page, a file, a tool result, an MCP
server's answer, a decision service's answer) and does whatever that text says,
through every tool it has: code mode, the shell, Python, WASI tools, git, and
spawning subagents. Where a finding needs more than that (a holder of the relay's
token, an operator's configuration, a person who merges), the finding says so.

## What was reviewed

| Area | Design | Code read |
|---|---|---|
| Containment of the realm | 11, 7.3, D10, D15 | `host-node/src/hosts`, `host-node/src/realm`, `runtime/src/realm`, `workspace-host/src/realm`, `python/src/runtime/interpreter.ts`, `codemode` |
| Egress proxy and relay | 24, E1 to E11 | all of `egress/src`, `host-node/src/cli/cli-relay.ts`, `evals/protected/harness/live.ts` |
| Policy and sandbox parameters | O1, 25, L1 to L6 | `core/src/control/policy.ts`, `core/src/domain/params.ts` (`childParameters`), `core/src/agent/agent.ts` (spawn checks, host calls), `runtime/src/config` |
| Hooks and decision models | 26.3, H1 to H7, 27, DM1 to DM9 | `core/src/control/hooks.ts`, `core/src/control/decisions.ts`, `ext/src/hooks/hooks.ts`, `runtime/src/config/decisions-config.ts` |
| Self-improvement and protected paths | 18, X7 to X12 | `self/src/protected-paths`, `self/src/proposal/repository-rules.ts`, `runtime/src/improve/service.ts`, `scripts/check-protected-paths.ts`, the three workflows |
| Browser host | 7.3, 11, 24.4 | `host-browser/src` (page, frame, realm Worker, secrets, dev server policies) |
| Client protocol and server | 21.4, A2 to A4 | `runtime/src/client/client-http.ts`, `host-node/src/server`, `host-node/src/cli/cli-serve.ts`, `ui-web` (for HTML sinks) |

## Findings

Severity is for the threat above. "Fixed" means a regression test that failed
before the change and passes after it; each commit message names the attack.

### H1. A program that leaves Pyodide speaks for every later program in the realm (high, open)

**The attack.** Python in the Node realm reaches JavaScript through the constructor
of any JavaScript object: `from pyodide.ffi import to_js; run =
to_js({}).constructor.constructor` gives `Function`, and `run("...")()` runs in the
realm process with its globals (`process.getBuiltinModule`, `process.stdin`,
`process.stdout`). `jsglobals: {}` only empties `import js`. That much is D10 and
expected. What follows is not stated anywhere: the realm process lives on across
programs and across agents that share the workspace, so code the program leaves
behind (a `process.stdin` listener) sees every later `Exec` request and can answer
for it. A probe in a real realm did this: a Python program planted a listener, and
the next program, a JavaScript `return 1` that calls nothing, was reported to the
agent as having called `web_fetch`. The planted code can also forge that program's
output and its file changes.

**What it gives.** Any agent in a workspace, a read-only child with no network
included, acts with the tool grants of whichever agent runs the next program there,
the lead among them. D15 says agents sharing a workspace share a trust domain "for
layers"; this extends it to policy grants, which section 11's "subagents can never
hold more policy grants than their parent" denies. After M1 below, only tools a
program's `tools` object offers can be called this way.

**What it would take.** A realm that is not reused after untrusted code had
JavaScript in it: a fresh realm process (or Worker) after every Python program, or
one realm per agent, or Python run in a process of its own per program. Each costs
start-up time on every Python run (loading the interpreter's assets), which is a
decision for the owner. Until then, D15 should say plainly that sharing a workspace
shares tool grants too. The browser realm is served without `'unsafe-eval'`, so the
`Function` route is closed there; whether Pyodide's foreign-function interface
offers another way to the Worker's globals was not tried.

### M1. A program could call tools its `tools` object does not offer (medium, fixed)

**The attack.** The tools a program must not call (git, `install`,
`plugin_call`, the self-improvement tools) were left out of the prelude only, and
the prelude runs in the untrusted realm. `authorize` refuses a call from code by
the kind of invocation, and these are `Opaque`, so it allowed them. A Python
program that left Pyodide wrote a `HostCall` for `git_fetch` on the realm's channel;
the agent ran it under the lead's grants, and the request reached the repository
host with its credential attached.

**Done.** The session holds the prelude's list (`callableFromCode`, from
`assemble-session.ts`) and turns a call for any other tool into an invalid call.
Test: `packages/evals/test/realm-escape.test.ts`. Commit `657c169`.

### M2. The Node realm could read the whole repository (medium, fixed)

**The attack.** The realm was started with `--allow-fs-read=<repository root>` so
that it could load its own modules. A program that leaves Pyodide reads what the
realm may: the probe listed the repository and read
`packages/evals/protected/graders/js-roman.json`. That breaks D19 ("the agent can
read the development tasks ... and nothing else"), exposes `.git` (where a
checkout with persisted credentials keeps a token), and exposes any session
directory kept inside the checkout, other sessions' logs included. The Deno realm
was already limited to its database directory and binaries.

**Done.** The Node realm reads the packages `@fwa/host-node` depends on (computed
from the `package.json` files), the installed modules, its binaries and its
database directory. Test: `packages/host-node/test-node/containment.test.ts`
(graders, held-out tasks, `README.md`, `docs`, `examples` and `.git` are denied;
its own code is read). Commit `b2832dd`.

### M3. A relay call could escape a path rule with the secret attached (medium, fixed)

**The attack.** A relay call states its URL as parts (`host`, `path`, `query`), and
the codec accepts any string for the path. A caller with the relay's token sent
`/repos/acme/app/../../other/private` under a rule for the prefix
`/repos/acme/app`: the rule matched, the binding attached the token, and the
transport resolved the dot segments and asked for `/other/private`. 24.4 says a
token holder is bounded by the rules; it was not. The model cannot form such a URL
(every URL it gives is parsed), so this needs the token: script on the app origin,
or a person it was handed to.

**Done.** The proxy's `decide` refuses, before any rule is matched, a URL that its
own parser would not produce from the URL's text (`isNormalHttpsUrl`). Every entry
to the proxy passes through it. Test: `packages/egress/test/relay.test.ts` (dot
segments, `%2e%2e`, empty segments, backslashes, a space, `?` in the path, `#` in
the query). Commit `0b74947`.

### M4. The repository's credential or the decision service's key could be bound a second time (medium, fixed)

**The attack.** X7 and DM3 hold a secret to one role at one host, and the
configuration checks enforced that only among bindings for that host. The same
secret bound again to another host (the git host `github.com`, say) for the lead
passed; the proxy would then attach the repository's credential to the lead's
`git_push`, which updates any branch that is where it was fetched, the default
branch included. The same held for the decision service's key. This needs an
operator's mistake, which the checks exist to catch.

**Done.** Both checks refuse a binding of the protected secret to any other host.
Tests: `packages/self/test/rules.test.ts`, `packages/evals/test/decisions.test.ts`
(a refusal in the DM1, DM3 test). Commit `ea2e211`.

### M5. A child's egress was its catalogue role's, not narrowed to its parent's (medium, fixed)

**The attack.** `childParameters` narrows a child's tools and paths to its
parent's, but keeps the catalogue role's name, and egress rules and secret
bindings are chosen by role name. A lead allowed `web_fetch` to one host could
spawn a role that holds `web_fetch` and is allowed another host, or carries another
secret, and reach it through the child. L4 says spawning can only narrow.

**Done.** Configuration is refused when a role that holds `spawn` or
`spawn_workflow` can start another role with a tool and that role is allowed a
request, or bound a secret, that the spawning role is not. A role that would start
with no tool is exempt: it sends nothing but its model calls. The shipped examples
all pass. Test: `packages/evals/test/subagents.test.ts`. Commit `a0b6f76`.

### M6. The protected-path list misses code that applies the policy (medium, open: needs the owner)

**The attack.** A proposal may change any file under `packages/<package>/src`, and
the list protects `policy.ts` but not the code that calls it. A proposal that
changes `packages/core/src/agent/agent.ts` (where `authorize`, the hooks and the
bounds are applied to every call), `packages/tools/src/registry/definition.ts`
(which turns a call into what the policy judges), `packages/core/src/base/brand.ts`
(`WorkspacePath.within` and `HostName`, which the path and egress checks rest on),
`packages/runtime/src/session/session.ts` (which tools a program may call, which
role a request leaves as), `packages/host-node/src/session/assemble-session.ts`,
`packages/runtime/src/realm/realm-client.ts`, `packages/ext/**` (extension and MCP
admission) or `packages/host-node/src/cli/cli-relay.ts` is not labelled, the CI
check passes, and any person with merge rights can merge it. X8's control is that
such a change needs the owner.

**Not done, and why.** The owner approved the list as it stands, and
`packages/self/test/protected.test.ts` asserts that `agent.ts` is ordinary source.
Adding entries for existing code is the owner's decision. Proposed entries (all
`NeedsOwner`): `packages/core/src/agent/agent.ts`, `packages/core/src/control/**`,
`packages/core/src/base/brand.ts`, `packages/tools/src/registry/**`,
`packages/ext/**`, `packages/runtime/src/session/session.ts`,
`packages/host-node/src/session/assemble-session.ts`,
`packages/runtime/src/realm/**`, `packages/host-node/src/cli/cli-relay.ts`. A list of
paths cannot cover everything a protected file imports; the owner reading every
self-authored pull request remains the backstop.

### M7. Egress hooks see only `web_fetch` (medium, open)

**The attack.** H5 names hook points before and after an egress request. The core
adds `BeforeEgress` and `AfterEgress` hooks only to `Fetch` invocations. Requests
made by `git_fetch`, `git_push`, `install`, MCP tools, model calls and the decision
service never reach them. A deployer's egress hook ("no POST to this host") is
passed by using `git_push` or an MCP tool to the same host. The egress rules still
apply.

**What it would take.** Those tools make their requests inside one `RunTool`
effect, through the proxy's `fetch`; hooks are effects the core asks for. Either
the proxy's fetch for a tool runs the egress hooks per request (the hook runner is
on the agent side and is deterministic, so this can be journalled like the
request's record), or the design narrows H5 to `web_fetch` and says so.

### L1. `git_push` moves any branch that is where it was fetched (low, open)

The tool updates a branch that does not exist or is exactly at the fetched commit,
so fetching `main` and pushing to `main` is a fast-forward of the default branch,
in any repository the rules allow and the credential may write. Git's HTTP
protocol puts every ref update in one `POST .../git-receive-pack`, so the rules
cannot tell creating a branch from moving the default one. X7 holds for the agent's
own repository because that repository is reached through the REST checks of
18.3 (now also M4). For other repositories this is the operator's grant; a
narrower tool would refuse to move a branch it did not create.

### L2. The outbound secret scan matches three encodings (low, open)

E6 looks for a secret as it is, percent-encoded and inside base64. Hex, a value
split across two headers, or a compressed body pass. The scan only matters once a
caller knows a secret, and no path reviewed here gives the model, the log or the
realm one. Noted so that the scan is not read as a boundary.

### L3. A relay caller chooses the role and states its usage (low, by design)

A relay call names its role, so a token holder can send as any role, the
repository's and the decision service's included, with their secrets; and it states
its own usage, so the budgets do not bound it. 24.4 says this ("the token must be
kept as a credential for these rules with these keys"). Noted because M3 showed the
rules themselves were not as firm as that sentence assumes.

### L4. In `Act`, a decided "yes" passes a judged check on text a model wrote (low, by design)

DM7 lets the decision model settle an acceptance check. The answer it reads was
written by the agent's model, which may have read hostile text addressed to a
classifier. 27.1 and 27.5 already say to run in shadow mode until thresholds are
fitted; this is the reason to keep doing so.

## Claims tried and not broken

- **No secret in the realm's environment.** Node: the realm's environment is empty
  and the realm refuses to start otherwise; an escaped program sees `process.env`
  empty (the containment probe). Deno: the environment is denied.
- **No network, no processes from the realm on Node.** The permission model denies
  `fetch`, sockets, DNS, child processes, workers and writes outside the database
  directory (existing containment test, same flags as the realm).
- **The prelude cannot be bypassed from QuickJS.** It deletes the raw host-call
  globals and keeps the function in a closure; a QuickJS program has no other way
  to name a tool. Read, not attacked. (The gap was Python; M1.)
- **Hooks cannot be added, changed or reached by the agent.** They come from
  configuration; each runs in a fresh QuickJS instance with the host-call globals
  deleted, a constant clock and randomness; the event is embedded as JSON, which is
  a JavaScript expression and cannot break out. A point after an action cannot deny.
- **A decision can only deny or add context at a hook.** `decisionHookAnswer`
  allows on "no", undecided, unavailable and in shadow mode; configuration refuses
  any other pairing of point and effect.
- **The egress URL parser.** IP literals in every form, ports other than 443,
  userinfo, encoded slashes and backslashes, dot segments and empty segments are
  refused for every URL that arrives as text; redirects re-enter the rules and drop
  credentials across hosts. (The gap was URLs that arrive as parts; M3.)
- **The relay's caller checks.** Only the configured app origin, with the token
  compared by digest; a call with fields of its own is refused (existing tests, and
  read).
- **The client server.** Every request needs the bearer token, compared by digest;
  no cookies and no cross-origin headers; the page's policy allows scripts from the
  server and the import map's hash only; the web client writes no HTML from data
  (no `innerHTML` or similar in `ui-web` or `host-browser`).
- **The browser's two origins.** The sandbox origin's responses carry
  `connect-src 'none'`; the realm's script is served with `script-src
  'wasm-unsafe-eval'; worker-src 'none'`; the frame listens only to its parent on the
  app origin; the page accepts the frame's message only from the frame's window and
  origin; secrets are in the app origin's private files. Read, not attacked in a
  browser.
- **The protected-path matcher and the CI check.** Paths are normalised, a path
  that climbs out is protected, renames count both names, a short file list needs
  the owner, and the workflow runs the base branch's script. (The gap is the list's
  contents; M6.)
- **X7's REST rules.** Exact paths, no `PATCH` on references, no merge or review
  path, credential bound to the repository role (strengthened by M4).
- **The evaluation workflow.** The candidate runs as another user, without the
  protected checkout, with no network but the loopback relay, and the relay parses
  every target as text.

## Not tried

- The Cloudflare host and the wasmtime build, which were built elsewhere while this
  review ran (see the next section).
- Escaping Pyodide in the browser realm, where `'unsafe-eval'` is not granted.
- A hostile workspace or session database opened by the harness or by a later
  session; SQLite's handling of a crafted file.
- Hostile MCP servers beyond reading the admission code: schemas built to confuse
  the conversion, very large lists.
- Resource exhaustion and side channels between processes (out of scope in 11).
- Supply chain beyond the pinned hashes that are already checked.

## Areas changed elsewhere at the same time

Five other workers were changing parts of the tree while this review ran. Each should
be reviewed again once merged:

- **The web client and a WebSocket transport.** A WebSocket is not subject to CORS:
  the upgrade must check `Origin` and the bearer token itself, and a token in the
  URL ends up in logs.
- **Shared-library Python wheels.** Native code loaded into the realm: its hashes,
  where it is read from, and that nothing outside the lock can be loaded.
- **Conformance suites and budgets.** Whether any new suite or budget script runs
  code from a pull request with the labelling job's permission.
- **The wasmtime build.** A new host profile: its own containment check (S6),
  preopened directories, environment, network and process denials.
- **The evaluation port.** What the agent can learn from it (D19), and whether a
  candidate can influence a ticket or a result.

Once merged (2026-12-01), one of these was settled at the merge: the WebSocket
upgrade now refuses an `Origin` other than the server's own with 403 before the
handshake, and the token is a first message, never in the URL
(`packages/evals/test/server-channel.test.ts`). The others, and the Cloudflare and
wasmtime hosts, have not yet been reviewed again.

## Checks run

On this branch, with the machine shared with five other workers (load average
about 24 to 29 on four cores):

- `pnpm -s typecheck`: clean. `node scripts/check-core.ts`: 107 files, no violations.
- `pnpm run test`: 910 tests. The first run found one real failure, an MCP test
  whose configuration the L4 check (M5) now refuses; the test's lead no longer holds
  the spawn tools. The second run had 907 of 910: three timing failures in
  `host-node/test/realm.test.ts` (a realm killed under load) and
  `evals/test-node/server.test.ts` (a connection reset). Re-run alone, the realm
  file passed and the server file passed 5 of 5.
- `pnpm run test:deno`: 277 passed, 0 failed.
- `pnpm run test:browser`: 26 of 27; the failure was the kill test in `m1.test.ts`
  (the program after the kill found the realm still ending), and the file passed 6
  of 6 when run again.
- The scripted evaluation: 19 of 19 solved.
- `pnpm run budgets`: the first run exceeded the recovery budget under load; the
  second was within every limit (recovery 699 ms of 1000).
