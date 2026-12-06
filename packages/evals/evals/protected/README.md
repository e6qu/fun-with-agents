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
| `results/` | Where a result log kept in the repository goes. None is kept yet, so the directory is not there. |

The one part of the suite outside it is `packages/evals/evals/tasks/dev/`: the
statements of the development tasks, without their graders. The agent may read
those, and the summary of its failures on them that `summary` writes, and
nothing else (X12).

`/self/src` in a session is built from `packages/<component>/<name>/src` only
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
  another user through `sudo -n`.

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
