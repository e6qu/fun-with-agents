// The conformance suite of the actor contract (8.4, section 23): what the
// runner promises an actor, checked on a host's real store. A small test actor
// mails numbers to its siblings, awaits answers, refuses `Later` while it is
// busy and can fault. A scripted host delivers mail in order per sender,
// answers, fails or never answers what is awaited, and runs on a fake clock. A
// crash injector ends the whole world at a transaction: before it commits,
// right after it commits, or in the middle of a pump that commits several. A
// new world then opens the same database, as a restarted process would.
//
// Over seeded runs the suite checks, from the logs:
// - mail is delivered exactly once;
// - mail from one sender in one priority arrives in the order it was sent;
// - `Resumed` lists exactly the awaited effects committed and not answered;
// - every awaited effect is concluded once: answered, failed or resumed;
// - detached effects are performed again before any new message is taken;
// - `Later` is never taken while the actor refuses it;
// - every halt is reported to the spawner exactly once, whenever the process ends.
//
// `runnerConformanceCases` keeps every actor's log in one database, as one
// agent's session does. `runnerConformanceCasesApart` gives each actor a
// database of its own, as one Durable Object per agent would: each database is
// a process that a crash ends while the others go on, and mail between them,
// which no one transaction can post and settle, is delivered at least once and
// turned away by the recipient the second time. `open` gives a new database;
// restarts use its `reopen`.

import { ActorId, Count, EffectId, LayerId, Millis } from '@fwa/core';
import type { Actor, Effect, Priority } from '@fwa/core';
import { integer, list, oneOf, parseJson, string, tagged, boolean } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import type { Store, Timers } from '@fwa/ports';
import { ActorRunner } from '../session/runner.ts';
import type { ActorBinding, HaltReason } from '../session/runner.ts';
import { branded, caseList, check, equal, fail } from './expect.ts';
import type { ConformanceCase } from './expect.ts';
import type { StoreUnderTest } from './store.ts';

// --- the test actor ------------------------------------------------------------------------

type TestMessage =
  /** Mail `count` numbers to `to`, in `lane`. */
  | { readonly kind: 'Send'; readonly to: string; readonly count: number; readonly lane: Priority }
  | { readonly kind: 'Mail'; readonly from: string; readonly text: string; readonly lane: Priority }
  /** Await an answer from the host. */
  | { readonly kind: 'Ask' }
  | { readonly kind: 'Answer'; readonly effect: string }
  | { readonly kind: 'Failed'; readonly effect: string; readonly failure: string }
  | { readonly kind: 'Resumed'; readonly unanswered: readonly string[] }
  /** Refuse `Later` until `Release`. */
  | { readonly kind: 'Hold' }
  | { readonly kind: 'Release' }
  | { readonly kind: 'Later'; readonly n: number }
  /** `step` throws (K6). */
  | { readonly kind: 'Boom' };

type TestEvent =
  | { readonly kind: 'sent'; readonly seq: number; readonly at: number; readonly to: string; readonly k: number; readonly lane: Priority }
  | { readonly kind: 'received'; readonly seq: number; readonly at: number; readonly from: string; readonly k: number; readonly lane: Priority }
  | { readonly kind: 'reported'; readonly seq: number; readonly at: number; readonly from: string }
  | { readonly kind: 'asked'; readonly seq: number; readonly at: number; readonly effect: string }
  | { readonly kind: 'concluded'; readonly seq: number; readonly at: number; readonly effect: string; readonly how: 'Answered' | 'Failed' | 'Resumed' }
  /** An answer to an effect no longer open: never expected here. */
  | { readonly kind: 'late'; readonly seq: number; readonly at: number; readonly effect: string }
  | { readonly kind: 'held'; readonly seq: number; readonly at: number; readonly busy: boolean }
  | { readonly kind: 'took'; readonly seq: number; readonly at: number; readonly n: number; readonly refused: boolean }
  | { readonly kind: 'halted'; readonly seq: number; readonly at: number; readonly reason: string };

interface TestState {
  readonly seq: number;
  /** The next number this actor mails. */
  readonly k: number;
  readonly open: readonly string[];
  readonly busy: boolean;
}

const lane: Codec<Priority> = oneOf<Priority>(['Interrupt', 'Next', 'Later']);
const messages: Codec<TestMessage> = tagged<TestMessage, 'kind'>('kind', {
  Send: { to: string, count: integer, lane },
  Mail: { from: string, text: string, lane },
  Ask: {},
  Answer: { effect: string },
  Failed: { effect: string, failure: string },
  Resumed: { unanswered: list(string) },
  Hold: {},
  Release: {},
  Later: { n: integer },
  Boom: {},
});
const events: Codec<TestEvent> = tagged<TestEvent, 'kind'>('kind', {
  sent: { seq: integer, at: integer, to: string, k: integer, lane },
  received: { seq: integer, at: integer, from: string, k: integer, lane },
  reported: { seq: integer, at: integer, from: string },
  asked: { seq: integer, at: integer, effect: string },
  concluded: { seq: integer, at: integer, effect: string, how: oneOf(['Answered', 'Failed', 'Resumed']) },
  late: { seq: integer, at: integer, effect: string },
  held: { seq: integer, at: integer, busy: boolean },
  took: { seq: integer, at: integer, n: integer, refused: boolean },
  halted: { seq: integer, at: integer, reason: string },
});

const DELIVERY = branded(Count.parse, 1_000);
const ASK_DEADLINE = branded(Count.parse, 2_000);
const SEALED = branded(LayerId.parse, 'L1');
const HALT_REPORT = 'halted';

const actor = (name: string): ActorId => branded(ActorId.parse, name);
const effectId = (text: string): EffectId => branded(EffectId.parse, text);

function mail(self: string, tag: string, to: string, text: string): Effect {
  return { id: effectId(`${self}#${tag}`), mode: 'Detached', deadlineMs: DELIVERY, body: { kind: 'SendMail', to: actor(to), body: { kind: 'Text', text } } };
}

function testActor(self: string, now: () => number): Actor<TestState, TestMessage, TestEvent, Effect> {
  return {
    initial: { seq: 0, k: 0, open: [], busy: false },
    step: (state, message) => {
      const at = now();
      let seq = state.seq;
      const out: TestEvent[] = [];
      const emit = (event: TestEvent): void => {
        out.push(event);
        seq += 1;
      };
      switch (message.kind) {
        case 'Send': {
          const effects: Effect[] = [];
          for (let index = 0; index < message.count; index++) {
            const k = state.k + index;
            effects.push(mail(self, `${seq}:mail`, message.to, `${k}:${message.lane}`));
            emit({ kind: 'sent', seq, at, to: message.to, k, lane: message.lane });
          }
          return { events: out, effects };
        }
        case 'Mail': {
          if (message.text === HALT_REPORT) emit({ kind: 'reported', seq, at, from: message.from });
          else {
            const [k, sentIn] = message.text.split(':');
            if (sentIn !== message.lane) throw new Error(`mail sent in ${sentIn ?? '?'} arrived in ${message.lane}`);
            emit({ kind: 'received', seq, at, from: message.from, k: Number(k), lane: message.lane });
          }
          return { events: out, effects: [] };
        }
        case 'Ask': {
          const id = effectId(`${self}#${seq}:ask`);
          emit({ kind: 'asked', seq, at, effect: id });
          return { events: out, effects: [{ id, mode: 'Awaited', deadlineMs: ASK_DEADLINE, body: { kind: 'WorkspaceOp', op: { kind: 'Fs', request: { kind: 'Seal', layer: SEALED }, render: 'ForModel' } } }] };
        }
        case 'Answer':
        case 'Failed':
          if (state.open.includes(message.effect)) emit({ kind: 'concluded', seq, at, effect: message.effect, how: message.kind === 'Answer' ? 'Answered' : 'Failed' });
          else emit({ kind: 'late', seq, at, effect: message.effect });
          return { events: out, effects: [] };
        case 'Resumed':
          for (const effect of message.unanswered) {
            if (state.open.includes(effect)) emit({ kind: 'concluded', seq, at, effect, how: 'Resumed' });
            else emit({ kind: 'late', seq, at, effect });
          }
          return { events: out, effects: [] };
        case 'Hold':
        case 'Release':
          emit({ kind: 'held', seq, at, busy: message.kind === 'Hold' });
          return { events: out, effects: [] };
        case 'Later':
          emit({ kind: 'took', seq, at, n: message.n, refused: state.busy });
          return { events: out, effects: [] };
        case 'Boom':
          throw new Error('the test actor faulted');
      }
    },
    apply: (state, event) => {
      const next = { ...state, seq: event.seq + 1 };
      switch (event.kind) {
        case 'sent':
          return { ...next, k: event.k + 1 };
        case 'asked':
          return { ...next, open: [...state.open, event.effect] };
        case 'concluded':
          return { ...next, open: state.open.filter((effect) => effect !== event.effect) };
        case 'held':
          return { ...next, busy: event.busy };
        case 'received':
        case 'reported':
        case 'late':
        case 'took':
        case 'halted':
          return next;
      }
    },
    accepts: (state, priority) => priority !== 'Later' || !state.busy,
  };
}

// --- the crash injector --------------------------------------------------------------------

class Crash extends Error {}

type CrashPoint = 'BeforeCommit' | 'AfterCommit';

/**
 * The store as the world sees it. While the driver acts (`counting`), an armed
 * crash ends the world at a transaction: one before its commit rolls back, one
 * after it leaves it committed. Either way the store is gone: everything the
 * world still tries throws.
 */
class Injector {
  readonly store: Store;
  counting = false;
  private armed: { readonly point: CrashPoint; skip: number } | undefined;
  private gone = false;

  constructor(inner: Store, crashes: Record<CrashPoint, number>) {
    const live = (): void => {
      if (this.gone) throw new Crash('the store of a crashed world');
    };
    const wrapped: { [K in keyof Store]: Store[K] } = { ...inner };
    for (const key of Object.keys(inner) as (keyof Store)[]) {
      const method = inner[key] as (...args: unknown[]) => unknown;
      (wrapped as Record<string, unknown>)[key] = (...args: unknown[]): unknown => {
        live();
        return method(...args);
      };
    }
    this.store = {
      ...wrapped,
      transaction: <T>(work: () => T): T => {
        live();
        const armed = this.counting ? this.armed : undefined;
        if (armed === undefined || armed.skip-- > 0) return inner.transaction(work);
        this.armed = undefined;
        crashes[armed.point] += 1;
        // The world ends once the work has run: before its commit, which rolls it back, or after.
        try {
          if (armed.point === 'BeforeCommit') {
            inner.transaction(() => {
              work();
              throw new Crash('killed before the commit');
            });
          }
          inner.transaction(work);
          throw new Crash('killed after the commit');
        } finally {
          this.gone = true;
        }
      },
    };
  }

  arm(point: CrashPoint, skip: number): void {
    this.armed = { point, skip };
  }

  disarm(): void {
    this.armed = undefined;
  }

  get isGone(): boolean {
    return this.gone;
  }
}

// --- the scripted host ---------------------------------------------------------------------

/** One clock for every process. A process that ends takes its timers with it. */
class FakeClock {
  private clock: number;
  private pending: { readonly at: number; readonly fire: () => void; readonly owner: object; cancelled: boolean }[] = [];

  constructor(start: number) {
    this.clock = start;
  }

  /** The timers of one process. */
  timersOf(owner: object): Timers {
    return {
      now: () => branded(Millis.parse, this.clock),
      after: (delayMs, fire) => {
        const timer = { at: this.clock + delayMs, fire, owner, cancelled: false };
        this.pending.push(timer);
        return () => {
          timer.cancelled = true;
        };
      },
    };
  }

  /** A process has ended: nothing it set fires. */
  forget(owner: object): void {
    for (const timer of this.pending) if (timer.owner === owner) timer.cancelled = true;
  }

  /** Moves the clock on, firing what falls due, in time order. */
  advance(ms: number): void {
    const until = this.clock + ms;
    for (;;) {
      this.pending = this.pending.filter((timer) => !timer.cancelled);
      const due = this.pending.filter((timer) => timer.at <= until).sort((a, b) => a.at - b.at)[0];
      if (due === undefined) break;
      due.cancelled = true;
      this.clock = Math.max(this.clock, due.at);
      due.fire();
    }
    this.clock = until;
  }

  /** Moves the clock on and fires nothing: a restart takes a moment. */
  pass(ms: number): void {
    this.clock += ms;
  }

  get time(): number {
    return this.clock;
  }
}

const MEMBERS = ['', '.a', '.b'] as const;

interface Family {
  /** The actors, the spawner first. */
  readonly ids: readonly string[];
  readonly spawnerOf: (id: string) => string | undefined;
}

function family(prefix: string): Family {
  const root = prefix;
  return { ids: MEMBERS.map((member) => `${root}${member}`), spawnerOf: (id) => (id === root ? undefined : root) };
}

/**
 * Where the actors keep their logs: all in one database, or each in its own,
 * as with one Durable Object per agent. Each database is a process of its own,
 * which ends at a crash while the others go on.
 */
type Placement = 'OneDatabase' | 'DatabasePerActor';

const DATABASES: Record<Placement, number> = { OneDatabase: 1, DatabasePerActor: MEMBERS.length };

/** The actors on each database, by placement. */
function groups(placement: Placement, kin: Family): readonly (readonly string[])[] {
  return placement === 'OneDatabase' ? [kin.ids] : kin.ids.map((id) => [id]);
}

/** What the suite checks as it goes, and what shows the runs reached what they are meant to. */
interface Tally {
  readonly failures: string[];
  restarts: number;
  resumedNonEmpty: number;
  redelivered: number;
  halts: number;
  deadlines: number;
  portFaults: number;
  /** Mail delivered again across databases and turned away by the recipient's record of it. */
  duplicates: number;
  readonly crashes: Record<CrashPoint, number>;
}

const CRASH_LOOP_LIMIT = 2;

type Runner = ActorRunner<TestState, TestMessage, TestEvent>;

/**
 * One process: a store connection, a runner for each actor on its database,
 * the host that performs their effects, and its timers. Discarded whole at a crash.
 */
class Process {
  readonly injector: Injector;
  readonly runners = new Map<string, Runner>();
  /** Mail performed and not yet delivered, per sender, in the order performed. */
  readonly outgoing = new Map<string, { readonly effect: Effect; readonly done: () => void }[]>();
  /** Awaited effects performed and not yet answered. */
  readonly open = new Map<string, { readonly actor: string; readonly done: () => void; readonly refuse: (cause: Error) => void }>();
  /** Per actor, what happened in order: `perform <id>` and `step <kind>`. */
  readonly timeline = new Map<string, string[]>();
  /** Per actor, what its first `Resumed` after this start must list. */
  readonly expectResumed = new Map<string, readonly string[]>();
  private readonly timers: Timers;
  private readonly clock: FakeClock;
  private readonly kin: Family;
  private readonly tally: Tally;

  constructor(store: Store, ids: readonly string[], clock: FakeClock, kin: Family, tally: Tally) {
    this.clock = clock;
    this.kin = kin;
    this.tally = tally;
    this.injector = new Injector(store, tally.crashes);
    this.timers = clock.timersOf(this);
    for (const id of ids) {
      this.timeline.set(id, []);
      this.runners.set(id, new ActorRunner(this.binding(id), this.host()));
    }
  }

  get store(): Store {
    return this.injector.store;
  }

  holds(id: string): boolean {
    return this.runners.has(id);
  }

  runner(id: string): Runner {
    const found = this.runners.get(id);
    if (found === undefined) throw new Error(`no actor ${id} in this process`);
    return found;
  }

  private binding(id: string): ActorBinding<TestState, TestMessage, TestEvent> {
    const inner = testActor(id, () => this.clock.time);
    const spawner = this.kin.spawnerOf(id);
    return {
      id: actor(id),
      actor: {
        ...inner,
        step: (state, message) => {
          this.timeline.get(id)?.push(`step ${message.kind}`);
          if (message.kind === 'Resumed') {
            const expected = this.expectResumed.get(id);
            if (expected !== undefined) {
              this.expectResumed.delete(id);
              if (JSON.stringify([...message.unanswered].sort()) !== JSON.stringify([...expected].sort())) this.tally.failures.push(`${id}: Resumed listed ${JSON.stringify(message.unanswered)}, the outbox held ${JSON.stringify(expected)} awaited`);
              if (message.unanswered.length > 0) this.tally.resumedNonEmpty += 1;
            }
          }
          return inner.step(state, message);
        },
      },
      messages,
      events,
      eventVersion: 1,
      eventUpgrades: [],
      describe: (event) => ({ seq: event.seq, at: event.at, kind: event.kind }),
      checkpointKind: { kind: 'None' },
      priorityOf: (message) => (message.kind === 'Resumed' ? 'Interrupt' : message.kind === 'Mail' ? message.lane : message.kind === 'Later' ? 'Later' : 'Next'),
      resumed: (_at, unanswered) => ({ kind: 'Resumed', unanswered }),
      effectFailed: (_at, effect, failure) => ({ kind: 'Failed', effect, failure: failure.kind }),
      halt: (next: number, at: Millis, reason: HaltReason) => {
        this.tally.halts += 1;
        return { events: [{ kind: 'halted', seq: next, at, reason: reason.kind }], effects: spawner === undefined ? [] : [mail(id, `${next}:halt`, spawner, HALT_REPORT)] };
      },
    };
  }

  private host(): ConstructorParameters<typeof ActorRunner<TestState, TestMessage, TestEvent>>[1] {
    return {
      store: this.injector.store,
      timers: this.timers,
      perform: (from, effect) => {
        this.timeline.get(from)?.push(`perform ${effect.id}`);
        return new Promise<void>((done, refuse) => {
          if (effect.body.kind === 'SendMail') {
            const queue = this.outgoing.get(from) ?? [];
            queue.push({ effect, done });
            this.outgoing.set(from, queue);
          } else this.open.set(effect.id, { actor: from, done, refuse });
        });
      },
      committed: () => undefined,
      expired: (_actor, effect) => {
        this.tally.deadlines += 1;
        this.open.delete(effect);
      },
      faulted: () => undefined,
      crashLoopLimit: CRASH_LOOP_LIMIT,
    };
  }
}

/** The processes of a run, one per database, on one clock. */
class World {
  readonly clock: FakeClock;
  private readonly live: Process[];
  private readonly placed: readonly (readonly string[])[];
  private readonly kin: Family;
  private readonly tally: Tally;

  constructor(stores: readonly Store[], placed: readonly (readonly string[])[], clock: FakeClock, kin: Family, tally: Tally) {
    this.clock = clock;
    this.placed = placed;
    this.kin = kin;
    this.tally = tally;
    this.live = placed.map((ids, index) => new Process(storeAt(stores, index), ids, clock, kin, tally));
  }

  get processes(): readonly Process[] {
    return this.live;
  }

  /** A new process on database `index`, in place of the one that ended there. Its runners are not started. */
  replace(index: number, store: Store): Process {
    const ended = this.live[index];
    const ids = this.placed[index];
    if (ended === undefined || ids === undefined) throw new Error(`no database ${index}`);
    this.clock.forget(ended);
    const process = new Process(store, ids, this.clock, this.kin, this.tally);
    this.live[index] = process;
    return process;
  }

  processOf(id: string): Process {
    const found = this.live.find((process) => process.holds(id));
    if (found === undefined) throw new Error(`no actor ${id}`);
    return found;
  }

  runner(id: string): Runner {
    return this.processOf(id).runner(id);
  }

  storeOf(id: string): Store {
    return this.processOf(id).store;
  }

  /** While the driver acts, an armed crash may end a process. */
  set counting(on: boolean) {
    for (const process of this.live) process.injector.counting = on;
  }

  /** The databases whose process a crash has ended. */
  ended(): readonly number[] {
    return this.live.flatMap((process, index) => (process.injector.isGone ? [index] : []));
  }

  /**
   * Delivers the oldest mail `sender` performed (K3). On one database the post
   * and the sender's settle are one transaction. Across two there is none: the
   * post commits in the recipient's database with a record of the mail's id,
   * which turns a second delivery away, and the sender settles in its own
   * after. A crash between the two leaves the mail with the sender, which
   * delivers it again.
   */
  deliver(sender: string): void {
    const from = this.processOf(sender);
    const queue = from.outgoing.get(sender) ?? [];
    const next = queue[0];
    if (next === undefined) return;
    const body = next.effect.body;
    if (body.kind !== 'SendMail' || body.body.kind !== 'Text') throw new Error('the test actor sends only text mail');
    const text = body.body.text;
    const to = this.processOf(body.to);
    const recipient = to.runner(body.to);
    const sentIn = text === HALT_REPORT ? 'Next' : text.split(':')[1];
    const message: TestMessage = { kind: 'Mail', from: sender, text, lane: sentIn === 'Interrupt' || sentIn === 'Later' ? sentIn : 'Next' };
    const settle = (): void => from.store.settleEffect(actor(sender), next.effect.id);
    if (to === from) {
      from.store.transaction(() => {
        recipient.post(message);
        settle();
      });
      recipient.wake();
    } else {
      const record = `delivered:${body.to}:${next.effect.id}`;
      to.store.transaction(() => {
        if (to.store.getValue(record).kind === 'Some') {
          this.tally.duplicates += 1;
          return;
        }
        recipient.post(message);
        to.store.setValue(record, sender);
      });
      // The recipient takes it in its own process; the sender hears it arrived only after.
      recipient.wake();
      from.store.transaction(settle);
    }
    queue.shift();
    next.done();
  }

  answer(effect: string): void {
    for (const process of this.live) {
      const open = process.open.get(effect);
      if (open === undefined) continue;
      process.open.delete(effect);
      process.runner(open.actor).answer(effectId(effect), { kind: 'Answer', effect }, true);
      open.done();
      return;
    }
  }

  /** The port throws: the runner makes an `EffectFailed` of it, once the rejection is seen. */
  refuse(effect: string): void {
    for (const process of this.live) {
      const open = process.open.get(effect);
      if (open === undefined) continue;
      process.open.delete(effect);
      this.tally.portFaults += 1;
      open.refuse(new Error('the port refused'));
      return;
    }
  }

  /** Awaited effects performed and not yet answered, in every process. */
  openEffects(): readonly string[] {
    return this.live.flatMap((process) => [...process.open.keys()]);
  }

  pendingMail(): readonly string[] {
    return this.live.flatMap((process) => [...process.outgoing].filter(([, queue]) => queue.length > 0).map(([sender]) => sender));
  }
}

function storeAt<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`no database ${index}`);
  return item;
}

/** Lets rejected performs reach the runner: their handlers run as microtasks. */
async function settleMicrotasks(): Promise<void> {
  for (let round = 0; round < 8; round++) await Promise.resolve();
}

/** A deterministic sequence of numbers in [0, 1) from a seed (xorshift). */
function numbers(seed: number): () => number {
  let state = (seed * 2654435761) | 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}

const START = 1_765_000_000_000;

/**
 * Runs a family of actors through crashes, on one database or one each. Each
 * database's `store` is its first process's; a restart takes `reopen`.
 */
class Run {
  world: World;
  readonly kin: Family;
  readonly tally: Tally;
  private readonly databases: readonly StoreUnderTest[];
  private readonly placed: readonly (readonly string[])[];

  constructor(databases: readonly StoreUnderTest[], placement: Placement, kin: Family, tally: Tally) {
    this.databases = databases;
    this.kin = kin;
    this.tally = tally;
    this.placed = groups(placement, kin);
    if (this.placed.length !== databases.length) throw new Error(`${placement} takes ${this.placed.length} databases, not ${databases.length}`);
    this.world = new World(
      databases.map((database) => database.store),
      this.placed,
      new FakeClock(START),
      kin,
      tally,
    );
    for (const id of kin.ids) this.world.runner(id).start();
  }

  /** The driver acts: a crash it arms may end a process here, and then a new one starts on its database. */
  async act(action: (world: World) => void): Promise<void> {
    const world = this.world;
    world.counting = true;
    try {
      action(world);
    } catch (cause) {
      if (!(cause instanceof Crash)) throw cause;
    } finally {
      world.counting = false;
    }
    await settleMicrotasks();
    const ended = world.ended();
    if (ended.length > 0) this.restartProcesses(ended);
  }

  /** A new process on every database. */
  restart(): void {
    this.restartProcesses(this.placed.map((_, index) => index));
  }

  /** A new process on each of `indices`: the others go on. */
  private restartProcesses(indices: readonly number[]): void {
    this.world.clock.pass(1);
    const started = indices.map((index) => {
      const store = storeAt(this.databases, index).reopen();
      const ids = storeAt(this.placed, index);
      const redeliver = new Map<string, readonly string[]>();
      const process = this.world.replace(index, store);
      for (const id of ids) {
        const pending = store.pendingEffects(actor(id));
        process.expectResumed.set(id, pending.filter((effect) => effect.mode === 'Awaited').map((effect) => effect.id));
        redeliver.set(id, pending.filter((effect) => effect.mode === 'Detached').map((effect) => effect.id));
      }
      return { process, redeliver };
    });
    this.tally.restarts += 1;
    for (const id of this.kin.ids) for (const { process } of started) if (process.holds(id)) process.runner(id).start();
    // Detached effects go out again before the actor takes anything new.
    for (const { process, redeliver } of started) {
      for (const [id, expected] of redeliver) {
        this.tally.redelivered += expected.length;
        const timeline = process.timeline.get(id) ?? [];
        const firstStep = timeline.findIndex((entry) => entry.startsWith('step '));
        const before = firstStep === -1 ? timeline : timeline.slice(0, firstStep);
        for (const effect of expected) if (!before.includes(`perform ${effect}`)) this.tally.failures.push(`${id}: ${effect} was not performed again before the first message after a restart`);
      }
    }
  }

  /** Delivers, answers and restarts until nothing is left to do, with no crash armed. */
  async quiesce(): Promise<void> {
    for (let round = 0; round < 200; round++) {
      const world = this.world;
      const sender = world.pendingMail()[0];
      if (sender !== undefined) {
        await this.act((w) => w.deliver(sender));
        continue;
      }
      const effect = world.openEffects()[0];
      if (effect !== undefined) {
        await this.act((w) => w.answer(effect));
        continue;
      }
      // A halted actor takes nothing more, here or after a restart; one waiting on `Later` is released.
      const waiting = this.kin.ids.filter((id) => !world.runner(id).isHalted && world.storeOf(id).mailboxDepth(actor(id)) > 0);
      if (waiting.length === 0) return;
      await this.act((w) => {
        for (const id of waiting) w.runner(id).deliver({ kind: 'Release' });
      });
    }
    fail('the actors did not come to rest');
  }

  /** Every event of an actor's log, decoded; `unreadable` is one the case broke on purpose. */
  log(id: string, unreadable?: number): readonly TestEvent[] {
    return this.world
      .storeOf(id)
      .readEvents(actor(id), 0, Number.MAX_SAFE_INTEGER)
      .flatMap((stored) => {
        if (stored.seq === unreadable) return [];
        const parsed = parseJson(events, stored.body);
        if (!parsed.ok) return fail(`log of ${id}: event ${stored.seq} does not parse`);
        return [parsed.value];
      });
  }
}

/** Takes each of `taken` out of `from`, once; fails on one `from` does not hold. */
function without(from: readonly string[], taken: readonly string[], what: string): readonly string[] {
  const left = [...from];
  for (const item of taken) {
    const at = left.indexOf(item);
    if (at === -1) fail(`${what}: ${item} was not sent, or was received twice`);
    left.splice(at, 1);
  }
  return left;
}

/** The contract, read from the logs once every actor is at rest. */
function checkLogs(run: Run): void {
  const { kin, tally } = run;
  equal(tally.failures, [], 'what the run saw as it went');
  const logs = new Map(kin.ids.map((id) => [id, run.log(id)] as const));
  const of = (id: string): readonly TestEvent[] => logs.get(id) ?? [];
  const halted = (id: string): boolean => of(id).some((event) => event.kind === 'halted');
  for (const recipient of kin.ids) {
    // Exactly once: what each sender sent to this recipient is what it received from that sender. A
    // halted recipient takes nothing more: what it did not take waits in its mailbox.
    let unread = 0;
    for (const sender of kin.ids) {
      const sent = of(sender).flatMap((event) => (event.kind === 'sent' && event.to === recipient ? [`${event.k}:${event.lane}`] : []));
      const received = of(recipient).flatMap((event) => (event.kind === 'received' && event.from === sender ? [`${event.k}:${event.lane}`] : []));
      const left = without(sent, received, `mail from ${sender} to ${recipient}`);
      if (!halted(recipient)) equal(left, [], `mail from ${sender} to ${recipient}, every one received`);
      unread += left.length;
      // In order per sender, within a priority.
      for (const priority of ['Interrupt', 'Next', 'Later'] as const) {
        const order = of(recipient).flatMap((event) => (event.kind === 'received' && event.from === sender && event.lane === priority ? [event.k] : []));
        equal(order, [...order].sort((a, b) => a - b), `mail from ${sender} to ${recipient} in ${priority}, in the order sent`);
      }
    }
    if (halted(recipient)) check(run.world.storeOf(recipient).mailboxDepth(actor(recipient)) >= unread, `${recipient}: the mail it did not take waits in its mailbox`);
    const log = of(recipient);
    // Every awaited effect concluded once; a halted actor's may stay open, since nothing answers it any more.
    const asked = log.flatMap((event) => (event.kind === 'asked' ? [event.effect] : []));
    const concluded = log.flatMap((event) => (event.kind === 'concluded' ? [event.effect] : []));
    const open = without(asked, concluded, `${recipient}: awaited effects`);
    if (!halted(recipient)) equal(open, [], `${recipient}: every awaited effect concluded exactly once`);
    equal(log.filter((event) => event.kind === 'late'), [], `${recipient}: nothing answered that was not open`);
    equal(log.filter((event) => event.kind === 'took' && event.refused), [], `${recipient}: no Later taken while it was refused`);
    // Every halt reported to the spawner once.
    const spawner = kin.spawnerOf(recipient);
    const halts = log.filter((event) => event.kind === 'halted').length;
    check(halts <= 1, `${recipient}: halted once at most, since a halted actor takes nothing more`);
    if (spawner !== undefined) equal(of(spawner).filter((event) => event.kind === 'reported' && event.from === recipient).length, halts, `${recipient}: each of its ${halts} halts reported to ${spawner} once`);
  }
}

/** One seeded run: random actions, random crashes, then rest and the checks. */
async function seeded(seed: number, databases: readonly StoreUnderTest[], placement: Placement, tally: Tally, steps: number): Promise<void> {
  const kin = family(`s${seed}`);
  const run = new Run(databases, placement, kin, tally);
  const next = numbers(seed);
  const pick = <T>(items: readonly T[]): T => {
    const item = items[Math.floor(next() * items.length)];
    if (item === undefined) throw new Error('nothing to pick');
    return item;
  };
  const lanes: readonly Priority[] = ['Interrupt', 'Next', 'Next', 'Later'];
  let later = 0;
  for (let index = 0; index < steps; index++) {
    const roll = next();
    const who = pick(kin.ids);
    if (roll < 0.1) {
      const point = next() < 0.5 ? 'BeforeCommit' : 'AfterCommit';
      const skip = Math.floor(next() * 4);
      const { processes } = run.world;
      // On one database there is one process to end; with more, any one of them.
      const process = processes.length === 1 ? processes[0] : pick(processes);
      process?.injector.arm(point, skip);
    } else if (roll < 0.3) {
      const to = pick(kin.ids.filter((id) => id !== who));
      const count = 1 + Math.floor(next() * 3);
      const priority = pick(lanes);
      await run.act((world) => world.runner(who).deliver({ kind: 'Send', to, count, lane: priority }));
    } else if (roll < 0.5) {
      const sender = run.world.pendingMail().length > 0 ? pick(run.world.pendingMail()) : undefined;
      if (sender !== undefined) await run.act((world) => world.deliver(sender));
    } else if (roll < 0.6) {
      await run.act((world) => world.runner(who).deliver({ kind: 'Ask' }));
    } else if (roll < 0.72) {
      const effects = run.world.openEffects();
      if (effects.length > 0) {
        const effect = pick(effects);
        const refuse = next() < 0.3;
        await run.act((world) => (refuse ? world.refuse(effect) : world.answer(effect)));
      }
    } else if (roll < 0.78) {
      await run.act((world) => world.clock.advance(500 + Math.floor(next() * 2_000)));
    } else if (roll < 0.86) {
      const hold = next() < 0.5;
      await run.act((world) => world.runner(who).deliver({ kind: hold ? 'Hold' : 'Release' }));
    } else if (roll < 0.95) {
      const n = later++;
      await run.act((world) => world.runner(who).deliver({ kind: 'Later', n }));
    } else if (who !== kin.ids[0]) {
      await run.act((world) => world.runner(who).deliver({ kind: 'Boom' }));
    }
  }
  for (const process of run.world.processes) process.injector.disarm();
  await run.quiesce();
  checkLogs(run);
}

function tallied(): Tally {
  return { failures: [], restarts: 0, resumedNonEmpty: 0, redelivered: 0, halts: 0, deadlines: 0, portFaults: 0, duplicates: 0, crashes: { BeforeCommit: 0, AfterCommit: 0 } };
}

/** Seeds `from` to `to`, each a family of actors of its own on the same databases. */
function seededCase(add: (name: string, run: () => Promise<void>) => void, open: () => StoreUnderTest, placement: Placement, from: number, to: number): void {
  const where = placement === 'OneDatabase' ? 'on one database' : 'one database per actor';
  add(`ActorRunner, ${where}: seeds ${from} to ${to}, killed before and after commits and mid-pump, keep the actor contract`, async () => {
    const databases = Array.from({ length: DATABASES[placement] }, open);
    const tally = tallied();
    for (let seed = from; seed <= to; seed++) {
      const opened = seed === from ? databases : databases.map((database) => ({ store: database.reopen(), reopen: database.reopen }));
      await seeded(seed, opened, placement, tally, 120);
    }
    // What a broken injector or host would never reach: the runs must have.
    check(tally.crashes.BeforeCommit > 0 && tally.crashes.AfterCommit > 0, 'some run was killed before a commit, and some right after one');
    check(tally.resumedNonEmpty > 0, 'some restart found awaited effects unanswered');
    check(tally.redelivered > 0, 'some restart found detached effects to perform again');
    check(tally.halts > 0, 'some actor halted');
    check(tally.deadlines > 0, 'some awaited effect passed its deadline');
    check(tally.portFaults > 0, 'some port refused');
    if (placement === 'DatabasePerActor') check(tally.duplicates > 0, 'some mail was delivered again across databases and turned away');
  });
}

/** The actor contract on one database: every actor's log in it, as one agent's session keeps them. */
export function runnerConformanceCases(open: () => StoreUnderTest): readonly ConformanceCase[] {
  const { cases, add } = caseList();

  seededCase(add, open, 'OneDatabase', 1, 6);
  seededCase(add, open, 'OneDatabase', 7, 12);

  add('ActorRunner: Later waits while the actor refuses it, is taken once it accepts, and other mail goes past it', async () => {
    const tally = tallied();
    const kin = family('later');
    const run = new Run([open()], 'OneDatabase', kin, tally);
    const [root] = kin.ids;
    if (root === undefined) throw new Error('no root');
    await run.act((world) => {
      const runner = world.runner(root);
      runner.deliver({ kind: 'Hold' });
      runner.deliver({ kind: 'Later', n: 1 });
      runner.deliver({ kind: 'Ask' });
    });
    equal(run.log(root).map((event) => event.kind), ['held', 'asked'], 'the Later message waits; the one after it does not');
    // A restart keeps both the refusal and the waiting message.
    run.restart();
    equal(run.log(root).map((event) => event.kind), ['held', 'asked', 'concluded'], 'after a restart it still waits');
    await run.act((world) => world.runner(root).deliver({ kind: 'Release' }));
    equal(run.log(root).map((event) => event.kind), ['held', 'asked', 'concluded', 'held', 'took'], 'released, it is taken');
    checkLogs(run);
  });

  add('ActorRunner: a fault in step halts the actor for good (K6); its report, committed with the halt, reaches the spawner once though the process is killed right after', async () => {
    const tally = tallied();
    const kin = family('fault');
    const run = new Run([open()], 'OneDatabase', kin, tally);
    const [root, child] = kin.ids;
    if (root === undefined || child === undefined) throw new Error('no family');
    // The halt commits, and the process ends before its report is performed.
    run.world.processOf(child).injector.arm('AfterCommit', 0);
    await run.act((world) => world.runner(child).deliver({ kind: 'Boom' }));
    equal(tally.restarts, 1, 'the process was killed at the halt');
    equal(run.log(child).map((event) => event.kind), ['halted'], 'the halt is in the log');
    await run.quiesce();
    equal(run.log(root).map((event) => (event.kind === 'reported' ? `reported ${event.from}` : event.kind)), [`reported ${child}`], 'the spawner was told once');
    // Opened again, it is still halted: nothing is told twice, and what it is sent waits untaken.
    run.restart();
    check(run.world.runner(child).isHalted, 'a halt outlasts the process');
    await run.act((world) => world.runner(root).deliver({ kind: 'Send', to: child, count: 1, lane: 'Next' }));
    await run.act((world) => world.runner(child).deliver({ kind: 'Ask' }));
    await run.quiesce();
    equal(run.log(child).map((event) => event.kind), ['halted'], 'it took nothing after its halt');
    checkLogs(run);
  });

  add('ActorRunner: recovery that keeps failing halts the actor once (K7); its report survives a kill right after the halt and is not sent again', async () => {
    const under = open();
    const tally = tallied();
    const kin = family('loop');
    const [root, child] = kin.ids;
    if (root === undefined || child === undefined) throw new Error('no family');
    const run = new Run([under], 'OneDatabase', kin, tally);
    await run.act((world) => world.runner(child).deliver({ kind: 'Send', to: root, count: 1, lane: 'Next' }));
    await run.quiesce();
    // An event that no longer parses: every start of the child fails at it.
    const store = run.world.storeOf(child);
    const position = store.lastSeq(actor(child));
    const last = position.kind === 'Some' ? position.value : -1;
    store.appendEvents(actor(child), [{ seq: last + 1, at: START, kind: 'received', version: 1, body: '{"kind":"received"}' }]);
    let failed = 0;
    for (let attempt = 0; attempt <= CRASH_LOOP_LIMIT; attempt++) {
      try {
        run.restart();
      } catch (cause) {
        if (!(cause instanceof Error) || !cause.message.includes('does not parse')) throw cause;
        failed += 1;
      }
    }
    equal(failed, CRASH_LOOP_LIMIT + 1, 'each start fails until the limit');
    // The start that halts it commits the halt, and the process ends right after.
    const process = run.world.replace(0, under.reopen());
    process.runner(root).start();
    process.injector.counting = true;
    process.injector.arm('AfterCommit', 0);
    try {
      process.runner(child).start();
      fail('the start that halts the child was not killed');
    } catch (cause) {
      if (!(cause instanceof Crash)) throw cause;
    }
    process.injector.counting = false;
    run.restart();
    equal(run.log(child, last + 1).at(-1)?.kind, 'halted', 'the process ended right after the halt committed');
    check(run.world.runner(child).isHalted, 'it stays halted');
    await run.quiesce();
    const reports = (): number => run.log(root).filter((event) => event.kind === 'reported' && event.from === child).length;
    equal(reports(), 1, 'the spawner was told once');
    const halts = run.log(child, last + 1).filter((event) => event.kind === 'halted');
    equal(halts.map((event) => (event.kind === 'halted' ? event.reason : '')), ['RecoveryFailed'], 'halted once, for recovery');
    run.restart();
    await run.quiesce();
    equal(reports(), 1, 'opened again, it is not told twice');
  });

  return cases;
}

/**
 * The actor contract with each actor on a database of its own, as one Durable
 * Object per agent would keep them. No transaction spans two databases, so mail
 * between them is delivered at least once and the recipient turns a second
 * delivery away; each database's process ends at a crash while the others go
 * on. `open` is called once per database. A host that can open only one
 * database in a process has nothing to run these on.
 */
export function runnerConformanceCasesApart(open: () => StoreUnderTest): readonly ConformanceCase[] {
  const { cases, add } = caseList();

  seededCase(add, open, 'DatabasePerActor', 1, 6);
  seededCase(add, open, 'DatabasePerActor', 7, 12);

  const twice = async (crashed: 'Sender' | 'Recipient'): Promise<void> => {
    const tally = tallied();
    const kin = family(`twice-${crashed}`);
    const run = new Run(Array.from({ length: DATABASES.DatabasePerActor }, open), 'DatabasePerActor', kin, tally);
    const [root, child] = kin.ids;
    if (root === undefined || child === undefined) throw new Error('no family');
    await run.act((world) => world.runner(root).deliver({ kind: 'Send', to: child, count: 2, lane: 'Next' }));
    const sender = run.world.processOf(root);
    const recipient = run.world.processOf(child);
    // The sender ends before its settle commits; or the recipient ends right after its post commits, before the sender hears.
    if (crashed === 'Sender') sender.injector.arm('BeforeCommit', 0);
    else recipient.injector.arm('AfterCommit', 0);
    await run.act((world) => world.deliver(root));
    equal(tally.restarts, 1, 'one process ended');
    check(run.world.processOf(crashed === 'Sender' ? child : root) === (crashed === 'Sender' ? recipient : sender), 'the other process went on');
    await run.quiesce();
    equal(tally.duplicates, 1, 'the mail was delivered a second time and turned away');
    equal(run.log(child).flatMap((event) => (event.kind === 'received' ? [event.k] : [])), [0, 1], 'each mail taken once, in order');
    checkLogs(run);
  };
  add('ActorRunner, one database per actor: mail posted to the recipient whose sender ends before it settles is delivered again and turned away', () => twice('Sender'));
  add('ActorRunner, one database per actor: mail posted to a recipient that ends before the sender hears is delivered again and turned away', () => twice('Recipient'));

  return cases;
}
