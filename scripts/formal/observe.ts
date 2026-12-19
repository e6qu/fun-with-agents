// Execute one scripted tool call on the same binding, runner and SQLite store as a session.
// A restart drops the old runner and opens a new connection. Only the ports are simulated.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseJson, wire } from '../../packages/agent/codec/src/index.ts';
import { hashText, textPayload } from '../../packages/agent/core/src/index.ts';
import type { Effect } from '../../packages/agent/core/src/index.ts';
import { count, millis, parameters, path, tokens, use, write } from '../../packages/agent/core/test/support.ts';
import type { Store } from '../../packages/agent/ports/src/index.ts';
import { agentBinding } from '../../packages/agent/runtime/src/session/agent-binding.ts';
import { ActorRunner } from '../../packages/agent/runtime/src/session/runner.ts';
import { openSqliteStore } from '../../packages/hosts/host-node/src/session/sqlite-store.ts';

type Cut = 'before dispatch' | 'after dispatch' | 'after answer' | 'no crash';
type Fault = 'appendEvents' | 'putEffect' | 'dequeue' | 'settleEffect' | 'enqueue';
export interface Window { tags: string; rows: number }

function callId(db: DatabaseSync) {
  return db.prepare("SELECT json_extract(body, '$.effect') AS id FROM events WHERE kind = 'tool_call'").get()?.['id'];
}

// Read the durable state through a separate connection, also at the instant of dispatch.
// Empty Resumed messages, detached notifications and later model calls project to stutters.
function snapshot(db: DatabaseSync, sent: number, ready: number) {
  const events = (kind: string) => db.prepare('SELECT count(*) AS n FROM events WHERE kind = ?').get(kind)?.['n'];
  const messages = db.prepare('SELECT body FROM mailbox').all().map(row => {
    const message = parseJson(wire.agentMessage, String(row['body']));
    assert.ok(message.ok);
    return message.value;
  });
  const effect = callId(db);
  const pending = db.prepare("SELECT id FROM outbox WHERE settled = 0 AND json_extract(body, '$.body.kind') = 'WorkspaceOp'").all();
  for (const row of pending) assert.equal(row['id'], effect);
  return {
    reply: messages.filter(m => m.kind === 'ModelResult').length,
    calls: events('tool_call'),
    pending: pending.length,
    resumed: messages.flatMap(m => m.kind === 'Resumed' ? m.unanswered : []).filter(key => key === effect).length,
    ready,
    sent,
    answers: messages.filter(m => m.kind === 'WorkspaceResult' && m.effect === effect).length,
    results: events('tool_result'),
    unknown: events('tool_outcome_unknown'),
  };
}

function scenario(file: string, windows: Window[], interval: number, cut: Cut, fault?: Fault) {
  const params = parameters({ checkpointInterval: count(interval) });
  const binding = agentBinding(params, millis(0), () => assert.fail('unexpected halt'));
  const id = binding.id;
  const effects: Effect[] = [];
  const trace: ReturnType<typeof snapshot>[] = [];
  const crash = new Error('injected stop');
  let armed: Fault | undefined;
  let beforeDispatch = false;
  let sent = 0;
  let ready = 0;
  const observer = new DatabaseSync(file);
  const sample = () => trace.push(snapshot(observer, sent, ready));

  // Fail *after* a real write, while the caller still owns the transaction.
  function hit(method: Fault) {
    if (armed === method) throw crash;
  }

  function restart() {
    const db = openSqliteStore(file);
    const log = db.readEvents(id, 0, Number.MAX_SAFE_INTEGER);
    ready = 0;
    let prepared = 0;
    let restored = -1;
    const monitored: Store = {
      ...db,
      readEvents: (...args) => {
        const rows = db.readEvents(...args);
        restored = rows.length;
        return rows;
      },
      transaction: work => {
        prepared = 0;
        const result = db.transaction(work);
        ready += prepared;
        if (trace.length) sample();
        return result;
      },
      appendEvents: (...args) => { db.appendEvents(...args); hit('appendEvents'); },
      putEffect: (actor, row) => {
        db.putEffect(actor, row);
        const effect = parseJson(wire.effect, row.body);
        assert.ok(effect.ok);
        if (effect.value.body.kind === 'WorkspaceOp') prepared++;
        hit('putEffect');
      },
      dequeue: key => { db.dequeue(key); hit('dequeue'); },
      settleEffect: (...args) => { db.settleEffect(...args); hit('settleEffect'); },
      enqueue: (...args) => { db.enqueue(...args); hit('enqueue'); },
    };
    const runner = new ActorRunner(binding, {
      store: monitored,
      timers: { now: () => millis(1000), after: () => () => {} },
      perform: (_, effect) => {
        effects.push(effect);
        if (effect.body.kind === 'WorkspaceOp') {
          assert.equal(effect.id, callId(observer), 'dispatch must match a committed call');
          ready--;
          sent++;
          sample();
        }
        return new Promise<void>(() => {});
      },
      committed: (_, events) => {
        if (beforeDispatch && events.some(e => e.kind === 'tool_call')) throw crash;
      },
      expired: () => assert.fail('unexpected timeout'),
      faulted: (_, detail) => assert.fail(detail),
      crashLoopLimit: 3,
    });
    runner.hold();
    runner.start();
    // Before the pump can consume Resumed, compare every field with a full replay.
    let full = binding.actor.initial;
    for (const [seq, row] of log.entries()) {
      assert.equal(row.seq, seq);
      const decoded = parseJson(binding.events, row.body);
      assert.ok(decoded.ok);
      const event = decoded.value;
      assert.equal(event.seq, seq);
      assert.equal(event.kind, row.kind);
      if (event.kind === 'tool_result') assert.equal(event.outcome.kind, 'Succeeded');
      if (event.kind === 'checkpoint') {
        assert.deepEqual(event.state, full, 'checkpoint omits or changes state');
        const replacement = { ...full, seq: seq + 1, counters: { ...full.counters, eventsSinceCheckpoint: 0 } };
        assert.deepEqual(binding.actor.apply(binding.actor.initial, event), replacement);
        assert.deepEqual(binding.actor.apply(full, event), replacement);
      }
      full = binding.actor.apply(full, event);
    }
    assert.deepEqual(runner.state, full);
    windows.push({ tags: log.map(e => e.kind === 'checkpoint' ? 'C' : '.').join(''), rows: restored });
    return runner;
  }

  function rollback(method: Fault, work: () => void) {
    const before = snapshot(observer, sent, ready);
    armed = method;
    assert.throws(work, error => error === crash, method);
    armed = undefined;
    assert.deepEqual(snapshot(observer, sent, ready), before, method);
    sample();
  }

  try {
    let runner = restart();
    runner.release();
    runner.deliver({ kind: 'UserMessage', at: millis(1000), text: 'write x', images: [], priority: 'Next' });
    const model = effects.find(e => e.body.kind === 'CallModel');
    assert.ok(model);
    runner.hold();
    runner.answer(model.id, {
      kind: 'ModelResult', at: millis(1000), effect: model.id, egress: [],
      result: { kind: 'Completed', message: {
        parts: [use('c1', write('/workspace/a', 'x'))], stop: { kind: 'ToolUse' },
        usage: { input: tokens(100), output: tokens(10), cacheRead: tokens(0), cacheWrite: tokens(0) },
      } },
    }, true);
    sample();
    if (fault === 'appendEvents' || fault === 'putEffect' || fault === 'dequeue') {
      rollback(fault, () => runner.release());
      runner = restart();
    }
    beforeDispatch = cut === 'before dispatch';
    if (beforeDispatch) assert.throws(() => runner.release(), error => error === crash);
    else runner.release();
    beforeDispatch = false;
    if (cut === 'after answer' || cut === 'no crash') {
      const op = effects.find(e => e.body.kind === 'WorkspaceOp');
      assert.ok(op);
      runner.hold();
      const answer = () => runner.answer(op.id, {
        kind: 'WorkspaceResult', at: millis(1000), effect: op.id,
        body: { kind: 'Fs', reply: { kind: 'Written', change: { kind: 'Added', path: path('/workspace/a'), hash: hashText('x') } }, content: textPayload('ok'), images: [] },
      }, true);
      if (fault === 'settleEffect' || fault === 'enqueue') rollback(fault, answer);
      answer();
    } else if (fault === 'settleEffect' || fault === 'enqueue') {
      rollback(fault, restart);
    }
    if (cut !== 'no crash') runner = restart();
    // Lose the process again while a recovery message is still waiting.
    if (cut === 'after dispatch' && interval === 1) runner = restart();
    runner.release();
    sample();
    // A further restart must preserve the outcome even with another model call pending.
    restart().release();
    sample();
    return trace;
  } finally {
    observer.close();
  }
}

export function observe(directory: string, verbose: boolean) {
  const windows: Window[] = [];
  const traces: ReturnType<typeof scenario>[] = [];
  function run(interval: number, cut: Cut, fault?: Fault) {
    const start = windows.length;
    const label = `checkpoint interval ${interval}, ${cut}, fault ${fault ?? 'none'}`;
    try {
      const trace = scenario(join(directory, `case-${traces.length}.sqlite`), windows, interval, cut, fault);
      traces.push(trace);
      if (verbose) {
        console.log(label);
        console.table(windows.slice(start));
        console.table(trace);
      }
    } catch (cause) {
      throw new Error(label, { cause });
    }
  }
  for (const interval of [1, 4, 1000]) {
    for (const cut of ['before dispatch', 'after dispatch', 'after answer', 'no crash'] as const) run(interval, cut);
  }
  for (const method of ['appendEvents', 'putEffect', 'dequeue'] as const) run(1, 'after answer', method);
  for (const method of ['settleEffect', 'enqueue'] as const) {
    run(4, 'after dispatch', method);
    run(4, 'after answer', method);
  }
  return { traces, windows };
}
