// The actor runtime against the real store: what is in memory follows the
// log, and mail is delivered once across a crash (section 23, K3, D17).

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ActorId, Count, EffectId, LayerId, Millis, none } from '@fwa/core';
import type { Actor, Effect } from '@fwa/core';
import { fields, integer, list, string, tagged } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import { ActorRunner } from '@fwa/runtime';
import type { ActorBinding, RunnerHost } from '@fwa/runtime';
import type { Store } from '@fwa/ports';
import { openSqliteStore } from '../src/session/sqlite-store.ts';
import { tempDirectory } from './support.ts';

function must<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (result.ok) return result.value;
  throw new Error('test value did not parse');
}
const actor = (text: string): ActorId => must(ActorId.parse(text));
const effectOf = (text: string): EffectId => must(EffectId.parse(text));
const millis = (value: number): Millis => must(Millis.parse(value));
const count = (value: number): Count => must(Count.parse(value));
const layer = (text: string): LayerId => must(LayerId.parse(text));

// A small ledger: it adds numbers, can mail a number on, and can ask the workspace to seal a layer.
type LedgerMessage =
  | { readonly kind: 'Add'; readonly n: number; readonly tell: string }
  | { readonly kind: 'Ask' }
  | { readonly kind: 'Resumed'; readonly unanswered: readonly string[] }
  | { readonly kind: 'Failed'; readonly effect: string };
type LedgerEvent =
  | { readonly kind: 'added'; readonly seq: number; readonly at: number; readonly n: number }
  | { readonly kind: 'failed'; readonly seq: number; readonly at: number; readonly effect: string };
interface Ledger {
  readonly seq: number;
  readonly total: number;
  readonly failed: readonly string[];
}

const messages: Codec<LedgerMessage> = tagged<LedgerMessage, 'kind'>('kind', {
  Add: { n: integer, tell: string },
  Ask: {},
  Resumed: { unanswered: list(string) },
  Failed: { effect: string },
});
const events: Codec<LedgerEvent> = tagged<LedgerEvent, 'kind'>('kind', {
  added: { seq: integer, at: integer, n: integer },
  failed: { seq: integer, at: integer, effect: string },
});

function ledger(self: ActorId): Actor<Ledger, LedgerMessage, LedgerEvent, Effect> {
  return {
    initial: { seq: 0, total: 0, failed: [] },
    step: (state, message) => {
      switch (message.kind) {
        case 'Add': {
          const effects: Effect[] =
            message.tell === ''
              ? []
              : [{ id: effectOf(`${self}#${state.seq}:mail`), mode: 'Detached', deadlineMs: count(1_000), body: { kind: 'SendMail', to: actor(message.tell), body: { kind: 'Text', text: String(message.n) } } }];
          return { events: [{ kind: 'added', seq: state.seq, at: 1, n: message.n }], effects };
        }
        case 'Ask':
          return {
            events: [{ kind: 'added', seq: state.seq, at: 1, n: 0 }],
            effects: [{ id: effectOf(`${self}#${state.seq}:ask`), mode: 'Awaited', deadlineMs: count(1_000), body: { kind: 'WorkspaceOp', op: { kind: 'Fs', request: { kind: 'Seal', layer: layer('L1') }, render: 'ForModel' } } }],
          };
        case 'Resumed':
          return { events: [], effects: [] };
        case 'Failed':
          return { events: [{ kind: 'failed', seq: state.seq, at: 1, effect: message.effect }], effects: [] };
      }
    },
    apply: (state, event) =>
      event.kind === 'added' ? { ...state, seq: event.seq + 1, total: state.total + event.n } : { ...state, seq: event.seq + 1, failed: [...state.failed, event.effect] },
    accepts: () => true,
  };
}

function binding(self: ActorId): ActorBinding<Ledger, LedgerMessage, LedgerEvent> {
  return {
    id: self,
    actor: ledger(self),
    messages,
    events,
    eventVersion: 1,
    eventUpgrades: [],
    describe: (event) => ({ seq: event.seq, at: event.at, kind: event.kind }),
    checkpointKind: none,
    priorityOf: (message) => (message.kind === 'Resumed' ? 'Interrupt' : 'Next'),
    resumed: (_at, unanswered) => ({ kind: 'Resumed', unanswered }),
    effectFailed: (_at, effect) => ({ kind: 'Failed', effect }),
    halt: () => ({ events: [], effects: [] }),
  };
}

interface Rig {
  /** Each timer asked for; one cancelled does nothing when fired. */
  readonly timers: (() => void)[];
  readonly delays: number[];
  readonly performed: string[];
  readonly expired: string[];
  host(perform: RunnerHost<LedgerEvent>['perform'], store: Store): RunnerHost<LedgerEvent>;
}

function rig(): Rig {
  const timers: (() => void)[] = [];
  const delays: number[] = [];
  const performed: string[] = [];
  const expired: string[] = [];
  let clock = 1_000;
  return {
    timers,
    delays,
    performed,
    expired,
    host: (perform, store) => ({
      store,
      timers: {
        now: () => millis((clock += 10)),
        after: (delay, fire) => {
          let cancelled = false;
          timers.push(() => {
            if (!cancelled) fire();
          });
          delays.push(delay);
          return () => {
            cancelled = true;
          };
        },
      },
      perform: (id, effect) => {
        performed.push(effect.id);
        return perform(id, effect);
      },
      committed: () => undefined,
      expired: (_actor, effect) => expired.push(effect),
      faulted: () => undefined,
      crashLoopLimit: 3,
    }),
  };
}

const main = actor('main');
const other = actor('main.1');
const never = (): Promise<void> => new Promise(() => undefined);
const fresh = (name: string): Store => openSqliteStore(join(tempDirectory(name), 'store.sqlite'));

test('X16: even a parseable event from a newer build cannot consume the recovery budget', () => {
  const store = fresh('runner-newer');
  const r = rig();
  const body = events.encode({ kind: 'added', seq: 0, at: 1, n: 9 });
  store.appendEvents(main, [{ seq: 0, at: 1, version: 2, kind: 'added', body }]);
  store.setValue('recovery:main', '0:4');
  for (let i = 0; i < 6; i++) {
    const runner = new ActorRunner(binding(main), r.host(never, store));
    assert.throws(() => runner.start(), /newer than this build/);
    assert.deepEqual(store.getValue('recovery:main'), { kind: 'Some', value: '0:4' });
  }
  assert.equal(store.mailboxDepth(main), 0);
  assert.deepEqual(store.lastSeq(main), { kind: 'Some', value: 0 });
  assert.deepEqual(r.performed, []);
});

test('X16: an unreadable earlier row cannot hide a newer schema during recovery', () => {
  const store = fresh('runner-newer-tail');
  store.appendEvents(main, [
    { seq: 0, at: 1, version: 1, kind: 'added', body: '{}' },
    { seq: 1, at: 1, version: 2, kind: 'added', body: '{}' },
  ]);
  assert.throws(() => new ActorRunner(binding(main), rig().host(never, store)).start(), /event 1 .*newer than this build/);
  assert.deepEqual(store.getValue('recovery:main'), none);
});

test('K7: recovery checks the stored event envelope and contiguous sequence before applying it', () => {
  const good = { seq: 0, at: 1, kind: 'added', version: 1, body: events.encode({ kind: 'added', seq: 0, at: 1, n: 9 }) };
  for (const bad of [
    { ...good, version: 0 },
    { ...good, at: 2 },
    { ...good, kind: 'failed' },
    { ...good, body: events.encode({ kind: 'added', seq: 2, at: 1, n: 9 }) },
    { ...good, seq: 1, body: events.encode({ kind: 'added', seq: 1, at: 1, n: 9 }) },
  ]) {
    const store = fresh('runner-invalid');
    store.appendEvents(main, [bad]);
    const runner = new ActorRunner(binding(main), rig().host(never, store));
    assert.throws(() => runner.start(), /log of main: event/);
    assert.equal(runner.state.total, 0);
    assert.equal(store.mailboxDepth(main), 0);
  }
});

test('K7: corrupt outbox rows cannot redirect settlement, dispatch or block valid halt reports', () => {
  for (const change of ['id', 'mode', 'body'] as const) {
    const store = fresh('runner-bad-outbox');
    const r = rig();
    const b = binding(main);
    const mail = b.actor.step(b.actor.initial, { kind: 'Add', n: 1, tell: other }).effects[0];
    assert.ok(mail);
    const first = new ActorRunner(b, r.host(never, store));
    first.start();
    first.deliver({ kind: 'Add', n: 2, tell: other });
    const row = store.pendingEffects(main)[0];
    assert.ok(row);
    const bad = change === 'id' ? { ...row, body: row.body.replace(row.id, 'main#9:mail') }
      : change === 'mode' ? { ...row, mode: 'Awaited' as const } : { ...row, body: '{}' };
    store.putEffect(main, bad);
    r.performed.length = 0;
    const report = { ...mail, id: effectOf('main#1:report') };
    const start = () => {
      const runner = new ActorRunner({ ...b, halt: () => ({ events: [], effects: [report] }) },
        { ...r.host(never, store), crashLoopLimit: 0 });
      runner.start();
      return runner;
    };
    assert.throws(start, /outbox of main/);
    assert.deepEqual(store.pendingEffects(main), [bad]);
    assert.deepEqual(r.performed, []);
    assert.ok(start().isHalted);
    assert.deepEqual(r.performed, [report.id]);
    store.settleEffect(main, report.id);
    assert.ok(start().isHalted);
    assert.deepEqual(r.performed, [report.id]);
    assert.deepEqual(store.pendingEffects(main), [bad], 'leave the damaged row intact');
  }
});

test('an awaited effect with a mismatched payload cannot settle a different entry', () => {
  const store = fresh('runner-wrong-effect');
  const first = new ActorRunner(binding(main), rig().host(never, store));
  first.start();
  first.deliver({ kind: 'Ask' });
  first.deliver({ kind: 'Ask' });
  const [a, b] = store.pendingEffects(main);
  assert.ok(a && b);
  const wrong = { ...a, body: b.body };
  store.putEffect(main, wrong);
  const next = new ActorRunner(binding(main), rig().host(never, store));
  assert.throws(() => next.start(), /disagrees with its stored id or mode/);
  assert.deepEqual(store.pendingEffects(main), [wrong, b]);
  assert.equal(store.mailboxDepth(main), 0);
});

test('starting a live actor again preserves its awaited work and does not redeliver mail', () => {
  const store = fresh('runner-repeat');
  const r = rig();
  const runner = new ActorRunner(binding(main), r.host(never, store));
  runner.start();
  runner.deliver({ kind: 'Ask' });
  runner.deliver({ kind: 'Add', n: 1, tell: 'main.1' });
  const pending = store.pendingEffects(main);
  assert.equal(pending.length, 2);
  runner.start();
  assert.deepEqual(store.pendingEffects(main), pending);
  assert.deepEqual(r.performed, pending.map(effect => effect.id));
  assert.equal(r.timers.length, 1);
});

test('retrying a failed start requires a fresh runner and cannot spend the recovery budget twice', () => {
  const store = fresh('runner-failed-start');
  const broken = new ActorRunner(binding(main), rig().host(never, {
    ...store,
    enqueue: () => { throw new Error('injected start failure'); },
  }));
  assert.throws(() => broken.start(), /injected start failure/);
  const marker = store.getValue('recovery:main');
  assert.throws(() => broken.start(), /injected start failure/);
  assert.deepEqual(store.getValue('recovery:main'), marker);
  const freshRunner = new ActorRunner(binding(main), rig().host(never, store));
  freshRunner.start();
  assert.equal(freshRunner.isHalted, false);
});

test('a failed commit leaves the runner where its log is', () => {
  const real = fresh('runner-commit');
  let failNext = false;
  const flaky: Store = {
    ...real,
    putEffect: (id, effect) => {
      if (failNext) {
        failNext = false;
        throw new Error('disk I/O error');
      }
      real.putEffect(id, effect);
    },
  };
  const { host } = rig();
  const runner = new ActorRunner(binding(main), host(never, flaky));
  runner.start();
  runner.deliver({ kind: 'Add', n: 1, tell: '' });
  failNext = true;
  assert.throws(() => runner.deliver({ kind: 'Add', n: 2, tell: 'main.1' }), /disk I\/O error/);
  assert.deepEqual(runner.state, { seq: 1, total: 1, failed: [] }, 'nothing of the failed step is in memory');
  assert.deepEqual(real.lastSeq(main), { kind: 'Some', value: 0 }, 'or in the log');

  // The message is still in the mailbox; the next wake steps it against the state the log holds.
  runner.wake();
  assert.deepEqual(runner.state, { seq: 2, total: 3, failed: [] });
  assert.deepEqual(real.readEvents(main, 0, 99).map((event) => event.seq), [0, 1]);

  const again = new ActorRunner(binding(main), host(never, real));
  again.start();
  assert.deepEqual(again.state, runner.state, 'a restart folds the log to the same state');
});

test('a message delivered before the actor has started waits in the mailbox', () => {
  const store = fresh('runner-early');
  const { host } = rig();
  const first = new ActorRunner(binding(main), host(never, store));
  first.start();
  first.deliver({ kind: 'Add', n: 7, tell: '' });

  const restarted = new ActorRunner(binding(main), host(never, store));
  restarted.deliver({ kind: 'Add', n: 1, tell: '' });
  assert.deepEqual(restarted.state, { seq: 0, total: 0, failed: [] }, 'nothing is stepped against a state that was not rebuilt');
  restarted.start();
  assert.deepEqual(restarted.state, { seq: 2, total: 8, failed: [] });
});

test('mail delivered and settled in one transaction is not delivered again after a crash', () => {
  const store = fresh('runner-mail');
  const run = (label: string) => {
    const r = rig();
    const runners = new Map<string, ActorRunner<Ledger, LedgerMessage, LedgerEvent>>();
    const perform: RunnerHost<LedgerEvent>['perform'] = async (sender, effect) => {
      if (effect.body.kind !== 'SendMail' || effect.body.body.kind !== 'Text') return;
      const recipient = runners.get(effect.body.to);
      assert.ok(recipient !== undefined, `${label}: the recipient exists`);
      const n = Number(effect.body.body.text);
      store.transaction(() => {
        recipient.post({ kind: 'Add', n, tell: '' });
        store.settleEffect(sender, effect.id);
      });
      recipient.wake();
    };
    for (const id of [main, other]) runners.set(id, new ActorRunner(binding(id), r.host(perform, store)));
    return { ...r, runners };
  };

  const before = run('first run');
  for (const runner of before.runners.values()) runner.start();
  before.runners.get(main)?.deliver({ kind: 'Add', n: 5, tell: 'main.1' });
  assert.deepEqual(before.performed, ['main#0:mail']);
  assert.equal(before.runners.get(other)?.state.total, 5);
  // The process ends here, before anything else runs. Nothing is pending: delivery and settlement committed together.
  assert.deepEqual(store.pendingEffects(main), []);

  const after = run('second run');
  for (const runner of after.runners.values()) runner.start();
  assert.deepEqual(after.performed, [], 'recovery has nothing to deliver again');
  assert.equal(after.runners.get(other)?.state.total, 5);
});

test('mail committed but not yet delivered when the process ends is delivered once on recovery', () => {
  const store = fresh('runner-redeliver');
  const lost = rig();
  // The first process ends before it performs the effect.
  const sender = new ActorRunner(binding(main), lost.host(never, store));
  sender.start();
  sender.deliver({ kind: 'Add', n: 4, tell: 'main.1' });
  sender.deliver({ kind: 'Add', n: 6, tell: 'main.1' });
  assert.deepEqual(store.pendingEffects(main).map((effect) => effect.id), ['main#0:mail', 'main#1:mail']);

  const r = rig();
  const recipient = new ActorRunner(binding(other), r.host(never, store));
  const perform: RunnerHost<LedgerEvent>['perform'] = async (from, effect) => {
    if (effect.body.kind !== 'SendMail' || effect.body.body.kind !== 'Text') return;
    const n = Number(effect.body.body.text);
    store.transaction(() => {
      recipient.post({ kind: 'Add', n, tell: '' });
      store.settleEffect(from, effect.id);
    });
    recipient.wake();
  };
  const recovered = new ActorRunner(binding(main), r.host(perform, store));
  // The sender recovers before the recipient has started: the mail waits in the recipient's mailbox.
  recovered.start();
  assert.deepEqual(r.performed, ['main#0:mail', 'main#1:mail']);
  assert.equal(recipient.state.total, 0);
  recipient.start();
  assert.deepEqual(recipient.state, { seq: 2, total: 10, failed: [] });
  assert.deepEqual(store.pendingEffects(main), []);
});

test('effects wait in the outbox in the order they were recorded', () => {
  const store = fresh('runner-outbox');
  for (const id of ['main#9:mail', 'main#10:mail', 'main#100:mail', 'main#11:mail']) {
    store.putEffect(main, { id, mode: 'Detached', deadlineAt: 0, body: '{}' });
  }
  store.settleEffect(main, 'main#10:mail');
  assert.deepEqual(store.pendingEffects(main).map((effect) => effect.id), ['main#9:mail', 'main#100:mail', 'main#11:mail']);
});

test('an awaited effect that passes its deadline fails once, and the host is told so it can abandon the work', () => {
  const store = fresh('runner-deadline');
  const r = rig();
  const runner = new ActorRunner(binding(main), r.host(never, store));
  runner.start();
  runner.deliver({ kind: 'Ask' });
  assert.equal(r.timers.length, 1);
  r.timers[0]?.();
  assert.deepEqual(r.expired, ['main#0:ask']);
  assert.deepEqual(runner.state.failed, ['main#0:ask']);
  assert.deepEqual(store.pendingEffects(main), []);
  r.timers[0]?.();
  assert.deepEqual(runner.state.failed, ['main#0:ask'], 'the deadline does not fire twice');
});

test('K4: rolling back expiry keeps the effect open when queued work starts', () => {
  const store = fresh('runner-expiry-rollback');
  let fault = false;
  const r = rig();
  const runner = new ActorRunner(binding(main), r.host(never, {
    ...store,
    enqueue: (...args) => {
      store.enqueue(...args);
      if (fault) throw new Error('injected failure after enqueue');
    },
  }));
  runner.start();
  runner.deliver({ kind: 'Ask' });
  fault = true;
  assert.throws(() => r.timers[0]?.(), /injected failure/);
  assert.equal(store.mailboxDepth(main), 0);
  assert.equal(store.pendingEffects(main).length, 1);
  assert.deepEqual(r.expired, []);
  fault = false;
  runner.workStarted(effectOf('main#0:ask'));
  assert.equal(r.timers.length, 2);
  r.timers[1]?.();
  assert.deepEqual(r.expired, ['main#0:ask']);
  assert.deepEqual(runner.state.failed, ['main#0:ask']);
  assert.deepEqual(store.pendingEffects(main), []);
});

test('K4: an awaited effect whose work starts late has its whole deadline from the start, not from when it was asked for', () => {
  const store = fresh('runner-started');
  const r = rig();
  const runner = new ActorRunner(binding(main), r.host(never, store));
  runner.start();
  runner.deliver({ kind: 'Ask' });
  assert.deepEqual(r.delays, [1_000]);
  // The work waited its turn (a program behind others in the realm) and starts now: its deadline counts again, whole.
  runner.workStarted(effectOf('main#0:ask'));
  assert.deepEqual(r.delays, [1_000, 1_000]);
  r.timers[0]?.();
  assert.deepEqual(r.expired, [], 'the deadline counted from the request no longer fires');
  assert.deepEqual(runner.state.failed, []);
  r.timers[1]?.();
  assert.deepEqual(r.expired, ['main#0:ask'], 'the deadline counted from the start does');
  assert.deepEqual(runner.state.failed, ['main#0:ask']);
  // Once answered or expired, a late start changes nothing.
  runner.workStarted(effectOf('main#0:ask'));
  assert.equal(r.delays.length, 2);
});

test('a store written with another layout is refused', () => {
  const directory = tempDirectory('runner-layout');
  const file = join(directory, 'store.sqlite');
  openSqliteStore(file);
  assert.doesNotThrow(() => openSqliteStore(file), 'its own layout is read');
  const old = join(directory, 'old.sqlite');
  const db = new DatabaseSync(old);
  db.exec('CREATE TABLE outbox(actor TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(actor, id)) WITHOUT ROWID; PRAGMA user_version = 1;');
  db.close();
  assert.throws(() => openSqliteStore(old), /layout version 1 \(tables outbox\); this build reads version 2/);
});
