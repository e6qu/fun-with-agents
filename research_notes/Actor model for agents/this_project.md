# What this project's design and code do today, read as an actor system

Method note: read on 2026-12-08. Two commits landed during the reading (`6b75d78`, K4 deadlines counted from when work starts, which touched `runner.ts` and `session.ts`; and `181000b`); every code line below was re-checked at `181000b`. `docs/DESIGN.md` is being edited concurrently and its line numbers move. Each reference therefore gives the section and the line seen at the time; if a line has moved, the section is the reliable pointer. Line numbers in DESIGN were read at `181000b`.

## Q1. Is an agent an async loop or a state machine fed messages?

### Takeaway
A state machine fed messages. The agent never awaits. `step(state, message) -> {events, effects}` is pure and synchronous, and every outside action (a model call, a tool run, a hook, a mail, a spawn, a timer) leaves as an effect value and comes back, later, as a new message. The awaiting happens in the imperative shell, outside the actor, and the result is posted to the actor's durable mailbox. This is the "effects as messages" form of the actor model, the same shape as Akka Persistence's command handler and event handler, and as Jido's `cmd/2`.

### Cited findings
- The contract is four members: `initial`, `step`, `apply`, `accepts` — `packages/agent/core/src/agent/actor.ts:12-20`. The file comment calls it "The actor contract (D7, D16). An actor is a pure state machine" (`actor.ts:1-3`).
- The agent's `step` is described as "Pure and synchronous: state and a message in, events and effects out. Time and ids arrive as data" — `packages/agent/core/src/agent/agent.ts:1-2`. Its dispatch over every message kind is `agent.ts:2197-2313`.
- The message set and the effect set are both closed unions — `packages/agent/core/src/agent/protocol.ts:155-247` (`AgentMessage`) and `protocol.ts:268-315` (`EffectBody`). `answersTo` names, for each effect kind, the only messages that may answer it (`protocol.ts:336-358`).
- Each effect carries an id that is its idempotency key, a deadline, and a mode, `Awaited` or `Detached` (`protocol.ts:317-331`). An effect id is derived from the actor id and the event sequence number: `${self}#${seq}:${tag}` (`agent.ts:81-85`), so replaying the same log yields the same ids.
- DESIGN 8.2 (line 1010) states the same rules in prose: "Both sets are closed. Every effect names the messages that may answer it, failure included. A message the current state does not expect is an error."
- Three kinds of actor implement the contract: the agent (`makeAgent`, `agent.ts:67`), the workflow (`makeWorkflow`, `packages/agent/core/src/delegation/workflow.ts:457`, D25 at DESIGN line 394) and the session directory (`directoryActor`, D28 at DESIGN line 397). STATUS says the project memory, named an actor in D31, is "a store with a log rather than an actor with a mailbox" (`docs/STATUS.md:340-341`).

## Q2. What is a turn, and does it run to completion?

### Takeaway
Two things are called a turn here, and they should not be confused. The actor's unit of work is one `step` over one message: it runs to completion, synchronously, with no interleaving, because there is no `await` inside it. The user-visible "turn" (a user message through to `stopped`) spans many steps and many messages. Between those steps the actor takes other messages: steering, mail, cancellation, the answers to its other effects. So in Orleans terms the agent is a reentrant actor whose continuations are explicit states in the log rather than suspended coroutines, and it cannot deadlock on a call cycle because it never blocks on a call.

### Cited findings
- The runner's loop: peek the mailbox, call `step`, fold the events, commit events and effects and dequeue the message in one transaction, then dispatch the effects — `packages/agent/runtime/src/session/runner.ts:288-349`. The comment at `runner.ts:324-326` restates D17: "events and effects commit together, before any effect is performed. The state in memory follows the log".
- `pump` is guarded by a `pumping` flag (`runner.ts:289-290`), so it is not reentered while a step runs, and the store is synchronous on every host (`Store.transaction: <T>(work: () => T) => T`, `packages/agent/ports/src/ports/ports.ts:88`). The session store is SQLite on each host: Node (`packages/hosts/host-node/src/session/sqlite-store.ts:76`), browser OPFS (`packages/hosts/host-browser/src/web/agent.ts:389`), wasmtime (`packages/hosts/host-wasmtime/src/guest/agent.ts:156`) and the Durable Object's own SQLite (`packages/hosts/host-cloudflare/src/agent/agent-object.ts:187`).
- Effects are performed asynchronously by `perform`, which returns a promise; the answer comes back through `ActorRunner.answer`, which commits the message to the mailbox and settles the outbox entry in one transaction, then pumps (`runner.ts:186-198`, `runner.ts:351-374`). For a model call the shell awaits the provider, then calls `runner.answer(effect.id, { kind: 'ModelResult', ... })` (`packages/agent/runtime/src/session/session.ts:1285-1290`).
- A running program's request for a tool call is a non-final answer (`answer(..., final: false)`, `runner.ts:186-190`; `WorkspaceResultBody` `HostCall`, `protocol.ts:146-147`). A long code-mode run is therefore a stream of messages into the actor, not a blocked handler.
- DESIGN 8.4's diagram and 9.1 describe the user-level turn as a cycle of model calls and tool results; a long-running tool "answers with a task handle and reports later through the mailbox" (DESIGN 8.4, around line 1054).

## Q3. The mailbox: durability, priority, ordering, selective receive

### Takeaway
The mailbox is a table in the session's SQLite store, one per session, holding every actor's messages. Delivery order is by priority class, then by a global insertion id, so it is FIFO per recipient within a class, which is stronger than Erlang's or Akka's per-sender-pair guarantee. The three classes (`Interrupt`, `Next`, `Later`) and `accepts` give a coarse selective receive: `Later` messages are stashed until the agent is at rest. This is close to Akka's stash and to Erlang/OTP 28's priority messages.

### Cited findings
- Schema: `mailbox(id INTEGER PRIMARY KEY AUTOINCREMENT, actor, priority, body)` with index `(actor, priority, id)` — `packages/agent/runtime/src/store/sql-store.ts:68-70`. `peek` selects `ORDER BY priority, id LIMIT 1`, excluding `Later` unless asked (`sql-store.ts:191-197`).
- The agent accepts `Later` only when idle or stopped: "A message sent for later waits until no turn is open" (`agent.ts:2316-2325`). The workflow and directory accept everything.
- Priority by message kind for agents: user messages carry their own; stop, cancel, deletion, `Resumed` and `WorkspaceMoved` are `Interrupt`; `ModelChanged` is `Later`; every effect answer, mail and timer is `Next` (`session.ts:211-240`). Workflows put `CancelRequested` and `Resumed` at `Interrupt`, the rest at `Next` (`session.ts:470`).
- K3 (DESIGN line 238): "A message is committed to the recipient's mailbox before it is acknowledged to the sender." `deliver` and `post` commit before waking (`runner.ts:157-174`).
- `hold`/`release` let the shell stop an actor taking messages while its workspace is moved (`runner.ts:176-184`), used by the project rewind and import (`session.ts:332-333`). This is a stash of the whole mailbox, controlled from outside.
- Mailbox depth is a metric (`fwa.mailbox.depth`, DESIGN 31; `session.ts`, `this.observe.mailbox(...)` in `route`). There is no bound on a mailbox and no backpressure on senders.

## Q4. Mail between actors, spawning, and delivery guarantees

### Takeaway
Mail is exactly once inside a session, and the reason is structural: sender's outbox and recipient's mailbox are tables of the same SQLite database, so delivering a mail and settling the sender's effect are one transaction. STATUS says this "needs one store per session". Every other effect is at-least-once with an idempotency key, and tool calls are at-most-once from the model's point of view, because an unanswered tool call after a crash becomes `tool_outcome_unknown` rather than being run again.

### Cited findings
- `route` commits the recipient's message and settles the sender's effect in one transaction (`session.ts:557-598`). Its comment: "after a crash it is either delivered and settled, or neither, so redelivery on recovery never delivers it twice."
- STATUS: "Mail and directory records are delivered exactly once by committing the recipient's mailbox entry and the sender's outbox mark together, which needs one store per session" (`docs/STATUS.md:320-321`).
- Detached effects left undelivered by a crash are redelivered under the same key before any new message (`runner.ts:130-151`; DESIGN 8.2). `spawn` is idempotent on the receiving side: "Delivery is at least once: an existing actor is left alone" (`session.ts:524-526`).
- Recovery of awaited effects is the core's decision (DESIGN 8.5, line 1069; `onResumed`, `agent.ts:2105`): a model call is reissued under its key; a tool call without a result gets `tool_outcome_unknown`; a code-mode run replays; layer operations are asked again and the workspace answers as before; a hook is asked again as it was asked.
- `route` maps mail kinds to recipient messages, including `Cancel` to `CancelRequested` and rejecting any mail to a workflow other than node reports and the planner's grow and cancel (MA8) (`session.ts:557-586`).
- Ordering between actors: there is no causal ordering beyond what one store's insertion order gives. Because all actors share one store and one JavaScript thread per session, mail from A to C and from A to B to C is in fact ordered by commit time, but nothing in the contract promises it.

## Q5. Steering, cancellation and timers

### Takeaway
User steering is a message with a priority, not an interruption of running code. A `Next` steer is recorded at once and reaches the model in the next request. An `Interrupt` steer additionally skips the tool calls of the current model turn that have not run. Neither aborts an in-flight model call. Stop and cancel do: they halt the actor in `step`, and the shell then aborts that actor's open requests. Deadlines are in-memory timers per effect; a restart turns every open awaited effect into a `Resumed` entry, so deadlines restart rather than persist. `SetTimer` exists in the protocol but the agent core never emits it.

### Cited findings
- A2 (DESIGN line 88): "users can send messages at any time, including mid-turn, with a priority." The chat table: a line is `Next` ("Goes into that turn at its next step"), `/interrupt <text>` is `Interrupt` ("The tool calls the turn has not run yet are not run"), `/later` is `Later`, `/stop` stops the turn (DESIGN 30.6, around line 4358). The client protocol's `steer` and `follow_up` map to `Next` and `Later` (DESIGN 29.5, around line 3998).
- DESIGN 9.1 (line 1131): "Input arriving while a model call is in flight has not been seen by the model. A turn does not end, and a summary does not cut, until a model request has included it." The fold records this as `unseen: Since seq`, and an `Interrupt` user message also sets `steering: 'Interrupted'` (`packages/agent/core/src/agent/agent-apply.ts:271-294`).
- `StopRequested` and `CancelRequested` call `halt` in `step` (`agent.ts:2254-2264`). After the `stopped` event commits, `afterStop` aborts every open request whose effect id starts with the actor's id (`session.ts:609-616`). A deadline that passes aborts the request through `abandon` (`session.ts:600-607`; `runner.ts:221-235`).
- Deadlines are runner state, not log state: `expireAfter` arms an in-memory timer per awaited effect (`runner.ts:221-235`). Since commit `6b75d78` a program's deadline restarts, whole, when the realm reports that it started running (`workStarted`, `runner.ts:200-211`; called from `session.ts:1407`, `1468`, `1844`), so a program queued behind others is not timed out by them (K4, DESIGN line 239).
- Late answers: an answer to an effect already failed by its deadline is recorded as an error event (DESIGN 23.3; `fail(tx, { kind: 'LateAnswer', ... })` for `TimerFired`, `agent.ts:2289-2291`).
- `SetTimer` is performed with an in-memory `timers.after` (`session.ts:1496-1500`). The agent's only reference to it is its deadline (`agent.ts:111-117`); no `push` of a `SetTimer` exists in the agent core. On Cloudflare, timers are kept in memory and the object's single alarm is set to the earliest one, so an evicted object is woken and recovers (`packages/hosts/host-cloudflare/src/agent/object-alarm.ts:1-12`; DESIGN 7.3, line 822).

## Q6. Supervision and failure

### Takeaway
The project's failure handling is a crash-only, event-sourced variant of supervision, with one deliberate departure from Erlang: a fault in the pure core is not restarted, because replaying the same log and message would fault again. Shell faults become failure messages to the core (the core decides), process restarts recover by folding the log (let it crash), repeated recovery failure at one log position stops the actor (a restart-intensity limit keyed on log position rather than on time), and a halted agent's parent is told on its behalf and its children are cancelled (the work of Erlang links and monitors). Workflow nodes have a declared retry count and declared failure handling. Two gaps were found: DESIGN says a core fault halts the session while the code halts one actor; and a workflow that halts reports nothing to its spawner.

### Cited findings
- Restart units: executor process, workspace realm, actor; an actor recovers "by folding its log from the latest checkpoint and handling `Resumed`" (DESIGN 23.1, around line 2599; K5, line 240).
- K6 (DESIGN line 241): "A fault in the pure core is not retried. The session halts with an error and a bug record carrying the reproducing sequence." The runner catches a throw from `step` or `apply`, writes the halt events, dequeues the message and records it as the reproduction (`runner.ts:302-322`), and sets `halted` on that runner only. `recordFault` keeps a bug record and notifies (`session.ts:654-662`); it does not stop other actors. So, as built, K6 halts the actor, not the session.
- K7 (DESIGN line 242): recovery attempts are counted per log position in a store key `recovery:<actor>`; past `crashLoopLimit` the actor is halted with `RecoveryFailed` and stays halted on later starts without being reported again (`runner.ts:87-126`; `crashLoopLimit` is configuration, `packages/agent/runtime/src/config/config.ts:375`).
- A port that throws becomes `EffectFailed { PortFault }` for the core to decide on (`runner.ts:357-373`; DESIGN 23.2).
- `afterStop`: for a `CoreFault` or `RecoveryFailed` agent, the shell cancels its running children and sends its parent a failed `TaskResult` on its behalf, counting set-aside budget as used (`session.ts:609-637`). For any stop, open requests are aborted.
- Workflow: a node failure fails the workflow; what happens to running nodes is declared (`onFailure`, `cancel_running` or let finish) (MA10, DESIGN line 122; `workflow.ts:70`, `workflow.ts:761-765`). A node has a retry count and "the retry repeats the identical node on the same model" (`workflow.ts:665-668`; MA15, DESIGN line 127).
- Gap: the workflow binding's `halt` returns no events (`session.ts:473`), its `committed` callback only notifies clients (`session.ts:479-481`), and there is no `afterStop` path for workflows. A workflow whose `step` throws, or whose recovery fails repeatedly, therefore stops without a `workflow_finished` and without a `WorkflowResult` to its spawner. The spawner would learn only through its own bounds. No test covering this was found.

## Q7. Shared state and location transparency

### Takeaway
Actors share no mutable state with each other, but the session shell reads actors' folded state directly and synchronously in several places, and all of a session's actors live in one process, one thread and one store on every host. Actor ids are plain strings routed through in-process maps. The design assumes this co-location for exactly-once mail. DESIGN 9.1's line that "each agent is its own Durable Object" contradicts DESIGN 7.3's "One Durable Object per session" and the code, which follows 7.3.

### Cited findings
- The session keeps runners in maps keyed by actor id (`session.ts:281-283`); `route` looks the recipient up there (`session.ts:557-586`). No transport is involved.
- Direct reads of another actor's state by the shell: a child's spawn spec takes the main agent's decision settings from its state (`session.ts:543`); `afterStop` reads the halted actor's children and counters (`session.ts:617-637`); `perform` hands `runner.state` to `callModel` at perform time and the request is built with that state's `loadedTools` (`session.ts:1287`, `session.ts:1521`); `adopt` narrows a child's parameters from the granting agent's parameters (`session.ts:407`). Decision settings committed by the main agent are pushed to every other agent by the shell (`session.ts:425-429`).
- Cloudflare as built: "One Durable Object per session. Its SQLite holds the event log and, under a prefix, the project memory's tables" (DESIGN 7.3, line 822; `agent-object.ts:1-13`). DESIGN 9.1 (line 1137): "On Cloudflare, each agent is its own Durable Object using hibernating WebSockets."
- On Cloudflare the store keeps a journal because Durable Object SQLite has no commit call, and "the agent hears of a commit only once it is durable, since a Durable Object's messages wait for its writes" (DESIGN 6.2, around lines 579-588). That last clause relies on Cloudflare's output gates.

## Q8. Events and observing from outside

### Takeaway
Each actor's state is the fold of its own log (D6), and the log is also the UI's feed. Clients follow a conversation by sequence number from the store, not from the live notice, so they see every event once and in order, and a slow client is cut off rather than buffered for. Streamed model text is sent as `Delta` frames and never stored. This is the event-sourced read side that Akka Persistence Query or Orleans streams provide elsewhere, done with the store the actors already use.

### Cited findings
- D6 (DESIGN line 375): "Agent state is an append-only event log; state is a fold over it." Checkpoints are events (K8; DESIGN 23.3).
- `committed` is called only after the commit (`runner.ts:341-343`, "Clients hear of events only once they are durable"); the session forwards to clients and to the self-improvement observer (`session.ts:416-440`).
- DESIGN 21.4 (around line 2374): "A conversation is followed by sequence number. The client names the first event it does not have and is sent every stored event from there, a `CaughtUp` frame, then each event as it is committed." And (around line 2384) "A slow client is ended, not buffered for."
- The directory is itself followed as a conversation, and the graph is derived from its events (D29; DESIGN 21.3-21.4).

## Q9. Where the design departs from a textbook actor model

| Property | Textbook actor model (Hewitt, Agha, Erlang, Akka) | This project | Assessment |
|---|---|---|---|
| Unit of work | One message, run to completion | One `step`, synchronous, no awaits | Same, and stricter than most JS actor runtimes |
| Long calls | Ask, pipe-to-self, or a blocking `receive` | Effect out, answer message in, continuation state in the log | Same as Akka `pipeToSelf` and effects-as-data |
| State | Private, in memory | Private, the fold of a durable log | Event-sourced actor, as Akka Persistence |
| Mailbox | In memory, unbounded, at-most-once | Durable, unbounded, exactly-once within a session | Stronger delivery, no backpressure |
| Ordering | Per sender-receiver pair | Per recipient, by priority class then commit order | Stronger, but priority reorders by design |
| Selective receive | Pattern match on the queue (Erlang), stash (Akka) | Three priority classes and `accepts`, shell `hold` | Coarse, deliberate |
| Creation | `spawn` returns an address | `SpawnAgent` effect with an id chosen by the parent's core | Same, idempotent |
| Supervision | Supervisor trees, restart strategies, links and monitors | Crash-only restart by fold, no restart for core faults, parent told on halt, children cancelled | Different by intent; two gaps |
| Location transparency | Address works anywhere | Ids resolve in one process and one store | Not location-transparent |
| Shared state | None | None between actors; the shell reads folded state directly | Minor departure |
| Timers | `after` clause, scheduler | Per-effect deadlines in memory; `SetTimer` unused by the agent | Partial |
