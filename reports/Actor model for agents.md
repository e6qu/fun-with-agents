# The agent is already an actor that never awaits; formalise that, do not replace it

The worry behind the question is real: actors and async/await do not mix well. An actor is meant to handle one message at a time, to completion. An LLM agent spends most of its life waiting on a model call or a tool that takes seconds or minutes. Runtimes that let the handler `await` pick one of two costs. Either the mailbox is locked for the whole wait (Orleans by default, Dapr, Restate's exclusive handlers), so steering, cancellation and replies queue behind the model call and call cycles can deadlock. Or other messages interleave at every `await` (Orleans `[Reentrant]`, Durable Objects across `fetch`, Ray async actors, Temporal signal handlers, AutoGen 0.4), which brings back races inside the actor. AutoGen, the framework most often cited as "actors for agents", runs every message in its own asyncio task and had to add a FIFO lock to its group-chat agents. **This project avoided the dilemma by design.** Its agent core is `step(state, message) -> {events, effects}`: pure, synchronous and with no `await` anywhere. A model call leaves as an effect value, the shell performs it, and the answer comes back later as a message in the same durable mailbox as steering, mail and cancellation. That is the textbook way out, the one Akka calls `pipeToSelf` and that Akka Persistence and Jido make into the whole programming model. It is also stricter than most JavaScript actor runtimes manage. Events fit the same model: each actor's state is the fold of its own log, mail between actors is exactly-once within a session, other effects are at-least-once under idempotency keys, tool calls are at-most-once with an explicit "outcome unknown", and clients follow the log by sequence number. Where the project departs from a real actor model, it is not about async. Actors are not location-transparent: a session's actors share one process, one thread and one SQLite store, and exactly-once mail depends on that. The shell reads actors' folded state directly. Supervision is a set of special cases with two gaps. Timers are in memory. The contract's guarantees are spread across DESIGN, STATUS and comments rather than stated once. **The recommendation is to keep the model, write the actor contract down as one section with a conformance suite that every host runs, and close the gaps (option B).** Moving to one Durable Object per agent (option C) is the only "fuller" step with a real payoff, and it should wait for a measurement showing that one object per session is too small. Adopting a framework, or rewriting the loop as async/await, should be declined.

## What exists today

The details, with file and line references, are in `research_notes/Actor model for agents/this_project.md`. In short:

| Concern | What the design and code do | Where |
|---|---|---|
| The actor contract | `initial`, `step`, `apply`, `accepts`. Three kinds implement it: agent, workflow, session directory. Project memory is a store, not an actor (STATUS) | `core/src/agent/actor.ts:12-20`; D7, D16, D25, D28 |
| A turn of the actor | One `step` over one message. Synchronous, so it runs to completion; the runner is not reentered | `runtime/src/session/runner.ts:288-349` |
| A turn of the user | Many steps: model call, tool calls, hooks, answers, each a message. Other messages are taken in between | DESIGN 8.4, 9.1 |
| Long calls | An `Awaited` effect with a deadline and an idempotency key; the answer is a message. A code-mode program asks for tool calls through non-final answers | `core/src/agent/protocol.ts:268-358`; `runner.ts:186-198` |
| Mailbox | A durable SQLite table per session, ordered by priority class (`Interrupt`, `Next`, `Later`) then insertion id. `accepts` holds `Later` until the agent is at rest | `runtime/src/store/sql-store.ts:68-70,191-197`; `core/src/agent/agent.ts:2316-2325` |
| Commit rule | Events, effects and the dequeue of the message in one transaction, before any effect is performed (D17) | `runner.ts:324-341` |
| Mail and spawn | Recipient's mailbox entry and sender's outbox mark in one transaction, so mail is exactly once. Spawn is idempotent on the receiver | `runtime/src/session/session.ts:524-598`; STATUS "needs one store per session" |
| Recovery | Fold the log from the last checkpoint, then a `Resumed` message lists unanswered effects. The core reissues a model call under its key, marks a tool call `tool_outcome_unknown`, replays a program | DESIGN 8.5; `runner.ts:87-155` |
| Failure | A shell fault becomes `EffectFailed`. A core fault halts the actor and records the reproducing message (K6). Repeated recovery failure at one log position halts it (K7). A halted agent's parent is told and its children are cancelled | `runner.ts:302-322,357-373`; `session.ts:609-637` |
| Steering | A user message with a priority. `Next` reaches the model in the next request; `Interrupt` also skips the turn's not-yet-run tool calls; stop and cancel halt and abort open requests | DESIGN 9.1, 30.6; `agent-apply.ts:271-294` |
| Observers | Clients follow an actor's log by sequence number from the store; a slow client is ended; deltas are streamed and not stored | DESIGN 21.4; `runner.ts:341-343` |
| Hosts | One runner class on every host; the JavaScript event loop is the scheduler. On Cloudflare, one Durable Object per session holds all its actors | DESIGN 7.3 |

## The turn: why "actors versus async" is not a problem here

The table compares what happens to an actor's mailbox while a slow model or tool call is under way.

| Runtime | While the slow call runs | Consequence |
|---|---|---|
| Orleans (default) | Mailbox locked until the handler returns | Steering waits; A calls B calls A can deadlock ("the cost ... is liveness") |
| Orleans `[Reentrant]` | Other requests interleave at each `await`, one turn at a time | Live, but state can change under a suspended handler |
| Dapr actors | Turn-based lock; the docs advise actors that "won't block callers with unpredictable delays by issuing I/O" | An LLM call is exactly that kind of delay |
| Restate virtual object | One exclusive handler per key; shared handlers read only | Same as Orleans default |
| Durable Objects | Input gates block events during synchronous code and storage calls; `fetch` opens the gate | Interleaving at every model call |
| Ray async actor | One event loop, up to 1000 concurrent tasks by default | Interleaving by default |
| Temporal | Signal and update handlers that block "can run interleaved with the main Workflow" | Races unless handled in the main loop |
| AutoGen 0.4 core | "each message in a separate asyncio task concurrently" | Interleaving; group chat adds a FIFO lock per agent |
| Akka (`pipeToSelf`), Akka Persistence, Jido v2 | Handler returns; the result arrives as a message | No interleaving within a turn, no lock held |
| **This project** | `step` returns an effect; the answer is a later message | **No interleaving within a step, mailbox stays open** |

So in Orleans' terms the agent is a reentrant actor whose continuations are explicit, logged states rather than suspended coroutines. That gives the benefits of both columns. Steering, mail and cancellation are taken during a model call. Nothing in the state can change underneath a half-run handler, because no handler is ever half-run. Replay is exact, because every continuation is in the log, not on a call stack. The price is that every multi-step behaviour has to be written as a state machine, which `agent.ts` at 2,400 lines shows is not small. That price has already been paid.

Two refinements from prior art are worth noting, though neither is urgent. Akka Persistence stashes incoming commands while a persist is in flight; here the commit is synchronous, so nothing needs stashing. Erlang/OTP 28 added priority messages that overtake ordinary ones while keeping order among themselves, which is what `Interrupt` does here; its documentation warns that priority messages are "very seldom" needed and that a process accumulating many of them should be redesigned. The project uses `Interrupt` for user stop, cancel, deletion, `Resumed` and workspace moves, which fits that warning.

## Events: the log is the actor

The project is an event-sourced actor system in the Akka Persistence sense: `step` is the command handler, `apply` the event handler, effects are performed only after events commit, and recovery is a fold. The OpenHands SDK made the same choice in 2025. It measured persist latency at about 0.2 ms per event and recovery under 20 ms, against model round trips of seconds, so the cost is not a reason to doubt it.

Delivery guarantees, as built:

| Path | Guarantee | Mechanism |
|---|---|---|
| Message into an actor's mailbox | Durable before acknowledged (K3) | Commit, then wake |
| Mail and directory records between actors | Exactly once, in one session | Recipient's entry and sender's outbox mark in one transaction |
| Detached effects (spawn, mail) after a crash | At least once, deduplicated by key | Redelivered before any new message; spawn ignores an existing id |
| Model call after a crash | At least once, same key | The core reissues it |
| Tool call after a crash | At most once | `tool_outcome_unknown`; the model is told to check state |
| Code-mode program after a crash | Replayed; applied effects not repeated (T6) | Replay matching |
| Events to clients | Each event once, in order | Followed from the log by sequence number |

These are stronger than the actor model's defaults (at-most-once, ordered per sender-receiver pair) and match what durable-execution engines provide. Microsoft's durable agents, for example, say outright that tool effects "still need their own idempotency guarantees". The exactly-once row is the one that ties the design to a single store per session. STATUS says so, and option C below has to give it up.

**Ordering between actors.** The mailbox gives per-recipient order within a priority class, and in one store that order is commit order. So in practice a session's mail is causally ordered. Nothing in the contract promises this, and any move to several stores would leave only per-sender order, as in Erlang. The contract should state which of the two it guarantees. The recommendation is per-sender order, so that a later move does not silently break code that relied on more.

**Steering mid-turn.** A user message is never an interruption of running code, because no code is running between steps. `Next` is recorded and reaches the model in its next request. A turn cannot end, and a summary cannot cut, until a request has included it (DESIGN 9.1). `Interrupt` also skips the tool calls of the current model turn that have not run. An in-flight model call is not aborted by a steer, only by stop, cancel or a deadline. That is a reasonable choice, and it matches what Cloudflare's Pi harness describes as an "inbox of follow-ups and steers". It should be written into the contract, because a reader expecting `Interrupt` to abort the call will be surprised.

**Cancellation** travels as mail (`Cancel` becomes `CancelRequested`) and propagates down the tree (MA3). The shell aborts the stopped actor's open requests after the `stopped` event commits.

**Timers** are where the design and the build differ most. K9 says "timers ... are states in the log". In fact, deadlines are in-memory timers in the runner, and a restart turns every open awaited effect into an entry in `Resumed` rather than re-arming it. `SetTimer` exists in the protocol and the shell, but the agent core never emits it, and its answer would also be reported as unanswered after a restart. This is Dapr's distinction between timers, which are lost on deactivation, and reminders, which are persisted. Nothing uses a durable timer today, so this is not a bug. But the first feature that does ("check the build again in ten minutes", a scheduled wake-up on Cloudflare) will need `SetTimer` re-armed from the outbox's stored `deadline_at`.

**Observing from outside** is already the event-sourced read side: a client names the first event it lacks and is sent the rest from the store, then live events. The directory's log is followed the same way and the graph is derived from it. No change is needed.

## Supervision: crash-only, and deliberately not "let it crash" for the core

OTP supervision assumes most faults are transient, restarts the child from a clean state, and gives up after a restart intensity (by default one in five seconds). Akka typed changed its default to stop. This project splits faults by where they happen, which is the right split for a deterministic core over a replayable log:

| Fault | Erlang/OTP | This project |
|---|---|---|
| In the imperative shell (a port throws) | Crash, supervisor restarts | Becomes `EffectFailed`; the core decides |
| Process killed, deploy, eviction | Supervisor restarts | Restart unit is the actor; recovery is the fold (K2, K5) |
| In the pure logic | Crash, restart, likely crash again until intensity is exceeded | Not retried (K6): replay would fault the same way; halt, keep the reproducing message, file a bug record |
| Repeated recovery failure | Restart intensity per time window | Limit per log position (K7) |
| Child halts | Link or monitor signal to the parent | The shell sends the parent a failed `TaskResult` on the child's behalf and cancels the child's children |
| Workflow node fails | Supervisor strategy | Declared retry count on the same model (MA15) and declared failure handling (MA10) |

Two gaps were found in the code:

1. **A workflow that halts tells no one.** The workflow binding's `halt` writes no events (`session.ts:473`), and only agents have the `afterStop` path that reports to a parent. A workflow whose core faults, or whose recovery keeps failing, stops without `workflow_finished` and without a `WorkflowResult`. Its spawner waits until one of its own bounds ends the turn. The directory has the same empty `halt`. No test covers either case.
2. **K6 says the session halts; the code halts one actor.** The runner sets `halted` on the faulting runner only, and the session records the fault and carries on. Halting the actor and failing up to the parent is the better behaviour, because it is what an OTP supervisor would do with a non-restartable child. DESIGN 23.2 and K6 should say so.

Neither gap calls for a supervision framework. Both call for one rule in the contract: every actor kind, when it halts for any reason, produces a final event and a report to the actor that spawned it.

## Where the design departs from a real actor model

| Departure | Effect today | Matters if |
|---|---|---|
| Not location-transparent: ids resolve in one process and one store | Exactly-once mail; simple recovery | Agents of one session must run in different isolates or machines |
| The shell reads actors' state directly (decision settings at spawn, a halted actor's children, `loadedTools` when a model request is built) | Convenient and safe on one thread; couples the shell to co-location | Actors move apart; or the state at perform time differs from the state at commit time |
| DESIGN 9.1 says each agent is its own Durable Object; 7.3 and the code use one per session | A reader gets two answers | Anyone plans work on Cloudflare from 9.1 |
| Mailboxes are unbounded; no backpressure on senders | Spawn-rate, depth and budget limits bound the main sources | Many children report at once, or a client floods `send` |
| Ordering guarantee is stronger than stated | Code may rely on causal order without knowing it | Mail crosses stores |
| Timers are not durable; `SetTimer` unused | None today | A scheduled wake-up is added |
| Supervision is per actor kind, in the shell | Two gaps above | A new actor kind is added |

None of these is the async problem the question started from. All but the first can be fixed without changing the model.

## Does a fuller actor model make sense here?

The usual reasons to adopt an actor runtime are scale-out across machines, transparent placement and recovery of very many small actors, and freedom from locks. Dapr's guidance is "thousands or more" units. A session here has a root agent, a few to a few dozen children, a workflow or two and a directory. Its throughput is set by model latency, not by message handling. Freedom from locks is already achieved. So the generic benefits are small.

One specific benefit is real: **isolation of resources on Cloudflare.** One Durable Object per session puts every agent and the directory in one isolate with a 128 MB limit and one thread; the workspace facet has an isolate of its own. DESIGN 3.8 sets a target of 64 MB of steady heap for the agent object, and STATUS says this has not been measured. If a session with many children does not fit, one object per agent is the way out, and it is what Cloudflare's own Agents SDK does. The cost is large and specific:

- Mail crosses storage, so exactly-once becomes at-least-once with a deduplicating inbox keyed by effect id. This is Akka's reliable delivery, and what Restate and Temporal do internally. Order between actors becomes per sender only.
- Every read of another actor's state in the shell must become a message: a monitor-style "halted" report, decision settings sent at spawn and on change.
- The workspace realm is one database per session (D14) and a facet of the session object. Per-agent objects would reach it over RPC for every file operation, or the workspace would become its own object.
- The directory becomes remote to every actor; its records are already mail, which helps.

Rewriting the agent as an async loop, as AutoGen, Pi and most frameworks do, would lose the property that makes the current design work. Continuations would move from the log to the call stack, replay would need a durable-execution engine underneath it, and steering would need locks or interleaving rules. Adopting a third-party actor or durable-execution framework is excluded by D7 for good reason: none of them runs in the browser, Node, Workers and wasmtime with durable state.

## Options

| # | Option | What changes | Cost | Verdict |
|---|---|---|---|---|
| A | Keep as is | Nothing | None | Not enough: two failure gaps and a contradiction in DESIGN stay |
| B | **Formalise the existing actor contract** | One DESIGN section stating the guarantees; conformance suite run on every host; close the halt gaps; durable `SetTimer`; reconcile 9.1 and K6; replace cross-actor reads with messages or documented read-only projections | Small to medium | **Do** |
| C | Location-transparent actors: one Durable Object per agent on Cloudflare, at-least-once mail with deduplication | Mail transport, inbox dedupe table, monitor messages, remote workspace, per-sender ordering | Large | **Later, only on evidence** that one object per session exceeds heap or CPU |
| D | Adopt an actor or durable-execution framework (Akka, Orleans, Dapr, Restate, Temporal, Durable Task) | Runtime replaced on some hosts | Large; breaks P1 to P4 | No (D7) |
| E | Rewrite the agent as an async loop with awaits | Core and shell | Large; loses replay and steering semantics | No |
| F | Generic supervision trees (OTP-style strategies for all actors) | New supervisor actor kind | Medium | No; one halt-report rule covers the need |

## Option B in detail

**B1. Write the contract down.** Add a short section after DESIGN 8.3, "The actor contract", stating what each implementation of `Actor` may rely on and what each host's runner must provide:

- `step` runs to completion over one message, with no effects performed until its events, effects and dequeue have committed together.
- Mailbox order: by priority class, then per sender in send order. Promise per-sender order only, even though one store gives more.
- `accepts` is the only selective receive, and only by priority class. The shell's `hold` is for workspace moves only.
- Delivery classes: the table above, including "exactly once within one store".
- Steering semantics: `Next`, `Interrupt` and `Later`, including that no steer aborts an in-flight call.
- Halting: every actor kind, on any halt, writes a final event and reports to its spawner. Children are cancelled.
- The shell may read an actor's folded state only for its own effects and for supervision of an actor that has halted; anything else crosses actors as a message.

**B2. Close the halt gaps.** Give the workflow and the directory real `halt` events. Add a workflow branch to the stop handling that sends the spawner a failed `WorkflowResult` and cancels running nodes. Change K6 and DESIGN 23.2 to "the actor halts and its parent is told". Add tests for a workflow core fault and a workflow K7.

**B3. Durable timers.** On recovery, re-arm an unanswered `SetTimer` from the outbox's `deadline_at` instead of reporting it in `Resumed`, as Dapr reminders are re-armed. Or remove `SetTimer` until a feature needs it. Either way, make K9 true as written.

**B4. Cross-actor reads.** Pass the main agent's decision settings to a child only through its spawn spec and a message on change. That is mostly what happens already, so it should be stated. Have `CallModel` carry the loaded-tool set the core decided on, so the request is built from the commit-time state rather than the perform-time state. Keep `afterStop`'s read of the halted actor as the one sanctioned supervisor read.

**B5. Fix DESIGN 9.1** to match 7.3 ("one Durable Object per session; one per agent is not built"), and link to this report for when it would be.

**B6. Backpressure, cheaply.** Add a configured ceiling on mailbox depth per actor. Past it, `send` from the model is refused with a typed error and shell-generated messages are still accepted. The existing `fwa.mailbox.depth` metric gives the data to set it.

## A scoped spike

**Goal.** Turn the actor contract into an executable conformance suite. Find out whether the invariants hold on every host, and what option C would break, before anyone decides on C.

**Scope, three to five days:**

1. Lift the host-independent cases in `packages/hosts/host-node/test/runner.test.ts` into `packages/agent/runtime/src/conformance/runner.ts`, beside the existing store suite, so that Node, the browser, workerd (with the journal store) and wasmtime run them as they run `store.ts`.
2. Add a small test actor with awaited and detached effects and mail to a second actor. Add a scripted host whose `perform` can delay, fail or never answer. Add a crash injector that discards the runner at a random point (before commit, after commit and before dispatch, mid-pump) and starts a new one on the same store.
3. Check these invariants over a few thousand seeded runs:
   - committed mail is delivered exactly once;
   - each recipient sees each sender's messages in send order within a priority;
   - `Resumed` lists exactly the committed, unanswered awaited effects;
   - detached effects are redelivered before any new message;
   - `Later` is never taken while `accepts` refuses it;
   - every actor kind that halts produces a final event and a report to its spawner.
4. Optional, one or two days: give the two test actors separate stores, with a sender outbox plus a receiver table of seen effect ids, and run the same invariants. The cases that fail list what option C costs.

**Expected results.** The halt-report invariant should fail for workflows (gap 1), which proves the suite's worth. The ordering invariant should pass on one store and show where it weakens on two. The suite becomes the definition of "each host has exactly one runtime for it" in D7.

**Not in scope.** Changing the agent core, Cloudflare per-agent objects, or any framework.

## Risks

- **Writing down "per-sender order only" while the build gives more** could hide code that already relies on causal order. The two-store run in the spike is the check.
- **Durable timers add a new recovery path.** Re-arming from `deadline_at` must not fire twice when an answer and a restart race; the timer's answer must settle the outbox entry in the same transaction, as mail does.
- **The conformance suite's crash injector must not depend on Node internals,** or the browser and workerd cannot run it. The existing store suite shows that it can be done.
- **Option C is easy to start and expensive to finish.** The workspace, not mail, is the hard part, and it should be priced first.

## Open questions

1. Is the 64 MB steady-heap target for the agent Durable Object (DESIGN 3.8) met by a session with, say, twenty children? STATUS says it has not been measured. That number decides whether option C is ever needed.
2. Should `Interrupt` abort an in-flight model call, as `/stop` does, rather than only skipping pending tool calls? Users may expect it to, and a call cut off by an interrupt is spent but small. It is a product question, not an actor-model one.
3. Should agents in different sessions, for example sessions sharing a named sandbox (D49), ever mail each other? Today they cannot, and the sandbox talks to a session only by `SandboxNotice`. If they ever do, that mail crosses stores, and option C's delivery work is needed even without per-agent objects.
4. Should the project-memory store become an actor, as D31 says, or should D31 change to match STATUS? Facts are written by several agents, and arXiv:2606.17182's "stale-generation" anomaly, a long model call between a read and a write, is the case an actor's serialised mailbox would prevent.
5. Is a mailbox depth ceiling (B6) needed at all, given the existing spawn-rate, depth and budget limits? The metric should answer this before any code is written.

## Conclusion

The actor model and async/await conflict only when an actor awaits inside its handler. This project's actors never do. A model call is an effect, its answer is a message, and every continuation is a state in the log. That is the classic resolution, and it is the property that makes replay, steering and crash-only recovery work together. The LLM-agent frameworks that claim the actor model mostly do not have it: AutoGen's handlers interleave, and Microsoft's successor framework runs its workflows in Pregel supersteps, as LangGraph does. The closest relatives are Akka Persistence, Jido v2 and the durable-execution engines, and the comparison with them is favourable. What remains is to say plainly which guarantees the runtime gives, make every host prove them, and fix the places where supervision and timers fall short of DESIGN. A distributed actor model with one Durable Object per agent is the one larger step that could pay off. It is a response to a resource limit nobody has yet measured, and it should be taken only when that measurement says so.

## Since this report

Gap 1 is closed: a halted workflow now writes `workflow_halted`, its running nodes are cancelled, and its spawner is sent a failed result (a plan's planner, a failed report per unfinished task). DESIGN K6, K7, 9.1 and 23.2 now say what the build does. The rest of option B is planned in `docs/STATUS.md`, "Planned: the actor contract".
