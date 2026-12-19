// K7: damage real agent events after encoding. The fault location comes from
// the fixture, independently of the runner's decision to stop reading.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { agentHalt } from '../../../packages/agent/core/src/index.ts';
import { count, Driver, millis, parameters, text } from '../../../packages/agent/core/test/support.ts';
import type { Store } from '../../../packages/agent/ports/src/index.ts';
import { agentBinding } from '../../../packages/agent/runtime/src/session/agent-binding.ts';
import { ActorRunner } from '../../../packages/agent/runtime/src/session/runner.ts';
import { openSqliteStore, readSqliteStore } from '../../../packages/hosts/host-node/src/session/sqlite-store.ts';

export interface PrefixCheck { start: number; indices: (number | null)[]; applied: number }
type Damage = 'checkpoint' | 'body' | 'gap' | 'sequence' | 'timestamp' | 'kind';
type Cut = 'halt transaction' | 'after halt' | 'delivery' | 'none';

function scenario(file: string, damage: Damage, cut: Cut, prefixes: PrefixCheck[]) {
  const params = parameters({ checkpointInterval: count(6) });
  const driver = new Driver(params);
  for (const prompt of ['one', 'two']) {
    driver.user(prompt);
    driver.reply([text('ok')]);
  }
  driver.user('three');
  const id = params.self;
  const key = `recovery:${id}`;
  const binding = agentBinding(params, millis(0), (next, at, cause, state) => agentHalt(params, state, next, at, cause, []));
  const start = driver.log.findLastIndex(e => e.kind === 'checkpoint');
  assert.ok(start > 0 && driver.log.length > start + 3);
  const target = start + (damage === 'checkpoint' ? 0 : damage === 'body' ? 1 : 2);
  const rows = driver.log.map(e => ({ ...binding.describe(e), version: binding.eventVersion, body: binding.events.encode(e) }));
  const row = rows[target];
  assert.ok(row);
  switch (damage) {
    case 'checkpoint': row.body = JSON.stringify({ ...JSON.parse(row.body), state: binding.actor.initial }); break;
    case 'body': row.body = '{}'; break;
    case 'gap': rows.splice(target, 1); break;
    case 'sequence': row.body = JSON.stringify({ ...JSON.parse(row.body), seq: 0 }); break;
    case 'timestamp': row.at++; break;
    case 'kind': row.kind = 'other'; break;
  }
  const indices = rows.map(r => r.seq === target ? null : r.seq);
  const store = openSqliteStore(file);
  store.appendEvents(id, rows);

  // The attempt key becomes the halt marker on commit. Preserve the last
  // observed count to test that the halt did not happen prematurely.
  let tries = 0;
  function snapshot() {
    return readSqliteStore(file, reader => {
      const current = reader.getValue(key);
      const value = current.kind === 'Some' ? current.value.split(':')[1] : undefined;
      const marker = Number(value === 'halted');
      if (value !== undefined && !marker) tries = Math.min(3, Number(value));
      const appended = reader.readEvents(id, driver.log.length, Number.MAX_SAFE_INTEGER);
      for (const event of appended) {
        assert.equal(event.kind, 'stopped');
        assert.equal(JSON.parse(event.body).reason.kind, 'RecoveryFailed');
      }
      if (marker) assert.deepEqual(current, { kind: 'Some', value: `${driver.log.length}:halted` });
      return { tries, marker, stops: appended.length, pending: reader.pendingEffects(id).length, receipts: reader.mailboxDepth(params.directory) };
    });
  }

  const trace = [snapshot()];
  const crash = new Error('injected crash');
  function restart(reporting: boolean, fail: Cut = 'none') {
    let applied = 0;
    const monitored: Store = {
      ...store,
      setValue: (k, value) => {
        store.setValue(k, value);
        if (k === key && !value.endsWith(':halted')) trace.push(snapshot());
      },
      transaction: work => {
        const result = store.transaction(() => {
          const value = work();
          if (fail === 'halt transaction') throw crash;
          return value;
        });
        trace.push(snapshot());
        return result;
      },
    };
    const runner = new ActorRunner({
      ...binding,
      actor: {
        ...binding.actor,
        apply: (state, event) => {
          const next = binding.actor.apply(state, event);
          applied++;
          return next;
        },
      },
    }, {
      store: monitored, crashLoopLimit: 1,
      timers: { now: () => millis(2000), after: () => assert.fail('unexpected timer') },
      expired: () => assert.fail('unexpected expiry'),
      faulted: () => assert.fail('unexpected core fault'),
      committed: () => { if (fail === 'after halt') throw crash; },
      perform: (actor, effect) => {
        assert.equal(effect.mode, 'Detached');
        assert.equal(effect.body.kind, 'RecordLink');
        // Stand in for the directory. Its durable receipt and settlement share one commit.
        store.transaction(() => {
          store.enqueue(params.directory, 'Next', effect.id);
          store.settleEffect(actor, effect.id);
          if (fail === 'delivery') throw crash;
        });
        trace.push(snapshot());
        return new Promise<void>(() => {});
      },
    });
    try {
      runner.start();
      assert.ok(runner.isHalted);
      const intact = driver.log.slice(0, target).reduce(binding.actor.apply, binding.actor.initial);
      assert.deepEqual(runner.state, intact, 'halt state must preserve the intact prefix');
    } finally {
      // A damaged checkpoint is unusable as a base for the halt report.
      // Its intact predecessors must still contribute to the reported state.
      const from = reporting && damage === 'checkpoint' ? 0 : start;
      prefixes.push({ start: from, indices: indices.slice(from), applied });
      trace.push(snapshot());
    }
  }

  for (let i = 0; i < 2; i++) assert.throws(() => restart(false), /log of main: event|checkpoint \d+ holds state/);
  if (cut !== 'none') assert.throws(() => restart(true, cut), cause => cause === crash);
  restart(true);
  restart(true);
  return trace;
}

export function observeHalts(directory: string, verbose: boolean) {
  const prefixes: PrefixCheck[] = [];
  const traces: ReturnType<typeof scenario>[] = [];
  for (const damage of ['checkpoint', 'body', 'gap', 'sequence', 'timestamp', 'kind'] as const) {
    for (const cut of ['none', 'halt transaction', 'after halt', 'delivery'] as const) {
      const trace = scenario(join(directory, `halt-${traces.length}.sqlite`), damage, cut, prefixes);
      traces.push(trace);
      if (verbose) {
        console.log(`damaged ${damage}, crash at ${cut}`);
        console.table(trace);
      }
    }
  }
  return { traces, prefixes };
}
