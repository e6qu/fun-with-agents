# Security review (M7)

The record of seven review passes. Each pass read the code, not [STATUS](STATUS.md)'s account of it,
and tried each claim with real components: the realm process under its permission model, the real
egress proxy and relay handler, and real sessions with the scripted model and real configurations.
The sixth pass fuzzed the parsers of untrusted input instead.

| Pass | Date | At | What it covered | Findings |
|---|---|---|---|---|
| [First](#findings) | 2026-12-01 | `d3b74c0` | Containment, egress and the relay, policy, hooks and decisions, protected paths, the browser host, the client server | H1, M1 to M7, L1 to L4 |
| [Second](#second-pass-after-the-merge) | 2026-12-01 | `dfc366e` | The WebSocket transport, shared-library wheels, the evaluation port, `run_tests`, CI, the Cloudflare and wasmtime hosts | W1 to W10 |
| [Third](#third-pass-c1-2026-12-02) | 2026-12-02 | | Named sandboxes, the Deno launcher's environment guard | C1.1 to C1.4 |
| [Fourth](#fourth-pass-f4-d4-e4-2026-12-08) | 2026-12-08 | `6a97c08` | Servers, terminals and the checkout (F4); decisions and plans (D4); egress (E4) | F4.1, F4.2, D4.1 to D4.5, E4.1 to E4.4 |
| [Fifth](#fifth-pass-h5-2026-12-08) | 2026-12-08 | `3ed7868` | Halt reports, the demo's sessions | H5.1 to H5.3 |
| [Sixth](#sixth-pass-p6-2026-12-11-fuzzing-the-parsers) | 2026-12-11 and 12 | `8da71ee`, `3ed2413` | The parsers of untrusted input, by fuzzing | P6.1 to P6.19 |
| [Seventh](#seventh-pass-r7-2026-12-12-the-parts-no-pass-had-read) | 2026-12-12 | `b33cff6` | `npm_install`, Python's index and editable installs, threads and `subprocess`, `bench baseline` | R7.1 to R7.4 |

The seventh pass read what the earlier ones had left unread, including Python's threads and
subprocesses ([DESIGN 7.2](DESIGN.md#72-python)).
[STATUS](STATUS.md#review) lists what is open.

## Findings at a glance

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
| [W4](#w4-a-proposals-candidate-ran-with-the-sessions-secrets-in-a-local-evaluation-medium-fixed-what-the-other-user-may-read-and-reach-is-the-operators) | A proposal's candidate ran with the session's secrets in a Local evaluation | medium, fixed; what the other user may read and reach is the operator's |
| [W5](#w5-the-zip-reader-inflated-an-entry-past-the-size-it-states-before-refusing-it-low-fixed) | The zip reader inflated an entry past the size it states before refusing it | low, fixed |
| [W6](#w6-the-evaluation-workflow-installed-the-candidate-before-closing-the-protected-checkout-to-it-low-fixed) | The evaluation workflow installed the candidate before closing the protected checkout to it | low, fixed |
| [W7](#w7-a-pull-requests-own-workflows-can-post-a-passing-protected-path-check-low-accepted-while-the-owner-is-the-only-account) | A pull request's own workflows can post a passing protected-path check | low, accepted while the owner is the only account |
| [W8](#w8-the-cloudflare-host-served-every-client-with-no-token-high-on-a-deployment-fixed) | The Cloudflare host served every client with no token | high on a deployment, fixed |
| [W9](#w9-a-wasmtime-component-could-attach-any-sqlite-file-by-its-path-low-fixed) | A wasmtime component could attach any SQLite file by its path | low, fixed |
| [W10](#w10-a-ci-verdict-is-matched-to-the-evaluation-by-its-two-commits-only-low-fixed) | A CI verdict is matched to the evaluation by its two commits only | low, fixed |
| [C1.1](#c11-a-named-sandboxs-directory-was-not-checked-to-be-its-users-medium-fixed) | A named sandbox's directory was not checked to be its user's | medium, fixed |
| [C1.2](#c12-the-calls-sent-before-the-token-were-limited-only-in-number-low-fixed) | The calls sent before the token were limited only in number | low, fixed |
| [C1.3](#c13-the-vendors-sdks-read-variables-of-their-own-low-fixed) | The vendors' SDKs read variables of their own | low, fixed |
| [C1.4](#c14-the-sandboxs-socket-buffers-a-line-without-limit-low-accepted) | The sandbox's socket buffers a line without limit | low, accepted |
| [F4.1](#f41-an-export-wrote-agent-made-files-into-git-and-into-directories-git-ignores-high-fixed) | An export wrote agent-made files into `.git` and into directories git ignores | high, fixed |
| [F4.2](#f42-session-directories-and-their-stores-were-readable-by-other-local-users-low-to-medium-fixed) | Session directories and their stores were readable by other local users | low to medium, fixed |
| [D4.1](#d41-a-state-padded-past-the-decision-services-limit-passed-every-gate-medium-fixed) | A state padded past the decision service's limit passed every gate | medium, fixed |
| [D4.2](#d42-repeating-a-denied-call-until-the-hooks-budget-was-spent-got-it-through-low-fixed) | Repeating a denied call until the hook's budget was spent got it through | low, fixed |
| [D4.3](#d43-an-agent-could-read-the-probability-its-call-got-the-thresholds-and-the-budget-low-fixed) | An agent could read the probability its call got, the thresholds and the budget | low, fixed |
| [D4.4](#d44-mail-from-a-child-reopened-a-completed-root-with-every-per-user-turn-bound-reset-low-fixed) | Mail from a child reopened a completed root with every per-user-turn bound reset | low, fixed |
| [D4.5](#d45-plan-tasks-and-workflow-nodes-were-not-counted-against-spawnsperagent-low-fixed) | Plan tasks and workflow nodes were not counted against `spawnsPerAgent` | low, fixed |
| [E4.1](#e41-a-second-credential-minted-from-the-repository-credentials-key-passed-x7-medium-fixed-needs-an-operators-mistake) | A second credential minted from the repository credential's key passed X7 | medium, fixed; needs an operator's mistake |
| [E4.2](#e42-a-process-started-again-does-not-know-the-tokens-an-earlier-one-handed-out-low-fixed) | A process started again does not know the tokens an earlier one handed out | low, fixed |
| [E4.3](#e43-a-decision-about-an-agent-holding-a-handed-out-token-was-refused-and-a-gate-passed-low-fixed) | A decision about an agent holding a handed-out token was refused, and a gate passed | low, fixed |
| [E4.4](#e44-a-401-to-a-fresh-token-minted-a-new-token-for-every-request-low-fixed) | A 401 to a fresh token minted a new token for every request | low, fixed |
| [H5.1](#h51-a-workflow-halted-by-a-fault-in-its-core-ran-again-after-a-restart-low-fixed) | A workflow halted by a fault in its core ran again after a restart | low, fixed |
| [H5.2](#h52-a-halt-after-a-partial-recovery-did-not-cancel-the-children-started-after-the-unreadable-point-low-fixed) | A halt after a partial recovery did not cancel the children started after the unreadable point | low, fixed |
| [H5.3](#h53-back-pressed-twice-quickly-left-an-agent-running-for-a-session-no-longer-shown-low-fixed) | Back pressed twice quickly left an agent running for a session no longer shown | low, fixed |
| [P6.1](#p61-a-json-schema-naming-a-type-twice-at-every-level-took-exponential-time-medium-fixed) | A JSON Schema naming a type twice at every level took exponential time | medium, fixed |
| [P6.2](#p62-a-pack-of-many-small-objects-allocated-19-gb-to-index-low-to-medium-fixed) | A pack of many small objects allocated 19 GB to index | low to medium, fixed |
| [P6.3](#p63-a-pack-of-many-deltas-against-one-base-took-time-in-the-square-of-their-number-low-fixed) | A pack of many deltas against one base took time in the square of their number | low, fixed |
| [P6.4](#p64-a-checkout-of-many-files-with-one-content-took-time-in-the-square-of-their-number-low-fixed) | A checkout of many files with one content took time in the square of their number | low, fixed |
| [P6.5](#p65-json-nested-deeply-ran-a-recursive-codec-out-of-stack-low-fixed) | JSON nested deeply ran a recursive codec out of stack | low, fixed |
| [P6.6](#p66-an-mcp-tool-schema-nested-deeply-ran-the-header-walk-out-of-stack-low-fixed) | An MCP tool schema nested deeply ran the header walk out of stack | low, fixed |
| [P6.7](#p67-command-substitutions-nested-deeply-ran-the-shells-parser-out-of-stack-low-fixed) | Command substitutions nested deeply ran the shell's parser out of stack | low, fixed |
| [P6.8](#p68-a-command-line-of-many-here-documents-took-time-in-their-number-times-its-length-low-fixed) | A command line of many here-documents took time in their number times its length | low, fixed |
| [P6.9](#p69-a-glob-of-many-brace-groups-took-time-in-the-square-of-their-number-low-fixed) | A glob of many brace groups took time in the square of their number | low, fixed |
| [P6.10](#p610-front-matter-of-many-keys-took-time-in-the-square-of-their-number-low-fixed) | Front matter of many keys took time in the square of their number | low, fixed |
| [P6.11](#p611-stored-text-an-upgrade-could-not-read-threw-out-of-the-upgrade-low-fixed) | Stored text an upgrade could not read threw out of the upgrade | low, fixed |
| [P6.12](#p612-a-schema-field-named-__proto__-was-left-out-of-the-schema-written-back-low-fixed) | A schema field named `__proto__` was left out of the schema written back | low, fixed |
| [P6.13](#p613-a-signals-time-out-of-otlps-range-was-written-as-another-time-low-fixed) | A signal's time out of OTLP's range was written as another time | low, fixed |
| [P6.14](#p614-a-malformed-final-message-from-a-model-vendor-was-retried-as-a-lost-connection-low-fixed) | A malformed final message from a model vendor was retried as a lost connection | low, fixed |
| [P6.15](#p615-the-edges-usage-meter-took-time-in-the-square-of-a-streamed-lines-length-low-fixed) | The edge's usage meter took time in the square of a streamed line's length | low, fixed |
| [P6.16](#p616-a-token-endpoints-expires_in-past-253-ms-gave-an-expiry-that-cannot-be-counted-low-fixed) | A token endpoint's `expires_in` past 2^53 ms gave an expiry that cannot be counted | low, fixed |
| [P6.17](#p617-a-pyprojecttoml-nested-deeply-ran-the-toml-reader-out-of-stack-low-fixed) | A `pyproject.toml` nested deeply ran the TOML reader out of stack | low, fixed |
| [P6.18](#p618-a-marker-of-many-clauses-ran-its-evaluation-out-of-stack-low-fixed) | A marker of many clauses ran its evaluation out of stack | low, fixed |
| [P6.19](#p619-a-version-number-past-253-was-read-as-another-number-low-fixed) | A version number past 2^53 was read as another number | low, fixed |
| [R7.1](#r71-an-editable-install-wrote-a-pth-line-from-pyprojecttoml-unchecked-medium-fixed) | An editable install wrote a `.pth` line from `pyproject.toml` unchecked | medium, fixed |
| [R7.2](#r72-a-threads-failure-was-reported-where-no-limit-or-kill-reached-medium-fixed) | A thread's failure was reported where no limit or kill reached | medium, fixed |
| [R7.3](#r73-bench-baseline-turned-off-the-other-agents-tools-by-a-denylist-low-fixed-in-part) | `bench baseline` turned off the other agent's tools by a denylist | low, fixed in part; confining the agent's process is the operator's |
| [R7.4](#r74-a-wheel-from-the-package-index-can-bring-a-pth-or-sitecustomizepy-low-by-design) | A wheel from the package index can bring a `.pth` or `sitecustomize.py` | low, by design |

What is still open, in whole or in part:

- **Open:** L2.
- **Accepted while the owner is the only account:** W7.
- **Open in part:** H1 (the rest accepted under D15); W3 (files the agent's code leaves outside the
  harness's directories, the owner's decision); W4 (what the other user may read and reach, the
  operator's); R7.3 (what the other agent's process may read, the operator's); C1.1 (a
  race in a writable directory that is not sticky); C1.2 (slow clients can hold every connection).
- **Accepted:** C1.4. **By design:** L3, L4, R7.4.

Every other finding is fixed, with a regression test.

## The threat

A model that has read hostile text (a fetched page, a file, a tool result, an MCP server's answer,
a decision service's answer) and does whatever that text says, through every tool it has: code
mode, the shell, Python, WASI tools, git, and spawning subagents.

Where a finding needs more, it says so: a holder of the relay's token, an operator's configuration,
a person who merges. Later passes name three further threats where they apply: anyone who can reach
a server's port (W1, W8), a candidate commit under evaluation, whose code the agent wrote (W3, W4,
W6), and another user on the same machine (C1.1, F4.2).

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

The ids in the Design column are the design's requirements (L1 to L6 and H1 to H7 among them), not
this review's findings, which share some of their names.

## Findings

Severity is for the threat above. Each finding says what the fault was, how it was fixed and which
test checks it. "Fixed" means a regression test that failed before the change and passes after it;
where a commit is named, its message names the attack. The full suites were run after each pass's
fixes.

### H1. A program that leaves Pyodide speaks for every later program in the realm (high; closed in part, the rest accepted by the owner)

**Fault.** Python in the Node realm reaches JavaScript's `Function` through the constructor of any
JavaScript object (`to_js({}).constructor.constructor`), and runs code in the realm process. That
process lives on across programs, and across agents that share the workspace, so code left behind
(a `process.stdin` listener) saw every later `Exec` request and could answer it: in a probe, the
next program, a JavaScript `return 1`, was reported as having called `web_fetch`. Any agent in a
workspace, a read-only child included, could act with the grants of whichever agent ran the next
program there.

**Fix.** The realm runs with `--disallow-code-generation-from-strings`, on Node and on Deno, as the
browser realm's policy already forbids turning text into code, so the `Function` route makes
nothing.

**Test.** `host-node/test/realm-python-escape.test.ts`, which fails without the flag.

**Accepted.** A Python program can still write values onto the realm's shared prototypes, and they
persist into later programs. The owner decided that agents sharing a sandbox share one trust domain,
tool grants included (D15); agents kept apart run in separate sessions, each with its own sandbox.
Whether Pyodide's foreign-function interface reaches the browser Worker's globals another way was
not tried.

### M1. A program could call tools its `tools` object does not offer (medium, fixed)

**Fault.** Tools a program must not call (git, `install`, `plugin_call`, the self-improvement
tools) were left out only of the prelude, which runs in the untrusted realm, and `authorize` allowed
them as `Opaque` invocations. A Python program that left Pyodide (H1) sent a `HostCall` for
`git_fetch`, which ran under the lead's grants with the repository credential attached.

**Fix.** The session holds the prelude's list (`callableFromCode`) and turns a call for any other
tool into an invalid call. Commit `657c169`.

**Test.** `evals/test/realm-escape.test.ts`.

### M2. The Node realm could read the whole repository (medium, fixed)

**Fault.** The realm had `--allow-fs-read=<repository root>`, so an escaped program read the
graders and held-out tasks (D19), `.git` (where a checkout may keep a token) and any session
directory inside the checkout.

**Fix.** The Node realm reads only the packages `@fwa/host-node` depends on, the installed modules,
its binaries and its database directory. Commit `b2832dd`.

**Test.** `host-node/test-node/containment.test.ts`.

### M3. A relay call could escape a path rule with the secret attached (medium, fixed)

**Fault.** A relay call states its URL as parts, and the path could be any string. A caller with
the relay's token sent `/repos/acme/app/../../other/private` under a rule for `/repos/acme/app`: the
rule matched, the binding attached the token, and the transport asked for `/other/private`. The
model cannot form such a URL; this needs the relay's token.

**Fix.** Before any rule is matched, the proxy refuses a URL that its own parser would not produce
from the URL's text (`isNormalHttpsUrl`). Commit `0b74947`.

**Test.** `egress/test/relay.test.ts`.

### M4. The repository's credential or the decision service's key could be bound a second time (medium, fixed)

**Fault.** X7 and DM3 hold a secret to one role at one host, but their checks looked only at
bindings for that host. The same secret bound to `github.com` for the lead would have let the lead's
`git_push` use the repository's credential. This needs an operator's mistake.

**Fix.** Both checks refuse a binding of the protected secret to any other host. Commit `ea2e211`.
E4.1 extends this to a second credential minted from the same key.

**Test.** `self/test/rules.test.ts`, `evals/test/decisions.test.ts`.

### M5. A child's egress was its catalogue role's, not narrowed to its parent's (medium, fixed)

**Fault.** `childParameters` narrows a child's tools and paths, but egress rules and secret
bindings are chosen by role name, so a lead could reach another host through a child role allowed
it, against requirement L4.

**Fix.** A configuration is refused when a role that can spawn can start a role with a tool that is
allowed a request, or bound a secret, that the spawning role is not. Commit `a0b6f76`.

**Test.** `evals/test/subagents.test.ts`.

### M6. The protected-path list misses code that applies the policy (medium, fixed by the owner's decision)

**Fault.** A proposal could change the code that applies the policy (`core/src/agent/agent.ts`,
`core/src/control/**`, `core/src/base/brand.ts`, `tools/src/registry/**`, `ext/**`,
`runtime/src/session/session.ts`, `host-node/src/session/assemble-session.ts`, `runtime/src/realm/**`,
`host-node/src/cli/cli-relay.ts`) without the label that X8 requires.

**Fix.** By the owner's decision, these entries are protected as `NeedsOwner`, kind "policy
enforcement". A list cannot follow imports; the owner reading every self-authored pull request
remains the backstop.

**Test.** `self/test/protected.test.ts` asserts each entry.

### M7. Egress hooks see only `web_fetch` (medium, fixed)

**Fault.** `BeforeEgress` and `AfterEgress` hooks were attached only to `Fetch` invocations, so
`git_push`, `install`, MCP tools, model calls and the decision service passed a deployer's egress
hook unasked. The egress rules still applied.

**Fix.** As [DESIGN 26.3](DESIGN.md#263-hooks-h1-to-h7) states, every tool call, model call and
judge gets an egress of its own that asks the `BeforeEgress` hooks about each request and tells the
`AfterEgress` hooks its status. A refusal is a `HookDenied` egress denial, recorded as a request not
sent. Each verdict is an `egress_hook` event committed before the request is sent, and a model call
asked again after a restart takes the recorded verdict. Exempt by decision: the session's own roles
(records, the repository role, the decision service) and MCP tool lists fetched at open.

**Test.** `evals/test/egress-hooks.test.ts`, `egress/test/gated.test.ts`, and two tests in
`core/test/agent.test.ts`.

### L1. `git_push` moves any branch that is where it was fetched (low, fixed)

**Fault.** Fetching `main` and pushing to `main` was a fast-forward of the default branch, in any
repository the rules allow and the credential may write; git's HTTP protocol hides which ref an
update moves.

**Fix.** The tool moves only a branch that a push from the same directory created, and refuses
others with `BranchNotCreatedHere`; a record without the list of created branches is refused.
Commit `832acca`.

**Test.** `git/test/git-pure.test.ts`, `workspace-host/test/git.test.ts`, `evals/test/git.test.ts`.

### L2. The outbound secret scan matches three encodings (low, open)

**Fault.** E6 looks for each secret's value in outbound requests. It finds the value as it is,
percent-encoded, JSON-escaped, in hexadecimal and inside base64 or base64url
(`egress/src/pure/patterns.ts`); the title counts the three it knew when the finding was made. A
value split across two headers, or a compressed body, passes.

**Open, and not a boundary.** No path reviewed gives the model, the log or the realm a secret, so
the scan is a last check against a mistake. [CONTAINMENT](CONTAINMENT.md#where-the-secrets-are) and
[DESIGN 11](DESIGN.md#11-security-model) say so.

### L3. A relay caller chooses the role and states its usage (low, by design)

**Fault.** A relay call names its role, so a holder of the relay's token can send as any role, with
that role's secrets; and it states its own usage, so budgets do not bound it.

**By design.** [DESIGN 24.4](DESIGN.md#244-where-secrets-live) says the relay's token must be kept as
a credential for these rules with these keys.

### L4. In `Act`, a decided "yes" passes a judged check on text a model wrote (low, by design)

**Fault.** DM7 lets the decision model settle an acceptance check on an answer the agent's model
wrote, which may carry hostile text addressed to a classifier.

**By design.** 27.1 and 27.5 say to run in shadow mode until thresholds are fitted; this finding is
the reason to keep doing so.

## Claims tried and not broken

- **No secret in the realm's environment.** Node: empty, and the realm refuses to start otherwise.
  Deno: the environment is denied.
- **No network, no processes from the realm on Node**: `fetch`, sockets, DNS, child processes,
  workers and writes outside the database directory are denied.
- **The prelude cannot be bypassed from QuickJS**: it deletes the raw host-call globals. Read, not
  attacked (the gap was Python; M1).
- **Hooks cannot be added, changed or reached by the agent**: they come from configuration and run
  in a fresh QuickJS instance with no host calls, a constant clock and constant randomness; a point
  after an action cannot deny.
- **A decision can only deny or add context at a hook**; configuration refuses any other pairing.
- **The egress URL parser** refuses IP literals, other ports, userinfo, encoded slashes, dot and
  empty segments for every URL that arrives as text; redirects re-enter the rules and drop
  credentials across hosts (the gap was URLs as parts; M3).
- **The relay's caller checks**: only the configured app origin, the token compared by digest.
- **The client server**: every request needs the bearer token; no cookies or cross-origin headers;
  the web client writes no HTML from data. One fault was found after the pass: a request target,
  `Host` or method from which no URL can be made ended the process. It is answered 400
  (`host-node/test/server-targets.test.ts`).
- **The browser's two origins**: `connect-src 'none'` on the sandbox origin, the realm's script
  without `'unsafe-eval'`, messages checked by window and origin, secrets in the app origin's
  private files. Read, not attacked in a browser.
- **The protected-path matcher and the CI check**: paths normalised, climbing out is protected,
  renames count both names, the workflow runs the base branch's script (the gap was the list; M6).
- **X7's REST rules**: exact paths, no `PATCH` on references, no merge or review path.
- **The evaluation workflow**: the candidate runs as another user, without the protected checkout,
  with no network but the loopback relay.

## Not tried

- Escaping Pyodide in the browser realm, where `'unsafe-eval'` is not granted.
- A hostile workspace or session database opened by the harness; SQLite's handling of a crafted
  file.
- Hostile MCP servers beyond reading the admission code.
- Resource exhaustion and side channels between processes (out of scope in 11).
- Supply chain beyond the pinned hashes already checked.

The parts being built during this pass (the WebSocket transport, shared-library wheels, conformance
and budgets, the wasmtime and Cloudflare hosts, the evaluation port) were reviewed in the second.

Checks run: `typecheck` and `check-core.ts` clean; `pnpm run test` 910 tests, three timing failures
under load that passed alone; `test:deno` 277 of 277; `test:browser` 26 of 27, the failure passing
when run again; the scripted evaluation 19 of 19; budgets within every limit on the second run.

## Second pass (after the merge)

Reviewed on 2026-12-01 at `dfc366e`, with the same method.

### What was reviewed

| Area | Design | Code read |
|---|---|---|
| WebSocket transport | 21.4 | `host-node/src/websocket`, `host-node/src/server/server.ts`, `runtime/src/client/client-channel.ts`, `host-node/src/cli/cli-serve.ts`, `ui-web/src/dom/main.ts` |
| Shared-library wheels | 7.2, S10 | `python/src/runtime/libraries.ts`, `interpreter.ts`, `python/src/install/zip.ts`, `workspace-host/src/realm/wheels.ts`, `process-runner.ts`, `runtime/src/session/install.ts` |
| Evaluation port | 17.2, 17.3, 18.3, D19, X12 | `runtime/src/evaluation/github-actions.ts`, `host-node/src/evaluation`, `evals/protected/harness/proposal.ts`, `run.ts`, `evals/protected/pure/acceptance.ts`, `verdict.ts`, `self/src/proposal/repository-rules.ts`, `.github/workflows/evaluate.yml` |
| `run_tests` | 18.3 step 5 | `workspace-host/src/realm/test-runner.ts`, `test-files.ts`, `tests/`, `process-runner.ts` (`runTests`) |
| CI | 18.4 | `.github/workflows/ci.yml`, `protected-paths.yml`, `evaluate.yml` |
| Cloudflare host | 7.3, 11, 24.4 | all of `host-cloudflare/src` |
| wasmtime host | 7.3, P5 | `host-wasmtime/host/host.py`, `wit/world.wit`, `src/guest` |

### Findings

#### W1. One unauthenticated WebSocket could stall the server or fill its memory (medium, fixed)

**Fault.** Before `Hello`, so open to anyone who reaches the port: 80,000 empty continuation frames
(480 KB) held the event loop for 22 seconds, the cost growing with the square of their count; 40 MB
of unread pings left 33 MB of pongs queued; 200,000 one-byte pieces of a frame cost 2.3 s of
copying.

**Fix.** A message may arrive in at most 64 frames; a ping is not answered while more than 64 KiB
waits for that client (RFC 6455 5.5.3); unread bytes gather in a buffer that grows by doubling.
Commit `9aa20e6`. At most sixteen channels may wait for their `Hello`; one more is closed with 1013.
C1.2 bounds the early calls a waiting channel holds, and the HTTP routes' connections.

**Test.** `host-node/test/websocket-frames.test.ts`, `host-node/test/websocket-limits.test.ts`;
the limit of sixteen, `evals/test/server-channel.test.ts`.

#### W2. A program could leave code in `site-packages` that every later Python program ran (low, fixed)

**Fault.** With a role allowed to write `/`, a program wrote `zz.pth` and `sitecustomize.py` into
`/.agent/site-packages`, and `write_file` added `usercustomize.py`. Every later Python program in
the layer, its forks, and the parent after a merge ran them, beyond the realm process's life. A
planted library under `.shared-libraries` or a forged `.installed-wheels` record would do the same.
The shipped configurations grant no write there.

**Fix.** `/.agent` is a read-only mount, like `/self` and `/tools`, for file tools and programs; the
host's own writes go through neither. Commit `271cd32`.

**Test.** `evals/test/site-packages.test.ts`.

#### W3. A candidate can send held-out prompts back to the agent through its own metrics (medium, fixed; files the agent's user leaves outside the harness's directories are the owner's)

**Fault.** The held-out verdict reached the agent as numbers (and as exact fractions in a
rejection), and tokens and cost came from the session log the candidate's own code wrote, so a
candidate could encode a held-out prompt's bytes in a reported token count. Read, not run end to
end. The third pass found a second path: both sides run as one user, and what the base side's
held-out runs left (request files, sessions, result logs) was readable by the candidate's
development runs.

**Fix.** The verdict gives each held-out metric only as `WithinThreshold` or `Regressed`
(`pure/verdict.ts`); the numbers stay in the result logs, for people. The harness measures usage
itself: the live relay reads the vendor's token counts and refuses a call it cannot count
(`harness/live.ts`), a scripted run's replies are counted as the harness gives them
(`harness/scripted-relay.ts`), and wall time is the harness's clock. Once a run ends, its request
file, session and result logs are closed to the candidate's user (`harness/run.ts`,
`harness/proposal.ts`).

**Test.** `evals/test/eval-runner.test.ts` (a candidate that doctors every token count gets an
honest one's verdict), `evals/test-node/eval-live.test.ts`, `evals/test/eval-verdict.test.ts`,
`evals/test-node/evaluator-local.test.ts`.

**Left open.** One bit per evaluation (accepted or not), the name of a regressed metric, and the
count of held-out runs when there are too few. Anything the agent's code writes outside the
harness's directories (`/tmp`, the home directory) persists between runs, sides and Local
evaluations; closing that needs a fresh user per side and per evaluation, which is the owner's
decision. A crash of the harness leaves its current run open.

#### W4. A proposal's candidate ran with the session's secrets in a Local evaluation (medium, fixed; what the other user may read and reach is the operator's)

**Fault.** The `Local` evaluator passed the session's environment, which on Node holds the secrets,
to the harness, which handed it to the candidate's driver, a file a proposal may change: code the
agent wrote ran with the repository's credential and no network limit.

**Fix.** The `proposal` command gives the agent's processes `PATH` and nothing else
(`agentEnvironment`). Commit `00ec525`. That left the candidate, under `SameUser` isolation, able
to read the session process's environment (`/proc/<pid>/environ`), with the repository's
credential in it, and the operator's files. By the owner's decision (2026-12-12) the configuration
refuses `SameUser` for a `Local` evaluator, saying why, and takes only `OtherUser`; the harness
refuses an `OtherUser` that is its own user, by user id, since that is `SameUser` under another
name and ending that user's processes after a run would end its own.

**Test.** `evals/test/eval-proposal-environment.test.ts`; `evals/test/evaluator-local-isolation.test.ts`
(the configuration); `evals/test/eval-cli.test.ts` (the harness's own user);
`evals/test-node/evaluator-local.test.ts` runs a whole `Local` evaluation with the candidate as
another user, which CI makes.

**Left to the operator.** What that user may read of the operator's files, and which network it
may reach, are the machine's to restrict; a fresh user per side and per evaluation, which would
need root, was not chosen. An operator who wants CI's guarantees runs the evaluation in CI.

#### W5. The zip reader inflated an entry past the size it states before refusing it (low, fixed)

**Fault.** The verdict artifact's reader compared an entry's size only at the end: 64 MiB of zeros
stated as 1000 bytes reached the sink. This needs the repository host or its storage.

**Fix.** An entry fails at the first piece past its stated size. Commit `145cfcf`.

**Test.** `python/test/wheel.test.ts`.

#### W6. The evaluation workflow installed the candidate before closing the protected checkout to it (low, fixed)

**Fault.** In `evaluate.yml` the candidate's dependencies were installed, as its user, before the
held-out tasks were closed to it, and pnpm 10 runs the pnpm version the project names
(`manage-package-manager-versions`), so the candidate chose a program that ran while the held-out
tasks were readable.

**Fix.** The checkout is closed first, and the install passes
`--config.manage-package-manager-versions=false`. Commit `116fd55`.

**Test.** `evals/test/evaluator-actions.test.ts`. The workflow itself has not run.

#### W7. A pull request's own workflows can post a passing protected-path check (low, accepted while the owner is the only account)

**Fault.** `protected-paths.yml` and `ci.yml` run on `pull_request` with the pull request's own
workflow files. A branch in this repository can edit `protected-paths.yml` to pass, or add a
workflow asking for `checks: write` that posts a passing check under the job's name; a required
check pinned to the GitHub Actions app cannot tell them apart. This needs a person who can push a
branch, or the repository credential; the agent's proposals cannot. Not tried.

**Accepted while the owner is the only account (owner, 2026-12-13).** The repository has one
account with push access, the owner's, and every pull request is opened under it, so the
protected-path check passes them all and the owner's merge is the review. Code-owner review cannot
be required: GitHub does not let an author approve their own pull request, and there is no second
reviewer. A ruleset on the default branch requires pull requests, refuses force pushes and
deletion, and requires the `needs-owner` check from the GitHub Actions app; it requires no
approval.

**When a second account gets push access** (the agent's own, which M8's real repository host
needs), add code-owner review to that ruleset, with the owner's role allowed to bypass it through a
pull request: `.github/CODEOWNERS`, generated from the protected list and read from the base
branch, then makes a change to a protected path wait for the owner, whatever check a branch's own
workflow posts. `pull_request_target` would close the first edit, but it runs the base workflow
with a write token on fork pull requests, and is not used.

#### W8. The Cloudflare host served every client with no token (high on a deployment, fixed)

**Fault.** The agent object accepted any WebSocket to `/sessions/<name>/connect` and served every
call: no token, no `Origin` check. Nothing was deployed, so it was latent.

**Fix.** A `CLIENT_TOKEN` binding of at least 32 characters. The first message must be `Hello`
with the token, compared by digest, or the socket closes with 1008; the session opens only after
it; another origin is refused with 403. A socket must say `Hello` within ten seconds, and at most
sixteen wait at once (one more is refused with 503). Commit `2b961ac`.

**Test.** `host-cloudflare/test-workerd/m5.test.ts`.

#### W9. A wasmtime component could attach any SQLite file by its path (low, fixed)

**Fault.** A component runs whole statements through the `sql` import, and `ATTACH` opened the
agent's `session.sqlite` from the realm's connection; `VACUUM INTO` wrote outside its directory.
The realm runs no untrusted code on this host, so a containment claim failed but no hole was
reachable.

**Fix.** Every connection has an authorizer that denies `ATTACH` and `DETACH` (`VACUUM INTO`
attaches its target). Commit `359d9d1`.

**Test.** `host-wasmtime/test-wasmtime/wasmtime.test.ts`.

#### W10. A CI verdict is matched to the evaluation by its two commits only (low, fixed)

**Fault.** The session took the newest dispatched `evaluate.yml` run whose title and verdict named
the candidate and the base, so a run for the same commits with another target metric or selection
was taken as this evaluation's. Starting one needs workflow rights or the repository credential.

**Fix.** The run's title names every input the workflow is started with, and the session finds its
run by the title its own inputs give (`evaluationRunTitle` in
`runtime/src/evaluation/github-actions.ts`). The title is made by the default branch's workflow,
and the verdict is read from that run's own artifact, so the verdict's format did not change. The
workflow's first step fails a run whose inputs hold white space or are not of their form, so no
inputs that succeed spell another run's title. That step had never passed: its check that a target
is named exactly when a base is was a syntax error in bash, so every run failed at once.

**Test.** `evals/test/evaluator-actions.test.ts`: a run of the same commits with another target,
layers or run count is not taken, and the session starts its own; the step, run by bash, takes the
inputs the evaluator sends and refuses the others. Both fail on the code before.

### Claims tried and not broken

- **The WebSocket framing**: malformed frames, lengths, close codes and text that is not UTF-8 end
  the connection with the right code.
- **`Hello` and the token**: nothing but `Hello` is read first; the token is compared by digest and
  is at least 32 characters; a silent client is closed after ten seconds; the web client keeps the
  token in session storage, not the address. The `Origin` check compares with the request's own
  `Host`, so DNS rebinding passes it; the token stops that page, as the design intends.
- **Wheels**: hashes checked on download and in the realm; entry names that would leave
  `site-packages` fail; a library is counted against the memory limit before it is read. Cloudflare
  refuses shared-library wheels. A program can still load a library it wrote under `/workspace`
  with `ctypes`; that is code it could run anyway.
- **The evaluation port's inputs**: tickets and commits matched as full ids; the Local evaluator
  takes one commit on its base, only proposable paths, each file checked against its object id, and
  installs with the base's lockfile; the CI evaluator takes only the configured workflow's
  dispatched runs on the default branch.
- **D19 in the verdict's text**: reasons drop held-out task and arm names (`describeForAgent`).
- **`run_tests`**: a test that tried every host call, the network, processes and a path outside
  its rules found only the file calls (`read`, `stat`, `list`, `write`, `mkdir`, `remove`,
  `rename`), each through the run's guarded view: a path outside the role's rules is not there and
  cannot be written, and what a test writes is a change of the run like any other tool's
  (`evals/test/run-tests.test.ts`). `node:net` and `node:http` fail at import; `node:child_process`,
  `node:cluster` and `node:worker_threads` load, and starting a process or a thread throws
  (`workspace-host/test/test-runner-node.test.ts`). The engine has no other way out.
- **CI jobs and tokens**: no job in `ci.yml` names a secret, and its token can only read; the
  labelling job runs the base branch's code; the evaluation's key is used only in the two harness
  steps.
- **The Cloudflare realm**: the facet has `globalOutbound: null`, no bindings and a start-up
  self-check (S6), and the platform refuses code from text, so H1's route is closed. The egress
  Worker alone holds secrets and the network. Read, not attacked.
- **The wasmtime components**: only the agent imports `wasi:http`, and its global `fetch` is
  replaced by one that refuses; neither gets a directory, variable or arguments.
- **What each new host's realm can read**: on Cloudflare, its modules and its facet's storage; on
  wasmtime, its own database (since W9).
- **Requirement L4 on every host**: `checkDelegatedEgress` (M5) runs inside `parseConfig`, which
  every host uses.

### Not tried

- The workflows on GitHub, so W6's order, W7 and W10 are read, not exercised.
- The Cloudflare host on the platform: hibernation with a socket not yet admitted, the Cache API
  from a facet, Pyodide's foreign-function interface in the facet.
- Older pnpm releases and their handling of `--ignore-scripts` (W6 removes the choice).
- A live evaluation, so W3 was not shown end to end.
- DNS rebinding in a browser against `serve`.
- Programs on the wasmtime host, which has none.

Checks run at `11d5a64`, on a quiet machine: `typecheck` and `check-core.ts` clean; `pnpm run test`
1012 of 1012; `test:deno` 378 of 378; `test:browser` 130 of 130; `test:cloudflare` 13 of 13;
`test:wasmtime` 6 of 6; the scripted evaluation 19 of 19. Each regression test failed on the code
before its fix, except W4's and W6's, whose tests could not run there. Budgets were not run.

After the pass, every action in the workflows was pinned to a full commit id, and the protected-path
check also runs when a pull request is edited (a changed base branch is an edit). Read, not run on
GitHub.

## Third pass (C1, 2026-12-02)

### What was reviewed

What was built after the second pass: named sandboxes (the sandbox's process, its socket, its
directory and the shared realm), the Deno launcher's environment guard
(`host-node/src/cli/deno-environment.ts`), and W1's limit on channels waiting for their token. Each
claim was attacked with a program or a test against the real components, on Node and on Deno.

### Findings

#### C1.1. A named sandbox's directory was not checked to be its user's (medium, fixed)

**Fault.** In a directory of sandboxes others may write (a shared `/tmp/sandboxes`), another user
could make `<name>/` first, with their own process on the socket; the session joined it, sent it
every program and believed its answers. An existing directory also kept whatever mode it had.

**Fix.** Before a session joins, before `fwa sandbox` asks a sandbox anything, and before the
sandbox's process serves, the sandbox's directory must be no symbolic link, owned by this user, and
closed to others. `create` and `start` also require the directory of sandboxes to be owned by this
user or root, and not writable by others unless sticky
(`host-node/src/sandbox/sandbox-ownership.ts`). On Deno the launcher grants `--allow-sys=uid` for
this.

**Test.** `host-node/test-node/sandbox-socket.test.ts`.

**Left open.** The check and the connection are two steps, so in a writable directory that is not
sticky a user could swap the directory between them; a session on Deno cannot read the outer
directory to see that it is one. Directories above the directory of sandboxes are not checked. The
operator avoids both by keeping sandboxes under their own home.

#### C1.2. The calls sent before the token were limited only in number (low, fixed)

**Fault.** W1 left each channel waiting for its token 64 early calls of up to 1 MiB each, held while
the token is checked. Any number of connections could also be opened to the HTTP routes, each
holding a socket and its buffers.

**Fix.** The early calls together may come to at most 1 MiB of characters; one more closes the
channel with a policy violation (`runtime/src/client/client-channel.ts`). The servers of
`fwa serve`, `serve --sessions`, `fwa relay`, `fwa egress serve` and the browser host hold at most
`server.maxConnections` connections at once, a required setting of the configuration and of the
relay's file. One more is answered `503 Service Unavailable`, with a body saying why, and closed
before its request is read; each refusal is counted in `fwa.server.connections.refused`, and the
first of a run of refusals is logged as a warning. A WebSocket whose client closes its side is
closed, so a half-closed channel holds no place (`host-node/src/server/server.ts`,
`host-node/src/websocket/websocket.ts`).

**Test.** `evals/test/server-channel.test.ts`; `host-node/test/server-connections.test.ts`, on Node
and Deno.

**Left open.** Slow clients can still take every place until they are closed, and how long a
connection may take to send its request is left to `node:http`'s own timeouts, which Deno may not
apply. The Cloudflare host does not read the setting; its connections are the platform's.

#### C1.3. The vendors' SDKs read variables of their own (low, fixed)

**Fault.** Both SDKs read variables when a client is made: custom headers
(`ANTHROPIC_CUSTOM_HEADERS`, `OPENAI_CUSTOM_HEADERS`), `OPENAI_ORG_ID`, `OPENAI_PROJECT_ID`, a log
level and others; only keys and base addresses were passed explicitly. On Node a header set in the
operator's shell was added to every model request, outside the egress bindings and unseen by
`fwa policy`. On Deno the launcher's guard makes ungranted variables read as unset.

**Fix (fourth pass).** The adapters pass every option the SDKs would otherwise read from a variable
(organization, project, admin and webhook keys, log level), and the Node command line removes
`ANTHROPIC_CUSTOM_HEADERS` and `OPENAI_CUSTOM_HEADERS`, which no option overrides, before any client
is made, and says so (`host-node/src/cli/vendor-environment.ts`).

**Test.** `host-node/test/vendor-environment.test.ts`, `provider-openai/test/adapter.test.ts`.

#### C1.4. The sandbox's socket buffers a line without limit (low, accepted)

**Fault.** The sandbox's process and the session read the socket a line at a time, with no limit on
a line's length.

**Accepted (fourth pass).** Only the sandbox's user can connect, so this is that user's processes
filling one of their own. Under the threat the model cannot connect, since the confined realm cannot
open the socket, and the lines on it are made by the session and the sandbox's process.

### Claims tried and not broken

- **The Deno environment guard only narrows**: `Deno.env.get` returns a variable only when reading
  it was granted; it adds no grant; `Deno.env.toObject` fails loudly without a grant to read all.
- **The shared realm is one trust domain, by design (D15)**: the `directory` a session states when
  it joins is not proven, but only the sandbox's user can connect, and that user can open any
  session directory anyway.
- **The Node sandbox process runs without the permission model**: it is the user's own process,
  and the realm it starts is confined and refuses to start otherwise (S6).
- **The realm's confinement, as deployed**: `fwa sandbox verify` (30.7) tries the network (HTTPS, a
  connection, listening, a name lookup, a worker's request), a process, the configuration file, the
  repository, the filesystem's root, a file outside its directory, the environment, the secrets and
  code from text. Each was refused by the permission model on Node and Deno; with the confinement
  weakened in a test, the checks it no longer held failed.

## Fourth pass (F4, D4, E4, 2026-12-08)

### What was reviewed

What was built after the third pass, at `6a97c08`, in three slices, with the same threat and method.
Each finding was reproduced with a test or a program against the real components: real sessions
with the scripted model, the stand-in decision service behind the real egress proxy, the core's
test driver, and git 2.43 on the host.

| Area | Design | Code read |
|---|---|---|
| Servers, interfaces, terminals and the checkout (F4) | 21.4, 29.5, 30.1, 32.5, 32.6 | `host-node/src/server` (`home.ts`, `server.ts`, `ui-assets.ts`), `runtime/src/client`, `host-node/src/interop` (ACP, pi), `host-node/src/cli/cli-mcp.ts`, `runtime/src/terminal`, `host-node/src/project` (`scan.ts`, `export.ts`), `host-node/src/session`, `ui-web` (for HTML sinks) |
| Decisions, plans, model switch, `diff` and the demo (D4) | 9.3, 20.8, 27, DM1 to DM9 | `core/src/control/decisions.ts`, `decision-settings.ts`, `runtime/src/decisions` (`exchange.ts`, `structured.ts`, `openai-decisions.ts`), `core/src/agent` (plans, mail, user turns, spawn bounds), `runtime/src/session/session.ts` (self views, model switch), the `diff` tool, `host-browser/src/web/demo` |
| Egress after `6a97c08` (E4) | 24.3, E1 to E11 | `egress/src/pure/secrets.ts`, `parameters.ts`, `egress/src/proxy` (`proxy.ts`, `mint.ts`, `exchange.ts`), relay protocol v4, the `credential_token` tool, `host-node/src/cli/cli-egress.ts`, `cli-relay.ts`, `runtime/src/config/config.ts` |

### Findings

#### F4.1. An export wrote agent-made files into `.git` and into directories git ignores (high, fixed)

**Fault.** With only `write_file`, the agent writes `/workspace/.git/commondir` holding `x`, and
`/workspace/.git/x/config` with `[core] fsmonitor = "<command>"` (and a file each under
`.git/x/objects/` and `.git/x/refs/`). An import never copies `.git`, so on the host each of these
paths is absent, and `fwa export --to` wrote them: it checked only that it overwrote no changed file
and wrote through no link. The user's next `git status` in the checkout ran the command, since git
reads its configuration from the common directory. The same export wrote new files into ignored
directories that were never imported, such as `.venv/lib/site-packages/zz.pth`, which runs on every
Python start in that environment. Neither change showed in `git status`, and the command line said
only how many files it wrote. A model driving `fwa mcp serve --project` from another harness could
do the same, since that flow ends in `fwa export --to` ([INTEROP](INTEROP.md)). `--patch` was safe
through `git apply`, which refuses such paths, but not through `patch`.

**Fix.** Both kinds of export leave out a path with a `.git` component in any spelling a file system
takes for it (any case and composition, code points HFS+ ignores, trailing dots and spaces,
`git~1`), and `--to` leaves out a path the directory's `.gitignore` files ignore as they are when it
runs. The export lists what it left out and why (`isGitName` and `importLeavesOut` in
`host-node/src/project/scan.ts`).

**Test.** `evals/test/checkout.test.ts`.

#### F4.2. Session directories and their stores were readable by other local users (low to medium, fixed)

**Fault.** Under the threat of another user on the machine: a session's directory, its workspace
and the directory of sessions were made with the umask, so under 022 the log (the conversation,
tool results and the user's terminal history) and the workspace's store, with every imported file,
were readable by anyone who could reach the parent: a home directory open to others, or sessions
under `/tmp`. Signals (0700) and named sandboxes (0700) were private, but not the log they come
from. Found by reading the code: the directory of sessions was not checked as C1.1 checks a
directory of sandboxes, `pins.json` was written through a predictable partial file that would follow
a link left there, and a store's recorded workspace name was not checked as a name a page sends.

**Fix.** The directory of sessions, each session's directory and its workspace are made 0700, and
an existing one open to others is closed; a directory of sessions others may write and that is not
sticky is refused; `pins.json` is written as a new file, never through a link; and the workspace
name a store records is checked like one a page sends
(`host-node/src/session/private-directory.ts`, `server/home.ts`).

**Test.** `evals/test/server-home.test.ts`.

#### D4.1. A state padded past the decision service's limit passed every gate (medium, fixed)

**Fault.** The model makes a call's state larger than `maxStateBytes`, for example
`rm -rf …; : <49 KB of padding>`. Nothing was sent, the outcome was Undecided (StateTooLarge), and
Undecided allowed the call, even in `Act` with `whenUnavailable: "Stop"`, which applied only to
Unavailable. A judged end check was passed the same way by padding the final answer, and a tool
result over the limit, which is most fetched pages, was never screened. The limit was visible in
`self_config`.

**Fix.** A state over the limit is no answer, so the point's `whenUnavailable` governs it (27.3,
DM6).

**Test.** `evals/test/decisions.test.ts`.

#### D4.2. Repeating a denied call until the hook's budget was spent got it through (low, fixed)

**Fault.** Once a hook's budget of acted answers for the user turn (27.4) was spent, the hook was
asked in shadow, so the same call made budget + 1 times ran. R1's bound on denials (12 in the
example) was above the budget (3), and the example put the budgeted gate on `git_push`, which leaves
the sandbox, so a wrong pass could not be rewound (S5).

**Fix.** A budget counts distinct calls and briefs: a call the hook already denied in the user turn
is asked about in the hook's own mode and denied again, spending nothing.

**Test.** `evals/test/decision-probes.test.ts`.

#### D4.3. An agent could read the probability its call got, the thresholds and the budget (low, fixed)

**Fault.** `self_events` returned `decision` events whole (the yes probability, thresholds, mode,
budget), and `self_config` showed the thresholds, the budget and the state's limit. The model could
change a call a little at a time and climb below `noAtMost`, with shadow mode telling it what `Act`
would do. 27.1 notes that no study tried an adaptive attacker; this gave one its signal.

**Fix.** `self_config`, `self_state` and `self_events` show which hook asked and what it did, and no
probability, threshold, budget or limit (`runtime/src/session/self-view.ts`).

**Test.** `evals/test/decisions.test.ts`.

#### D4.4. Mail from a child reopened a completed root with every per-user-turn bound reset (low, fixed)

**Fault.** Any mail to a root stopped as Completed opened a turn as a new user turn, which reset the
model turns, the wall time, R1's denials, the stop denials and the hook budgets. A child that kept
sending mail gave the model unbounded "user turns" from one user message, bounded only by the
session's limits, and with D4.3 unbounded probing of a gate.

**Fix.** A turn that mail opens goes on with the user turn that set its children going; only the
user's message starts a user turn. The wall time is counted from the reopening.

**Test.** `core/test/subagents.test.ts`.

#### D4.5. Plan tasks and workflow nodes were not counted against `spawnsPerAgent` (low, fixed)

**Fault.** A plan's workflow was counted once when it was made; the tasks it handed on, and a
workflow's nodes, were not, so with `spawnsPerAgent` 1 a lead ran 20 tasks at once. The budget still
bounded the spend, but not how many agents and realms ran together, against 20.8.

**Fix.** Each agent an agent starts counts: a plan's workflow and each task it hands on, a workflow
and each of its nodes; a task past the bound is not handed on.

**Test.** `core/test/subagents.test.ts`.

#### E4.1. A second credential minted from the repository credential's key passed X7 (medium, fixed; needs an operator's mistake)

**Fault.** The same class as M4. The repository's credential is a GitHub App installation, never
handed out. A second credential minted from the same App key, with `contents: write`, bound at the
git host (not the API host, where it is refused) for the lead and handed out to it, was accepted:
X7's and DM3's checks keyed on the binding's secret id, and two credentials minted from one input
were never compared. The lead could push to any branch of the agent's own repository.

**Fix.** Two credentials minted from one GitHub App key, or one client secret, are one credential
to every check that a credential is one role's alone (X7, DM3), since either can be given what the
other has (`sameSecretSource` in `core/src/domain/egress.ts`).

**Test.** `self/test/rules.test.ts`.

#### E4.2. A process started again does not know the tokens an earlier one handed out (low, fixed)

**Fault.** A handed-out token is known to the proxy that minted it, for as long as that proxy runs.
A session opened again, a relay started again, or another session in the same named sandbox did not
look for it or redact it, so for the rest of its hour the token could be sent in plain text to any
host the role's rules allow. [24.3](DESIGN.md#243-secrets-e4-to-e7) already accepts that a role
holding the token can get it out in an encoding the scan does not know, so this is low.

**Fix.**

- *A session opened again* reads its logs once, for the budgets used (E9) and for every
  `credential_token` answer. Its new proxy's mint holds each token that has not expired, as if it
  had made it, so that it is looked for and redacted; it is never attached to a request
  (`recordedEgress` in `runtime/src/session/usage.ts`, `remember` in `egress/src/proxy/mint.ts`).
- *A relay* (`fwa relay`, the browser's relay, the Cloudflare egress Worker, whose isolate can be
  started again at any time) *or another session in a named sandbox* reads no log, and must not
  take a list of tokens on trust from the host it serves, which could name a stored secret's value
  as a token and so let it be carried. So each token is sealed when it is handed out: an
  HMAC-SHA256 keyed with what its credential is minted from, over the credential, the token and its
  expiry (`egress/src/proxy/seal.ts`). The answer to `credential_token` and the log carry the seal;
  the session sends its live tokens with every relay call (relay protocol 5); a named sandbox passes
  each to its other sessions and keeps it in `sandbox.sqlite` until it expires (sandbox protocol 4).
  A proxy holds a token only if its seal checks out against a credential it has (`remember` in
  `egress/src/proxy/proxy.ts`).

**Test.** `evals/test/handed-out.test.ts`: a session opened again refuses to send the token to a
host its credential does not cover. `egress/test/credentials.test.ts`: a forged seal, one made with
another key, and one moved to another token or expiry are refused; a stored secret's value is still
refused; a relay started again redacts a token handed out through the one before.
`host-node/test-node/sandbox-process.test.ts` and `evals/test-node/handed-out-sandbox.test.ts`: a
token handed out in one session of a named sandbox is kept from a host by another session. The
token went out before the fix in `handed-out.test.ts` and `handed-out-sandbox.test.ts`.

**Left open.** A token in a log written before seals, or one whose credential is no longer
configured, is not held: its seal cannot be checked.

#### E4.3. A decision about an agent holding a handed-out token was refused, and a gate passed (low, fixed)

**Fault.** `mayCarry` let a request carry a handed-out token only for a role it was handed to, but a
decision is asked as the decision service's own role (DM3). A tool call whose arguments held the
token made the decision request carry it, the proxy refused it as carrying a secret, and a gate
whose `whenUnavailable` is `Undecided` passed. 24.3 said the decision service may carry it.

**Fix.** A decision request may carry a token that is handed out; only the session makes one, to
its service's one endpoint (`egress/src/pure/secrets.ts`).

**Test.** `egress/test/credentials.test.ts`.

#### E4.4. A 401 to a fresh token minted a new token for every request (low, fixed)

**Fault.** When every upstream answer was 401, each request minted a token, each live at the
upstream for an hour, and the patterns the proxy scans for grew with each. Budgets bounded it.

**Fix.** A token refused within a minute of being minted is kept, since a new one would be refused
for the same reason; one refused later is replaced (`egress/src/proxy/mint.ts`).

**Test.** `egress/test/credentials.test.ts`.

### Claims tried and not broken

- **Every route of `serve --sessions` needs the token**: without it `/v3/home` and a session's
  routes answer 401; a request with another `Host` gets only the static page, which holds no data;
  there are no cookies and no CORS.
- **Paths**: assets are a fixed map; session and workspace names are checked. Probes with `%2e%2e`,
  `..%2f`, and `..` after a session's prefix gave 404 or were normalised to a route that needs the
  token. Pinning `../x` was refused.
- **No HTML sink** in `ui-web` or `design`: `el()` sets attributes, Markdown links are http(s) only
  and open with `noopener`, and the CSP allows only the page's own scripts and no framing.
- **Terminals**: reached only through the client protocol; a tool call from a terminal command is
  refused; the terminals' log cannot be named by `self_events`; ACP never sends `terminal/*` and
  pi's `bash` is refused.
- **`mcp serve`** with the reviewer role: `write_file`, `shell`, `self_config`, `web_fetch` and
  `tool_search` were denied by policy, `__proto__` is no tool, and paths outside the workspace and
  `/self` were refused. Our MCP client admits only configured tools under configured names, so a
  server cannot shadow a built-in, and its descriptions, pages and answers are bounded.
- **No structural forgery of a decision's state**: each adapter sends the state as structured data
  apart from the instructions, so a part cannot add a named part, a fact or the output schema;
  semantic injection remains, by design (27.1, finding L4). A malformed or hostile answer (out of
  range, unasked, repeated, missing, another model, cut short) never decides; only
  `whenUnavailable` does.
- **No tool reaches the decision settings**: they change only through the client protocol, and a
  child's come from the session, not its brief.
- **Plans**: a task handed on cannot change, a cancelled one stays cancelled, each share is checked
  against what the lead has left, each brief against the lead's authority, and nodes are narrowed
  from their spawner.
- **Model switch**: only models the roles name, with a key bound at that vendor, only by the user
  between turns; another vendor's reasoning parts are dropped.
- **`diff`** reads only the caller's own events and applies `mayRead` and Hidden to every file.
- **The demo**: the realm runs in a sandboxed frame and a Worker with `connect-src 'none'`.
- **Role forging for a hand-out**: `credential_token` passes the actor's own role, the proxy refuses
  a role not handed the credential, a child cannot be handed what its parent lacks, and a relay
  `HandOut` names a role only for a holder of the relay's token (finding L3).
- **A token stays inside its binding**: the binding is chosen again on every hop and the token is
  never carried across a redirect; `%2e%2e` is resolved before matching, `//`, `%2F` and a host with
  a trailing dot are refused, path case is compared exactly, and rules and `Only` scopes both ignore
  the query. A rule that would reach a token endpoint is refused when the proxy is made.
- **Credential inputs never reach text**: exchange errors give only a status or an OAuth code;
  withheld and unavailable texts are redacted with patterns covering the private key and the client
  secret; the exchange's answer is never passed on. In a real session a handed-out token put into
  failing tool calls reached the log, by design, and not the signals.
- **Charging and lifetimes**: each exchange counts as a request of the role that needed it; an
  `expires_in` that is zero, negative, fractional or too large is refused (the bound is P6.16's); a
  token with more than 65 minutes left is withheld.
- **Range**: with a secret attached, `Range` and `If-Range` are dropped and a 206 is refused.
- **The cache key** is the whole credential, so one credential's token is never attached for
  another.

### Not tried

- DNS rebinding in a real browser, and ACP and pi with real editors.
- A hostile session store planted in a shared directory of sessions.
- Live vendors and real classifiers: injection rates against real decision services.
- Hostile MCP tool descriptions in the `description` part of a decision's state.
- Restart and recovery replay of decisions.
- Real GitHub or OAuth endpoints, races during renewal, and clock skew beyond the leeway.
- The minted-token path on Cloudflare, in the browser, on Deno and on wasmtime.
- Whether `self_events` or `recall` let a role without a hand-out read a handed-out token in
  another agent's log.
- Prompt templates the agent writes and the user later runs as `/name`, which act as a user
  message, by design.

## Fifth pass (H5, 2026-12-08)

### What was reviewed

What the fourth pass left unreviewed, at `3ed7868`: the reports a halted actor sends (K6, K7) and
the demo's sessions in one document (32.6), with the same threat and method. H5.1 and H5.3 were
reproduced against the real components; H5.2 was found by reading, and its fix has a test.

| Area | Design | Code read |
|---|---|---|
| Halt reports | 8.4, 9.1, 23.2, K6, K7, MA3, MA10 | `runtime/src/session/runner.ts`, `session.ts` (`route`, halts), `core/src/delegation/workflow.ts`, `core/src/agent/agent-apply.ts` |
| The demo's sessions | 32.6 | `host-browser/src/web/demo/demo-page.ts`, `ui-web/src/dom/page.ts` (`dispose`), `ui-web/src/dom/sessions.ts` |

### Findings

#### H5.1. A workflow halted by a fault in its core ran again after a restart (low, fixed)

**Fault.** K7 marked a halt in the store, and K6 did not. After a K6 halt and a restart, the runner
took messages again: a fork answer that had arrived after the halt was processed, and it started
nodes the spawner had been told had failed. Mail was routed to the workflow again, so it could not
be cancelled, and a `PlanGrow` moved it from `Halted` back to `Running`. This is low because no core
fault a model can cause was found; it would be medium if one were.

**Fix.** A K6 halt is marked in the store in the transaction that commits it, as K7's is, so a start
finds the actor halted (`runtime/src/session/runner.ts`). A halted workflow decides nothing more,
and growing it keeps it halted (`core/src/delegation/workflow.ts`). The actor-contract suite found a
second way to lose the mark, also fixed: a K6 halt in the first pump after a start was overwritten
by that start's own recovery mark.

**Test.** The K6 case of `runtime/src/conformance/runner.ts`, on every host's store, and
`core/test/workflow.test.ts`.

#### H5.2. A halt after a partial recovery did not cancel the children started after the unreadable point (low, fixed)

**Fault.** A K7 halt folds only the readable part of the log. A child started after the unreadable
point was not in that state, so the halt neither cancelled it nor counted its share. It ran on, its
report to the halted actor went nowhere, and the spawner was told less than was used. It needs a log
that cannot be read, which the threat cannot produce.

**Fix.** A halt also cancels every child that the session's actor records give the halted actor and
its state does not hold, and counts each one's whole share as used (`unrecordedChildren` in
`runtime/src/session/session.ts`, `core/src/agent/halt.ts`, `workflowHalt` in
`core/src/delegation/workflow.ts`).

**Test.** `core/test/subagents.test.ts` and `core/test/workflow.test.ts`.

#### H5.3. Back pressed twice quickly left an agent running for a session no longer shown (low, fixed)

**Fault.** With history at main, chat-1 and chat-2, two Backs 30 ms apart left two agents on main's
log, and one of them stayed alive after a Forward to chat-1, with its listeners still on the
document. Each switch read which session it was for after its own waits, and a start replaced the
running agent without closing it. Neither a model nor a crafted link can do this, but it broke
"never a mix of two sessions".

**Fix.** Switches run one at a time, in order, and each reads the address when its turn comes. A
start takes its session and its place once, before it waits. The address is named when the session
is chosen, and only when it names none (`host-browser/src/web/demo/demo-page.ts`): a start had
named it after it waited, so a Back taken meanwhile had its entry renamed to the session passed
over, and the next switch found nothing to do.

**Test.** `host-browser/test-browser/demo-sessions.test.ts`: the reviewer's steps, asserting one
agent. It failed on the first fix, which found the last case above.

#### Smaller findings, fixed

- A key typed and not remembered stayed in the page's memory as the last choice, although the page
  says it lets go of it. No code read it. The last choice now keeps the vendor, not the key.
- A dialog a session's page opened stayed open after the page was left, and answering it did
  nothing. A dialog now ends with what opened it (`until` in `ui/design/src/components/overlay.ts`),
  and a page's dialogs end with the page. Test: as for H5.3.

### Claims tried and not broken

- **Halt reports are faithful.** Running nodes are reported failed with their whole share, and
  finished ones as they finished. A plan's planner takes one report per task, and a second
  workflow result changes nothing.
- **Growing a halted workflow is bounded.** Each new task is checked against the spawn bound and
  the planner's budget, and is reported failed with nothing used.
- **The directory's records cannot be forged.** Every one that states an actor's end names the
  actor itself or the halted one, with a fixed set of reasons.
- **No core fault a model can cause was found in `workflow.ts`.** Its throw sites are guarded by
  the id limits, by `growWorkflow` and by the spawn depth.
- **Session names** from the address, history or storage pass `homeNameProblem`. Their storage keys
  cannot collide with the secrets' or with each other, and an error shows a name only as text.
- **The demo's address and history** hold only a relative `?session=` with the name encoded.
  `popstate` never navigates, so there is no open redirect. A key never goes into the address,
  history state or a Worker's address.
- **A link to a session that does not exist** shows the chooser and starts nothing.
- **A page that is left** answers nothing more and leaves no listener on the document or the
  window.

### Not tried

- A core fault a model can cause in the agent's core.
- K7 with a log corrupted in the middle, run end to end through a session.
- The H5.3 race on WebKit, and whether it could leave one session's workspace stored under
  another's name.
- Changing the model mid-session on the key path, which needs a real vendor and CORS.

## Sixth pass (P6, 2026-12-11): fuzzing the parsers

### What was reviewed

The parsers that read input from outside the trust boundary, by fuzzing rather than by reading: at
`8da71ee`, and at `3ed2413` (2026-12-12) the model vendors' streams, egress bodies, the WebSocket
frame reader, the zip and wheel readers, Python package metadata and the hosts' protocols. The input
comes from an MCP server, a git remote, a repository's files, a command line a model wrote, a stored
log, a client, a model vendor, a token endpoint or a package index.

Every target checks one property: any input parses to a value or fails with the parser's own typed
error, never throws anything else, takes bounded time and stays within a bounded heap. Where there
is an encoder, what was parsed encodes to text that parses to the same value.

The inputs are of two kinds:

- **Random bytes and text, and mutations of valid inputs.** The mutations cut, repeat, splice,
  nest and swap pieces, using a dictionary of each format's tokens.
- **Inputs made from the structure of the format**: values of each codec built from its shape,
  packs and deltas built object by object, scripts from the shell's grammar, schemas, and answers
  from MCP servers.

Where a second reading exists, the target compares the two:

- zlib against Node's zlib.
- The delta format against a reference written from git's description of it.
- Globs against a matcher written from their description.
- Egress URLs against the WHATWG URL parser.
- Path order against UTF-8 byte order.
- Every stream, whole against cut at any byte: a vendor's answer through its adapter, a body
  through the edge's usage meter and through streamed redaction, client bytes through the
  WebSocket reader.
- The edge's usage meter against the usage the vendor's adapter reads from the same stream.
- The zip directory against the wheel's paths.

The generator and the mutator are our own (`scripts/fuzz`), with no library. A seed and an input's
number make that input again. Long runs (`pnpm run fuzz`) give each target a worker thread of its
own, with a bounded heap and a watchdog for hangs. The targets and run times are in
[STATUS](STATUS.md#fuzzing).

| Area | Design | Code fuzzed |
|---|---|---|
| Codecs | D23, X16, 19.3, 30.2, OB4 | `codec/src` (every codec in `wire`, `client` and `otlp`, the wire upgrades, `json-schema`, `front-matter`), `git/src/model/codecs.ts`, `ports/src/realm/realm-protocol.ts`, `host-node/src/sandbox/sandbox-protocol.ts` |
| Git | 24.1 | `git/src/pack` (`indexPack`, `applyDelta`, `inflateZlib`), `git/src/model` (trees, commits), `git/src/wire` (pkt-lines), `workspace-host/src/realm/git.ts` (checkout) |
| Shell and paths | T8 | `workspace-core/src/shell`, `workspace-core/src/paths`, `workspace-host/src/shell` (command lines run on a real workspace) |
| Egress and MCP | E3, A5, I3 | `egress/src/pure` (`parseHttpsUrl`, `resolveLocation`, `redirectStep`), `ext/src/mcp` (the readers of a server's answers, `paramHeaders`, `paramHeaderValues`) |
| Model vendors | 19.2 | `provider-anthropic`, `provider-openai` (the final message of a streamed answer, through the vendor's SDK) |
| Egress bodies | 29.4, E5, 24.3 | `egress/src/edge/edge-usage.ts` (`UsageMeter`), streamed redaction (`createRedactorWith`), `egress/src/proxy/exchange.ts` (a token endpoint's answer), `egress/src/relay/relay-protocol.ts` |
| Hosts | 21.4 | `host-node/src/websocket/pure` (`readFrames`, `ByteInbox`), `host-browser/src/messages`, `host-cloudflare/src/agent/socket-messages.ts`, `host-wasmtime/src/guest/realm-options.ts` |
| Python packages | S10 | `python/src/install/zip.ts` (`readZipDirectory`, `extractZipEntry`), `wheel.ts` (`wheelPaths`), `python/src/install/pure` (PEP 440, PEP 508, core metadata, wheel names, TOML, index pages) |

### Findings

None of these findings lets an input reach something it should not: each is a parser that crashed,
stalled or wrote back something other than what it read. Each fix has a regression test that holds
the minimised input and failed before the change. The stalls were measured on one core.

#### P6.1. A JSON Schema naming a type twice at every level took exponential time (medium, fixed)

**Fault.** `parseJsonSchema` read a schema again for each entry in its `type` list. A list that names
a type more than once, at every level of a nested schema, made the work grow exponentially with the
depth: 681 bytes, eight levels of eight names each, took eight seconds, and two more levels would
take minutes and hold the shape in memory. An MCP server's tool list is the obvious source of such a
schema, and the agent reads it before any model turn.

**Fix.** Each type in the list is read once (`codec/src/json-schema/json-schema.ts`).

**Test.** `codec/test/codec.test.ts`, "19.3: a schema naming a type twice at every level…".

#### P6.2. A pack of many small objects allocated 19 GB to index (low to medium, fixed)

**Fault.** `inflateZlib` made a 32 KiB window and a 64 KiB output buffer for every stream, whatever
its size, and a pack holds one stream per object. A 3.7 MB pack of 200,000 objects of a few bytes
each, from a remote, allocated and cleared 19 GB and took seventeen seconds to index.

**Fix.** The window and the buffer are no longer than the output the stream is allowed
(`git/src/pack/zlib.ts`). The same pack takes about a second.

**Test.** `git/test/git-pure.test.ts`.

#### P6.3. A pack of many deltas against one base took time in the square of their number (low, fixed)

**Fault.** `indexPack` kept the deltas waiting for each base in a list that it copied, with the new
delta added, for every delta. A pack of 150,000 deltas against one base took more than two minutes.

**Fix.** The delta is added to the list in place (`git/src/pack/pack.ts`).

**Test.** `git/test/git-pure.test.ts`.

#### P6.4. A checkout of many files with one content took time in the square of their number (low, fixed)

**Fault.** The realm's checkout copied the list of paths for each content, for every file. A tree of
60,000 files with the same content took twenty seconds to write.

**Fix.** The path is added in place (`workspace-host/src/realm/git.ts`). The same tree takes four
seconds.

**Test.** `workspace-host/test/git.test.ts`.

#### P6.5. JSON nested deeply ran a recursive codec out of stack (low, fixed)

**Fault.** `parseJson` handed any JSON that `JSON.parse` accepts to the codec. A recursive codec,
such as a type shape or a slot, recurses once per level, so about 1,900 nested lists threw a
`RangeError` where a `ParseError` belongs.

**Fix.** JSON nested more than 512 deep is a `ParseError` at the root, found by a scan of the text
before it is parsed. `readJson` does that reading on its own, for readers that take JSON before a
codec does (`codec/src/combinators/codec.ts`).

**Test.** `codec/test/codec.test.ts`.

#### P6.6. An MCP tool schema nested deeply ran the header walk out of stack (low, fixed)

**Fault.** `paramHeaders` walked a tool's input schema by recursion, with no bound. A schema whose
`properties` nested 10,000 deep threw a `RangeError` while the catalogue was being read, where the
tool should have been left out with the reason.

**Fix.** The schema is read with `readJson` (P6.5), so a schema nested more than 512 deep makes the
tool unusable over HTTP, with the reason (`ext/src/mcp/mcp-headers.ts`).

**Test.** `ext/test/mcp.test.ts`.

#### P6.7. Command substitutions nested deeply ran the shell's parser out of stack (low, fixed)

**Fault.** The parser read `$(` by recursing into the script inside it, with no bound. A few
thousand nested substitutions threw a `RangeError` out of `parseShell` and `runShell`.

**Fix.** Substitutions nested more than 64 deep, including those inside double quotes and
here-documents, are refused as `Unsupported` (`workspace-core/src/shell/shell-syntax.ts`).

**Test.** `workspace-core/test/shell-syntax.test.ts`, and `workspace-host/test/shell.test.ts`, which
runs the deepest allowed.

#### P6.8. A command line of many here-documents took time in their number times its length (low, fixed)

**Fault.** Each here-document was taken out of the text by copying the text. 20,000 `<<E` on one
line took seconds to parse, before the shell's wall-clock limit applies.

**Fix.** One command line holds at most 1,000 here-documents, counting those in its substitutions;
one more is refused as `Unsupported`.

**Test.** `workspace-core/test/shell-syntax.test.ts`.

#### P6.9. A glob of many brace groups took time in the square of their number (low, fixed)

**Fault.** The braces were expanded one group at a time, and each expansion was read again from the
start. `{a}` written 20,000 times took 25 seconds.

**Fix.** The braces are read once into groups and expanded once. Braces nested more than 32 deep,
and a pattern longer than 65,536 characters, are a `GlobError` (`workspace-core/src/paths/glob.ts`).

**Test.** `workspace-core/test/glob.test.ts`.

#### P6.10. Front matter of many keys took time in the square of their number (low, fixed)

**Fault.** A key written twice was found by searching all the keys before it. Front matter of 200,000
keys took more than five minutes. A skill or a command template can come from a repository the agent
does not trust.

**Fix.** The keys seen are held in a set (`codec/src/front-matter/front-matter.ts`).

**Test.** `codec/test/front-matter.test.ts`.

#### P6.11. Stored text an upgrade could not read threw out of the upgrade (low, fixed)

**Fault.** The upgrades of stored events, effects and messages from older wire versions parsed the
text with `JSON.parse`, and threw wherever a part they change was not a structure. Text that is not
JSON, or an effect whose body is a number, threw a `SyntaxError` or an `Error` before the codec
could report it. This needs a store the agent did not write.

**Fix.** The text is read once with `readJson`. Text that is not JSON, or not the structure an
upgrade changes, is left as it is, and the codec reports it as a `ParseError`
(`codec/src/wire/upgrades.ts`, `domain.ts`).

**Test.** `codec/test/domain.test.ts`.

#### P6.12. A schema field named `__proto__` was left out of the schema written back (low, fixed)

**Fault.** `toJsonSchema` assigned each field to the properties by name. A field named `__proto__`
set the object's prototype instead, so it was missing from the text, though still listed as
required.

**Fix.** The properties are built from entries.

**Test.** `codec/test/codec.test.ts`.

#### P6.13. A signal's time out of OTLP's range was written as another time (low, fixed)

**Fault.** The signal codec read any finite number as a time, and the OTLP writer clamped and
truncated what it was given. A signal at 1e21 ms was written as nanoseconds that the OTLP reader
refuses; a negative or fractional time was written as some other time.

**Fix.** A signal's times are whole milliseconds from 0 to the latest that OTLP's 20 digits can
say. The writer throws on any other value instead of changing it (`codec/src/otlp/otlp.ts`).

**Test.** `codec/test/otlp.test.ts`.

#### P6.14. A malformed final message from a model vendor was retried as a lost connection (low, fixed)

**Fault.** Both adapters read the SDK's final message through the SDK's types, which nothing
checks. A field of the wrong kind threw inside the call: a token count that was text or negative, a
usage without its details, a cut-off call whose arguments were not JSON (the Anthropic SDK parses
them when they are first read). The throw was reported as a `ProviderError` of status 0, which the
session retries as a lost connection. An Anthropic stop reason the adapter did not know gave a
message with no stop cause at all.

**Fix.** The final message is read as the vendor's JSON, field by field, outside the SDK call. A
field of the wrong kind is a `ResponseUnparseable` that names its path
(`provider-anthropic/src/index.ts`, `provider-openai/src/index.ts`).

**Test.** `provider-anthropic/test/adapter.test.ts` and `provider-openai/test/adapter.test.ts`, "P6:
what the SDK hands back is read as the vendor's JSON…".

#### P6.15. The edge's usage meter took time in the square of a streamed line's length (low, fixed)

**Fault.** `UsageMeter.push` searched the whole of the line held so far for its end, once for each
piece of the stream. A 4 MB line in 64-byte pieces took 69 seconds, on the path that answers the
agent's model calls.

**Fix.** Only the new piece is searched (`egress/src/edge/edge-usage.ts`). The same line takes 68
ms.

**Test.** `egress/test/edge.test.ts`, "29.4: a streamed answer is read in time linear in its size…".

#### P6.16. A token endpoint's `expires_in` past 2^53 ms gave an expiry that cannot be counted (low, fixed)

**Fault.** `exchangeToken` took any positive whole number of seconds. An `expires_in` of
`9007199254740991` gave an expiry of about 9e18 ms, which is not an exact integer, so later
arithmetic on it is not exact.

**Fix.** `expires_in` is at most 9,999,999,999 seconds; more is refused with the reason
(`egress/src/proxy/exchange.ts`).

**Test.** `egress/test/credentials.test.ts`.

#### P6.17. A `pyproject.toml` nested deeply ran the TOML reader out of stack (low, fixed)

**Fault.** The reader recursed once per nested array or inline table, with no bound. 100,000 nested
inline tables threw a `RangeError` out of `parseToml`. The file comes from the repository an
editable install reads.

**Fix.** Arrays and inline tables nested more than 128 deep are a TOML error with the line
(`python/src/install/pure/toml.ts`).

**Test.** `python/test/index-install.test.ts`.

#### P6.18. A marker of many clauses ran its evaluation out of stack (low, fixed)

**Fault.** `a and b and …` is read into a tree as deep as it has clauses, and `evaluateMarker`
recurses down it. A requirement whose marker had 100,000 clauses threw a `RangeError`; parentheses
nested 100,000 deep did the same in the parser. The marker comes from a wheel's metadata on a
package index, or from a project's dependencies.

**Fix.** A marker of more than 1,024 tokens is refused, which bounds both depths
(`python/src/install/pure/pep508.ts`).

**Test.** `python/test/index-install.test.ts`.

#### P6.19. A version number past 2^53 was read as another number (low, fixed)

**Fault.** `parseVersion` read each number with `Number`. `99999999999999999` was read as 1e17, and
400 nines as `Infinity`, so `formatVersion` wrote another version, and two versions that differ
compared equal. The installer checks the version in a wheel's metadata against the one in its file
name by comparing the written versions.

**Fix.** A version, or a `==` prefix, with a number that is not a safe integer is refused
(`python/src/install/pure/pep440.ts`).

**Test.** `python/test/index-install.test.ts`.

### Claims tried and not broken

- **Every codec round-trips.** This covers the 98 codecs of the session's wire, the 41 of the
  client protocol, the 7 of OTLP, git's 6, the realm protocol's 2, the named-sandbox protocol's 3,
  the relay's 3, and the 12 of the browser host's messages, the Cloudflare host's socket and the
  wasmtime realm's options. Any text reads to a value or a `ParseError`, and a value read encodes to
  text that reads to the same value. Values built from each codec's shape pass, and so do mutations
  of them.
- **What the egress proxy judges is what a transport sends.** For every URL the proxy accepts, the
  WHATWG URL parser reads the same host and path from the text the proxy forms. The fuzzer
  produced dot segments, percent-encoded dots and slashes, backslashes, user info, ports and IP
  literals in every spelling it has. Normalising a path a second time changes nothing.
- **A redirect does not carry credentials to another host.** Every redirect location resolves to a
  normal URL or a denial. A redirect to another host never carries the `Authorization` header.
- **No tool argument can add a header line.** Every `Mcp-Param-*` value made from the arguments a
  schema declares is a valid header value. The readers of an MCP server's answers return a value
  or a typed error, whether the answer is JSON or an event stream.
- **Git agrees with a second reading.** `applyDelta` agrees with the reference on every delta:
  both give the same result, or both refuse. `inflateZlib` agrees with Node's zlib within its
  limit. Trees and pkt-lines that are read write back to the same bytes. Packs index or fail with
  a typed error.
- **Paths stay inside the root.** Resolving a path is idempotent and stays inside the root, and
  the path helpers agree with each other. The order of paths is the order of their UTF-8 bytes.
- **Globs match as described.** The matcher agrees with a matcher written from the description.
- **The shell parses and runs within its limits.** Command lines, random and from the grammar,
  parse or fail with a `ShellSyntaxError`. Run on a real workspace with the built-ins, they end
  with a status and never throw.
- **A vendor's stream gives one answer however it is cut.** Streams of events in any order, with
  fields of any kind, give the same message or the same typed failure whole and cut at any byte.
- **A call is charged what its answer says.** The usage meter counts the same whole and in pieces,
  agrees with the adapter wherever the adapter reads the answer, and never counts other than a safe
  whole number of tokens. Streamed redaction gives the bytes redaction of the whole body gives, and
  holds back fewer bytes than the longest secret. A token endpoint's answer gives a token that can
  be sent as a header and an exact expiry, or the reason it does not.
- **A WebSocket client cannot get past the frame limits.** Bytes cut anywhere read as the same
  messages up to the same close or failure, none longer than the limit, and nothing is read after
  a close or failure. A frame the server writes reads back.
- **A wheel's paths stay inside, and an entry gives no more than its size.** The zip reader and the
  wheel's paths agree on what they accept; every path is absolute with no empty, `.` or `..`
  segment; extraction hands out no more bytes than an entry's recorded size. Archives written read
  back as written. Versions and specifiers read write back to themselves.

### Not tried

- The relay client's frame reader and the JSON-lines reader of host-node's interop. Neither is
  exported, and both read a peer we run; both search all of what they hold for each piece, which
  may be quadratic on a long line.
- Unpacking a wheel into a `SyncFs` (`installWheel`), for want of one held in memory, and a
  wheel's `RECORD`, which is never read.
- Fuzzing guided by coverage. The generator knows each format, but it does not learn which inputs
  reach new code.
- Runs longer than a few minutes per target, and more than one core.

## Seventh pass (R7, 2026-12-12): the parts no pass had read

### What was reviewed

At `b33cff6`, by reading, with each fault reproduced against the real components where it could be:
`npm_install` (7.6), Python's index and editable installs (7.2), Python's threads and `subprocess`
(7.2), and `bench baseline`. The threat is the one [above](#the-threat), a model that does what
hostile text says, and for `bench baseline` also the operator's machine.

### Findings

#### R7.1. An editable install wrote a `.pth` line from `pyproject.toml` unchecked (medium, fixed)

**Fault.** An editable install puts each directory that holds the project's packages on a line of
`__editable__.<name>.pth`, and Python's `site` runs a `.pth` line that starts with `import`. The
directories come from `tool.setuptools.package-dir`, `packages.find.where` or hatch's `packages`,
and only `..` and a leading `/` were refused, not a line break. A `pyproject.toml` with
`"" = "src\nimport sys; print('PTH RAN')"`, installed with `install {editable: ["demo"]}`, made
every later `run_python` print `PTH RAN`: W2 again, needing only the `install` tool and write access
to a checkout, which the shipped roles have. `project.name`, `requires-python` and the entry points
went into `METADATA` and `entry_points.txt` unchecked too, so a line break added headers there.

**Fix.** A path from the project's files, and every path written to the `.pth`, is refused if it
has a control character; a `.pth` path must be absolute. The name and each extra must be PEP 508
names, and `requires-python`, dependencies and entry points may hold no control character. The
checkout's path may not hold a quote or backslash, which `direct_url.json` would not hold as
written (`python/src/install/pure/editable.ts`).

**Test.** `python/test/index-install.test.ts`.

#### R7.2. A thread's failure was reported where no limit or kill reached (medium, fixed)

**Fault.** A thread hands over to the next with the run's interrupt held off, so that the hand-over
is never cut short. The hand-over also reported an exception that had ended the thread, through the
interpreter's `_thread._excepthook`, which calls the exception's `__str__` and writes to
`sys.stderr`: both the program's own code. `_thread.start_new_thread` of a function raising an
exception whose `__str__` loops, with a 2 s time limit, ran for more than 120 s, holding the host's
thread so that not even a host timer fired. Only the host's hard kill ended it.

**Fix.** The failure is reported in the thread's own body, where the interrupt still reaches; the
hand-over runs none of the program's code. A report that a limit cuts short is dropped, and the
limit then ends the run (`python/src/runtime/threads.ts`).

**Test.** `python/test/threads.test.ts`, with an endless `__str__` under a time limit and an
endless `sys.stderr` under a kill. Before the fix the test does not end.

#### R7.3. `bench baseline` turned off the other agent's tools by a denylist (low, fixed in part)

**Fault.** `agents/claude-code.json` turned off Claude Code's own tools with `--disallowedTools`
and a list of names. A built-in tool not on the list stayed available: the interop run had already
seen `Agent`, `Skill` and `Workflow` declared. The agent runs as the operator's user, with only its
working directory and `HOME` moved, so a tool left on could read any file of that user, including
the held-out tasks and the result log.

**Fix.** The definition, and `examples/interop/try.sh`, pass `--tools ""`, which makes none of its
built-in tools available, with `--allowedTools mcp__fwa`. Run by `try.sh` against the fake vendor
with Claude Code 2.1.346, the request declared only the served `mcp__fwa__*` tools.

**Open.** The agent's process is not confined: a tool the CLI adds outside `--tools`, or a fault in
it, could still read the operator's files. Running it as a user or in a container that cannot read
the repository is the operator's ([USAGE](USAGE.md#another-agent-on-the-same-tasks)).

#### R7.4. A wheel from the package index can bring a `.pth` or `sitecustomize.py` (low, by design)

With `pythonWheels.index` set, a model can install any pure wheel the index serves, and a wheel may
bring a top-level `.pth` with an `import` line or a `sitecustomize.py`, with the effect of R7.1.
This is what pip does, and packages rely on it (setuptools' `distutils-precedence.pth`, namespace
packages' `-nspkg.pth`). Installing a package is already choosing to run its code; the operator
chooses the index and the role that may install. W2's protection of `site-packages` against a
program's own writes is unchanged.

#### Smaller findings, fixed

- **An npm lock entry's version went into the tarball's URL unchecked.** `1.0.0/../../x` asked the
  registry host for another path; the egress proxy normalises and checks the path, so the role's
  rules still decided. A lock entry's version must now be a semver version as npm writes it
  (`npm/src/plan/plan.ts`; test in `npm/test/plan.test.ts`).

### Claims tried and not broken

- **npm's tar reader** refuses `..`, `\`, NUL, links and special files; placement and records keep to
  the workspace (which has no links), `/.agent` is a read-only mount, and locations are checked by
  `locationParts` on both sides. Integrity is checked on both sides, and the read-only check comes
  before fetching.
- **Index installs** keep file URLs under `filesUrl`, check sha256 on both sides, and require the
  name and version in `METADATA` to match the chosen file.
- **`subprocess`** runs the child in the same interpreter with the same rights, so it crosses no
  boundary, and it cannot be used to escape the deadline: `KeyboardInterrupt` is raised again.

### Not tried

- R7.2 on Deno and in a browser (Cloudflare has no threads).
- Claude Code itself on the benchmark's tasks under `bench baseline`.
