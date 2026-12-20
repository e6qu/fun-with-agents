// Compare the agent's counters with both readers of the durable usage log.
// The model port supplies conflicting answers to expose double or last-wins charging.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseJson, wire } from '../../../packages/agent/codec/src/index.ts';
import type { AgentMessage, Effect } from '../../../packages/agent/core/src/index.ts';
import { count, leadRole, millis, parameters, text, tokens, usd } from '../../../packages/agent/core/test/support.ts';
import type { Store } from '../../../packages/agent/ports/src/index.ts';
import { agentBinding } from '../../../packages/agent/runtime/src/session/agent-binding.ts';
import { actorSpec } from '../../../packages/agent/runtime/src/session/actor-spec.ts';
import { ActorRunner } from '../../../packages/agent/runtime/src/session/runner.ts';
import { modelSpend, recordedEgress } from '../../../packages/agent/runtime/src/session/usage.ts';
import { openSqliteStore, readSqliteStore } from '../../../packages/hosts/host-node/src/session/sqlite-store.ts';

export interface ChargeCheck { messages: string; balance: string }

function decode(body: unknown) {
  const result = parseJson(wire.agentMessage, String(body));
  assert.ok(result.ok);
  return result.value;
}

// Independent input to Lean. The original fixture rates are 1 and 2 microdollars.
function cost(message: AgentMessage) {
  if (message.kind !== 'ModelResult') return '.';
  if (message.result.kind === 'Failed') return '0';
  const usage = message.result.message.usage;
  return String(usage.input + 2 * usage.output);
}

type Deadline = 'none' | 'queued' | 'handled';

function scenario(file: string, checks: ChargeCheck[], interval: number, timeout: Deadline, split: boolean, failed: boolean) {
  const params = parameters({ checkpointInterval: count(interval) });
  const { self, role } = params;
  const model = role.model;
  const changed = leadRole({ model: { ...model, pricing: { ...model.pricing, inputPerMillion: usd(10_000_000) } } });
  const store = openSqliteStore(file);
  store.putActor({ id: self, kind: 'Agent', createdAt: 1000, spec: actorSpec.encode({ kind: 'Root', layer: params.layer }) });
  const observer = new DatabaseSync(file, { readOnly: true });
  const calls: Effect[] = [];
  const notices: string[] = [];
  let elapsed = 0;
  let offered = 0;
  let deadline: () => void = () => assert.fail('missing timer');

  const actor = agentBinding(params, millis(0), () => assert.fail('unexpected halt')).actor;
  function sample() {
    const messages = observer.prepare('SELECT body FROM mailbox').all().map(row => decode(row['body']));
    const log = observer.prepare('SELECT body FROM events ORDER BY seq').all().map(row => {
      const event = parseJson(wire.agentEvent, String(row['body']));
      assert.ok(event.ok);
      return event.value;
    });
    const state = log.reduce(actor.apply, actor.initial);
    const errors = log.filter(e => e.kind === 'error').map(e => e.error);
    const report = modelSpend(log);
    const usage = readSqliteStore(file, reader => recordedEgress(reader, {
      roles: [changed], rootRole: role.name, decisions: { kind: 'Off' },
      acceptanceJudge: { role: role.name, evidenceBytes: count(100), decideFirst: { kind: 'Off' } },
    }).usage);
    assert.equal(report.cost, state.counters.spend);
    assert.equal(report.input + report.output, state.counters.tokens);
    assert.equal(usage.session.spend, report.cost);
    if (usage.session.requests) assert.deepEqual(usage.perRole, [{ role: role.name, usage: usage.session }]);
    checks.push({ messages: notices.join(','), balance: `${state.modelCalls.length} ${state.counters.spend}` });
    const pending = store.pendingEffects(self, 'Awaited');
    for (const row of pending) assert.equal(row.id, calls[0]?.id);
    const tickets = messages.flatMap(m => m.kind === 'Resumed' ? m.unanswered : []);
    for (const ticket of tickets) assert.equal(ticket, calls[0]?.id);
    return {
      pending: pending.length, ticket: tickets.length,
      answers: messages.filter(m => m.kind === 'ModelResult').length,
      timeouts: messages.filter(m => m.kind === 'EffectFailed').length,
      offered, elapsed, failed: Number(offered > 0 && failed),
      waiting: Number(state.phase.kind === 'AwaitingModel'), outstanding: state.modelCalls.length,
      accepted: log.filter(e => e.kind === 'assistant_message').length,
      late: errors.filter(e => e.kind === 'LateModelAnswer').length,
      rejected: errors.filter(e => e.kind === 'ModelFailed' || e.kind === 'LateAnswer').length,
      tokens: state.counters.tokens, ...usage.session,
    };
  }

  const trace: ReturnType<typeof sample>[] = [];
  function restart() {
    const current = calls.length ? { ...params, role: changed, catalogue: [changed] } : params;
    const binding = agentBinding(current, millis(0), () => assert.fail('unexpected halt'));
    const db = calls.length ? openSqliteStore(file) : store;
    let consumed: string[] = [];
    const monitored: Store = {
      ...db,
      dequeue: key => {
        const row = observer.prepare('SELECT body FROM mailbox WHERE id = ?').get(key);
        assert.ok(row);
        const message = decode(row['body']);
        if (message.kind === 'ModelResult') assert.equal(message.effect, calls[0]?.id);
        consumed.push(cost(message));
        db.dequeue(key);
      },
      transaction: work => {
        consumed = [];
        const result = db.transaction(work);
        notices.push(...consumed);
        if (trace.length) trace.push(sample());
        return result;
      },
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
        if (effect.body.kind === 'CallModel') {
          if (calls.length) assert.deepEqual(effect, calls[0], 'reissue changed the committed call');
          calls.push(effect);
        }
        return new Promise<void>(() => {});
      },
      committed: () => {},
      expired: (_, effect) => assert.equal(effect, calls[0]?.id),
      faulted: (_, detail) => assert.fail(detail),
      crashLoopLimit: 3,
    });
    runner.hold();
    runner.start();
    if (calls.length) assert.deepEqual(runner.state.model, model);
    return runner;
  }

  try {
    let runner = restart();
    runner.release();
    runner.deliver({ kind: 'UserMessage', at: millis(1000), text: 'answer', images: [], priority: 'Next' });
    const call = calls[0];
    assert.ok(call);
    notices.length = 0;
    trace.push(sample());
    restart(); // Crash with the reissue instruction still queued.
    runner = restart();
    runner.release();
    assert.equal(calls.length, 2);
    runner.hold();
    if (timeout !== 'none') {
      elapsed++;
      deadline();
      if (timeout === 'handled') {
        runner.release();
        runner.hold();
      }
    }
    for (const input of [100, 999]) {
      offered++;
      const failure = offered === 1 && failed;
      runner.answer(call.id, {
        kind: 'ModelResult', at: millis(1000), effect: call.id,
        egress: [{
          caller: { kind: 'Model', effect: call.id }, role: role.name, rule: { kind: 'Matched', id: 'provider' },
          method: 'POST', host: 'model.invalid', path: '/turn', disposition: { kind: 'Sent', status: failure ? 500 : 200 },
          requestBytes: 7, responseBytes: 11, secret: { kind: 'NoSecret' }, redactions: 0,
        }],
        result: failure ? { kind: 'Failed', failure: { kind: 'ProviderError', status: 500, detail: 'error', retried: 0 } }
          : { kind: 'Completed', message: { parts: [text('done')], stop: { kind: 'EndTurn' },
              usage: { input: tokens(input), output: tokens(10), cacheRead: tokens(0), cacheWrite: tokens(0) } } },
      }, true);
      if (split && offered === 1) {
        runner.release();
        runner.hold();
      }
    }
    restart().release();
    const final = restart();
    final.release();
    assert.equal(calls.length, 2, 'a queued or consumed answer must prevent a retry');
    assert.equal(final.state.counters.spend, trace.at(-1)?.spend);
    assert.equal(final.state.modelCalls.length, 0);
    return trace;
  } finally {
    observer.close();
  }
}

export function observeModels(work: string, verbose: boolean) {
  const charges: ChargeCheck[] = [];
  const traces = [];
  for (const interval of [1, 1000]) for (const deadline of ['none', 'queued', 'handled'] as const) {
    for (const split of [true, false]) for (const failed of [true, false]) {
      const name = `model-${interval}-${deadline}-${split}-${failed}`;
      const trace = scenario(join(work, name + '.db'), charges, interval, deadline, split, failed);
      if (verbose) {
        console.log(name);
        console.table(trace);
      }
      traces.push(trace);
    }
  }
  return { charges, traces };
}
