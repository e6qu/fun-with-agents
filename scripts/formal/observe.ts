// Execute one scripted tool call on the same binding, runner and SQLite store as a session.
// A restart drops the old runner and opens a new connection. Only the ports are simulated.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseJson, wire } from '../../packages/agent/codec/src/index.ts';
import { allSlots, hashText, textPayload } from '../../packages/agent/core/src/index.ts';
import type { AgentMessage, Effect } from '../../packages/agent/core/src/index.ts';
import { count, millis, parameters, path, tokens, use, write } from '../../packages/agent/core/test/support.ts';
import type { Store, StoredEvent } from '../../packages/agent/ports/src/index.ts';
import { agentBinding } from '../../packages/agent/runtime/src/session/agent-binding.ts';
import { ActorRunner } from '../../packages/agent/runtime/src/session/runner.ts';
import { openSqliteStore } from '../../packages/hosts/host-node/src/session/sqlite-store.ts';

type Deadline = 'timeout' | 'late queued' | 'late delivered';
type Cut = Deadline | 'before dispatch' | 'after dispatch' | 'after answer' | 'no crash';
type Fault = 'appendEvents' | 'putEffect' | 'dequeue' | 'settleEffect' | 'enqueue';
export interface WriteCheck { messages: string; counts: string }
export interface Window { tags: string; rows: number }

function callId(db: DatabaseSync) {
  return db.prepare("SELECT json_extract(body, '$.effect') AS id FROM events WHERE kind = 'tool_call'").get()?.['id'];
}

function messageOf(body: unknown) {
  const decoded = parseJson(wire.agentMessage, String(body));
  assert.ok(decoded.ok);
  return decoded.value;
}

// Tag inputs from the row being consumed, before the transaction can delete it.
// The Lean oracle never sees the resulting events or the state of the tool slot.
function notice(message: AgentMessage, effect: unknown) {
  if (message.kind === 'WorkspaceResult' && message.effect === effect) return 'W';
  if (message.kind === 'EffectFailed' && message.effect === effect && message.failure.kind === 'DeadlineExceeded') return 'T';
  if (message.kind === 'Resumed' && message.unanswered.some(id => id === effect)) return 'R';
  return '.';
}

// Read the durable state through a separate connection, also at the instant of dispatch.
// Empty Resumed messages, detached notifications and later model calls project to stutters.
function snapshot(db: DatabaseSync, actor: ReturnType<typeof agentBinding>['actor'], ports: { sent: number; ready: number; offered: number; elapsed: number }) {
  const messages = db.prepare('SELECT body FROM mailbox').all().map(row => messageOf(row['body']));
  const effect = callId(db);
  const events = db.prepare('SELECT body FROM events ORDER BY seq').all().map(row => {
    const event = parseJson(wire.agentEvent, String(row['body']));
    assert.ok(event.ok);
    return event.value;
  });
  const state = events.reduce(actor.apply, actor.initial);
  const failures = events.filter(e => e.kind === 'error').map(e => e.error);
  const pending = db.prepare("SELECT id FROM outbox WHERE settled = 0 AND json_extract(body, '$.body.kind') = 'WorkspaceOp'").all();
  for (const row of pending) assert.equal(row['id'], effect);
  return {
    reply: messages.filter(m => m.kind === 'ModelResult').length,
    calls: events.filter(e => e.kind === 'tool_call').length,
    running: allSlots(state).filter(s => s.stage.kind === 'Running' && s.stage.effect === effect).length,
    pending: pending.length,
    resumed: messages.flatMap(m => m.kind === 'Resumed' ? m.unanswered : []).filter(key => key === effect).length,
    ...ports,
    answers: messages.filter(m => notice(m, effect) === 'W').length,
    timeouts: messages.filter(m => notice(m, effect) === 'T').length,
    results: events.filter(e => e.kind === 'tool_result').length,
    unknown: events.filter(e => e.kind === 'tool_outcome_unknown').length,
    failed: failures.filter(e => e.kind === 'EffectFailed' && e.effect === effect && e.failure.kind === 'DeadlineExceeded').length,
    late: failures.filter(e => e.kind === 'LateAnswer' && e.effect === effect && e.message === 'WorkspaceResult').length,
  };
}

function scenario(file: string, windows: Window[], writes: WriteCheck[], interval: number, cut: Cut, fault?: Fault) {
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
  let offered = 0;
  let elapsed = 0;
  let notices = '';
  let expired = 0;
  let deadline: () => void = () => assert.fail('missing timer');
  const current = () => snapshot(observer, binding.actor, { ready, sent, offered, elapsed });
  const sample = () => {
    const state = current();
    trace.push(state);
    writes.push({ messages: notices, counts: [state.results, state.unknown, state.late].join(' ') });
  };

  // Fail *after* a real write, while the caller still owns the transaction.
  function hit(method: Fault) {
    if (armed === method) throw crash;
  }

  function restart() {
    const db = openSqliteStore(file);
    const log = db.readEvents(id, 0, Number.MAX_SAFE_INTEGER);
    ready = 0;
    let prepared = 0;
    let consumed = '';
    const restored: StoredEvent[] = [];
    const monitored: Store = {
      ...db,
      readEvents: (...args) => {
        const rows = db.readEvents(...args);
        restored.push(...rows);
        return rows;
      },
      transaction: work => {
        prepared = 0;
        consumed = '';
        const result = db.transaction(work);
        ready += prepared;
        notices += consumed;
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
      dequeue: key => {
        const row = observer.prepare('SELECT body FROM mailbox WHERE id = ?').get(key);
        assert.ok(row);
        consumed += notice(messageOf(row['body']), callId(observer));
        db.dequeue(key);
        hit('dequeue');
      },
      settleEffect: (...args) => { db.settleEffect(...args); hit('settleEffect'); },
      enqueue: (...args) => { db.enqueue(...args); hit('enqueue'); },
    };
    const runner = new ActorRunner(binding, {
      store: monitored,
      timers: {
        now: () => millis(1000),
        after: (_, fire) => {
          let cancelled = false;
          deadline = () => { if (!cancelled) fire(); };
          return () => { cancelled = true; };
        },
      },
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
      expired: (_, effect) => {
        assert.equal(effect, callId(observer));
        expired++;
      },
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
    assert.deepEqual(restored, log.slice(log.length - restored.length), 'restore read a different range');
    windows.push({ tags: log.map(e => e.kind === 'checkpoint' ? 'C' : '.').join(''), rows: restored.length });
    return runner;
  }

  function rollback(method: Fault, work: () => void) {
    const before = current();
    armed = method;
    assert.throws(work, error => error === crash, method);
    armed = undefined;
    assert.deepEqual(current(), before, method);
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
    const timedOut = cut === 'timeout' || cut === 'late queued' || cut === 'late delivered';
    if (cut === 'after answer' || cut === 'no crash' || timedOut) {
      const op = effects.find(e => e.body.kind === 'WorkspaceOp');
      assert.ok(op);
      runner.hold();
      const answer = () => runner.answer(op.id, {
        kind: 'WorkspaceResult', at: millis(1000), effect: op.id,
        body: { kind: 'Fs', reply: { kind: 'Written', change: { kind: 'Added', path: path('/workspace/a'), hash: hashText('x') } }, content: textPayload('ok'), images: [] },
      }, true);
      if (timedOut) {
        if (fault === 'settleEffect' || fault === 'enqueue') {
          rollback(fault, deadline);
          assert.equal(expired, 0);
          const old = deadline;
          runner.workStarted(op.id);
          assert.notEqual(deadline, old, 'rollback lost the pending deadline');
        }
        elapsed++;
        deadline();
        deadline();
        assert.equal(expired, 1);
        if (cut === 'late delivered') runner.release();
      } else if (fault === 'settleEffect' || fault === 'enqueue') {
        rollback(fault, answer);
      }
      if (cut !== 'timeout') {
        offered++;
        answer();
        if (!timedOut) deadline();
      }
      assert.equal(expired, timedOut ? 1 : 0);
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
  const writes: WriteCheck[] = [];
  const traces: ReturnType<typeof scenario>[] = [];
  function run(interval: number, cut: Cut, fault?: Fault) {
    const start = windows.length;
    const firstWrite = writes.length;
    const label = `checkpoint interval ${interval}, ${cut}, fault ${fault ?? 'none'}`;
    try {
      const trace = scenario(join(directory, `case-${traces.length}.sqlite`), windows, writes, interval, cut, fault);
      traces.push(trace);
      if (verbose) {
        console.log(label);
        console.table(windows.slice(start));
        console.table(trace);
        console.table(writes.slice(firstWrite));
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
    run(4, 'timeout', method);
  }
  run(1, 'timeout');
  run(1, 'late queued');
  run(4, 'late delivered');
  return { traces, windows, writes };
}
