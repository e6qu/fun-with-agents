import assert from 'node:assert/strict';
import { test } from 'node:test';
import { textPayload } from '../src/index.ts';
import type { AgentMessage, EgressRecord, EffectId } from '../src/index.ts';
import { Driver, count, effect, leadRole, lookup, parameters, text, tokens, use } from './support.ts';

function receipt(id: EffectId, kind: 'Tool' | 'Model'): EgressRecord {
  return {
    caller: { kind, effect: id }, role: leadRole().name, rule: { kind: 'Matched', id: 'provider' },
    method: 'POST', host: 'model.invalid', path: '/turn', disposition: { kind: 'Sent', status: 200 },
    requestBytes: 7, responseBytes: 11, secret: { kind: 'NoSecret' }, redactions: 0,
  };
}

function completed(driver: Driver, id: EffectId): AgentMessage {
  const usage = { input: tokens(100), output: tokens(10), cacheRead: tokens(0), cacheWrite: tokens(0) };
  return {
    kind: 'ModelResult', effect: id, at: driver.at(), egress: [receipt(id, 'Model')],
    result: { kind: 'Completed', message: { parts: [text('answer')], stop: { kind: 'EndTurn' }, usage } },
  };
}

for (const purpose of ['Turn', 'Summary']) {
  test(`replay retains the original ${purpose} request when model defaults change`, () => {
    const driver = new Driver(parameters());
    driver.user('question');
    if (purpose === 'Summary') {
      driver.reply([text('answer')]);
      driver.send({ kind: 'ModelChanged', at: driver.at(), model: { ...driver.state.model, maxOutputTokens: count(250) } });
    }
    const original = driver.last('CallModel');
    assert.equal(original.body.kind === 'CallModel' && original.body.purpose, purpose);
    const role = leadRole({ model: { ...driver.state.model, maxOutputTokens: count(500) } });
    const recovered = new Driver(parameters({ role }));
    recovered.state = driver.log.reduce(recovered.actor.apply, recovered.actor.initial);
    const retry = recovered.send({ kind: 'Resumed', at: recovered.at(), unanswered: [original.id] });
    assert.deepEqual(retry.effects, [original]);
    assert.deepEqual(recovered.state.model, driver.state.model);
  });
}

for (const late of [false, true]) {
  test(`one model receipt per call, even on duplicate delivery (late=${late})`, () => {
    const driver = new Driver(parameters());
    driver.user('question');
    const id = driver.last('CallModel').id;
    if (late) driver.send({ kind: 'EffectFailed', at: driver.at(), effect: id, failure: { kind: 'DeadlineExceeded' } });
    const answer = completed(driver, id);
    driver.send(answer);
    assert.equal(driver.state.counters.spend, 120);
    assert.equal(driver.log.filter(e => e.kind === 'egress_request').length, 1);
    for (const duplicate of [answer, completed(driver, effect('main#999:model'))]) {
      const result = driver.send(duplicate);
      assert.deepEqual(result.events.map(e => e.kind === 'error' ? e.error.kind : e.kind), ['LateAnswer']);
      assert.deepEqual(result.effects, []);
      assert.equal(driver.state.counters.tokens, 110);
      assert.equal(driver.state.counters.spend, 120);
    }
  });
}

test('only the model result closes the receipt, even when the provider fails after timeout', () => {
  const driver = new Driver(parameters());
  driver.user('question');
  const id = driver.last('CallModel').id;
  driver.send({ kind: 'EffectFailed', at: driver.at(), effect: id, failure: { kind: 'DeadlineExceeded' } });
  driver.send({ kind: 'ToolResult', at: driver.at(), effect: id, outcome: { kind: 'Succeeded', content: textPayload('ignored') }, egress: [] });
  assert.equal(driver.state.modelCalls.length, 1);
  driver.send({
    kind: 'ModelResult', at: driver.at(), effect: id, egress: [receipt(id, 'Model')],
    result: { kind: 'Failed', failure: { kind: 'ProviderError', status: 500, detail: 'failed', retried: 0 } },
  });
  assert.equal(driver.log.filter(e => e.kind === 'egress_request').length, 1);
  assert.deepEqual(driver.state.modelCalls, []);
  driver.send(completed(driver, id));
  assert.equal(driver.state.counters.spend, 0);
  assert.equal(driver.log.filter(e => e.kind === 'egress_request').length, 1);
});

for (const kind of ['ToolResult', 'EgressResult'] as const) {
  test(`${kind} retains network usage after the tool timed out without completing it again`, () => {
    const driver = new Driver(parameters());
    driver.user('look up');
    driver.reply([use('c1', lookup('query'))]);
    const id = driver.last('RunTool').id;
    driver.send({ kind: 'EffectFailed', at: driver.at(), effect: id, failure: { kind: 'DeadlineExceeded' } });
    const record = receipt(id, 'Tool');
    const result = driver.send(kind === 'ToolResult'
      ? { kind, at: driver.at(), effect: id, outcome: { kind: 'Succeeded', content: textPayload('ignored') }, egress: [record] }
      : { kind, at: driver.at(), effect: id, content: textPayload('ignored'), outcome: { kind: 'TransportFailed', detail: 'closed', records: [record] } });
    assert.deepEqual(result.events.map(e => e.kind === 'error' ? e.error.kind : e.kind), ['egress_request', 'LateAnswer']);
    assert.deepEqual(result.effects, []);
  });
}
