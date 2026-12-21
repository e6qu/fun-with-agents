// The actor runtime (8.3, section 23): one loop that takes a message from the
// durable mailbox, calls the pure `step`, commits events and effects in one
// transaction, and only then performs the effects. It chooses nothing.
//
// Crash-only: there is no shutdown path. `start` is the recovery path and the
// only way in (K1, K2).

import { fold } from '@fwa/core';
import type { Actor, ActorId, Decision, Effect, EffectFailure, EffectId, Millis, Option, Priority } from '@fwa/core';
import { parseJson, wire } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import type { Store, StoredEvent, Timers } from '@fwa/ports';

export type HaltReason =
  | { readonly kind: 'CoreFault'; readonly detail: string }
  | { readonly kind: 'RecoveryFailed'; readonly detail: string };

/** What the runtime needs to know about one kind of actor. */
export interface ActorBinding<S, M, E> {
  readonly id: ActorId;
  readonly actor: Actor<S, M, E, Effect>;
  readonly messages: Codec<M>;
  readonly events: Codec<E>;
  readonly eventVersion: number;
  /** Pure upgrades from older event versions, oldest first (X16). */
  readonly eventUpgrades: readonly ((text: string) => string)[];
  readonly describe: (event: E) => { readonly seq: number; readonly at: number; readonly kind: string };
  /** The event kind that holds the folded state, when this actor emits checkpoints (K8). */
  readonly checkpointKind: Option<string>;
  readonly priorityOf: (message: M) => Priority;
  readonly resumed: (at: Millis, unanswered: readonly EffectId[]) => M;
  readonly effectFailed: (at: Millis, effect: EffectId, failure: EffectFailure) => M;
  /**
   * What to commit when `step` throws (K6) or recovery keeps failing (K7): the
   * actor's final events, and the detached effects that report its end on its
   * behalf (to its spawner, its children, the directory), since its core can
   * no longer decide anything. They commit together, so a report is delivered
   * however the process ends after the halt. `next` is the sequence number the
   * first event takes: the log's, since after K7 the state is only what the
   * readable part of the log rebuilt. `state` is that state, or for K6 the
   * state before the message that faulted.
   */
  readonly halt: (next: number, at: Millis, reason: HaltReason, state: S) => Decision<E, Effect>;
}

export interface RunnerHost<E> {
  readonly store: Store;
  readonly timers: Timers;
  /** Performs one effect through its port. Answers come back through `ActorRunner.answer`. */
  readonly perform: (actor: ActorId, effect: Effect) => Promise<void>;
  /** Called after events are committed, for clients following the conversation (A1, G4). */
  readonly committed: (actor: ActorId, events: readonly E[]) => void;
  /** Called when an awaited effect passed its deadline unanswered (K4), so the work behind it can be abandoned. */
  readonly expired: (actor: ActorId, effect: EffectId) => void;
  /** Called when the core faulted, with the message that reproduces it (K6, X5). */
  readonly faulted: (actor: ActorId, detail: string, message: string) => void;
  /** K7: how many times recovery may fail at one log position. */
  readonly crashLoopLimit: number;
}

const MAX_SEQ = Number.MAX_SAFE_INTEGER;
type RecoveryLog = { readonly from: number; readonly rows: readonly StoredEvent[] } | { readonly cause: unknown };
/** Kept as the attempt count at the log position where K6 or K7 halted the actor. */
const HALTED = 'halted';

// Each instance owns one recovery attempt. Re-entering start from a
// notification must not settle live effects or redeliver the outbox.
// A failed start must be retried on a fresh instance with the same store.
export function startOnce(recover: () => void): () => void {
  let attempted = false;
  let failure: { cause: unknown } | undefined;
  return () => {
    if (failure) throw failure.cause;
    if (attempted) return;
    attempted = true;
    try {
      recover();
    } catch (cause) {
      failure = { cause };
      throw cause;
    }
  };
}

export class ActorRunner<S, M, E> {
  readonly id: ActorId;
  private readonly binding: ActorBinding<S, M, E>;
  private readonly host: RunnerHost<E>;
  private current: S;
  private pumping = false;
  private halted = false;
  /** False until `start` has rebuilt the state: a message that arrives earlier waits in the mailbox. */
  private started = false;
  /** True while the session's shell moves this actor's workspace (30.4): a message that arrives waits in the mailbox. */
  private held = false;
  /** The awaited effects not yet answered: each one's deadline, and what cancels its timer (K4). */
  private readonly open = new Map<string, { readonly deadlineMs: number; readonly cancel: () => void }>();

  constructor(binding: ActorBinding<S, M, E>, host: RunnerHost<E>) {
    this.id = binding.id;
    this.binding = binding;
    this.host = host;
    this.current = binding.actor.initial;
  }

  /** The folded state. Rebuilt from the log on every start; never the only copy of anything. */
  get state(): S {
    return this.current;
  }

  /** True once the actor is halted (K6, K7): it takes no more messages. */
  get isHalted(): boolean {
    return this.halted;
  }

  /** Recovery, which is also startup (K2). */
  readonly start = startOnce(() => {
    const { store, timers } = this.host;
    const position = store.lastSeq(this.id);
    const at = position.kind === 'Some' ? position.value : -1;
    const log = this.recoveryLog();
    const key = `recovery:${this.id}`;
    const previous = store.getValue(key);
    let attempts = 1;
    if (previous.kind === 'Some') {
      const [seenAt, seen] = previous.value.split(':');
      if (Number(seenAt) === at) {
        if (seen === HALTED) {
          // It was halted here before (K6, K7) and said so; it stays halted. What reports its end and was not yet delivered is.
          this.halted = true;
          this.current = this.restore(log, at, true).state;
          this.started = true;
          for (const effect of this.outbox(true)) this.dispatch(effect);
          return;
        }
        attempts = Number(seen) + 1;
      }
    }
    store.setValue(key, `${at}:${attempts}`);

    if (attempts > this.host.crashLoopLimit + 1) {
      // K7: recovery has failed here too often. Stop the actor and say so.
      this.halted = true;
      const restored = this.restore(log, at, true);
      const { events, effects } = this.binding.halt(at + 1, timers.now(), { kind: 'RecoveryFailed', detail: `recovery failed ${attempts - 1} times at event ${at}` }, restored.state);
      // A state the log could not rebuild cannot have the halt folded onto it either; it stays as it is.
      const after = restored.rebuilt ? this.folded(restored.state, events) : restored.state;
      store.transaction(() => {
        this.write(events);
        this.record(effects);
        // Where the log ends once they are written: a later start finds the actor halted there.
        store.setValue(key, `${at + events.length}:${HALTED}`);
      });
      this.current = after;
      this.started = true;
      this.host.committed(this.id, events);
      // Reports an earlier process committed and did not deliver go first, in the order they were recorded.
      for (const effect of this.outbox(true)) this.dispatch(effect);
      return;
    }

    this.current = this.restore(log, at, false).state;

    const unanswered: EffectId[] = [];
    const redeliver: Effect[] = [];
    store.transaction(() => {
      for (const effect of this.outbox()) {
        if (effect.mode === 'Detached') redeliver.push(effect);
        else {
          // The core is told, and re-issues what it still wants (8.6).
          store.settleEffect(this.id, effect.id);
          unanswered.push(effect.id);
        }
      }
      const resumed = this.binding.resumed(timers.now(), unanswered);
      store.enqueue(this.id, 'Interrupt', this.binding.messages.encode(resumed));
    });
    this.started = true;
    for (const effect of redeliver) this.dispatch(effect);
    this.pump();
    // The log moved or nothing was waiting: this position recovered. Unless the pump halted the actor,
    // which recorded where (K6).
    if (!this.halted) store.setValue(key, `${at}:0`);
  });

  /** The effects waiting in this actor's outbox, in the order they were recorded. */
  private outbox(detachedOnly = false): readonly Effect[] {
    const effects: Effect[] = [];
    for (const stored of this.host.store.pendingEffects(this.id, detachedOnly ? 'Detached' : undefined)) {
      // X16: the outbox records no version. Each upgrade adds only what is missing.
      const parsed = parseJson(wire.effect, wire.upgradedEffectText(stored.body, wire.OLDEST_WIRE_VERSION));
      if (!parsed.ok || parsed.value.id !== stored.id || parsed.value.mode !== stored.mode) {
        // K7: leave a damaged entry untouched. It must not block an independent
        // halt report, nor can its payload name another effect to settle.
        if (detachedOnly) continue;
        const why = parsed.ok ? 'disagrees with its stored id or mode' : `does not parse at ${parsed.error.path}`;
        throw new Error(`outbox of ${this.id}: effect ${stored.id} ${why}`);
      }
      if (!detachedOnly || parsed.value.mode === 'Detached') effects.push(parsed.value);
    }
    return effects;
  }

  /** Records effects in the outbox, inside the caller's transaction (D17). */
  private record(effects: readonly Effect[]): void {
    const now = this.host.timers.now();
    for (const effect of effects) {
      this.host.store.putEffect(this.id, { id: effect.id, mode: effect.mode, deadlineAt: now + effect.deadlineMs, body: wire.effect.encode(effect) });
    }
  }

  /** Commits a message to the mailbox, then wakes the actor (K3). */
  deliver(message: M): void {
    this.post(message);
    this.pump();
  }

  /**
   * Commits a message to the mailbox without waking the actor. For a caller
   * that commits something else in the same transaction (a sender's effect
   * settled together with its delivery) and calls `wake` once that has committed.
   */
  post(message: M): void {
    this.host.store.enqueue(this.id, this.binding.priorityOf(message), this.binding.messages.encode(message));
  }

  wake(): void {
    this.pump();
  }

  /** Takes no message from the mailbox until `release`; what is delivered meanwhile is committed and waits. */
  hold(): void {
    this.held = true;
  }

  release(): void {
    this.held = false;
    this.pump();
  }

  /**
   * Commits the answer to an effect. `final` is false for a message that is
   * not the effect's last word (a running program asking for a tool call).
   */
  answer(effect: EffectId, message: M, final: boolean): void {
    const { store } = this.host;
    store.transaction(() => {
      if (final) store.settleEffect(this.id, effect);
      store.enqueue(this.id, this.binding.priorityOf(message), this.binding.messages.encode(message));
    });
    if (final) this.close(effect);
    this.pump();
  }

  /**
   * The work of an awaited effect has started: its deadline counts again, whole, from now (K4). Work
   * that waits its turn is not running: a program queued behind others in the realm is not timed out
   * by them. The wait itself is bounded by the limits of what runs before it. An effect already
   * answered or expired is left alone.
   */
  workStarted(effect: EffectId): void {
    const open = this.open.get(effect);
    if (open === undefined) return;
    open.cancel();
    this.open.set(effect, { deadlineMs: open.deadlineMs, cancel: this.expireAfter(effect, open.deadlineMs) });
  }

  private close(effect: string): void {
    const open = this.open.get(effect);
    if (open !== undefined) {
      open.cancel();
      this.open.delete(effect);
    }
  }

  /** K4: an effect not answered by its deadline produces a failure message. */
  private expireAfter(effect: EffectId, deadlineMs: number): () => void {
    const { store, timers } = this.host;
    return timers.after(deadlineMs, () => {
      if (!this.open.has(effect)) return;
      store.transaction(() => {
        store.settleEffect(this.id, effect);
        const failed = this.binding.effectFailed(timers.now(), effect, { kind: 'DeadlineExceeded' });
        store.enqueue(this.id, 'Next', this.binding.messages.encode(failed));
      });
      // A rollback leaves the outbox entry pending. Queued work that starts
      // afterwards must still be able to arm its deadline via workStarted.
      this.open.delete(effect);
      this.host.expired(this.id, effect);
      this.pump();
    });
  }

  private decode(stored: StoredEvent): E {
    if (!Number.isSafeInteger(stored.version) || stored.version < 1) {
      throw new Error(`log of ${this.id}: event ${stored.seq} has invalid version ${stored.version}`);
    }
    let text = stored.body;
    for (let version = stored.version; version < this.binding.eventVersion; version++) {
      const upgrade = this.binding.eventUpgrades[version - 1];
      if (upgrade === undefined) throw new Error(`log of ${this.id}: no upgrade from event version ${version}`);
      text = upgrade(text);
    }
    const parsed = parseJson(this.binding.events, text);
    if (!parsed.ok) {
      // A log that cannot be folded is a fatal error for the session (8.6).
      throw new Error(`log of ${this.id}: event ${stored.seq} does not parse at ${parsed.error.path}: expected ${parsed.error.expected}`);
    }
    const event = this.binding.describe(parsed.value);
    if (event.seq !== stored.seq || event.at !== stored.at || event.kind !== stored.kind) {
      throw new Error(`log of ${this.id}: event ${stored.seq} disagrees with its stored sequence, timestamp or kind`);
    }
    return parsed.value;
  }

  /** K8: read the recovery window once. A downgrade must never append a K7
   * halt to newer data, even if an earlier row is unreadable. */
  private recoveryLog(through = MAX_SEQ): RecoveryLog {
    let from = 0;
    let rows: readonly StoredEvent[];
    try {
      const kind = this.binding.checkpointKind;
      if (through === MAX_SEQ && kind.kind === 'Some') {
        const checkpoint = this.host.store.latestOfKind(this.id, kind.value);
        if (checkpoint.kind === 'Some') from = checkpoint.value;
      }
      rows = this.host.store.readEvents(this.id, from, through);
    } catch (cause) {
      return { cause };
    }
    const newer = rows.find(row => row.version > this.binding.eventVersion);
    if (newer) throw new Error(`log of ${this.id}: event ${newer.seq} at version ${newer.version} is newer than this build`);
    return { from, rows };
  }

  /** Only a halted actor can report from a partial fold. Stop at the first
   * unreadable row, even when the actor itself accepts out-of-order input. */
  private restore(log: RecoveryLog, last: number, partial: boolean): { readonly state: S; readonly rebuilt: boolean } {
    let state = this.binding.actor.initial;
    if ('cause' in log) {
      if (!partial) throw log.cause;
      return { state, rebuilt: false };
    }
    let next = log.from;
    try {
      for (const row of log.rows) {
        if (row.seq !== next) throw new Error(`log of ${this.id}: event ${row.seq} out of order, expected ${next}`);
        state = this.binding.actor.apply(state, this.decode(row));
        next++;
      }
      if (next !== last + 1) throw new Error(`log of ${this.id}: expected through event ${last}, read through ${next - 1}`);
      return { state, rebuilt: true };
    } catch (cause) {
      if (!partial) throw cause;
      if (next === log.from && next > 0) {
        // The latest checkpoint itself is unreadable. For the halt report
        // only, recover its predecessors instead of losing all prior usage.
        state = this.restore(this.recoveryLog(next - 1), next - 1, true).state;
      }
      return { state, rebuilt: false };
    }
  }

  /** Writes events to the log. The caller advances `current` only once the write has committed. */
  private write(events: readonly E[]): void {
    if (events.length === 0) return;
    this.host.store.appendEvents(
      this.id,
      events.map((event) => {
        const { seq, at, kind } = this.binding.describe(event);
        return { seq, at, kind, version: this.binding.eventVersion, body: this.binding.events.encode(event) };
      }),
    );
  }

  private folded(state: S, events: readonly E[]): S {
    return fold(this.binding.actor.apply, state, events);
  }

  private pump(): void {
    if (!this.started || this.pumping || this.halted || this.held) return;
    this.pumping = true;
    const { store, timers } = this.host;
    try {
      for (;;) {
        const includeLater = this.binding.actor.accepts(this.current, 'Later');
        const next = store.peek(this.id, includeLater);
        if (next.kind === 'None') break;
        // A mailbox entry records no wire version: one written before an upgrade is read as the oldest (X16).
        const parsed = parseJson(this.binding.messages, wire.upgradedMessageText(next.value.body, wire.OLDEST_WIRE_VERSION));
        if (!parsed.ok) {
          throw new Error(`mailbox of ${this.id}: message ${next.value.id} does not parse at ${parsed.error.path}`);
        }
        let decision;
        let after: S;
        try {
          decision = this.binding.actor.step(this.current, parsed.value);
          after = this.folded(this.current, decision.events);
        } catch (cause) {
          // K6: a fault in the pure core is not retried. Halt, report, and keep
          // the message that reproduces it.
          const detail = cause instanceof Error ? `${cause.message}` : 'the core threw a non-error value';
          this.halted = true;
          const last = store.lastSeq(this.id);
          const first = last.kind === 'Some' ? last.value + 1 : 0;
          const { events, effects } = this.binding.halt(first, timers.now(), { kind: 'CoreFault', detail }, this.current);
          const halted = this.folded(this.current, events);
          store.transaction(() => {
            this.write(events);
            this.record(effects);
            store.dequeue(next.value.id);
            // A halt outlasts the process: the next start finds the actor halted where its log ends.
            store.setValue(`recovery:${this.id}`, `${first + events.length - 1}:${HALTED}`);
          });
          this.current = halted;
          this.host.committed(this.id, events);
          this.host.faulted(this.id, detail, next.value.body);
          for (const effect of effects) this.dispatch(effect);
          break;
        }
        const { events, effects } = decision;
        // D17: events and effects commit together, before any effect is performed.
        // The state in memory follows the log: it advances only after the commit, so a
        // failed commit leaves the runner where the log is.
        store.transaction(() => {
          this.write(events);
          this.record(effects);
          store.dequeue(next.value.id);
        });
        this.current = after;
        // Clients hear of events only once they are durable.
        this.host.committed(this.id, events);
        for (const effect of effects) this.dispatch(effect);
      }
    } finally {
      this.pumping = false;
    }
  }

  /** Performs an effect; an awaited one is timed against its deadline (K4). */
  private dispatch(effect: Effect): void {
    const { store, timers } = this.host;
    if (effect.mode === 'Awaited') {
      this.close(effect.id);
      this.open.set(effect.id, { deadlineMs: effect.deadlineMs, cancel: this.expireAfter(effect.id, effect.deadlineMs) });
    }
    this.host.perform(this.id, effect).then(
      () => {
        if (effect.mode === 'Detached') store.settleEffect(this.id, effect.id);
      },
      (cause: unknown) => {
        // An unexpected fault in the imperative shell while performing an
        // effect: the effect fails, and the core decides what that means.
        const detail = cause instanceof Error ? cause.message : 'the port threw a non-error value';
        store.transaction(() => {
          store.settleEffect(this.id, effect.id);
          const failed = this.binding.effectFailed(timers.now(), effect.id, { kind: 'PortFault', detail });
          store.enqueue(this.id, 'Next', this.binding.messages.encode(failed));
        });
        this.close(effect.id);
        this.pump();
      },
    );
  }
}
