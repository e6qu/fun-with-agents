# How the code works: the loop, the actors and recovery

For someone reading or changing the code: what runs when a session takes a message, where it is in
the code, and what happens when the process dies at any point. [HARNESS](HARNESS.md) says how the
packages are assembled and what runs where on each host; DESIGN
[8](DESIGN.md#8-agent-core-and-its-imperative-shell) and [23](DESIGN.md#23-crash-only) specify
what is described here; [STATUS](STATUS.md) says what departs from it. Paths are under `packages/`.

## The layers

```mermaid
flowchart TB
  accTitle: The layers of the code
  accDescr: A host opens its store, realm and egress proxy and assembles a session. The session holds one runner per actor. A runner takes messages from the store, calls the actor's pure step and apply, commits, and hands the effects to the session, which performs them through the ports and the egress proxy. Answers come back to the runner as messages.
  host["Host: opens the store, the realm, the egress proxy (hosts/*)"] --> assemble["assembleSession (host-node/src/session/assemble-session.ts)"]
  assemble --> session["Session (agent/runtime/src/session/session.ts): its actors, and the performing of their effects"]
  session --> runners["One ActorRunner per actor (runtime/src/session/runner.ts)"]
  runners -- "step, apply, accepts" --> core["Pure core (agent/core): makeAgent, makeWorkflow, directoryActor"]
  runners -- "events, mailbox, outbox in one transaction" --> store[("Store port: SQLite")]
  runners -- "effects to perform" --> session
  session -- "ports: ModelProvider, Workspace, PackageInstaller, Hooks, Decisions, Timers, Telemetry; the egress proxy" --> world(("Models, the realm, the network"))
  world -- "answers, as messages" --> runners
```

- **The pure core** (`agent/core`) decides. It does no I/O, reads no clock and uses no randomness:
  every input, the time included, arrives in a message. It is what the evaluation suite replays and
  what `examples/foreign-loop` drives with a loop of its own.
- **The runner** (`ActorRunner`) is the loop. It takes a message, calls `step`, commits, and only
  then hands the effects on. It decides nothing.
- **The session** (`Session`) owns the actors and performs their effects through the ports: it
  builds a model request from the log, calls the provider, runs a tool in the realm, routes mail.
  It interprets no result and retries nothing by another route (D16). The ports are in `@fwa/ports`;
the egress proxy and secrets are in `@fwa/egress` and are given to the session beside them.
- **The host** opens what differs per platform and passes it to `assembleSession`.

## Actors

An actor is four values (`core/src/agent/actor.ts`):

```ts
interface Actor<S, M, E, F> {
  initial: S;
  step(state: S, message: M): { events: E[]; effects: F[] }; // decides
  apply(state: S, event: E): S;                              // evolves; state = fold(apply, initial, log)
  accepts(state: S, priority: Priority): boolean;            // the one selective receive
}
```

A session has these actors, each with its own log in the one store:

| Actor | Made by | What it does |
|---|---|---|
| The main agent and every subagent | `makeAgent` (`core/src/agent/agent.ts`) | The turn: model calls, tool calls, hooks, bounds, compaction, delegation |
| A workflow | `makeWorkflow` (`core/src/delegation/workflow.ts`) | A graph of nodes, each run by a node agent; makes no model calls and runs no tools (D25) |
| The directory | `directoryActor` (`core/src/delegation/directory.ts`) | Records the session's conversations, their links and how each ended |

The project memory (`agent/facts`) and the record of a workspace move under way
(`runtime/src/project/project.ts`) keep logs of their own beside the actors, with their own
recovery on open.

Messages, events and effects are closed sets (`core/src/agent/protocol.ts`, `events.ts`); DESIGN
[8.1](DESIGN.md#81-events) and [8.2](DESIGN.md#82-core) list them. Every effect has an id that is also its idempotency key, a deadline, and a
mode: **awaited** (answered by exactly one message) or **detached** (done once delivered: mail, a
directory record, a spawn, a value returned to a running program).

## The loop

`ActorRunner.pump` (`runtime/src/session/runner.ts`) is the whole loop:

```mermaid
flowchart TB
  accTitle: One pass of the runner's loop
  accDescr: The runner asks the actor whether it takes Later messages now, then peeks the mailbox in priority order. It calls step and folds the events. If step throws, the actor halts. Otherwise the events, the effects and the removal of the message commit in one transaction, the state in memory moves on, clients are told, and each effect is dispatched. Awaited effects get a deadline timer. The loop repeats until the mailbox has nothing it may take.
  peek["Peek the mailbox: Interrupt, then Next, then Later if accepts(state, Later)"] -- "nothing" --> idle(["Wait for deliver, answer or a deadline"])
  peek -- "a message" --> step["step(state, message), then fold its events"]
  step -- "throws (K6)" --> halt["Halt: stopped event, reports, dequeue, mark halted; one transaction"]
  step -- "decision" --> commit["One transaction: append events, record effects in the outbox, dequeue the message"]
  commit --> advance["state = folded state; tell clients the events"]
  advance --> dispatch["Dispatch each effect: awaited ones get a deadline timer"]
  dispatch --> peek
```

1. **Take a message.** The mailbox is a table ordered by priority, then arrival
   (`ORDER BY priority, id`). `Interrupt` and `Next` are always taken; `Later` only while
   `accepts(state, 'Later')` holds, which for an agent is when no turn is open.
2. **Decide.** `step` returns events and effects; the runner folds the events onto its state in
   memory, which is never re-read from the log between steps.
3. **Commit.** Events, effects and the dequeue are one transaction (D17). The state in memory moves
   only after it commits, so it is never ahead of the log, and clients hear only durable events.
4. **Perform.** `dispatch` starts each effect through `RunnerHost.perform` (the session). An awaited
   effect gets a timer for its deadline (K4); `workStarted` restarts it when queued work really
   begins.
5. **Answers come back as messages.** `answer(effect, message, final)` settles the effect and
   enqueues its answer in one transaction, then pumps. A deadline that passes settles the effect
   and enqueues `EffectFailed: DeadlineExceeded`; a port that throws enqueues
   `EffectFailed: PortFault`. A detached effect is settled when its delivery returns.

`deliver` (a client's message), `answer`, a deadline and `release` (after a workspace move) all end
in `pump`, which runs one pass at a time and does nothing until `start` has run.

## A turn inside the core

`step` handles the message (`onAnswer` for an effect's answer, `deliver` for a user message,
`onResumed` after a start), then `advance` drives the turn as far as it goes without waiting:
`schedule` starts the tool calls that may start, and once a round is done, `nextRound` checks the
bounds, the loop patterns and the compaction threshold and asks the model again. Every few events
(`checkpointInterval`) it emits a `checkpoint` holding the whole state (K8).

```mermaid
flowchart LR
  accTitle: The phases of an agent's turn
  accDescr: An agent starts Idle. A message opens a turn and makes it Ready. From Ready it asks the model and awaits it, or compacts first. A model answer with tool calls moves it to AwaitingTools; one without ends the turn through the acceptance checks and stopping hooks. When every tool call is done it is Ready again. A bound, a loop, a stop or a cancel stops it; a resumable stop takes the next message.
  idle["Idle"] -- "message, goal or mail" --> ready["Ready"]
  ready -- "nextRound: bounds, loops, compaction threshold" --> model["AwaitingModel"]
  ready -- "context too large" --> compacting["Compacting"]
  compacting -- "summary: new epoch" --> ready
  model -- "tool calls" --> tools["AwaitingTools"]
  model -- "no tool calls: acceptance checks, then BeforeStop hooks" --> stopped["Stopped"]
  tools -- "every slot Done" --> ready
  ready -- "bound, loop, stop, cancel" --> stopped
  tools -- "stop, cancel" --> stopped
  stopped -- "next message, if resumable" --> ready
```

The phase is `AgentState.phase` (`core/src/agent/state.ts`). Two things sit beside it:

- **Tool calls are slots.** Each goes `Queued`, `BeforeHooks` (policy, then the hooks in order),
  `Cleared`, `Running`, `AfterHooks`, `Done`. Read-only calls run together; a mutating call waits
  for those before it. A running program's own tool calls are nested slots, which double as its
  replay journal (section 10).
- **Hooks are gates.** A hook awaited on the main line is a `hold`, with what to do once it passes
  (`then`: start the turn, call the model, compact, stop). Hooks that only observe run beside it as
  `asides`; the next model call waits for them.

Steering is by priority: a message sent `Interrupt` is taken at once and keeps the turn's calls not
yet started from running; `Next` is read at the next model request; `Later` waits for the turn to
end. None of them aborts a call in flight; only a stop, a cancel or a deadline does
([8.4](DESIGN.md#84-the-actor-contract)).

## Subagents, workflows and mail

```mermaid
sequenceDiagram
  accTitle: A subagent, from spawn to report
  accDescr: The parent's step commits a spawn effect. The session records the child actor and starts its runner; the child's first message is Resumed, and it opens its brief. The child's report is a SendMail effect; the session puts the report in the parent's mailbox and settles the child's effect in one transaction, then wakes the parent.
  participant Parent as Parent runner
  participant Session
  participant Store
  participant Child as Child runner
  Parent->>Store: commit spawn event and SpawnAgent effect
  Parent->>Session: perform SpawnAgent
  Session->>Store: putActor(child spec)
  Session->>Child: start
  Child->>Store: Resumed in the mailbox
  Note over Child: step(Resumed): opens the brief, asks the model
  Child->>Store: commit stopped event and SendMail(TaskResult)
  Child->>Session: perform SendMail
  Session->>Store: one transaction: parent's mailbox gets the report, child's effect settled
  Session->>Parent: wake
```

- **Spawn.** `SpawnAgent` is detached and idempotent: `Session.spawn` records the actor with its
  spec (narrowed from the parent's, 20.4) and starts a runner, or does nothing if the actor exists.
  A child's tokens and spend are set aside from its parent's until it reports.
- **Mail is exactly once.** `Session.route` puts the message in the recipient's mailbox and settles
  the sender's `SendMail` in one transaction. A crash before it redelivers; after it there is
  nothing left to deliver. Mail from one sender keeps its order within a priority.
- **The report.** A delegated agent ends by mailing a `TaskResult` to its parent, once (MA5). A
  cancel is mail too: the child halts, cancels its own children and reports.
- **Workflows** are actors that spawn node agents, pass outputs along declared edges and report a
  `WorkflowResult`; a plan (20.8) is a workflow its planner can grow and cancel tasks of.
- **The directory** receives `RecordLink` effects the same way: record and settle in one transaction.

## Recovery from a crash

A crash can happen during startup, after a commit, or before a reply reaches its caller.
The test for this architecture is whether recovery still works if **every shutdown
callback is skipped**. A user stop changes the conversation and is recorded as a command.
A process death writes nothing. Both enter through the same recovery code on restart.

[Candea and Fox](https://static.usenix.org/events/hotos03/tech/full_papers/candea/candea_html/)
describe isolated components, external state stores, bounded resource ownership and
requests whose retry semantics are explicit. [Microreboot](https://www.usenix.org/legacy/events/osdi04/tech/full_papers/candea/candea_html/index.html)
applies this to restarting one component while others continue. [The LWN discussion](https://lwn.net/Articles/191059/)
explains why testing only orderly shutdown misses crashes during work. Here those
ideas determine which component must restart and what a new instance may trust.

| Failure boundary | Durable authority | Volatile state discarded | Recovery owner |
|---|---|---|---|
| Actor | Events, mailbox, outbox, recovery marker | Folded state, timers, pending promises | Session recreates each runner and sends `Resumed` |
| Private realm | Committed workspace and root layer | Executor, dirty pages, queued commands, link callbacks | `RealmClient` starts one replacement on demand |
| SSH or cloud worker | Agent-side SQLite replica, manifest and saved root | Remote scratch database and unfinished transfer | `remoteStarter` restores the accepted image on an available worker |
| Shared sandbox | Broker records and shared workspace | A departing client's link, or all links if the realm dies | Broker owns the process and reconnecting clients check the tree |
| External effect | Committed intent and any recorded result | Open request and partial stream | The actor decides whether to reissue, replay a journal or report uncertainty |

An orderly [worker drain](SANDBOXES.md#readiness-and-scale-in) only changes admission.
An existing client may finish ordinary commits during the grace period. A hard kill
at any instant exercises the same recovery contract. Browser pool closure speeds up
lock release. Neither mechanism saves the last copy of application state on exit.

### Durable actor state

The actor store supplies the following records.

| Table | Holds | Written |
|---|---|---|
| `events` | Each actor's log, with its event version | With the step that decided them |
| `mailbox` | Committed messages not yet taken | By `deliver`, `answer`, `route`, deadlines, `start` |
| `outbox` | Effects recorded, settled or not | With the step; settled with their answer or delivery |
| `actors` | Each actor's kind and spec | When it is spawned |
| `kv` | `recovery:<actor>`: the log position and attempts of the last start, or `halted` | On every start and halt |

### What a start does

`Session.start` starts the directory, records the main agent if it is new, then adopts every
recorded agent and workflow, parents before children (a child's parameters are narrowed from its
parent's), and starts each runner. A workspace move cut short is finished, with the main agent held
until it is. Both `Session` and `ActorRunner` use `startOnce`. A duplicate start
on a live instance leaves its mailbox, effects and timers alone. A failed instance
reports the same error on reuse. The supervisor creates a fresh instance to retry recovery.
The diagram shows `ActorRunner.start` in `runtime/src/session/runner.ts`.

```mermaid
flowchart TB
  accTitle: What a runner does on start
  accDescr: The runner reads where its log ends and the recovery mark. If it halted there before, it stays halted and redelivers its undelivered reports. If recovery has failed at this position more times than allowed, it halts with RecoveryFailed and reports. Otherwise it folds the log from the latest checkpoint, and in one transaction settles the awaited effects in the outbox and enqueues Resumed listing them at interrupt priority. Detached effects are redelivered, then the pump runs, then the position is marked recovered.
  mark["Read where the log ends and the recovery mark; count this attempt"] --> halted{"Halted here before?"}
  halted -- "yes" --> stay["Stay halted; redeliver its undelivered reports"]
  halted -- "no" --> loop{"Failed here more than crashLoopLimit times?"}
  loop -- "yes (K7)" --> k7["Halt: RecoveryFailed, from what of the log can be read; commit with its reports"]
  loop -- "no" --> fold["Fold the log from the latest checkpoint (K8)"]
  fold --> resumed["One transaction: settle each awaited effect in the outbox, enqueue Resumed listing them at Interrupt"]
  resumed --> redeliver["Redeliver each detached effect in the outbox, in commit order"]
  redeliver --> pump["Pump: Resumed is taken first"]
  pump --> ok["Mark the position recovered"]
```

The attempt count is what stops a crash loop: a process that dies while recovering at the same
log position again and again is halted there (K7) instead of retried forever.

### What the core does with `Resumed`

`onResumed` (`core/src/agent/agent.ts`) decides each effect that was awaited and never answered
([8.6](DESIGN.md#86-recovery)):

| Was awaited | What happens |
|---|---|
| A model call or a summary | Asked again under the same id, the idempotency key, with the tools recorded at the time |
| A hook | Asked again exactly as recorded in the gate (`asked`); a hook is pure, a command hook is replayed |
| A program run | `process_killed`, then started again: the run replays, and its nested calls already answered are returned from the journal (D37) |
| A judged acceptance check | Asked again under the same id |
| A snapshot, rewind, fork or a spawn's layer | Asked again; the workspace answers as the first time (O4) |
| Any other tool call | `tool_outcome_unknown`: the model is told to check the state before going on |

A delegated agent's first `Resumed` also opens its brief: a child is started the same way a
restarted one is.

### Where the process can die, and what follows

| The process dies | What the store holds | What the next start does |
|---|---|---|
| Inside `step`, before the commit | The message, still in the mailbox | Takes it again |
| After the commit, before or during an effect | The effect, unsettled in the outbox | An awaited one goes in `Resumed`; a detached one is delivered again |
| After an answer was committed | The answer in the mailbox, the effect settled | Takes the answer after `Resumed` |
| Between two actors' mail | Nothing half done: delivery and settling are one transaction | Nothing more to do |
| After a halt (K6, K7) | The `stopped` event, the reports in the outbox, the `halted` mark | Stays halted and delivers what the report still owes |
| While the realm ran a program | The program's journal in the log | The run is replayed (above) |

Two things are not durable. Deadlines are timers in memory: a start does not re-arm them, it lists
the open effects in `Resumed`, and the core re-issues them with fresh deadlines. And a model answer
streaming when the process died is lost and asked for again; its partial text was never logged
(only final messages are).

### Halts

A fault inside `step` (K6) is not retried: replaying would hit it again. The runner asks the
binding's `halt` (`core/src/agent/halt.ts`, and its workflow counterpart) for the actor's last
events and the detached effects that report its end: a `RecordLink` of how it ended, a `Cancel`
for each running child, and a failed `TaskResult` to its parent. They commit with the dequeue of
the faulting message and the `halted` mark; the message is kept in a bug record (X5). K7 does the
same from the state as far as the log could be folded, cancelling also the children spawned after
the first unreadable event. The rest of the session runs on.

### The workspace realm

The realm (the hands) is killed by a hard limit or a fault. The program it was running ends as
killed (`process_killed`), and the next request starts a new realm on the same database. The
workspace commits at every tool return, at a program's exit and before any host call leaves the
sandbox (6.2), so a kill loses only what a running program had not yet committed. If the agent
restarted too, the run is replayed as above.

### One workspace failure, end to end

```mermaid
sequenceDiagram
  participant A as Agent
  participant C as RealmClient
  participant W as Worker
  participant D as Agent replica
  A->>C: Workspace operation
  C->>W: Request with ID
  W->>D: Changed blocks and seal
  alt Matching successful reply
    W->>C: Done with request ID
    C->>D: Commit staged image
    C->>A: Deliver reply
  else Fault, bad reply or disconnect
    C->>D: Abandon staged image
    C->>A: Fail outstanding work
    A->>C: Independent next request
    C->>W: Restore last accepted image on replacement
    W->>C: Opened with original root
    C->>W: Send only the new request
  end
```

1. `workspace-host/src/realm/realm-serve.ts` returns expected errors such as a
   missing file as typed replies. An exception retires the runner before reporting
   a fault. Queued turns cannot commit the failed operation's dirty state.
2. `runtime/src/realm/realm-client.ts` marks a link dead before calling kill or
   leave. Buffered replies and host calls from that link are ignored. New work
   waits for transport closure, which releases the slot. A named broker can
   refuse an individual request without discarding other members' work.
3. Concurrent requests share a single wake. The default readiness deadline is
   120 seconds (`RealmClientOptions.readyTimeoutMs`). Expiry requests closure.
   Each transport must eventually report `ended`. The client cannot infer
   ownership release from a timer alone. A replacement that dies at readiness
   fails the waiting requests. Explicit termination cancels pending recovery,
   including a startup that has yet to reply. A later request can try again.
4. `host-node/src/sandbox/fleet/client.ts` validates the reply against outstanding
   requests before publishing a sealed delta. A seal checks bytes. Only the
   protocol can establish that a reply belongs to a request. A fault rolls back
   the staged transfer even if the request ID matches.

**Limits.** The diagram shows one remote operation and a final `Done` response.
A running program can publish earlier committed progress at host calls. Local
storage can commit before the agent sees a reply. Neither a disconnect nor a
rolled-back transfer establishes that an external action never happened. Keep
the original effect ID for a supported retry and report an unknown outcome
where execution cannot safely be repeated. Recovery assumes the durable store
survives, the supervisor can eventually start a healthy component and the worker
honors the protocol. Memory-only browser workspaces cannot recover after loss
of their only copy.

### Private workspace identity

A depth merge preserves the newest snapshot's public layer ID. That can
change the ID of the first row in `layers`. `WorkspaceFs.privateRoot` checks
the original workspace identity and the current base recorded in `meta`.
`Ready.root` carries the identity. `Ready.base` is present only when the
current base differs. `RealmClient.identity` and the replica keep the stable
pin. `OpenedRealm.root` supplies the current layer for mount checks. Named
sandboxes track their writable tree separately.

### Shared rewinds across two databases

The broker owns the membership database. The confined realm owns the workspace.
The journal in `sandbox-records.ts` bridges the two without granting either
side write access to the other store. On startup `sandbox-process.ts` checks
the recorded writable tree, then asks `WorkspaceFs.lookupSharedRewind` about
each unfinished key in dispatch order. A lookup or storage error stops startup.
The next attempt can repeat the same reads.

| Last durable change before death | What recovery does |
|---|---|
| Broker recorded an intent only | Drop the intent after the realm confirms absence. Never dispatch a rewind during recovery |
| Workspace committed the rewind and changed paths | Enqueue one batch for the current membership and record its publication atomically |
| Broker committed the batch | Resend only retained, unacknowledged notices when their members reconnect |
| Member logged the notice before its acknowledgement reached the broker | Delivery may repeat. The rewind and its publication stay committed |

This assumes both stores survive together and a single broker owns the sandbox.
The journal retains one row per published key for the life of the sandbox.
Existing sandboxes start journaling on upgrade. Earlier notice history cannot
be reconstructed from an empty queue. The newest 100 outstanding notices per
member are retained as in [DESIGN 28.7](DESIGN.md#287-what-each-sessions-log-records).

## Where it is tested

- `runnerConformanceCases` (`runtime/src/conformance/runner.ts`): the actor contract of DESIGN 8.4,
  with a test actor and a scripted host killed before and after commits and in the middle of a
  pump, over seeded runs, on Node, Deno, the browser (OPFS) and workerd.
  `runnerConformanceCasesApart`: the same with a database per actor, each a process a crash ends
  alone, and mail between them delivered at least once and turned away the second time (not on
  workerd, where an object has one database).
- `evals/test/crash.test.ts` and `workflow-kill.test.ts`: sessions killed in the middle of a tool
  call, a program and a workflow, recovery that keeps failing (K7), and outboxes left by older
  versions, with the scripted model (`evals/src/scripted`).
- `evals/test/foreign-loop.test.ts`: the pure core driven by another loop, restarted twice in the
  middle of a turn.
