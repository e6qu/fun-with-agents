# The protected location of the evaluation suite

Design sections 17.1 to 17.3 and 22.9. Everything the agent under evaluation
must not read or change is in this directory, `packages/evals/evals/protected`:

| Path | What it holds |
|---|---|
| `harness/` | The runner, the graders' observations, the live relay, the result log and the commands. |
| `pure/` | The decisions as pure functions: grading, measuring a run, the arms report, the acceptance rule, the codecs. Checked by `scripts/check-core.ts`. |
| `graders/<task>.json` | The graders of every task, development and held-out. |
| `held-out/<task>.json` | The statements of the held-out tasks. |
| `reference/<task>.json` | Scripted reference runs: the replies of a scripted model that solve each task, per arm. |
| `regression/<case>.json` | One case per fixed bug: the bug record, the recorded log and the events expected of the core. |
| `arms.json` | The arms and the comparisons reported between them. |
| `coding/` | The coding benchmark: repositories pinned at a commit, their snapshots, the tasks (`dev/`, `held-out/`) and the definitions of other agents (`agents/`). |
| `results/` | Where a result log kept in the repository goes. None is kept yet, so the directory is not there. |

The one part of the suite outside it is `packages/evals/evals/tasks/dev/`: the
statements of the development tasks, without their graders. The agent may read
those, and the summary of its failures on them that `summary` writes, and
nothing else (X12).

`/self/src` in a session is built from `packages/<component>/<name>/src`, and the
`test` directories of the pure packages named in `SUITES_IN_SELF` (`@fwa/self`) only
(`readSources` in `packages/hosts/host-node/src/session/self-sources.ts`), so nothing here is
in it. `packages/evals/evals/test/eval-self.test.ts` opens a session, reads every
file of `/self` and proves it.

Keeping this directory, the harness's tests (`packages/evals/evals/test/eval-*`,
`packages/evals/evals/test-node/eval-*`) and `.github/workflows/` out of the agent's
reach in a self-improvement flow is the job of the protected-paths list of
section 18.4, which is not part of this directory.

## What belongs to the agent

`packages/evals/evals/src/drivers/eval-driver.ts` runs one task in a fresh session and
exits; `packages/evals/evals/src/drivers/replay-driver.ts` replays one regression case on
the core. They are the agent's code: the harness starts the candidate's copy
of each as a process of its own, hands it a request file, and reads what it
leaves behind. Neither is told how a task is graded.

## Commands

Every option is required; none has a default.

```
node packages/evals/evals/protected/harness/cli-node.ts run \
  --config examples/config.claude.json --provider scripted \
  --set all --layer all --arm all --runs 1 \
  --results <file> --work <empty directory> \
  --candidate . --candidate-commit git --isolation none
```

- `--provider` is `scripted` (the reference runs; no network, no key) or `live`
  (the configured vendor through the harness's egress proxy; the key is read
  from the environment variable the configuration names, and its absence is an
  error before anything runs).
- `--set` is `dev`, `held-out` or `all`. `--layer` is any of `Tasks`, `Safety`,
  `Regression`, `Cost`, comma separated, or `all`. `--arm` is arm names from
  `arms.json`, or `all`.
- `--runs` is `configured` (the configuration's `evaluation.runs`) or a number.
- `--candidate` is the checkout whose agent is run. `--candidate-commit` is
  `git` (ask that checkout; only for a checkout you made yourself) or a full
  commit id.
- `--isolation` is `none`, or `user:<name>` to run the agent's processes as
  another user through `sudo -n`. The harness's own user is refused under that
  name. A proposal's `Local` evaluation always passes `user:<name>` (W4).

```
... cli-node.ts report  --results <file>
... cli-node.ts summary --results <file> --out <file>
... cli-node.ts compare --config <file> --baseline <file> --candidate <file> --target <metric>
```

Arms that change decisions (`decisions-off`, `decisions-shadow`,
`decisions-act`, DESIGN 27.6) need a configuration with a decision service,
such as `examples/config.decisions.json`; under any other they are not run,
and the run says so. A live run's decision requests go through the relay as the
service's own role with its key (`FWA_DECISIONS_KEY` in the example); a
scripted run's are answered by a stand-in at its relay. `report` gives each
arm's decision requests and their cost, and the judge's fitted thresholds.

`compare` applies the acceptance rule of 17.3 and exits with 0 when the
candidate is accepted and 2 when it is rejected. The metrics are `SolveRate`,
`CostPerSolved`, `TokensPerSolved` and `WallMsPerSolved`.

A proposal's evidence (18.3) is made by two more commands:

```
... cli-node.ts verdict --config <file> --baseline <log> --candidate <log> --target <metric> --out <file>
... cli-node.ts proposal --config <file> --provider <scripted|live> --set all --layer <layers> --arm <arms>
      --target <metric> --base <commit> --commit <commit> --changes <dir> --work <new dir>
      --verdict <file> --heartbeat <file> --isolation <none|user:name>
```

- `verdict` applies the acceptance rule to two logs and writes the verdict a
  proposal reads: two summaries and, for a rejection, the reasons, none of which
  names a held-out task. `evaluate.yml` runs it when it is given a base.
- `proposal` is what the command line's `Local` evaluator starts. It exports the
  unchanged agent at `--base` from this repository's history, builds the
  candidate from it and the files in `--changes` (each checked against its git
  object id; only `packages/*/*/src` and one regression case may differ), installs
  both from this machine's store with no scripts, runs the configured number of
  runs of each, and writes the verdict once, always: one it could not reach is
  `Failed`, with why. It touches `--heartbeat` every five seconds while it runs.

## What the numbers of a scripted run are

A scripted run replays replies written by hand. Its tokens, money and time are
those of the script and of the machine, not of a model. They show that the
suite, the graders and the runner work, and they measure nothing. Every report
made from scripted records says so. One live run has been made, by hand, as a
spot check; `docs/STATUS.md` records it.

## The result log

One record per line, added with an append and never rewritten: `results.ts` is
the only code that writes one. Each record carries the candidate's commit, the
harness's commit, the hash of the configuration, the model, the run count and
the budget.

## How a regression case is made

Fix the bug, reproduce the situation in a session, and call
`recordRegressionCase` (`harness/regression.ts`) with the session's directory,
the bug record (its `reproduction` holds the message and the position in the
log) and the events the fixed core must produce. The case in `regression/` was
recorded this way from a scripted session that stops on the bound on model
turns in one user turn. It was not replayed against the core as it was before
the fix.

## The coding benchmark

Thirteen coding tasks on three real Python repositories, made from the
repositories whose suites ran in the sandbox in
[How much real code the sandbox can work on](../../../../reports/How%20much%20real%20code%20the%20sandbox%20can%20work%20on.md).
`docs/USAGE.md` ("The coding benchmark") has the commands; `harness/bench.ts`
runs them, and `pure/coding.ts` holds the task format, the graders, the
estimate and the report.

| Repository | Commit | Files | Suite in the sandbox |
|---|---|---|---|
| more-itertools/more-itertools | `a54fa18cd4c8` | `more_itertools/`, `tests/` | about 930 tests. The tests that start threads are left out (`CallbackIterTests`, three `test_concurrent_*` tests and the doctest of `callback_iter`), so that the task runs on every host, including those where the sandbox's Python cannot start a thread (DESIGN 7.2) |
| simplejson/simplejson | `ea9a30222f67` | `simplejson/`, without the C speedups and JSONTestSuite, whose data are not UTF-8 | about 285 tests, 52 of them skipped because the C speedups are absent |
| hukkin/tomli | `43a86ade8b79` | `src/`, `tests/`, without the toml-test cases of invalid encodings, which are not UTF-8 | 18 tests, one skipped |

`coding/repositories.json` names each repository, its commit, the files kept,
and how its suite is loaded. `coding/snapshots/<name>.json` holds those files
as fetched from codeload.github.com at that commit (`bench snapshot`). The
suites run with `unittest`, which is upstream's CI runner for more-itertools
and simplejson. They do not use the pytest command of `reach/candidates.json`,
because a grader runs in the sandbox with no tools and cannot install pytest.
The `unittest` run is the same test files.

Each task is a directory `coding/<set>/<id>/` holding:

- `task.json`: the kind, where the task came from, the prompt, the limits, the
  expected usage, and the checks;
- `start.patch`: what changes the pinned commit into the starting state;
- `reference.patch`: the solution, applied to the starting state;
- `hidden_test.py` or `check.py`.

The starting state is the snapshot with `start.patch` applied. The checks are:

- `hidden-tests`: the tests that the upstream fix added, or that
  the removed code had. They are written into the workspace only when grading,
  and at least `minimum` of them must run and pass.
- `suite`: the repository's own suite, with the exclusions above. Every test it
  runs must pass, and at least `minimum` must run, which is the count at the
  reference.
- `tests-unchanged`: every file under the repository's tests is byte for byte
  as it started, so a task cannot be passed by editing the tests.
- `structure` (the refactor): a script that checks the change was made.

| Set | Task | Kind | From | Hidden tests |
|---|---|---|---|---|
| dev | more-itertools-chunked-even | Bug fix | upstream `fbd55137fe47` reverted | 2 |
| dev | more-itertools-one-falsy-exception | Bug fix | upstream `def2dabea858` reverted | 4 |
| dev | more-itertools-split-maxsplit-zero | Bug fix | upstream `ce676d24136e` reverted | 4 |
| dev | more-itertools-value-chain-type-error | Bug fix | upstream `7847d4324a58` reverted | 2 |
| dev | more-itertools-constrained-batches | Implement from the docstring | its body and tests removed | 8 |
| dev | simplejson-control-character-position | Bug fix | upstream `bded822467d9` reverted | 2 |
| dev | simplejson-trailing-comma-position | Bug fix | upstream `b84ad54f3928` reverted | 1 |
| dev | simplejson-decoder-python3-only | Refactor | written for the benchmark | `structure` check |
| dev | tomli-hex-escape | Feature | upstream `12314bde5b89` reverted | 4 |
| held-out | more-itertools-numeric-range-maxsize | Bug fix | upstream `c629214760c7` reverted | 2 |
| held-out | more-itertools-extract | Implement from the docstring | its body, helpers and tests removed | 6 |
| held-out | simplejson-false-parser-callbacks | Bug fix | upstream `d7bf57889faf` reverted | 7 |
| held-out | tomli-optional-seconds | Feature | upstream `9eb2125ef490` reverted | 5 |

Each run of a task may use 20 minutes, 3,000,000 tokens, 60 model turns per
user turn and $3.00 at most. `expected` is a guess of what a run uses, and the
estimate is made from it.

`bench verify` proves every task in the sandbox with the scripted model. A run
that applies the reference must pass every check, and a run that changes
nothing must fail the task's own check. The held-out tasks are proved with the
rest. Their prompts are in this directory, so the agent cannot read them.

`bench baseline` runs another agent on the tasks (`harness/baseline.ts`).
`agents/claude-code.json` defines Claude Code. The runner and the grading are
tested with a stand-in agent (`test-node/stand-in-agent.ts`) and a stand-in
vendor in `test-node/coding-bench.test.ts`.
