# Adversarial coding with independent filesystem views

Research and design proposal · 2 January 2027 · reviewed at [4ec0865](https://github.com/e6qu/fun-with-agents/commit/4ec086501bc4106102ff4eab4529a72d5326b4f0)

**Recommendation.** Start with one bug, one writer, one independent test author
and a deterministic verifier. Give the two models the same public requirement
and different writable trees from the same immutable snapshot. Run them in
parallel. Seal their work before either sees the other's output. Have the
verifier replay the proposed failure against the original and the candidate.
Only a narrowly authorized change with evidence for those exact bytes may
reach the user's workspace.

The useful distinction is **who can see the exam, who can change it, and
who can declare a pass**. Any number of agents can disagree. The framework
should let the user reproduce which claim failed, under which file views,
without relying on a conversation between the models.

This document proposes an opt-in workflow. The names, configuration and
commands below are sketches. No runtime, policy, verification gate or existing
workflow changes in this research pass.

| If you want to… | Start here |
|---|---|
| See a real bug the roles could catch | [Shared rewind example](#a-concrete-first-task) |
| Compare existing approaches | [Prior work](#what-prior-work-establishes) and [repository review](#what-is-already-here) |
| Choose roles and acceptance rules | [Profiles](#the-proposed-user-experience) and [workflow](#workflow-and-evidence) |
| Design the filesystem | [Views](#how-different-views-of-the-same-workspace-can-work) and [publication](#publication-cost-and-crash-recovery) |
| Review proofs and models | [Formal verification](#strengthening-and-unifying-formal-verification) |
| Decide what to build and measure | [Implementation plan](#implementation-and-evaluation-plan) and [initial decisions](#decisions-for-the-first-implementation) |

## A concrete first task

Take the [shared rewind failure fixed in #75](https://github.com/e6qu/fun-with-agents/pull/75).
An interrupted conversation reopens after a peer edits the shared tree.
Recovery must never initiate an uncommitted rewind. A committed rewind whose
reply went missing must still update the conversation exactly once.

| Participant | Input at the start | Work product |
|---|---|---|
| Writer | Requirement, public protocol, relevant runtime and workspace sources, public tests | A candidate implementation |
| Test author | Same requirement, protocol and a fixture API, with no implementation or writer transcript | A schedule of edits, crashes and expected observations |
| Verifier | Pinned fixture driver, original and candidate images, sealed schedules, independent acceptance rules | Per-case results and the exact versions checked |
| Optional critic after sealing | Read-only proposed change and public requirement, with a private scratch tree | A new reproducer, a competing patch, or an objection to the claimed property |

A discriminating schedule starts two sessions, writes a file, loses the
author before commit, edits the file as the peer and reopens the author
twice. Observe the surviving bytes, active turns and notice count. Repeat
with loss **after** commit. A patch that ignores every rewind preserves the
peer's file in the first case and fails the second. Also run an uninterrupted
rewind. This positive control detects implementations that refuse everything.

The first experiment can replay the parent of #75 and its merged fix locally
in a test fixture. Keep the known fix out of both agents' trees and histories.
For a release decision use additional private cases. Public historical fixes
may already be in model training data.

## What prior work establishes

This is a targeted review of research, implementation documentation and
public engineering reports. Benchmark findings below belong to their
reported settings. I did not run the external systems or reproduce their
scores. Repository READMEs describe intended workflows. They provide no
independent evidence of containment.

### The closest precedents

| Prior work | What it contributes | Decision for this framework |
|---|---|---|
| [Build It, Break It, Fix It](https://arxiv.org/abs/1907.01679) | A human contest divides construction, finding failures and repair into phases. | Retain concrete break cases across rounds. Deduplicate findings by reproduced behavior so a flood of near-identical tests earns no advantage. |
| [AgentCoder](https://arxiv.org/abs/2312.13010) | Separates programming, test design and execution with feedback to the programmer. Its experiments include HumanEval and MBPP. | Separate the executor from both authors. Exercise full repositories, restarts and multiple sessions here. |
| [InfCode](https://arxiv.org/abs/2511.16004) | Direct precedent for opposing code and test patch generators with iterative refinement and a selector on repository issues. | Adopt two evolving artifact streams. The selector may rank fixes that clear the gates. It cannot certify its favorite. |
| [Agent-CoEvo](https://arxiv.org/abs/2604.04580) | Explores changes to both repairs and behavioral constraints as assumptions surface. | Distinguish amendable diagnostic tests from a frozen acceptance contract. Every amendment gets a new identity and invalidates dependent results. |
| [Code-A1](https://arxiv.org/abs/2603.15611) | Studies opposing incentives in training a coder and a test generator, including the tradeoff between independent black-box cases and implementation-specific inspection. | Start blind, then offer a separate white-box challenge round. Training results do not establish that inference-time role separation eliminates collusion. |
| [SWE-Duel](https://arxiv.org/abs/2610.12569) | Uses context-isolated sessions, sealed bug-triggering tests and mirrored roles to evaluate coding agents. | Use seeded faults and role swaps in evaluation on disposable fixtures. Never insert deliberate defects into the user's candidate. |
| [Adversarial Review](https://arxiv.org/abs/2608.18167) | A critic audits the review itself. The authors report false consensus in a naive configuration. | Permit a challenge to a faulty test or spec. Require a witness for a blocking finding. |
| [adversarial-ai-coding](https://github.com/yhchiu/adversarial-ai-coding) and [agent-adversarial-spec-testing](https://github.com/93arnaldo/agent-adversarial-spec-testing) | Practical examples of separating spec, test and implementation duties using workflow gates, diff checks or restricted tools. | Make the separation enforceable before reads, during execution and at publication. A post-run diff can detect an edit after the author already read a private test. |

**What remains worth building.** Parallel authorship, generated tests and
adversarial review all have precedents. The combination to evaluate here is
per-role file visibility, bounded copy-on-write storage, independent
verification of code and formal artifacts, and crash recovery bound to the
exact inputs. This is a proposed differentiator, without a claim of priority.

### When criticism helps and when it misleads

- [SWT-Bench](https://arxiv.org/abs/2406.12952) evaluates issue reproduction
  on real repositories and reports that filtering with generated tests
  doubled SWE-Agent precision in its experiment. [CodeT](https://arxiv.org/abs/2207.10397)
  uses generated tests to compare candidate programs. Cross-run each credible
  challenge against every candidate. Treat agreement as a useful ranking
  signal when the correct answer is unknown.
- [EvalPlus](https://arxiv.org/abs/2305.01210) found many previously passing
  programs failed augmented suites. [SpecBench](https://arxiv.org/abs/2605.21384)
  tests feature combinations withheld from the visible suite. Include cases
  such as retry **plus** peer edit **plus** delayed acknowledgement. A visible
  pass can coexist with a broken integration.
- [CriticGPT](https://arxiv.org/abs/2407.00215) reports both useful discoveries
  and hallucinated bugs. [Debate or Vote](https://arxiv.org/abs/2508.17536)
  finds much of the benefit of debate came from voting on its NLP tasks.
  Measure the extra value over independent sampling at equal cost. An
  unsupported critique belongs in the report and cannot authorize a change.
- [OpenAI's audit of SWE-bench Verified](https://openai.com/index/why-we-no-longer-evaluate-swe-bench-verified/)
  documents flawed tests and contamination. A test can reject a correct,
  different implementation. Use multiple valid solutions as controls and
  preserve a way to dispute a requirement without giving the writer edit
  rights over the grader.
- [Anthropic's compiler project](https://www.anthropic.com/research/building-c-compiler)
  used GCC to localize failures in parallel work. The
  [engineering discussion](https://news.ycombinator.com/item?id=46903616)
  illustrates why the quality and scope of the harness matter. Use a known
  reference only inside its defined domain. Record exclusions such as
  nondeterministic behavior or unspecified ordering.
- [Research on adaptive holdout reuse](https://arxiv.org/abs/1506.02629)
  explains why repeatedly tuning against revealed results weakens an
  evaluation. Reserve a final suite, count queries and retire any case whose
  details are disclosed. A single bit can still convey information.

### Isolation techniques and their limits

| Technique and source | What it buys | What still needs enforcement |
|---|---|---|
| [Claude Code subagents](https://code.claude.com/docs/en/sub-agents) and [Git worktrees](https://git-scm.com/docs/git-worktree) | Separate working directories for concurrent edits. | Linked worktrees share repository state. [Sparse checkout](https://git-scm.com/docs/git-sparse-checkout) controls materialization. Omitted paths may still exist in history or the object store. Exclude repository metadata from restricted views. |
| [AgentFS overlays](https://github.com/tursodatabase/agentfs/blob/main/MANUAL.md) | A copy-on-write layer over a base is a practical way to isolate writes. | Every inherited readable object still needs a visibility decision. Use this project's existing chunk store. |
| [Bazel sandboxing](https://bazel.build/docs/sandboxing) and [Anthropic sandbox runtime](https://github.com/anthropics/sandbox-runtime) | Declared inputs and filesystem restrictions help bound a process. OS mechanisms and limitations vary by platform. | A working directory alone cannot constrain absolute reads. Construct the allowed tree first. Require the same observable policy on Linux and macOS. |
| [Docker bind mounts](https://docs.docker.com/engine/storage/bind-mounts/) | Read-only mounts can protect writes. | They still expose their contents. Never mount a full checkout, test store or sibling volume into a participant. |
| [Harbor separate verifier](https://docs.harborframework.com/tasks/separate-verifier) and [ICPC package structure](https://icpc.io/problem-package-format/appendix/directory_structure.html) | Separate grading environments with explicit artifacts, and separate sample and secret data. | Copy only declared outputs. Executing a candidate next to hidden tests in the verifier can expose the tests to that candidate. Keep the oracle outside its process and filesystem. |

### Formal work needs its own critic

[CLEVER](https://arxiv.org/abs/2505.13938) separates matching a held-out
specification from implementing and proving a solution. [FVSpec](https://arxiv.org/abs/2606.01008)
starts from real property tests and shows the translation work involved.
[Do LLMs Game Formalization?](https://arxiv.org/abs/2604.19459) distinguishes
a fabricated premise from a mistranslated requirement. A proof can have zero
axiom dependencies and still certify the wrong thing.
[claimcheck](https://arxiv.org/abs/2610.17358) suggests a useful review
exercise. Have a fresh reader reconstruct the requirement from the formal
statement, then compare its interpretation with the original. Record differences
as questions to test, without letting the reader decide correctness.

[Research on generating TLA+](https://arxiv.org/abs/2606.05792) reports
limitations even with parser and model-checker feedback.
[Trace validation against TLA+ specifications](https://arxiv.org/abs/2404.16075)
provides a concrete way to connect implementation observations to abstract
behavior. Keep the model's transitions independent of the observations.
For Lean, follow the [proof validation guidance](https://lean-lang.org/doc/reference/latest/ValidatingProofs/)
and [axiom reference](https://lean-lang.org/doc/reference/latest/Axioms/).
Treat compiling an untrusted proof as running code. A trusted checker must
control the expected statements, dependencies and result channel.

## What is already here

This review follows a task from delegation through publication. It identifies
design gaps for the proposed mode. It does not assert an exploit or certify
the existing system.

| Existing implementation | Reuse | Gap for independent views |
|---|---|---|
| [Workflow actor](packages/agent/core/src/delegation/workflow.ts), [briefs](packages/agent/core/src/delegation/brief.ts) and [design `20](docs/DESIGN.md#20-workflows) | Validated DAG, parallel ready nodes, configured roles, retry limits, separate histories and forks from the start, a layer or a predecessor. | An edge can carry an arbitrary payload and a result can name a whole layer. Both are information channels. A critic must be able to receive a filtered artifact without inheriting the writer's tree or message. |
| [Policy](packages/agent/core/src/control/policy.ts), [protection](packages/agent/core/src/control/protection.ts) and [config validation](packages/agent/runtime/src/config/config.ts) | Role path prefixes, narrowed task writes, program access and protected zones. | A brief narrows writes. Project `Hidden` is global at import and `ReadOnly` preserves visibility. A workflow needs per-node read scope even when two nodes use the same role. |
| [Independent self-review](packages/agent/self/src/review/review.ts), [protected changes](packages/agent/self/src/protected-paths/protected-check.ts) and [acceptance judge](packages/agent/core/src/delegation/judge.ts) | Fresh reviewer context, structured findings, protected paths and verdict parsing. | A model verdict provides advice. The new verifier needs a host-controlled chain from requirement to observed result to publishable bytes. |
| [WorkspaceFs](packages/sandbox/workspace-host/src/fs/workspace-fs.ts) and [chunk store](packages/sandbox/workspace-host/src/fs/chunk-store.ts) | Sealed ancestors, cheap forks, SQLite transactions, merge planning, immutable content sharing and keyed replies. | `view(layer)` supplies synchronous filesystem access to a layer. A layer ID alone expresses neither the caller nor a visibility policy. A normal merge considers a whole child delta. |
| [Project moves](packages/agent/runtime/src/project/project.ts) and [shared broker](packages/hosts/host-node/src/sandbox/sandbox-process.ts) | Durable intents, pinned bases, member-scoped keys, receipt lookup and refusal when the live tree changed. | Conversations in one named workspace normally see each other's live writes. Keep adversarial work on private forks until a single checked publication. |
| [Docker checkout](packages/hosts/host-node/src/sandbox/environment/tree.ts), [cache](packages/hosts/host-node/src/sandbox/environment/checkout-cache.ts) and [containment](docs/CONTAINMENT.md) | Filtered streamed input, disposable containers, result checks and validation of every visible cache slot. | Checkout currently lists the tree and checks 10,000 entries before filtering. The command can read the entire attached cache volume. View limits and volume contents must depend only on authorized input. |
| [Runner](packages/agent/runtime/src/session/runner.ts), [TLC driver](scripts/formal/check.ts) and [Lean audit](scripts/formal/Audit.lean) | Durable mailboxes, real SQLite observations, mutation controls and pinned proof signatures. | Bind observations to the exact run, view, candidate, checks and environment. Protect the verifier itself from all participants. |

Two details affect the architecture. A shared sandbox can overlap model
calls while serializing program execution. Also, `WorkspaceFs.stageEnvironment`
has a single active batch token per instance. Starting another batch can
supersede an earlier one. Initially serialize the entire upload through
publication per instance or use distinct realms. Test interruption and
fair scheduling. Never promise simultaneous native execution just because
two workflow nodes are ready.

## The proposed user experience

A deployment defines profiles with roles, grants, disclosure rules and limits.
The user can choose a profile directly or ask an agent to prepare a policy for
a future run. A running agent may narrow its grants. It cannot change the
current profile, verifier, model allocation, budget or acceptance criteria.
There are no approval prompts. If a necessary grant or independent oracle is
missing, finish with an explicit reason and no publication.

Illustrative invocation and policy fragment, **not available commands**.
The profile would also be selectable from the API and this project's MCP
server using the same validated request.

```sh
fwa run --workspace checkout --workspaces ./projects --session repair --adversarial independent-repair \
  --config project.json --dir ./sessions "Preserve peer edits on rewind recovery"
```

```json
{
  "profile": "independent-repair",
  "base": "sealed-at-start",
  "parallelism": 2,
  "maxRounds": 2,
  "participants": [
    {
      "role": "implementer",
      "read": ["contract", "public-tests", "implementation"],
      "write": ["implementation"]
    },
    {
      "role": "test-author",
      "read": ["contract", "fixture-api", "examples"],
      "write": ["challenges"]
    }
  ],
  "verifier": "rewind-fixture-v1",
  "feedback": "public-witness-only",
  "publish": ["implementation"],
  "onConflict": "stop"
}
```

Names denote trusted manifest entries. The write grant includes reading the
participant's own new files. A new output area such as `challenges` starts
empty and grants no access to previous challenge sets. For example, map
`implementation` to an explicit list of permitted source files under
`packages/`, `fixture-api` to a public schema and `challenges` to a new
private output root. Validate canonical paths, overlap, provider permissions,
toolchain availability and budgets before spending tokens. A profile with a
required held-out suite and no trusted verifier fails preflight.

Example of a **proposed** report to the user, with illustrative case IDs.

```text
Run 41    original B    candidate W2    contract C1    verifier V1
Repair    rejected
R1        before commit    peer bytes preserved             pass
R2        after commit     expected one history update      observed zero
Control   ordinary rewind  expected a committed rewind       pass
Result    no shared writes    candidate retained for inspection
```

The user can inspect candidate patches, per-role histories and authorized
evidence. The writer gets only the feedback allowed by policy. The report
must distinguish what was checked, what was inconclusive and what was
deliberately withheld. An exported report must not silently expand access.

### Four useful arrangements

| Arrangement | Parallel work | What can cross after sealing | Publication |
|---|---|---|---|
| Implementation and independent tests | Writer edits product files. Test author writes cases against the public contract and fixture API. | The verifier sees both artifacts. The writer sees approved public failure witnesses. | Product changes only by default. Eligible regression tests may be released separately after retiring them from the holdout. |
| Two implementations | A writer and a critic each write a complete solution on sibling forks. Neither sees the other's code. | A verifier compares outputs on identical cases. An optional fresh critic can inspect a sealed candidate and propose a third delta in another fork. | Pick a complete verified candidate. Never splice pieces of two winners without a fresh verification. |
| Code and formal model | Engineer writes code. Spec author receives requirements, public event schema and fixture vocabulary. | Model predictions and instrumented implementation traces meet only at verification. | Separate code and model deltas. A model proposed in the run cannot replace its own grading contract. |
| Spec writer and spec critic | Spec writer proposes TLA+ transitions or Lean statements. Critic independently derives examples, forbidden outcomes and alternative valid behaviors. | After freezing statements, the critic can inspect them read-only and submit a countertrace, premise objection or mutant. A prover can write proof bodies in a separate tree. | Publish a proposal with evidence. Promotion into the trusted verifier requires a separately authorized policy version. |

The two-agent default lets each model start immediately. A critic who needs
to read a specific candidate necessarily waits for its seal. For overlap,
let the critic review sealed revision N while the author explores N+1.
An objection and its clearance both belong to the revision tested. Recheck
any surviving finding against N+1.

## Workflow and evidence

```mermaid
flowchart TD
  accTitle: Independent authoring and verified publication
  accDescr: Two private views produce sealed artifacts. A trusted verifier can return public feedback for another round. Only the exact checked delta can reach an unchanged workspace.
  B["Pinned project and public contract"] --> W["Private writer view"]
  B --> T["Private test or spec view"]
  W --> C["Sealed candidate"]
  T --> X["Sealed challenges"]
  C --> G["Trusted verifier coordinates isolated runs"]
  X --> G
  H["Independent acceptance suite"] --> G
  B --> G
  G --> F["Approved diagnostic witness"]
  F --> R["Fresh repair fork if budget remains"]
  R --> C
  G --> E["Evidence for exact candidate"]
  E --> P{"Current base and all gates satisfied?"}
  P -->|yes| M["Publish authorized delta once"]
  P -->|no| S["Keep evidence and leave live files alone"]
```

The loop is a bounded series of DAGs. Keep each graph acyclic. A deterministic
supervisor records the next round and its budget before dispatch. Ordinary
workflow callers cannot add unreviewed edges to this profile.

1. **Freeze.** Capture a consistent base B and pin it against retention.
   Record the requirement, public API, authority, independent suite, permitted
   inputs, model roles, limits, target and verifier version. Include modes,
   absent paths and directory membership in the manifest. Exclude secrets
   and global hidden files at ingestion as today.
2. **Fork.** Allocate a private writable overlay and fresh context per role.
   Start the independent roles with a shared public brief. No initial access
   to sibling files, prior private conversations or private grader results.
   Reserve the sum of all outstanding, retry and verification budgets.
3. **Seal.** Stop new writes, drain or cancel outstanding effects and freeze
   the final delta and authorized dependencies. Check edits, deletions,
   renames and mode changes. Reject a result that includes undeclared paths
   or requires an unrecorded input. Never trust a model's own file list.
4. **Challenge.** Validate tests against the published requirement. A test
   author can supply inputs, properties, schedules or test code. Require an
   independently supported expectation, a reference behavior or a trusted
   contract predicate for a blocking case. Keep speculative cases diagnostic.
5. **Compare.** Run each eligible check in a clean environment against B and
   each candidate. Correlate by requirement ID and exact check version. Use
   fixed seeds, repeat failures and minimize a witness while preserving the
   failure class. Keep unrelated baseline failures visible.
6. **Repair or stop.** Send a bounded public witness through a typed edge.
   A repair gets a fresh fork and its own identity. Hold back the final suite
   until candidate selection is frozen. A final holdout failure ends the run.
   Further attempts require a fresh holdout or an explicit downgrade to
   diagnostic status. No silent retries until green.
7. **Publish.** Only the trusted supervisor can ask for publication. Check
   the live base, authority and verified content together in one transaction.
   Preserve losing candidates and evidence under retention policy. Clean up
   private overlays only after the outcome is durable.

### How to decide whether a test is evidence

For a bug with a known failing baseline, require at least one reproducible
witness tied to the requirement. A red baseline alone proves very little.

| Original | Candidate | Interpretation and action |
|---|---|---|
| Fails as specified | Passes | Evidence of repair if the expected behavior is independently justified and the test actually ran. |
| Passes | Fails | Regression on an applicable trusted case. Block. |
| Fails | Fails | Target still broken, invalid test, or pre-existing failure. Classify by failure signature and controls. Never count as a fix. |
| Passes | Passes | Useful preservation check. No evidence that this case reproduces the defect. |
| Missing result, skipped, timeout, harness failure, variable outcome | Any | Inconclusive. Block a required gate. Record a separate infrastructure failure when appropriate. |

For a new feature, a missing API can be the expected baseline observation
only when the contract explicitly says so. A broken import, zero discovered
tests or an arbitrary compiler error cannot substitute for the intended
failure. Validate the harness on a known-good fixture and known-bad variants.
If two independent implementations disagree, preserve the smallest input
and both observations. Resolve using a trusted oracle or leave the claim
unresolved. Never equate majority agreement with ground truth.

Rank eligible candidates by a predeclared deterministic order, for example
fewer changed production paths, then smaller delta, then stable candidate ID.
Use only when all required checks pass. To avoid rewarding trivial tests,
report confirmed distinct failures, known mutants caught, invalid cases and
false rejections separately. Do not optimize the critic for failure count.

## How different views of the same workspace can work

**Use one immutable project snapshot, a trusted projection for each input
set, and one private writable fork per participant.** The workspace is the
user's durable project. A view defines the names and versions available to
a particular role during one phase. An environment defines the tools that
can operate on that view. Changing a Docker image cannot grant new paths.

### Choose the representation

| Design | Strength | Failure mode or cost | Use |
|---|---|---|---|
| Shared checkout with role prompts | Minimal engineering | Every process can observe concurrent edits. Prompt compliance is the only protection. | Ordinary collaboration only |
| Separate Git worktrees | Cheap parallel native edits | Shared objects and refs, redundant checkouts, no per-role read protection | External baseline for experiments |
| Full COW fork with filters on individual APIs | Cheap to start | Inherited content remains reachable if one reader, diff, tool or program misses a check | Useful secondary policy check |
| Projected root with its own ancestry, referencing existing immutable chunks | Inaccessible paths absent by construction, shared bytes, cheap subsequent forks | Must build and retain authorized metadata and restrict access to other roots | Preferred built-in backend |
| Independent realm or database populated by bounded streaming | Stronger separation of handles, caches and failure domains | More disk I/O, startup time and potentially duplicated bytes | Initial correctness reference and boundary for private grading |

Start with the streaming reference for two small views. Compare every
observable result against it before optimizing. Within a trusted workspace
service, build a **parentless** root of authorized entries using the chunk
store's reference accounting, then seal it and fork. A fork whose parent
still contains secret paths needs complete masking throughout its ancestry.
The parentless design removes that fallback. Cross-root publication needs an
explicit manifest operation because ordinary `WorkspaceFs.merge` expects a
common ancestor. Never attach a private root as an ancestor of the live tree.

### Construct a view

1. **Compile grants in the host.** Bind the authenticated session, actor,
   run, round, purpose, generation, base and policy version. Compute the
   intersection of deployment, parent, role, task and view permissions.
   Deny wins. A child can never grant itself a path by selecting a different
   role, base layer, environment or MCP server. A trusted verifier is a
   separately configured principal outside this delegation chain.
2. **Resolve inputs.** Stream canonical entries from pinned sources into an
   on-disk manifest. Include only visible paths and traversal ancestors.
   Give synthetic ancestors fixed metadata. Never enumerate hidden siblings
   to a caller. Deny path aliasing, ambiguous normalization or case collisions
   on the target filesystem, invalid segments, special files, links and
   file/directory conflicts. Reserve grader, cache and control namespaces.
3. **Choose exactly one origin per destination.** A logical path can map
   to different bytes in different views. For example, the writer sees the
   real `src/store.ts` while a test author sees a public declaration at
   `src/store.ts` supplied by the contract owner. Give the stub its own
   provenance and exclude it from publication. Reject duplicate mappings
   and implicit precedence. A missing required stub is a setup failure.
4. **Create and pin.** Stage the projected metadata and chunk references in
   bounded transactions. Use a final atomic root switch for visibility.
   A crash before sealing leaves an unreachable draft. Deduplicate bytes
   inside a trust domain, count each reference and keep the original and
   all evidence roots pinned. Never load the whole repository into RAM.
5. **Authorize every operation.** Issue an opaque handle bound to the
   actor and generation. Resolve layer IDs server-side. Validate even cached
   replies against the calling authority before looking up or returning a
   receipt. Check both endpoints of copies and moves, full directory deltas,
   deletes, new files, mode changes, patch application and copy sources.
   Reject attempts to shadow a hidden or read-only path via an ancestor.
6. **Seal and revoke.** Fence outstanding executions, writable handles and
   delayed callbacks. Compute the diff relative to that view's own starting
   root. Seal it with provenance. A missing file outside the projection is
   never a deletion. Changing visibility creates a new generation and fresh
   context. Revocation cannot make a model forget bytes already seen.

A precise first read rule uses only the authorized namespace.

```text
resolve(view, path) =
  private entry             if authorized and present in the overlay
  absent                    if an authorized tombstone masks it
  selected immutable entry  if present in the projected manifest
  synthetic directory       if needed to reach an authorized descendant
  absent                    otherwise
```

Every operation must use the same path rules. A hidden read and an absent
read should have equivalent status and diagnostics. Refuse writes outside
the grant uniformly even if the target does not exist. Allocate disjoint
writable roots up front so collision errors cannot probe private filenames.
Filter **before** counts, pagination, output limits, grep truncation, cache
planning and error construction. Do not expose a global tree digest, global
slot IDs or the original base's total file count to a restricted role.

### Example of one path having different meanings

Consider a package with a published interface, a private regression and a
brand-new repair. The rows below describe namespace contents. A dash means
that a participant sees no entry, even via directory listing.

| Logical path | Writer | Blind test author | Post-seal critic | Trusted verifier |
|---|---|---|---|---|
| `contract/rewind.md` | Read | Read | Read | Pinned |
| `src/store.ts` | Read and edit B | Public stub | Read W1 | Select B or W1 for a clean build |
| `tests/public.ts` | Read | Read | Read | Pinned |
| `cases/new.json` | — | Create | — | Read sealed submission |
| `critique/witness.json` | — | — | Create | Read sealed submission |
| `private/expected.json` | — | — | — | Oracle process only |
| `.git/` and sibling histories | — | — | — | Excluded from the grading tree |

The user's checkout retains its original `src/store.ts` until publication.
Only the writer's authorized delta can update it. Neither the stub nor the
private case can appear in that diff. If the task calls for the critic to
write a competing fix, grant a separate writer fork of B with no private
tests. Never widen the existing critic context after it has seen a holdout.

### Boundaries to audit before enabling the mode

| Surface | Required behavior | Test that should fail a weak design |
|---|---|---|
| Tools and synchronous filesystem | Apply the same view to read, stat, list, glob, search, diff, snapshot, merge, program syscalls and language tooling. | A hidden sentinel changes matches, ancestor metadata, a count, an error or the final page. |
| Context and workflows | Restrict instruction discovery, templates, skills, memory, attachments, retrieval indexes, workflow payloads, parent summaries and retries. | A fresh author learns a private filename via a predecessor's summary or a project instruction. |
| Git, package managers and external tools | Remove history and remotes, restrict package scripts and dependency caches, deny ambient filesystem access. MCP resources, hooks, tool callbacks and subprocesses must honor the view or be unavailable. | A restricted actor asks another tool or child to read a sibling layer or re-fetch the full repository. |
| WASM and Docker | Derive the sandbox's tree and all mounts from the projection. Keep program path checks as a second barrier. Pin trusted toolchains, use disposable scratch and collect only declared results. | A second command can observe another view's cached file, source map, compiler output, test report or old volume. |
| Model providers, egress and secrets | Permit configured inference through the trusted host only. Disable participant network, credential injection and arbitrary proxying by default. Keep credentials and grader secrets outside every model context. | A program can query an external repository, choose an unrestricted proxy or receive a verifier credential. |
| Observability and clients | Partition histories, logs, traces, notices, subscriptions, artifacts and downloadable diffs. The user may inspect authorized private evidence. Agents receive the public projection only. | A hidden test name appears in a stack trace, progress event, API error, CLI output or MCP response. |
| Recovery and cleanup | Bind handles and keys to the run, role and generation across restarts. Pin immutable inputs while referenced, then reclaim orphaned chunks and private resources idempotently. | Restart after cancellation reattaches a stale worker, or garbage collection deletes another view's shared chunk. |

For Docker, reuse the existing streamed checkout and disposable command
container. Initially disable shared cache volumes across view boundaries.
Re-enable only with a lease scoped to the same authority, projection and
image, after revalidating all slots. A fresh container alone does not clear
an attached volume. For WASM, bind both the asynchronous request path and
the synchronous executor to the projected root. A raw `FsRequest` must never
be enough authority to address another root.

For remote execution send only the selected artifacts to a worker authorized
for their classification. Do not ship the shared SQLite database to a
participant. Pin protocol versions, refuse unsupported workers and test
the same contract locally, over SSH and on cloud backends. The two AWS
emulators exercise deployment logic. They cannot establish production cloud
isolation. Keep macOS and Linux as release targets. Gate other hosts by
demonstrated capabilities and report unsupported profiles explicitly.

### Separate the grader from the code it grades

There are three distinct levels of disclosure.

| Level | Candidate process can observe | Valid claim |
|---|---|---|
| Public regression | Test source, diagnostics and example data | Reproducible public test pass |
| Withheld during authoring | Tests become available during execution in a disposable combined tree | Independent authorship, with runtime exposure |
| Private oracle | Only an individual input and the public protocol in a fresh candidate process | Grader, expected answers, other cases and scoring state are outside that process |

The first release should support public diagnostics and a private oracle for
a narrow command or message protocol. The verifier controls stdin, deadlines,
resource limits and expected outputs. Start from a clean candidate image for
each independent case. Preserve state only within an explicitly stateful
schedule. The verifier compares bounded, schema-checked values outside the
candidate. Do not trust a candidate's printed pass count, report file or
self-reported execution trace. The verifier observes outcomes independently,
for example by inspecting the closed fixture databases from a separate
trusted process. Treat even those databases as untrusted input and validate
their schema and contents before use.

A generated executable test is also untrusted. Prefer a small declarative
case format with approved operations and independent expected outcomes.
Run arbitrary test code in its own disposable sandbox without access to
trusted secrets, verifier internals or the live project. A same-process
unit test that imports candidate code cannot guarantee test secrecy. Label
it accordingly. Keep secret expectations and scorer code outside both.
For native builds, the trusted profile owns the entrypoint, test discovery,
dependency source, flags and output collection. A candidate cannot use a
replacement build script to choose its own checks.

**Threat boundary.** Trust the host policy compiler, supervisor, verifier,
storage and configured execution isolation. Treat models, repository text,
generated programs, test code and tool output as untrusted. The proposal
aims to prevent direct read/write and unintended artifact flow. It cannot
guarantee secrecy against prior model knowledge, shared provider state,
timing or resource side channels, deliberate collusion, or a compromised
host. Use separate infrastructure for stronger trust boundaries. Test
declared information flows explicitly and document every permitted release.

## Publication, cost and crash recovery

Persist one record for each attempt. Include run and generation, workflow
and role IDs, policy digest, base identity, input manifests, model routing,
candidate delta, contract and check digests, driver and toolchain identities,
seed, resource limits, observed outcome and provenance. Keep sensitive
manifests and raw logs in a restricted evidence store. Give roles opaque
references. Record public feedback separately so a retry cannot reveal more.

A verifier receipt covers the **exact** tuple of base, candidate, checks,
policy, environment and run generation. Authenticate it through the host's
trusted channel. A file named `passed.json` is never a receipt. In the first
version reject any intervening live workspace change, including an apparently
disjoint edit. Rebase into a new candidate and reverify before publication.
Later optimization to a smaller read set needs an explicit dependency model
for absent paths, directory membership, configuration and toolchains.

| Interruption | Recovery action |
|---|---|
| During projection or upload | Discard or resume only matching private staging. Never expose a prefix. |
| While models run | Resume durable assignments and budgets. Charge once per provider receipt. Preserve uncertainty when an external call's outcome is unknown. |
| During verification | Discard partial verdicts. Retry only a designated repeatable check in a clean sandbox with the same inputs and a bounded attempt count. |
| After a verified result, before publication | Recheck current policy, cancellation, generation, live base and receipt before acting on an outstanding authorized intent. An expired or revoked run cannot start publication. |
| After publication, before acknowledgement | Read the keyed outcome and finish the session report. Duplicate delivery cannot reapply a delta, repeat a charge or advance the base. |
| Cancellation racing publication | Serialize the cancellation fence and publication in the workspace authority. If commit won, report that fact. If cancellation won, refuse late commits. Never undo peer work to simulate cancellation. |

The supervisor records the desired publication before dispatch. One workspace
transaction checks authority, candidate identity and base, applies exactly
the authorized paths, and stores the outcome. The session consumes that
outcome idempotently. No distributed transaction across the session and
workspace databases is assumed. The first release stops at workspace
publication. Host checkout export, Git push, PR creation and external
notifications retain their own policies and recovery semantics.

Set finite limits for rounds, candidate count, tokens, spend, execution time,
storage, artifact bytes, outstanding effects and feedback queries. Reserve
verification capacity before launching speculative work. Use scripted
providers in CI, allow opt-in local inference and report each role's actual
usage. One low-memory local model can serve roles sequentially in independent
contexts. Record effective concurrency separately from the graph's limit.

## Strengthening and unifying formal verification

Start from user-visible failures. A writer must never obtain the private
suite. A grader must never accept an untested revision. A stale verifier
must never change a shared tree. A restart must never multiply effects.
These are independent obligations. A single green dashboard should show
which one each check addresses, its assumptions and its counterexample.

### Review of the current checks

[CONTRIBUTING.md](CONTRIBUTING.md#what-the-checks-establish) describes the
current scope. [check.ts](scripts/formal/check.ts) invokes nine bounded TLC
models. They share [Conformance.tla](scripts/formal/Conformance.tla), compare
observations with allowed state pairs, pin state counts and reject selected
mutations. [check-lean.ts](scripts/formal/check-lean.ts) compiles in a fresh
directory and audits ten required signatures across seven proof modules.
It compares decisions with runtime observations and has negative controls
for an imported axiom and an impossible premise. Preserve these controls.

The following are proposed strengthening tasks. The counts describe the
current model bounds. They are useful change detectors, never a proof of
coverage beyond those bounds.

| TLC model | Current focus and states | Next failure to make observable |
|---|---|---|
| [Write](scripts/formal/Recovery.tla) | One non-replayable write, 14 | Dispatch two distinct effects, lose one result and deliver the second twice. Detect incorrect attribution across roles. |
| [Halt](scripts/formal/halt/Recovery.tla) | Damaged log, stop and report, 6 | Lose an acknowledgement after the directory records the halt. Observe actual deduplication and another actor continuing. |
| [Model](scripts/formal/model/Recovery.tla) | One provider request, late answers and charges, 28 | Cross two concurrent roles, cancellation and repeated delivery. Check reservations and charges per call and in total. |
| [Replica](scripts/formal/replica/Recovery.tla) | Saved image replacement, 38 | Deliver a complete earlier generation after a newer view was committed. Reject stale bytes and stale acknowledgement. |
| [Imports](scripts/formal/imports/Recovery.tla) | Staged visibility, receipt and pin, 27 | Two members stage from one base. Only one publishes. Reclaim the loser without unpinning the winner. |
| [Rewind](scripts/formal/rewind/Recovery.tla) | Peer creation, commit and notices, 13 | Replace a file without changing its name, change a mode, or snapshot an empty child. Observe bytes, parent, history and notice target as well as existence. |
| [Cancel](scripts/formal/cancel/Recovery.tla) | Stop during wake, 19 | Race cancellation against publication and a late completion. Ensure a sibling retains its slot and budget. |
| [Environment](scripts/formal/environment/Recovery.tla) | Batch contents and atomic application, 11 | Interleave uploads for distinct views, then deliver a stale append, discard or commit. A path absent from a projection cannot become a deletion. |
| [Reuse](scripts/formal/reuse/Recovery.tla) | Mode and chunk sharing, 8 | Two projections reference one chunk. Retire one while the other is pinned, then revoke access and try to reuse a cache lease. |

| Lean module | Existing statement | Proposed extension or reuse |
|---|---|---|
| [Checkpoint](scripts/formal/Checkpoint.lean) | Replay from retained suffix and exact selection with and without checkpoints | Prove generation and policy binding survive replay for the supervisor. Test checkpoint decoding and mismatched versions separately. |
| [Prefix](scripts/formal/Prefix.lean) | Longest consecutive usable prefix | Preserve independent readability fixtures. Reject missing or reordered receipt rows before accepting a verified prefix. |
| [Write](scripts/formal/Write.lean) | First relevant outcome and later write count | Share a first-relevant-event lemma with charging. Preserve the distinction between an uncertain write and a late success. |
| [Charge](scripts/formal/Charge.lean) | Outstanding call and first final charge | Lift to keyed streams. Prove an unrelated role's receipt leaves this role's ledger unchanged. |
| [Import](scripts/formal/Import.lean) | Latest distinct publication per owner | Generalize owner and operation identity to an authorized run and generation. A duplicate old receipt cannot move the latest pin. |
| [Export](scripts/formal/Export.lean) | Original-or-proposed destination and strict replacement | Reuse the strict case for version equality. A previously matching output alone cannot authorize an adversarial publication. |
| [Cache](scripts/formal/Cache.lean) | Every numbered slot matches a visible version | Include authority and projection in the lease. Test that hidden slots cannot be inferred through omission, numbering or an extra entry. |

### Consolidate where the semantics match

1. **One evidence format and registry.** Give every suite a requirement ID,
   implementation entrypoint, typed input, action, result, independent
   readback, abstraction version, assumptions, bounds, positive control
   and named mutants. Register each once. Generate the list of checks and
   summaries from the registry. Keep expected behavior in separately owned
   properties. Adapters project a raw observation to TLC records and Lean
   values. Include fixture seeds and a replay command with every failure.
2. **One labeled trace checker.** Today `Conforms` accepts an unchanged
   adjacent state or membership in `Steps`. `Covered` asks for each reachable
   state pair. Two different operations with the same pair are indistinguishable.
   Record the action at the caller, including arguments and operation key.
   Require `(before, action, after)` to match an independently specified
   transition. Permit stuttering for enumerated reasons with observed evidence
   of no effect. Report missing actions and forbid unclassified stutters.
   Keep the current pair checks until the labeled version subsumes them.
3. **Shared TLA+ operators for publication.** Extract small predicates for
   base comparison, generation fencing and consuming an existing receipt.
   Instantiate them in imports, environment and adversarial publication
   where their rules coincide. Keep replica block completeness, permission
   reuse and rewind notices in their own modules. Model a small composition
   of publish, cancel and retry with two view IDs. Avoid a Cartesian product
   of every subsystem.
4. **Shared Lean lemmas for histories.** Define a projection of a keyed
   event stream and prove filtering commutes with the relevant fold. Reuse
   a lemma about the first selected event. Write resolution still counts
   later writes, charging ignores later receipts, and import pins select
   the newest distinct successful publication. State event order explicitly.
   [Contract.lean](scripts/formal/Contract.lean) uses newest-first publication
   histories while delivery folds consume arrival order. Reversing a stream
   silently would invalidate the comparison.
5. **Keep the oracle independent.** A type definition, fixture format and
   replay harness can be shared. Do not generate both a guard and the
   property that judges it from the same predicate. No observation may be
   used to define which model transitions are legal. Do not derive the
   expected result from `reply.ok`, a candidate's own trace or the number
   of states reached. During migration require both suites to agree on raw
   fixtures and reject the original mutants before deleting duplication.

For instance, feed this illustrative observation to both adapters. The
fixture chooses the action and edits the live file independently. The
workspace reports the result. A separate reader inspects the durable state.

```json
{
  "requirement": "a stale candidate cannot replace a peer edit",
  "input": {"run": 1, "verifiedBase": 4, "peerWrite": 5, "candidate": 6},
  "action": {"kind": "publish", "key": 12, "generation": 2},
  "observed": {"reply": "conflict", "live": 5, "publicationCount": 0}
}
```

Lean checks the point decision against the independent input relation.
TLC checks whether the history can lead to this state and whether a late
retry could violate safety. The fixture checks actual bytes and modes before
mapping them to version IDs. Neither checker proves the adapter correct.
Inject a swapped ID, wrong key and false success into separate copies of the
observation. Each must fail for the intended reason.

### New obligations for adversarial mode

| Property | Proposed check | Mutation or witness |
|---|---|---|
| Visibility | Lean proves lookup and enumeration depend only on visible entries, allowed ancestors and own writes. Paired runs compare tool results, pagination, errors and emitted context. | Add a hidden file that crosses a listing limit or changes a directory timestamp. |
| Write confinement | Lean proves every non-owned path is unchanged by an accepted delta. Include descendant removal, rename endpoints, modes and tombstones. | Move a directory containing a protected child or replace an ancestor of a hidden path. |
| Membership and completeness | Prove the materialized tree contains every required visible entry exactly once with the approved version. | Drop a mandatory public input. A deny-all implementation must fail. |
| Evidence binding | Lean specifies exact matching of candidate, base, policy, environment, suite and generation. TLC explores changing one between verify and commit. | Reuse a passing receipt after changing the candidate, test suite or image. |
| Atomic publication and recovery | TLC explores two roles, a live peer, one private case, two generations, one cancel, crash and duplicate delivery. Start with smaller pairwise models if needed. | Acknowledge before commit, apply twice, lose a peer edit, or publish a stale generation after restart. |
| Storage lifetime | TLC checks visible roots, pins, references and cleanup. SQLite fixtures validate content and actual reference rows after each cut. | Free a shared chunk early, leak an orphan, or return a prior role's cached bytes. |
| Bounded completion | Check explicit deadline and exhaustion paths. Add temporal properties only with named scheduling and delivery assumptions. | Lose a provider reply or cancel the verifier while a sibling is active. No unbounded automatic retries. |

The visibility claim is a **two-run** property. Fix the caller, allowed files,
public inputs, schedule, randomness and permitted feedback. Vary only hidden
data. Compare public observations up to the next authorized disclosure.
Read equality is an input condition on the authorized subset. Equality of
all observations is the conclusion to prove. Timing, resource contention
and model-provider behavior remain outside that proof. A differential test
with a scripted actor checks the same condition on real execution paths.

### Prevent shortcuts in model and proof generation

- Freeze the requirement, independent examples, theorem signatures, trusted
  imports, checker, finite bounds and acceptable environment before accepting
  a candidate. Record who controls each. Let a spec author propose changes
  in an untrusted tree. Never let a change update its own gate.
- Keep the repository's zero-axiom requirement. Retain the source checks,
  exact signature audit and `#print axioms` checks. Run the trusted audit
  outside the submission. Source scanning and parsing stdout alone cannot
  validate adversarial Lean input. Evaluate the pinned toolchain's
  [comparator](https://github.com/leanprover/comparator) against a trusted
  reference module and independently check the expected declarations and
  dependencies. If validation is unavailable, emit a proposal without a
  trusted proof verdict.
- Give every premise a source, scope and satisfiable example. Exhibit at
  least one permitted success, rejection and recovery. Reject an added
  impossible premise, empty input domain, weakened postcondition, changed
  definition under an unchanged theorem name, or a theorem that assumes
  the safety condition it claims to derive.
- Keep TLA+ initialization, transition definitions, invariants, configuration
  and observed histories separately reviewable. Check that useful actions
  are reachable. Challenge a removed action, a smaller bound, an added state
  constraint, an invariant omitted from the configuration and a mutant that
  returns success on every request. Require a real invariant violation or
  a diagnosed conformance failure. Parser errors and timeouts earn no credit.
- Record trusted computing assumptions explicitly. These include correct
  path normalization, honest mapping of bytes to version IDs, atomic storage
  operations as configured, durable ordering of receipts, authentic caller
  identity and the verifier's independent ability to observe results.
  Exercise each feasible assumption with integration tests. A finite TLC
  run is bounded evidence. A Lean theorem covers its stated abstraction.
  Neither alone verifies the TypeScript implementation or the OS.

## Implementation and evaluation plan

Every step below is future work. Each should have its own reviewable change
and a stop condition.

| Order | Change | Exit criterion |
|---|---|---|
| 1 | Freeze fixture contracts and add an offline comparison harness. Start with the shared rewind example and an export race. | It accepts known valid alternatives, rejects known broken revisions and distinguishes an invalid critic test from a product bug. |
| 2 | Introduce the shared evidence schema and labeled TLC checker. Port rewind first. Add first-receipt lemmas behind existing Lean signatures. | Current observations and mutants still pass their expected checks. A swapped action with the same final state fails. |
| 3 | Prototype streamed isolated roots behind a host-only test API. Then add chunk-sharing projections in [workspace-host](packages/sandbox/workspace-host/src/fs) and grant decisions in [core](packages/agent/core/src/control). | Reference and optimized trees agree. Hidden-file changes do not affect public observations. Large unchanged content adds no second copy in the shared store. |
| 4 | Extend workflow validation, the [wire codec](packages/agent/codec/src/wire/domain.ts), [realm client](packages/agent/runtime/src/realm/realm-client.ts), [realm server](packages/sandbox/workspace-host/src/realm/realm-serve.ts) and broker. Add a dedicated request variant. | Two roles can run concurrently. Raw layer selection, stale handles, unauthorized edges, unsupported workers and privilege expansion are refused. |
| 5 | Run a trusted external verifier with disposable candidate processes and a separate evidence store. Begin with report-only publication. | Scripted Linux and macOS runs demonstrate both a verified repair and a blocked false fix on WASM and Docker where supported. |
| 6 | Add transactional workspace publication, crash recovery, CLI, API and MCP surfaces and policy inspection. | Forced termination at each durable boundary leaves one authorized result or the original workspace. Repeated recovery, cancellation and peer edits preserve that guarantee. |
| 7 | Add competing implementations, optional white-box review and the spec/proof profiles. Extend to remote backends after capability tests. | A spec critic can challenge a vacuous proof and produce a concrete counterexample without changing the verifier. Remote runs pass the same contract tests. |

### Experiment design

Use the same tasks, base revisions, public interfaces, tools, wall-clock
ceilings and total inference budgets. Randomize role assignment and evaluation
order. Keep model families and sampling parameters recorded. Compare paired
outcomes for each task across these arms.

1. Single writer with public tests.
2. Single writer with an equal budget for a second independent attempt.
3. Writer and fresh read-only reviewer using today's workflow.
4. Writer and blind test author with projected views and an external grader.
5. The same setup plus a post-seal white-box challenge or competing solution.

The primary measure is the fraction of tasks repaired on a **separate
evaluation suite** that no arm can query during its run. Report paired
differences with uncertainty by task, per-repository results, false
acceptances, false rejections, inconclusive outcomes, distinct confirmed
defects, time to first witness, wall time, token cost, changed bytes, peak
memory and additional stored chunks. Count all attempted tasks, including
timeouts. Blind the evaluator to the producing model. Publish negative
results and confidence intervals before making claims of improvement.

Start with these reproducible cases.

| Fixture | Faults and controls |
|---|---|
| Shared rewind and interrupted checkout | Lost reply on each side of commit, peer edits, content-preserving inode replacement, valid retry and genuine partial prefix |
| Competing fixes | Two correct algorithms with different internals, one public-example special case and one over-specific critic test |
| File visibility | Nested hidden entries, empty parents, aliases, large files, threshold crossings, moves, deletes, cache reuse, helper tools, MCP and environment switches |
| Grader independence | Skipped tests, false success text, modified test discovery, untrusted structured output and a noisy flaky witness |
| Formal fidelity | False antecedent, vacuous invariant, unvisited transition, reordered receipts, wrong trace adapter and a valid alternative statement with equivalent behavior |
| Recovery and cost | Duplicate receipts, interrupted cleanup, identity reuse, changed live base, cancellation after seal, concurrent verification and exhausted budget |

**Release criteria.** Block on any unauthorized data exposure in the declared
test matrix, wrong publication, missed mandatory control, duplicate durable
effect or unaccounted charge. Keep the feature opt-in until paired trials
show a useful repair improvement at a cost the deployment accepts. A mode
that adds expense without improving final held-out correctness should remain
an experimental profile.

Run deterministic fixtures, existing formal checks (`pnpm run formal`),
cross-host conformance and crash tests on GitHub runners. Use the same
sandbox scenarios with `sockerless-cloud` and `floci` when remote execution
is in scope. CI requires no inference credentials. Keep live comparisons
local and opt-in with explicit cost caps. Publish the evidence schema, replay
instructions, exact assumptions and failure interpretation in CONTRIBUTING.md
as each implementation change lands.

## Decisions for the first implementation

- Prefer an enforceable two-role protocol and a trusted command-level grader
  for one well-specified task. Defer open-ended debate and arbitrary private
  in-process tests until their disclosure limits are understood.
- Use streamed isolated roots as the reference and copy-on-write projections
  as the target. Preserve separate conversation histories. Never expose the
  full named workspace to participants by default.
- Begin with a report and a retained candidate. Enable automatic workspace
  publication after the stale-base, recovery and cancellation tests pass.
  The user configures authority ahead of time. No run pauses for approval.
- Keep diagnostic tests amendable, release checks frozen, and final evaluation
  independent. If the requirement itself is ambiguous, return the competing
  interpretations and a witness. Do not silently select whichever version
  makes the implementation pass.
