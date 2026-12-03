# Security review (M7)

Reviewed on 2026-12-01, on the branch that starts from `d3b74c0` ("Merge decision
models"). The reviewer read the code, not `STATUS.md`'s account of what holds, and
tried each claim with real components: the realm process under its permission
model, the real egress proxy and relay handler, real sessions with the scripted
model (`packages/evals/evals/src/scripted/scripted.ts`) and real configurations.

## Findings at a glance

Three passes: the first (H, M, L), the second after the merge (W) and the third
(C1). Each status is as its pass recorded it; the sections below give the detail.

| Id | Finding | Severity and status |
|---|---|---|
| [H1](#h1-a-program-that-leaves-pyodide-speaks-for-every-later-program-in-the-realm-high-closed-in-part-the-rest-accepted-by-the-owner) | A program that leaves Pyodide speaks for every later program in the realm | high; closed in part, the rest accepted by the owner |
| [M1](#m1-a-program-could-call-tools-its-tools-object-does-not-offer-medium-fixed) | A program could call tools its `tools` object does not offer | medium, fixed |
| [M2](#m2-the-node-realm-could-read-the-whole-repository-medium-fixed) | The Node realm could read the whole repository | medium, fixed |
| [M3](#m3-a-relay-call-could-escape-a-path-rule-with-the-secret-attached-medium-fixed) | A relay call could escape a path rule with the secret attached | medium, fixed |
| [M4](#m4-the-repositorys-credential-or-the-decision-services-key-could-be-bound-a-second-time-medium-fixed) | The repository's credential or the decision service's key could be bound a second time | medium, fixed |
| [M5](#m5-a-childs-egress-was-its-catalogue-roles-not-narrowed-to-its-parents-medium-fixed) | A child's egress was its catalogue role's, not narrowed to its parent's | medium, fixed |
| [M6](#m6-the-protected-path-list-misses-code-that-applies-the-policy-medium-fixed-by-the-owners-decision) | The protected-path list misses code that applies the policy | medium, fixed by the owner's decision |
| [M7](#m7-egress-hooks-see-only-web_fetch-medium-fixed) | Egress hooks see only `web_fetch` | medium, fixed |
| [L1](#l1-git_push-moves-any-branch-that-is-where-it-was-fetched-low-fixed) | `git_push` moves any branch that is where it was fetched | low, fixed |
| [L2](#l2-the-outbound-secret-scan-matches-three-encodings-low-open) | The outbound secret scan matches three encodings | low, open |
| [L3](#l3-a-relay-caller-chooses-the-role-and-states-its-usage-low-by-design) | A relay caller chooses the role and states its usage | low, by design |
| [L4](#l4-in-act-a-decided-yes-passes-a-judged-check-on-text-a-model-wrote-low-by-design) | In `Act`, a decided "yes" passes a judged check on text a model wrote | low, by design |
| [W1](#w1-one-unauthenticated-websocket-could-stall-the-server-or-fill-its-memory-medium-fixed) | One unauthenticated WebSocket could stall the server or fill its memory | medium, fixed |
| [W2](#w2-a-program-could-leave-code-in-site-packages-that-every-later-python-program-ran-low-fixed) | A program could leave code in `site-packages` that every later Python program ran | low, fixed |
| [W3](#w3-a-candidate-can-send-held-out-prompts-back-to-the-agent-through-its-own-metrics-medium-fixed-files-the-agents-user-leaves-outside-the-harnesss-directories-are-the-owners) | A candidate can send held-out prompts back to the agent through its own metrics | medium, fixed; files the agent's user leaves outside the harness's directories are the owner's |
| [W4](#w4-a-proposals-candidate-ran-with-the-sessions-secrets-in-a-local-evaluation-medium-fixed-in-part) | A proposal's candidate ran with the session's secrets in a Local evaluation | medium, fixed in part |
| [W5](#w5-the-zip-reader-inflated-an-entry-past-the-size-it-states-before-refusing-it-low-fixed) | The zip reader inflated an entry past the size it states before refusing it | low, fixed |
| [W6](#w6-the-evaluation-workflow-installed-the-candidate-before-closing-the-protected-checkout-to-it-low-fixed) | The evaluation workflow installed the candidate before closing the protected checkout to it | low, fixed |
| [W7](#w7-a-branchs-own-workflow-can-post-a-passing-check-under-the-protected-path-jobs-name-low-open-needs-the-owner) | A branch's own workflow can post a passing check under the protected-path job's name | low, open: needs the owner |
| [W8](#w8-the-cloudflare-host-served-every-client-with-no-token-high-on-a-deployment-fixed) | The Cloudflare host served every client with no token | high on a deployment, fixed |
| [W9](#w9-a-wasmtime-component-could-attach-any-sqlite-file-by-its-path-low-fixed) | A wasmtime component could attach any SQLite file by its path | low, fixed |
| [W10](#w10-a-ci-verdict-is-matched-to-the-evaluation-by-its-two-commits-only-low-open) | A CI verdict is matched to the evaluation by its two commits only | low, open |
| [C1.1](#c11-a-named-sandboxs-directory-was-not-checked-to-be-its-users-medium-fixed) | A named sandbox's directory was not checked to be its user's | medium, fixed |
| [C1.2](#c12-the-calls-sent-before-the-token-were-limited-only-in-number-low-fixed) | The calls sent before the token were limited only in number | low, fixed |
| [C1.3](#c13-the-vendors-sdks-read-variables-of-their-own-low-open) | The vendors' SDKs read variables of their own | low, open |
| [C1.4](#c14-the-sandboxs-socket-buffers-a-line-without-limit-low-open) | The sandbox's socket buffers a line without limit | low, open |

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

### H1. A program that leaves Pyodide speaks for every later program in the realm (high; closed in part, the rest accepted by the owner)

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

**What was done (2026-12-01).** The Node realm now starts with
`--disallow-code-generation-from-strings`, as the browser realm's policy already
does, so the `Function` route makes nothing and a program can no longer leave code
in the realm (`host-node/test/realm-python-escape.test.ts`, which fails without the
flag). Python, compiled libraries, JavaScript and TypeScript all still run. A second
probe showed what remains: a Python program can still write values onto the realm's
shared prototypes, and they persist into later programs (in the probe, breaking the
next Python program). The owner decided that this is by design: whether agents share
a sandbox is the user's choice, and agents that share one, subagents included, share
one trust domain, their tool grants included (D15, as now worded). A user who wants
agents kept apart from each other's code runs them in separate sessions, each with
its own sandbox.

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
Test: `packages/evals/evals/test/realm-escape.test.ts`. Commit `657c169`.

### M2. The Node realm could read the whole repository (medium, fixed)

**The attack.** The realm was started with `--allow-fs-read=<repository root>` so
that it could load its own modules. A program that leaves Pyodide reads what the
realm may: the probe listed the repository and read
`packages/evals/evals/protected/graders/js-roman.json`. That breaks D19 ("the agent can
read the development tasks ... and nothing else"), exposes `.git` (where a
checkout with persisted credentials keeps a token), and exposes any session
directory kept inside the checkout, other sessions' logs included. The Deno realm
was already limited to its database directory and binaries.

**Done.** The Node realm reads the packages `@fwa/host-node` depends on (computed
from the `package.json` files), the installed modules, its binaries and its
database directory. Test: `packages/hosts/host-node/test-node/containment.test.ts`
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
to the proxy passes through it. Test: `packages/egress/egress/test/relay.test.ts` (dot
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
Tests: `packages/agent/self/test/rules.test.ts`, `packages/evals/evals/test/decisions.test.ts`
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
all pass. Test: `packages/evals/evals/test/subagents.test.ts`. Commit `a0b6f76`.

### M6. The protected-path list misses code that applies the policy (medium, fixed by the owner's decision)

**The attack.** A proposal may change any file under `packages/<component>/<package>/src`, and
the list protects `policy.ts` but not the code that calls it. A proposal that
changes `packages/agent/core/src/agent/agent.ts` (where `authorize`, the hooks and the
bounds are applied to every call), `packages/agent/tools/src/registry/definition.ts`
(which turns a call into what the policy judges), `packages/agent/core/src/base/brand.ts`
(`WorkspacePath.within` and `HostName`, which the path and egress checks rest on),
`packages/agent/runtime/src/session/session.ts` (which tools a program may call, which
role a request leaves as), `packages/hosts/host-node/src/session/assemble-session.ts`,
`packages/agent/runtime/src/realm/realm-client.ts`, `packages/agent/ext/**` (extension and MCP
admission) or `packages/hosts/host-node/src/cli/cli-relay.ts` is not labelled, the CI
check passes, and any person with merge rights can merge it. X8's control is that
such a change needs the owner.

**Not done, and why.** The owner approved the list as it stands, and
`packages/agent/self/test/protected.test.ts` asserts that `agent.ts` is ordinary source.
Adding entries for existing code is the owner's decision. Proposed entries (all
`NeedsOwner`): `packages/agent/core/src/agent/agent.ts`, `packages/agent/core/src/control/**`,
`packages/agent/core/src/base/brand.ts`, `packages/agent/tools/src/registry/**`,
`packages/agent/ext/**`, `packages/agent/runtime/src/session/session.ts`,
`packages/hosts/host-node/src/session/assemble-session.ts`,
`packages/agent/runtime/src/realm/**`, `packages/hosts/host-node/src/cli/cli-relay.ts`. A list of
paths cannot cover everything a protected file imports; the owner reading every
self-authored pull request remains the backstop.

**What was done (2026-12-01).** The owner decided to protect these paths. Every
proposed entry above is now in the list, as `NeedsOwner` with the kind "policy
enforcement", and `packages/agent/self/test/protected.test.ts` asserts each one (the test
that called `agent.ts` ordinary source now names `render.ts` instead). The agent can
still propose a change to any of them; the pull request is labelled and needs the
owner. What the list cannot do is unchanged: it cannot follow imports.

### M7. Egress hooks see only `web_fetch` (medium, fixed)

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

**What was done (2026-12-01).** The first way, as the design now states in 26.3.
The session gives every tool call, model call and judge an egress of its own that
asks the deployment's `BeforeEgress` hooks about each request before the proxy sees
it, and tells the `AfterEgress` hooks its status (or 0 when the transport failed).
A refusal is an egress denial, `HookDenied`, naming the hook, recorded as a request
not sent; git and `install` report it as an error, an MCP tool as a denial, and a
refused model call fails its turn. Each verdict is an `egress_hook` event committed
through the agent's mailbox before the request is sent or its response handed on,
so a kill cannot leave a sent request without its decision; a model call asked
again after a restart takes the recorded verdict for the same request instead of
asking the hook again. MCP tools now reach the network only through the call's own
egress, not the session's. `web_fetch` and a program's `fetch` keep the core's gate,
unchanged. Exempt, by decision: requests made as the session's own roles, which no
agent runs as and whose destinations the configuration fixes (filing a record, the
repository role for proposals and their evaluation, the decision service, which
DM3 already confines to one request), and the MCP tool list fetched when the
session opens, before any agent exists. Redirects re-enter the rules and not the
hooks, as for `web_fetch`. Tests: `packages/evals/evals/test/egress-hooks.test.ts`
(`git_push`, an MCP call and a model call refused by a hook on the host, an
`install` download's status seen after, a broken after-hook stopping the agent, and
a kill at the verdict followed by recovery that does not ask the hook again),
`packages/egress/egress/test/gated.test.ts`, and two in `packages/agent/core/test/agent.test.ts`.

### L1. `git_push` moves any branch that is where it was fetched (low, fixed)

The tool updates a branch that does not exist or is exactly at the fetched commit,
so fetching `main` and pushing to `main` is a fast-forward of the default branch,
in any repository the rules allow and the credential may write. Git's HTTP
protocol puts every ref update in one `POST .../git-receive-pack`, so the rules
cannot tell creating a branch from moving the default one. X7 holds for the agent's
own repository because that repository is reached through the REST checks of
18.3 (now also M4). For other repositories this is the operator's grant; a
narrower tool would refuse to move a branch it did not create.

**Since fixed (2026-12-02).** The tool now refuses to move a branch it did not
create. A fetched directory's record lists the branches that pushes from it
created, and an existing branch is moved only when it is on that list; the branch
that was fetched, or any other someone else made, is refused with
`BranchNotCreatedHere`. A record written before the change has no list and is
refused as unreadable rather than read as empty. Tests: `git/test/git-pure.test.ts`,
`workspace-host/test/git.test.ts`, `evals/test/git.test.ts`. Commit `832acca`.

### L2. The outbound secret scan matches three encodings (low, open)

E6 looks for a secret as it is, percent-encoded and inside base64. Hex, a value
split across two headers, or a compressed body pass. The scan only matters once a
caller knows a secret, and no path reviewed here gives the model, the log or the
realm one. Noted so that the scan is not read as a boundary.

**Documented (2026-12-02).** It stays open as a finding and is now described as what
it is in `docs/CONTAINMENT.md` and in DESIGN section 11: a last check that catches a
mistake, such as a secret pasted into a prompt, and not a boundary. What keeps a
secret in is that no path gives one to the model, the log or the realm.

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
  (no `innerHTML` or similar in `ui-web` or `host-browser`). Not tried then, and found
  since (2026-12-01): a request target, `Host` or method that no URL or `Request` can be
  made of (`//[`, `a b`, `TRACE`) threw inside node:http's listener and ended the
  process, with no token; it is answered 400 now (`host-node/test/server-targets.test.ts`).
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
(`packages/evals/evals/test/server-channel.test.ts`). All of them, and the Cloudflare and
wasmtime hosts, were then reviewed again: see "Second pass (after the merge)" below.

## Checks run

On this branch, with the machine shared with five other workers (load average
about 24 to 29 on four cores):

- `pnpm -s typecheck`: clean. `node scripts/check-core.ts`: 107 files, no violations.
- `pnpm run test`: 910 tests. The first run found one real failure, an MCP test
  whose configuration the L4 check (M5) now refuses; the test's lead no longer holds
  the spawn tools. The second run had 907 of 910: three timing failures in
  `host-node/test/realm.test.ts` (a realm killed under load) and
  `evals/test-node/server.test.ts`, now `evals/test/server.test.ts` (a connection reset). Re-run alone, the realm
  file passed and the server file passed 5 of 5.
- `pnpm run test:deno`: 277 passed, 0 failed.
- `pnpm run test:browser`: 26 of 27; the failure was the kill test in `m1.test.ts`
  (the program after the kill found the realm still ending), and the file passed 6
  of 6 when run again.
- The scripted evaluation: 19 of 19 solved.
- `pnpm run budgets`: the first run exceeded the recovery budget under load; the
  second was within every limit (recovery 699 ms of 1000).

## Second pass (after the merge)

Reviewed on 2026-12-01, on `implement-design` at `dfc366e`, with the same threat and
the same method as the first pass: what was merged after it and could not be
reviewed then. The scope was the WebSocket transport, the shared-library Python
wheels, the evaluation port, `run_tests`, the CI workflows, the Cloudflare host and
the wasmtime host, and whether each new host restricts what its realm reads and
passes the L4 check. Two threats beyond the first pass's model are named where they
apply: anyone who can reach a server's port (W1, W8), and a candidate commit under
evaluation, whose code the agent wrote (W3, W4, W6).

### What was reviewed

| Area | Design | Code read |
|---|---|---|
| WebSocket transport | 21.4 | `host-node/src/websocket`, `host-node/src/server/server.ts`, `runtime/src/client/client-channel.ts`, `host-node/src/cli/cli-serve.ts`, `ui-web/src/dom/main.ts` |
| Shared-library wheels | 7.2, S10 | `python/src/runtime/libraries.ts`, `interpreter.ts`, `python/src/install/zip.ts`, `workspace-host/src/realm/wheels.ts`, `process-runner.ts` (the program view), `runtime/src/session/install.ts` |
| Evaluation port | 17.2, 17.3, 18.3, D19, X12 | `runtime/src/evaluation/github-actions.ts`, `host-node/src/evaluation`, `evals/protected/harness/proposal.ts`, `run.ts`, `evals/protected/pure/acceptance.ts`, `verdict.ts`, `self/src/proposal/repository-rules.ts`, `.github/workflows/evaluate.yml` |
| `run_tests` | 18.3 step 5 | `workspace-host/src/realm/test-runner.ts`, `process-runner.ts` (`runTests`) |
| CI | 18.4 | `.github/workflows/ci.yml`, `protected-paths.yml`, `evaluate.yml` |
| Cloudflare host | 7.3, 11, 24.4 | all of `host-cloudflare/src` |
| wasmtime host | 7.3, P5 | `host-wasmtime/host/host.py`, `wit/world.wit`, `src/guest` |

### Findings

#### W1. One unauthenticated WebSocket could stall the server or fill its memory (medium, fixed)

**The attack.** Three ways, each before `Hello`, so open to anyone who reaches the
port. (1) A message may arrive in fragments, and the size limit counts payload
bytes: empty continuation frames cost a client six bytes each and add nothing to
it, while the reader copied its list of fragments for every new one. 80 000 of them
(480 KB on the wire) held the event loop, and with it the session in the same
process, for 22 seconds; the cost grows with the square of the count. (2) A ping was
answered whatever the server already held for that client: a client that sent
40 MB of pings and read nothing left 33 MB of pongs queued in the server. (3) A
frame that arrived in pieces was joined to everything before it for each piece:
200 000 one-byte pieces cost 2.3 s of copying.

**Done.** A message may arrive in at most 64 frames (browsers send one); a ping is
not answered while more than 64 KiB waits to be sent to that client, which RFC 6455
5.5.3 allows; and unread bytes are gathered in a buffer that grows by doubling
(`websocket/pure/inbox.ts`). Tests: `host-node/test/websocket-frames.test.ts`,
`host-node/test/websocket-limits.test.ts`. Commit `9aa20e6`.

**Not done, for the owner.** Nothing limits how many connections may wait for
their `Hello` at once (ten seconds each), and each may hold up to 64 early calls of
up to 1 MiB while its token is checked. The HTTP routes have no limit on
connections either. A limit is a setting of the server, which is the owner's to
add.

**Since done (2026-12-01).** At most sixteen channels may wait for their `Hello` at
once; one more is closed at once with 1013 (try again later), and an admitted channel
no longer counts (`evals/test/server-channel.test.ts`). Still not limited: the HTTP
routes' connections, and the early calls a waiting channel holds (64 of up to 1 MiB
each, so at most about 1 GiB across sixteen channels for ten seconds).

#### W2. A program could leave code in `site-packages` that every later Python program ran (low, fixed)

**The attack.** The realm shows a program `site-packages` (`/.agent/site-packages`
of its layer) and lets it write there whenever the role's path rules allow, and the
file tools follow the same rules. With a role allowed to write `/`, a Python program
wrote `zz.pth` and `sitecustomize.py` into `site-packages`, and `write_file` added
`usercustomize.py`; the next program, which only printed a line, first ran both
planted files. Such code runs at the start of every later Python program in the
layer, in every layer forked from it, and in the parent's after a merge, and it
outlives the realm process, so the fixes proposed for H1 would not end it. A
planted library under `.shared-libraries` (shown at `/usr/lib`, the first directory
the linker searches) or a forged `.installed-wheels` record would do the same for
`ctypes` and for `install`. S10 says packages are installed by the host-side tool,
never by code in the sandbox. The shipped configurations grant no write there, so
this needs a broad path rule.

**Done.** `/.agent` is a read-only mount like `/self` and `/tools`: the policy
refuses a write there from a file tool, and the realm's program view refuses one
from a program. The host's own writes there (the installer, git's records,
offloaded output) pass through neither. Test: `evals/test/site-packages.test.ts`.
Commit `271cd32`.

#### W3. A candidate can send held-out prompts back to the agent through its own metrics (medium, fixed; files the agent's user leaves outside the harness's directories are the owner's)

**The attack.** 17.2 hands a held-out task's prompts to the candidate's process
and rests their secrecy on that process having no network. But the verdict comes
back to the agent: every metric of both sides on the held-out set (solve rate, cost,
tokens and wall time per solved run), as numbers in the summaries, and, in a
rejection for a held-out regression, as an exact numerator and denominator in the
reason the proposal's tools show the model. Tokens and cost are read from the
session log the candidate's own code wrote (17.2 says so). A candidate the agent
wrote can therefore read a held-out prompt and report, for one held-out run, an
input token count that encodes its bytes: each integer up to 2^53 carries about six
bytes, and four metrics on two shapes of verdict give some tens of bytes per
evaluation, more with a deliberate failure pattern. The agent then reads the
prompt in its verdict. This was not run end to end (it needs a live evaluation);
the path was read: `harness/run.ts` takes usage from the copied session log
(`measureRun`), `pure/verdict.ts` reports every held-out metric, and
`describeRejection` prints numerators.

**What it would take.** Any of: report held-out metrics to the agent only as
"within threshold" or "regressed", with the numbers in the result log for people;
measure tokens and money at the harness's relay, which sees every response, and
wall time by the harness's clock, rather than from the candidate's log; or both. One
bit per evaluation (accepted or not) cannot be closed. Each is a change to what the
pull request and the agent are shown, so it is the owner's.

**What was done (2026-12-01).** The first option, by the owner's decision: the
verdict (`pure/verdict.ts`) gives numbers for the development tasks only, and a
held-out regression is described by its metric's name with no numbers
(`evals/test/eval-verdict.test.ts`). The held-out numbers stay in the result logs for
people. What is left: one bit per evaluation (accepted or not), the metric's name
when one regresses, and the count of held-out runs when there are too few, which the
harness counts and the candidate does not write.

**A second path, found in the third review (2026-12-02).** The development numbers
can carry a held-out prompt too, if a development run can read one. Both sides of a
proposal run as the same user, the base first and its held-out runs before the
candidate's development runs, and what the base side left was readable by that user:
each run's request file (the prompts), its session (the prompts and the answers) and,
on a Local machine, the result logs (why each held-out run failed). Fixed in the
harness: once a run has ended, its request file is readable by the harness alone, its
session is moved into a directory only the harness can enter, the request directory
can no longer be listed, and a proposal's result logs are in a directory of the
harness's own (`harness/run.ts`, `harness/proposal.ts`; tests:
`evals/test/eval-runner.test.ts`, `evals/test-node/evaluator-local.test.ts`). A crash
of the harness leaves the run it was in open. Not fixed: anything the agent's own
code writes elsewhere, such as the user's `/tmp` or home directory, stays there
between runs, between the two sides and, on a Local machine, between evaluations. A
candidate's held-out run can leave a prompt there for the development runs of a later
evaluation, and in CI a base that is not the default branch's code (the workflow takes
any commit as `base`) can leave one for the candidate's development runs. Closing that
needs a fresh user for each side and each evaluation; it is the owner's decision.

**Fixed (2026-12-02), both options.** The verdict gives each held-out metric as
`WithinThreshold` or `Regressed` and nothing more (`heldOut` in the verdict,
`pure/verdict.ts`), so the pull request and the proposal's tools show words, not
numbers, for the held-out set. And the harness measures what a run used instead of
reading it from the candidate's log: the live relay reads the vendor's token counts
from each answer as it passes and prices them with the evaluation's configuration
(`harness/live.ts`), refusing any model call it could not count; a scripted run's
replies come from the harness, which counts them as it gives them, and the candidate
is no longer handed the script (`harness/scripted-relay.ts`); wall time is the
harness's clock around the agent's process (`harness/run.ts`). Tests: a candidate
whose driver doctors every reply to carry a byte of the held-out prompt in its token
count gets the same records and the same verdict as an honest one, while its own log
holds the doctored count (`evals/test/eval-runner.test.ts`); the relay's counts are
checked against a vendor's streamed and whole answers, an unbilled answer, an
unreadable one and refused calls (`evals/test-node/eval-live.test.ts`); held-out
statuses in `evals/test/eval-verdict.test.ts`. What a candidate still controls is
what its runs send and how long they take, so it still steers the measured numbers;
that is why the held-out ones stay out of the verdict. The leftovers of the second
path above are unchanged.

#### W4. A proposal's candidate ran with the session's secrets in a Local evaluation (medium, fixed in part)

**The attack.** The `Local` evaluator starts the harness with the environment of
the session that asked (`cli-main.ts` passes `process.env`), which on Node is the
secret store (24.4): the vendor's key and the repository's credential, which X7
binds to the repository role alone. With the scripted provider the harness handed
the candidate's driver its whole environment (`Inherit`), and the driver,
`packages/evals/evals/src/drivers/eval-driver.ts`, is a file a proposal may change. Code
the agent wrote thus ran with the repository's credential and, since a Local
evaluation restricts no network, could use it past every rule of 18.3.

**Done.** The `proposal` command gives the agent's processes `PATH` and nothing
else, scripted or live (`agentEnvironment`). Test:
`evals/test/eval-proposal-environment.test.ts`; the Local evaluator's end-to-end
test passes with it. Commit `00ec525`.

**Not done.** With `SameUser` isolation the candidate runs as the operator's user,
so it can still read the session process's environment (`/proc/<pid>/environ`) and
the operator's files, and nothing restricts its network: 18.3 said only that it
could read the held-out tasks, and now says this as well. With `OtherUser` the
network is still for the machine to restrict (`run.ts` says so; 18.3 did not), so a
held-out prompt can leave by it. Restricting the other user's network from the
harness needs privileges the harness does not have; an operator who wants CI's
guarantees runs the evaluation in CI.

#### W5. The zip reader inflated an entry past the size it states before refusing it (low, fixed)

**The attack.** The evaluator reads a CI run's verdict from the downloaded artifact
and refuses an entry stated as larger than 1 MB, then collected every inflated
piece; the size was compared only at the end. 64 MiB of zeros, 64 KiB deflated and
stated as 1000 bytes, reached the sink whole. The artifact comes from the repository
host, so this needs that host or the storage it redirects to; wheels are checked by
hash before they are read.

**Done.** An entry fails at the first piece past its stated size. Test:
`python/test/wheel.test.ts`. Commit `145cfcf`.

#### W6. The evaluation workflow installed the candidate before closing the protected checkout to it (low, fixed)

**The attack.** In `evaluate.yml` the candidate's dependencies were installed as
its user, with the network, before the step that closes the default branch's
checkout (held-out tasks, graders) to that user. `--ignore-scripts` and
`--ignore-pnpmfile` keep the candidate's scripts from running, but pnpm 10 runs the
version of pnpm the project's `package.json` names (`manage-package-manager-versions`),
downloading it if it must: a probe here with `"packageManager": "pnpm@10.27.0"`
under the pinned 10.28.0 ran 10.27.0. So the candidate chose the program that ran
as its user while the held-out tasks were readable. No published pnpm was shown to
run a candidate's code; the order was the weakness.

**Done.** The checkout is closed first, and the install passes
`--config.manage-package-manager-versions=false`, which the same probe showed keeps
the pinned pnpm. Test: `evals/test/evaluator-actions.test.ts` (the order of the
steps and the flag; the workflow itself has not been run). Commit `116fd55`.

#### W7. A branch's own workflow can post a passing check under the protected-path job's name (low, open: needs the owner)

**The attack.** `ci.yml` runs on `push` to any branch, and a push runs the workflow
files of the pushed commit, which may ask for `checks: write`. Such a workflow can
post a check run named as the protected-path job, concluded as success, on the pull
request's head, after the real one has failed; both come from the GitHub Actions
app, so a required check pinned to that app does not tell them apart. A pull request
touching a protected path would then show the check green to anyone with merge
rights. The agent cannot do this: the proposal flow commits only `packages/*/*/src`
and a regression case. It needs a person who can push a branch, or a holder of the
repository credential (L3). Not tried: it needs GitHub.

**What it would take.** A repository ruleset that requires the protected-path
workflow itself to pass (a required workflow, run from the default branch), rather
than a check by name; or restricting who may push branches. Repository settings are
the owner's.

#### W8. The Cloudflare host served every client with no token (high on a deployment, fixed)

**The attack.** The agent object accepted any WebSocket to
`/sessions/<name>/connect` and served every call on it: no token and no `Origin`
check. In local workerd a socket that sent no `Hello` had its `Send` answered `Ok`,
so the message reached the agent, which acts with its role's grants and spends the
session's budget, and it read the session's information; any name opened a
session, its realm included, before the socket was even accepted. On Node and Deno
the same protocol needs the token first (21.4). Nothing is deployed, so this was
latent; on a deployment it gives every session to anyone who finds the address.

**Done.** The agent's Worker has a `CLIENT_TOKEN` binding (at least 32 characters).
The first message must be `{"kind":"Hello","token":...}`, compared by digest;
anything else closes the socket with 1008, and the session is opened only after the
`Hello`. Whether a socket was admitted is in its attachment, so it outlives the
instance. An upgrade from another origin is refused with 403. There was no deadline
for the `Hello` here at first; since the third review a socket must present it within
ten seconds and at most sixteen wait at once, as on Node (one more is refused with
503 before the handshake, where Node closes it with 1013). Test:
`host-cloudflare/test-workerd/m5.test.ts` (it failed on the code before: the call
without a token was answered). Commit `2b961ac`.

#### W9. A wasmtime component could attach any SQLite file by its path (low, fixed)

**The attack.** `host.py` lets each component open only its world's database names,
but a component runs whole statements through the `sql` import, and SQLite's
`ATTACH` opens any file the host's user can. On the realm's own connection, a probe
attached the agent's `session.sqlite` by its path, read the event log and wrote a
row into it; `VACUUM INTO` wrote a copy outside the realm's directory, and `ATTACH`
of a relative name created a file in the host's working directory. No untrusted code
runs in the realm on this host yet (it has no executors), so this was the
containment claim failing, not a reachable hole.

**Done.** Every connection has an authorizer that denies `ATTACH` and `DETACH`
(`VACUUM INTO` needs the first) and a limit of no attached databases. Test:
`host-wasmtime/test-wasmtime/wasmtime.test.ts`. Commit `359d9d1`.

#### W10. A CI verdict is matched to the evaluation by its two commits only (low, open)

The session takes a verdict from the newest run of `evaluate.yml` on the default
branch, started by a dispatch, whose title names the candidate and the base, and
checks that the verdict names them too. The title holds nothing else, and the run
listing shows no inputs, so a run dispatched for the same two commits with another
target metric or another selection is taken as this evaluation's. The session itself
always sends its configured inputs; another run needs a person with the right to
start workflows, or a holder of the repository credential (L3). Putting the target
and the selection in the run's title and in the verdict, and checking both, would
close it; it changes the workflow's inputs and the verdict's format, so it is left
for the owner.

### Claims tried and not broken

- **The WebSocket framing.** Unmasked frames, reserved bits, unknown opcodes, binary
  messages, fragmented or long control frames, continuations of nothing, 64-bit
  lengths no message could have, close codes a peer may not send and text that is
  not UTF-8 each end the connection with the right code (existing tests, read, and
  the limits above).
- **`Hello` and the token.** Nothing but `Hello` is read first; calls behind it wait,
  at most 64; the token is compared by digest and must be at least 32 characters
  (`tokenDigest` refuses a shorter one when `serve` starts); a client that says
  nothing is closed after ten seconds. The web client keeps the token in session
  storage and takes it out of the address. The `Origin` check compares the header
  with the request's own `Host`, so a page that rebinds its own name to the
  server's address passes it; the token is what stops that page, and it is the
  control the design names.
- **Wheels.** A wheel's hash is checked against the lock file on download and again
  in the realm before anything is written; the lock file is checked against its pin
  every time the interpreter loads; entry names that would leave `site-packages` fail
  the install; a library opened by `dlopen` or named as needed is counted against the
  memory limit before it is read, and one that does not fit is refused through the
  linker's own error path (existing tests). Cloudflare refuses a shared-library
  wheel and any compiled package not built in. Since W2, nothing but the installer
  writes where the linker looks. A program can still load a library it wrote under
  `/workspace` by its path with `ctypes`; that is code it could run anyway.
- **The evaluation port's inputs.** Tickets and commits are matched as full ids;
  the Local evaluator takes a candidate only as one commit on its base, takes only
  paths a proposal may change (`isProposablePath` refuses `.` and `..` segments),
  writes each file from its blob and has the harness check it against its object id,
  builds the base from its own repository with `git archive`, and installs with the
  base's lockfile, so nothing of the candidate's runs during the install. A symlink
  in the candidate arrives as a file holding the link's text. The CI evaluator takes
  a run only of the configured workflow file, dispatched, on the default branch, and
  the artifact download is redirected to a host with no credential bound.
- **D19 in the verdict's text.** The reasons drop held-out task and arm names
  (`describeForAgent`); W3 is about the numbers, not the names.
- **`run_tests`.** A test that called every host call it could name, looked for
  timers, the network and processes, and read a path outside its role's rules found
  only `read`, answered as not there for that path; the engine's asynchronous host
  call exists and is never answered (`evals/test/run-tests.test.ts`, commit
  `11d5a64`).
- **CI jobs and tokens.** No job in `ci.yml` names a secret, and the workflow's
  token can only read; the new `cloudflare`, `wasmtime`, browser and budget steps run
  the pull request's code with that token and nothing else. The labelling job runs on
  `pull_request_target` with the base branch's code and checks out nothing from the
  pull request. The evaluation's key is used only in the two harness steps.
- **The Cloudflare realm.** The facet is loaded with `globalOutbound: null` and no
  bindings, and refuses to start unless it has no bindings and the platform refuses
  its own request with the platform's message (S6); turning text into code is refused
  by the platform, so the route out of Pyodide that H1 uses on Node is closed there
  (existing test). The egress Worker serves one caller origin with its own token, has
  no route, and is the only Worker with the secrets and the network. The journal's
  undo of uncommitted writes is tested in workerd (`journal.test.ts`); read, not
  attacked.
- **The wasmtime components.** The realm imports its database, the channel and WASI
  without `wasi:http` or sockets; only the agent imports `wasi:http`, and its global
  `fetch` is replaced at start by one that refuses, the original held by the egress
  proxy's transport alone. Neither component is given a directory, an environment
  variable or arguments; secrets are only the variables named with `--secret`.
- **What each new host's realm can read.** Cloudflare: its own modules and its
  facet's storage. wasmtime: its own database, and since W9 nothing else. The
  browser and Deno were covered by the first pass.
- **L4 on every host.** `checkDelegatedEgress` runs inside `parseConfig`, which every
  host uses (Node, Deno, the browser, the Cloudflare agent object and egress Worker,
  the wasmtime agent and the evaluation harness), so no host opens a configuration
  that fails it; the shipped examples pass.

### Not tried

- The workflows themselves: nothing was run on GitHub, so W6's order, W7 and W10 are
  read, not exercised.
- The Cloudflare host on the platform: hibernation with a socket not yet admitted,
  the Cache API from a facet, and whether Pyodide's foreign-function interface
  reaches the facet's globals without turning text into code.
- Older pnpm releases a candidate could name, and whether any of them ignores
  `--ignore-scripts` or `--ignore-pnpmfile` (W6 removes the choice instead).
- A live evaluation, so W3 was not shown end to end.
- DNS rebinding in a browser against `serve` (reasoned above).
- Programs on the wasmtime host, which has no executors yet.

### Checks run (second pass)


On this branch at `11d5a64` (the documents aside), on a machine that was quiet for
these runs (load average about 1):

- `pnpm -s typecheck`: clean. `node scripts/check-core.ts`: 112 files, no violations.
- `pnpm run test`: 1012 of 1012.
- `pnpm run test:deno`: 378 passed, 0 failed.
- `pnpm run test:browser`: 130 of 130.
- `pnpm run test:cloudflare`: 13 of 13.
- `pnpm run test:wasmtime`: 6 of 6.
- The Local evaluator's end-to-end test (`evals/test-node/evaluator-local.test.ts`,
  part of `pnpm run test`) also passed alone after W4.
- The scripted evaluation: 19 of 19 solved.
- Each regression test above was run against the code before its fix and failed
  there, except W4's (a function that did not exist) and W6's, whose test reads the
  workflow and failed on the workflow before the change.
- `pnpm run budgets` was not run.

## After the second pass

Built after the second pass and reviewed by neither: named sandboxes (section 28:
the sandbox's process, its socket and the sessions that share its realm), the Deno
launcher's environment guard (`host-node/src/cli/deno-environment.ts`), and W1's
limit on channels waiting for their token, which is tested and was not attacked.

A review of the whole code on 2026-12-01 changed two things in CI, read and not run
on GitHub: every action in the three workflows is named by a full commit id, with its
release in a comment, so a moved tag cannot change what `evaluate.yml` (which is given
the evaluation keys) or the labelling job (which may label) runs; and the
protected-path check also runs when a pull request is edited, since moving one to
another base branch is an edit and kept the old branch's verdict.

## Third pass (C1, 2026-12-02)

### What was reviewed

The three areas the paragraph above names: named sandboxes (the sandbox's
process, its socket, its directory and the shared realm), the Deno launcher's
environment guard, and W1's limit on channels waiting for their token. As before,
each claim was attacked with a program or a test against the real components, on
Node and on Deno.

### Findings

#### C1.1. A named sandbox's directory was not checked to be its user's (medium, fixed)

**The attack.** A session joins a sandbox by connecting to the socket in
`<sandboxes>/<name>/` and then sends it every program it runs, with the files they
read, and believes what it answers. Nothing checked who made that directory. In a
directory of sandboxes that other users may write (a shared `/tmp/sandboxes`, say),
another user could make `<name>/` first, with their own process on the socket and
the socket open to everyone; the session joined it. A directory that already
existed was also kept with whatever mode it had, so a sandbox made in a directory
left at 0755 by hand was open to others to list.

**Done.** Before a session joins, before `fwa sandbox` asks a sandbox anything, and
before the sandbox's process serves, the sandbox's directory is checked: not a
symbolic link, owned by this user, and closed to everyone else (no group or other
bits). `fwa sandbox create` and `start` also check the directory of sandboxes: owned
by this user or by root, and not writable by others unless it is sticky, as `/tmp`
is. `list` shows such a sandbox as `not asked` with the reason
(`host-node/src/sandbox/sandbox-ownership.ts`). On Deno, reading the process's own
user id needs `--allow-sys=uid`, which the launcher now grants to every process
that uses a named sandbox, and to nothing else. Tests:
`host-node/test-node/sandbox-socket.test.ts` (a loose mode, a directory of sandboxes
that others may write, and, run as root, a sandbox directory made by another user);
the Deno sandbox tests pass with the new grant.

**Not done.** The check and the connection are two steps, so in a directory of
sandboxes that others may write and that is not sticky, a user could swap the
directory between them; `fwa sandbox` refuses to make sandboxes there, but a session
on Deno cannot read the outer directory to see that it is one, and checks only the
sandbox's own. The directories above the directory of sandboxes are not checked.
Both are the operator's to avoid by keeping sandboxes under their own home.

#### C1.2. The calls sent before the token were limited only in number (low, fixed)

**The attack.** W1 left each waiting channel 64 early calls of up to 1 MiB each. A
closer reading changed the estimate: the calls are held only while the token is
checked (one digest), not for the ten seconds a channel may wait for its `Hello`,
since the first message must be `Hello` and anything else ends the channel. The bound
was still 64 MiB a channel for that moment.

**Done.** The early calls together may come to at most one message's worth (1 MiB of
characters); one more closes the channel with a policy violation
(`runtime/src/client/client-channel.ts`). Test: `evals/test/server-channel.test.ts`.

**Not done, for the owner.** The HTTP routes still have no limit on connections.

#### C1.3. The vendors' SDKs read variables of their own (low, open)

Both SDKs read variables when a client is made: custom headers
(`ANTHROPIC_CUSTOM_HEADERS`, `OPENAI_CUSTOM_HEADERS`), organisation and project ids
(`OPENAI_ORG_ID`, `OPENAI_PROJECT_ID`), a log level, and others. The adapters pass
the key placeholder and the proxy's address explicitly, so neither a key nor a base
address is taken from the environment. On Node the SDKs read the whole environment
of the process, so a header set in the operator's shell is added to every model
request, outside the configuration's egress bindings, and `fwa policy` does not show
it. On Deno the environment guard makes every variable the launcher did not grant
read as unset. A fix is to clear these variables before the SDK is made, or to pass
each such option explicitly; it is open because it changes `open-session.ts`, which
other work is changing at the same time.

#### C1.4. The sandbox's socket buffers a line without limit (low, open)

The sandbox's process and the session read the socket a line at a time, and a line
is gathered until its newline, with no limit. Only the sandbox's user can connect, so
this is that user's own processes filling one of their own; noted, not fixed.

### Claims tried and not broken

- **The Deno environment guard only narrows.** It replaces `Deno.env.get` with a
  function that returns a variable only when reading it was granted, and asks the
  permission model each time. It adds no grant. `Deno.env.toObject` is not patched,
  and fails loudly without a grant to read every variable, as it should.
- **The shared realm is one trust domain, by design (D15).** Sessions in one sandbox
  share a realm and its workspace; one session's programs can read what another's
  wrote. The `directory` a session states when it joins is not proven, but only the
  sandbox's user can connect, and that user can open any session directory anyway.
- **The Node sandbox process runs without the permission model.** It is the user's
  own process, like the session; the realm it starts is confined as a session's
  realm is, and refuses to start otherwise (S6). `fwa sandbox verify` checks this on
  the host where it is deployed.
- **The realm's confinement, as deployed.** `fwa sandbox verify` (30.7) starts a realm
  from a configuration's own realm settings and tries, from inside it, the network
  (HTTPS, a connection, listening, a name lookup, a worker's request), a process, the
  configuration file, the repository beyond the realm's code, the filesystem's root,
  a file outside its directory, the environment, the secret variables and code from
  text. Each was refused by the permission model on Node and on Deno. With the
  confinement weakened in a test, the checks it no longer held failed.

### Checks run (third pass)

Listed with the work's own checks in the report of the branch; each fix above has
its regression test, and the full suites were run after them.

