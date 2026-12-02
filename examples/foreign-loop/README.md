# A loop of its own around the agent core

This example drives the agent core (`makeAgent` from `@fwa/core`) without
anything else of this repository: no session, no ports, no host, no
configuration file. Its effect performer answers model calls from a script and
file requests from a workspace held in memory. It is the smallest shell that
keeps the contract of DESIGN section 8, and the test of requirement I6.

- `src/loop/loop.ts`: the shell. It takes a message, steps, commits the events
  and effects, performs each effect, and posts every outcome back as a message.
- `src/model/scripted-model.ts`: the model, as a list of turns.
- `src/workspace/memory-workspace.ts`: files in memory, and how a reply is
  rendered for the model.
- `src/parameters/parameters.ts`: the agent's parameters, every one written out.

It depends on `@fwa/core` and nothing else; `packages/evals/evals/test/foreign-loop.test.ts`
checks that, runs a turn through it, and restarts it in the middle of one:

```bash
node scripts/with-temp.ts node --test packages/evals/evals/test/foreign-loop.test.ts
```

## The core

`makeAgent(parameters, zero)` returns an actor with four functions (DESIGN 8.2):

- `step(state, message)` returns `{ events, effects }`. It decides and performs nothing.
- `apply(state, event)` returns the next state. The state is the fold of `apply` over the log.
- `accepts(state, priority)` says whether the mailbox may hand over a message of
  that priority now.
- `initial` is the state before the first event.

## The cycle (DESIGN 8.3)

1. Take the next message from the mailbox: the first of the highest priority
   (`Interrupt`, then `Next`, then `Later`) that `accepts` allows.
2. Call `step` with the current state.
3. Commit the returned events to the log and the effects to the outbox, together.
   Only then fold the events into the state held in memory, so it is never ahead
   of the log.
4. Perform each committed effect, in the order it was committed. Every outcome,
   success or failure, becomes a message in the mailbox.

The shell never chooses a tool, reads a result to decide what to do, or retries by
another route. Those are the core's decisions.

## The effects and what answers each

Every effect has an `id`, which is its idempotency key, a `mode`, and a
`deadlineMs` (K4). An `Awaited` effect is answered by exactly one of the messages
below. A `Detached` effect is complete once delivered, and only a failure comes
back. `answersTo(kind)` in `@fwa/core` is the same table as code; this loop checks
every answer against it.

| Effect | Answered by | What this loop does |
|---|---|---|
| `CallModel` | `ModelResult`, `EffectFailed` | Builds the request with `assembleRequest` from the log, events `fromSeq` through `throughSeq`, and asks the script. |
| `Judge` | `JudgeResult`, `EffectFailed` | `EffectFailed`. A root agent is not judged. |
| `RunTool` | `ToolResult`, `EffectFailed` | `EffectFailed`: it has no tools besides the file tools. |
| `RunHook` | `HookVerdict`, `EffectFailed` | `EffectFailed`: it configures no hooks, so none is asked for. |
| `Egress` | `EgressResult`, `EffectFailed` | `EffectFailed`: it has no network. |
| `WorkspaceOp` | `WorkspaceResult`, `EffectFailed` | An `Fs` request is answered with the reply and its rendering for the model. `Exec`, `HostReturn` and `Kill` get `EffectFailed`. |
| `SendMail` | `EffectFailed` only | `EffectFailed`: there is no other agent. |
| `SpawnAgent` | `EffectFailed` only | `EffectFailed`. Its parameters allow no spawns. |
| `RecordLink` | `EffectFailed` only | Delivered: there is no directory to record in. |
| `SetTimer` | `TimerFired`, `EffectFailed` | Left waiting. Nothing here runs long enough for a turn's time limit. |

A file tool call from the model reaches the shell as a `WorkspaceOp` with an `Fs`
request; the tool's result is the `content` of the `WorkspaceResult`, which is what
the model is shown, so the shell decides how a reply reads. The model's tool calls
reach the core already parsed: each `ToolUse` part carries an `invocation`. Turning a
vendor's tool arguments into one is the shell's work; in this repository the tool
registry does it, and here the script writes invocations directly.

`WorkspaceResult` with a `HostCall` body is the one answer that is not final: a
running program asking for a tool call. This loop runs no programs.

## Ordering and idempotency

- Effects are performed in the order they were committed, and messages are taken by
  priority and then in the order they were posted.
- An awaited effect is answered once. Answering it removes it from the outbox and
  posts the answer as one change, so a crash leaves either both or neither.
- On every start, including the first, the shell folds the log and posts `Resumed`
  (DESIGN 8.5). It lists the awaited effects that were committed and never
  answered, and takes them out of the outbox: the shell does not perform them again
  on its own. The core decides: a model call is asked again under its original id,
  and a tool call with no result is recorded as `tool_outcome_unknown`, with the
  model told to check before going on.
- A detached effect still in the outbox after a crash is delivered again under the
  same id, in commit order, before any new message is handled.
- A performer must give the same outcome for the same id. The script returns the
  answer it gave before for an id it has seen; a vendor that honours an idempotency
  key does the same. In this repository's workspace, a snapshot, rewind or fork asked
  again under its key is answered as it was the first time (DESIGN 6.2).
- A message the current state does not expect is an error (DESIGN 8.2), not
  something to drop.

## What it leaves out

It runs synchronously and enforces no deadlines: a real shell aborts the work behind
an awaited effect whose deadline passes and answers `EffectFailed` with
`DeadlineExceeded` (DESIGN 8.5). It keeps its log, outbox and mailbox in memory, in
a value the caller holds; a restart is a new loop over the same value. It has no
egress proxy, hooks, programs, timers that fire, or other agents.
