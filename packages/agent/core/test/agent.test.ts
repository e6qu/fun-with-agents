import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assembleRequest, fold, hashText, recordedEgressAnswer, textPayload } from '../src/index.ts';
import type { AgentEvent, Effect, EffectId, FsReply } from '../src/index.ts';
import { Driver, count, hook, hookAt, layer, leadRole, lookup, millis, parameters, path, read, statted, text, tokens, tool, use, write } from './support.ts';

const written = (file: string): FsReply => ({ kind: 'Written', change: { kind: 'Added', path: path(file), hash: hashText(file) } });

function effectsOf(effects: readonly Effect[], kind: Effect['body']['kind']): Effect[] {
  return effects.filter((effect) => effect.body.kind === kind);
}

function request(driver: Driver) {
  const call = driver.last('CallModel');
  if (call.body.kind !== 'CallModel') throw new Error('not a model call');
  const from = call.body.fromSeq;
  const through = call.body.throughSeq;
  return assembleRequest(driver.params, {
    purpose: call.body.purpose,
    model: call.body.model,
    loadedTools: driver.state.loadedTools,
    events: driver.log.filter((event) => event.seq >= from && event.seq <= through),
    injected: [],
  });
}

test('a turn with no tool calls: user message, model call, completion', () => {
  const driver = new Driver(parameters());
  const first = driver.user('hello');
  assert.deepEqual(first.events.map((e) => e.kind), ['user_message', 'model_call']);
  assert.deepEqual(first.effects.map((e) => e.body.kind), ['RecordLink', 'CallModel']);
  assert.equal(driver.state.phase.kind, 'AwaitingModel');

  const done = driver.reply([text('hi there')]);
  assert.deepEqual(done.events.map((e) => e.kind), ['assistant_message', 'stopped']);
  assert.deepEqual(driver.state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
  assert.equal(driver.state.counters.modelTurnsSession, 1);
  assert.equal(driver.state.counters.tokens, 110);
  assert.equal(driver.state.counters.spend, 120); // 100 in at 1 USD/M + 10 out at 2 USD/M, in micro-dollars
});

test('every effect carries an idempotency key, a deadline and a mode', () => {
  const driver = new Driver(parameters());
  driver.user('hello');
  for (const effect of driver.effects) {
    assert.match(effect.id, /^main#\d+:/);
    assert.ok(effect.deadlineMs > 0);
    assert.ok(effect.mode === 'Awaited' || effect.mode === 'Detached');
  }
  const ids = new Set(driver.effects.map((effect) => effect.id));
  assert.equal(ids.size, driver.effects.length);
});

test('a tool round: the call is issued, its result recorded, and the model asked again', () => {
  const driver = new Driver(parameters());
  driver.user('read it');
  const asked = driver.reply([text('reading'), use('c1', read('/workspace/a.txt'))]);
  assert.deepEqual(asked.events.map((e) => e.kind), ['assistant_message', 'tool_call']);
  const op = driver.last('WorkspaceOp');
  assert.equal(op.body.kind === 'WorkspaceOp' && op.body.op.kind === 'Fs' && op.body.op.request.kind, 'Read');

  const answered = driver.fs(op.id, statted('/workspace/a.txt'), 'file contents');
  assert.deepEqual(answered.events.map((e) => e.kind), ['tool_result', 'model_call']);

  const built = request(driver);
  assert.deepEqual(built.items.map((item) => item.kind), ['User', 'Assistant', 'ToolResults']);
  const results = built.items[2];
  assert.ok(results !== undefined && results.kind === 'ToolResults');
  assert.equal(results.results[0].status, 'Ok');
  assert.deepEqual(results.results[0].content, textPayload('file contents'));

  driver.reply([text('done')]);
  assert.equal(driver.state.phase.kind, 'Stopped');
});

test('read-only calls are requested together; mutating calls one at a time, in order', () => {
  const driver = new Driver(parameters());
  driver.user('go');
  const asked = driver.reply([
    use('r1', read('/workspace/a')),
    use('r2', read('/workspace/b')),
    use('w1', write('/workspace/c', 'x')),
    use('r3', read('/workspace/d')),
  ]);
  const firstBatch = effectsOf(asked.effects, 'WorkspaceOp');
  assert.equal(firstBatch.length, 2, 'only the two leading reads start');

  const afterOne = driver.fs(firstBatch[0]!.id, statted('/workspace/a'));
  assert.equal(effectsOf(afterOne.effects, 'WorkspaceOp').length, 0, 'the write waits for both reads');
  const afterTwo = driver.fs(firstBatch[1]!.id, statted('/workspace/b'));
  const writes = effectsOf(afterTwo.effects, 'WorkspaceOp');
  assert.equal(writes.length, 1, 'the write runs alone');
  assert.equal(writes[0]!.body.kind === 'WorkspaceOp' && writes[0]!.body.op.kind === 'Fs' && writes[0]!.body.op.request.kind, 'Write');

  const afterWrite = driver.fs(writes[0]!.id, written('/workspace/c'));
  const lastRead = effectsOf(afterWrite.effects, 'WorkspaceOp');
  assert.equal(lastRead.length, 1, 'the trailing read starts only after the write');
  const end = driver.fs(lastRead[0]!.id, statted('/workspace/d'));
  assert.equal(effectsOf(end.effects, 'CallModel').length, 1);
});

test('policy: whatever no rule allows is denied, naming what was missing', () => {
  const driver = new Driver(parameters());
  driver.user('go');
  const decision = driver.reply([
    use('a', { kind: 'Opaque', tool: tool('forbidden'), args: textPayload('{}') }),
    use('b', read('/secret/key')),
    use('c', write('/etc/passwd', 'x')),
    use('d', write('/self/src/core.ts', 'x')),
    use('e', { kind: 'Opaque', tool: tool('nonexistent'), args: textPayload('{}') }),
    use('f', { kind: 'Invalid', tool: 'read_file', args: textPayload('{'), problem: '$: expected JSON text' }),
  ]);
  const denials = decision.events.filter((e) => e.kind === 'policy_denied').map((e) => e.denial.kind);
  assert.deepEqual(denials, ['ToolNotAllowed', 'PathNotAllowed', 'PathNotAllowed', 'ReadOnlyMount', 'ToolNotInManifest']);
  assert.equal(effectsOf(decision.effects, 'WorkspaceOp').length, 0, 'nothing denied reaches the workspace');
  assert.equal(effectsOf(decision.effects, 'RunTool').length, 0);
  // Every call, denied or invalid, still gets a result the model can read.
  const built = request(driver);
  const results = built.items[built.items.length - 1];
  assert.ok(results !== undefined && results.kind === 'ToolResults');
  assert.equal(results.results.length, 6);
  assert.ok(results.results.every((r) => r.status === 'Error'));
});

test('a model-turn bound stops the agent at exactly its limit', () => {
  const params = parameters();
  const driver = new Driver({ ...params, bounds: { ...params.bounds, modelTurnsPerUserTurn: count(2) } });
  driver.user('go');
  for (let i = 0; i < 2; i++) {
    driver.reply([use(`c${i}`, lookup(`q${i}`))]);
    const run = driver.last('RunTool');
    const out = driver.send({ kind: 'ToolResult', at: driver.at(), effect: run.id, outcome: { kind: 'Succeeded', content: textPayload(`r${i}`) }, egress: [] });
    if (i === 0) assert.equal(effectsOf(out.effects, 'CallModel').length, 1, 'the second model turn is allowed');
    else {
      assert.deepEqual(out.events.map((e) => e.kind), ['tool_result', 'limit_reached', 'stopped']);
      assert.deepEqual(driver.state.phase, { kind: 'Stopped', reason: { kind: 'LimitReached', bound: 'ModelTurnsPerUserTurn' } });
    }
  }
  // A per-turn bound does not end the session: the next user message opens a new turn.
  const again = driver.user('continue');
  assert.equal(effectsOf(again.effects, 'CallModel').length, 1);
});

test('too many tool calls in one model turn stops the agent before any runs', () => {
  const params = parameters();
  const driver = new Driver({ ...params, bounds: { ...params.bounds, toolCallsPerModelTurn: count(1) } });
  driver.user('go');
  const out = driver.reply([use('a', lookup('1')), use('b', lookup('2'))]);
  assert.equal(effectsOf(out.effects, 'RunTool').length, 0);
  assert.deepEqual(driver.state.phase, { kind: 'Stopped', reason: { kind: 'LimitReached', bound: 'ToolCallsPerModelTurn' } });
});

test('loop check: an identical call is warned about once, then stops the agent', () => {
  const driver = new Driver(parameters());
  driver.user('go');
  const stages: string[] = [];
  for (let i = 0; i < 6 && driver.state.phase.kind !== 'Stopped'; i++) {
    driver.reply([use(`c${i}`, lookup('same'))]);
    const run = driver.last('RunTool');
    const out = driver.send({ kind: 'ToolResult', at: driver.at(), effect: run.id, outcome: { kind: 'Succeeded', content: textPayload('same result') }, egress: [] });
    for (const event of out.events) if (event.kind === 'loop_detected') stages.push(`${i + 1}:${event.pattern}:${event.stage}`);
  }
  // Thresholds are warn 3, stop 5: nothing before the third, one warning, then the stop.
  assert.deepEqual(stages, ['3:IdenticalCall:Warned', '5:IdenticalCall:Stopped']);
  assert.deepEqual(driver.state.phase, { kind: 'Stopped', reason: { kind: 'LoopDetected', pattern: 'IdenticalCall' } });
});

test('loop check: the warning reaches the model as a note', () => {
  const driver = new Driver(parameters());
  driver.user('go');
  for (let i = 0; i < 3; i++) {
    driver.reply([use(`c${i}`, lookup('same'))]);
    driver.send({ kind: 'ToolResult', at: driver.at(), effect: driver.last('RunTool').id, outcome: { kind: 'Succeeded', content: textPayload('same') }, egress: [] });
  }
  const notes = request(driver).items.filter((item) => item.kind === 'Note');
  assert.equal(notes.length, 1);
  assert.match(notes[0]!.kind === 'Note' ? notes[0]!.text : '', /Loop check \(IdenticalCall\)/);
});

test('loop check: a warning found as compaction starts still reaches the OnLoopDetected hooks (H1)', () => {
  const params = parameters({ hooks: [hookAt('watch', 'OnLoopDetected')] });
  const driver = new Driver({ ...params, compaction: { mode: 'SummariseWithRecall', thresholdTokens: tokens(500), keepRecentRounds: count(1) } });
  driver.user('go');
  for (let i = 0; i < 3; i++) {
    // The third round both repeats the call a third time (the warning) and crosses the compaction threshold.
    driver.reply([use(`c${i}`, lookup('same'))], i === 2 ? 600 : 100);
    driver.send({ kind: 'ToolResult', at: driver.at(), effect: driver.last('RunTool').id, outcome: { kind: 'Succeeded', content: textPayload('same') }, egress: [] });
  }
  assert.equal(driver.state.phase.kind, 'Compacting');
  driver.reply([text('Goal: go. Decisions: none.')]);
  const told = driver.effects.filter((effect) => effect.body.kind === 'RunHook' && effect.body.event.point === 'OnLoopDetected');
  assert.equal(told.length, 1);
  const event = told[0]!.body.kind === 'RunHook' ? told[0]!.body.event : undefined;
  assert.deepEqual(event?.point === 'OnLoopDetected' && [event.pattern, event.stage], ['IdenticalCall', 'Warned']);
  assert.equal(driver.log.filter((e) => e.kind === 'loop_detected').length, 1, 'the warning is logged once');
});

test('hooks: a deny before a tool call becomes a denial; nothing is run', () => {
  const driver = new Driver(parameters({ hooks: [hookAt('guard', 'BeforeToolCall')] }));
  driver.user('go');
  const asked = driver.reply([use('c1', write('/workspace/x', 'y'))]);
  assert.deepEqual(asked.events.map((e) => e.kind), ['assistant_message', 'hook_call']);
  const run = driver.last('RunHook');
  assert.equal(run.body.kind === 'RunHook' && run.body.event.point, 'BeforeToolCall');
  const out = driver.send({ kind: 'HookVerdict', at: driver.at(), effect: run.id, answer: { kind: 'Verdict', verdict: { kind: 'Deny', reason: 'no writes today' } } , decision: { kind: 'NoDecision' }, ahead: [], egress: [] });
  assert.deepEqual(out.events.map((e) => e.kind), ['hook_verdict', 'policy_denied', 'model_call']);
  assert.equal(effectsOf(driver.effects, 'WorkspaceOp').length, 0);
  const denied = out.events.find((e) => e.kind === 'policy_denied');
  assert.deepEqual(denied?.kind === 'policy_denied' && denied.denial, { kind: 'HookDenied', hook: 'guard', reason: 'no writes today' });
});

test('hooks: a failing hook before an action denies; after an action it stops the agent', () => {
  const before = new Driver(parameters({ hooks: [hookAt('guard', 'BeforeToolCall')] }));
  before.user('go');
  before.reply([use('c1', write('/workspace/x', 'y'))]);
  const out = before.send({ kind: 'HookVerdict', at: before.at(), effect: before.last('RunHook').id, answer: { kind: 'Threw', message: 'boom' } , decision: { kind: 'NoDecision' }, ahead: [], egress: [] });
  assert.deepEqual(out.events.map((e) => e.kind), ['hook_verdict', 'error', 'policy_denied', 'model_call']);

  const after = new Driver(parameters({ hooks: [hookAt('audit', 'AfterToolCall')] }));
  after.user('go');
  after.reply([use('c1', write('/workspace/x', 'y'))]);
  after.fs(after.last('WorkspaceOp').id, written('/workspace/x'));
  after.send({ kind: 'EffectFailed', at: after.at(), effect: after.last('RunHook').id, failure: { kind: 'DeadlineExceeded' } });
  assert.deepEqual(after.state.phase, { kind: 'Stopped', reason: { kind: 'HookFailed', hook: 'audit' } });
});

test('H4, 26.4: a Notification hook that fails once a new turn has opened is an error in the log, and does not stop that turn', () => {
  const driver = new Driver(parameters({ hooks: [hookAt('notice', 'Notification')] }));
  driver.user('one');
  driver.reply([text('done')]);
  assert.deepEqual(driver.state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
  const notice = driver.last('RunHook');
  assert.equal(notice.body.kind === 'RunHook' && notice.body.event.point, 'Notification');
  // The next message comes before the hook told of the first turn's end answers.
  driver.user('two');
  const failed = driver.send({ kind: 'EffectFailed', at: driver.at(), effect: notice.id, failure: { kind: 'DeadlineExceeded' } });
  assert.deepEqual(failed.events.map((e) => e.kind), ['hook_verdict', 'error', 'model_call'], 'what the hook adds waited; the turn then goes on');
  assert.equal(driver.state.phase.kind, 'AwaitingModel');
  driver.reply([text('two done')]);
  assert.deepEqual(driver.state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
});

test('M7, H4, H7: an egress hook verdict on a request inside an effect is recorded in any state; one that fails after a request stops the agent', () => {
  const driver = new Driver(parameters({ hooks: [hookAt('audit', 'BeforeEgress', 'AfterEgress')] }));
  driver.user('go');
  const call = driver.last('CallModel');
  const about = { agent: driver.params.self, role: driver.params.role.name, method: 'POST', host: 'api.anthropic.com', path: '/v1/messages' } as const;
  const before = driver.send({ kind: 'EgressHookVerdict', at: driver.at(), effect: call.id, index: 0, hook: { point: 'BeforeEgress', hook: hook('audit') }, event: { point: 'BeforeEgress', ...about }, answer: { kind: 'Threw', message: 'boom' } });
  // Before a request the shell refused it; the core records the verdict and the failure, and waits for the call's answer.
  assert.deepEqual(before.events.map((e) => e.kind), ['egress_hook', 'error']);
  assert.equal(driver.state.phase.kind, 'AwaitingModel');
  const after = driver.send({ kind: 'EgressHookVerdict', at: driver.at(), effect: call.id, index: 1, hook: { point: 'AfterEgress', hook: hook('audit') }, event: { point: 'AfterEgress', ...about, status: 200 }, answer: { kind: 'Verdict', verdict: { kind: 'Deny', reason: 'may not' } } });
  assert.deepEqual(after.events.map((e) => e.kind).slice(0, 3), ['egress_hook', 'error', 'stopped']);
  assert.deepEqual(driver.state.phase, { kind: 'Stopped', reason: { kind: 'HookFailed', hook: 'audit' } });
});

test('M7: on a run after a restart, the recorded answer is taken only for the same request of the same effect, by the same hook', () => {
  const effect = driver0Effect();
  const ref = { point: 'BeforeEgress', hook: hook('audit') } as const;
  const event = { point: 'BeforeEgress', agent: parameters().self, role: parameters().role.name, method: 'GET', host: 'example.com', path: '/a' } as const;
  const answer = { kind: 'Verdict', verdict: { kind: 'Allow' } } as const;
  const recorded = [{ effect, index: 0, hook: ref, event, answer }];
  assert.deepEqual(recordedEgressAnswer(recorded, 0, ref, event), { kind: 'Some', value: answer });
  assert.deepEqual(recordedEgressAnswer(recorded, 1, ref, event), { kind: 'None' }, 'another request of the effect');
  assert.deepEqual(recordedEgressAnswer(recorded, 0, ref, { ...event, path: '/b' }), { kind: 'None' }, 'a different request in that place');
  assert.deepEqual(recordedEgressAnswer(recorded, 0, { ...ref, hook: hook('other') }, event), { kind: 'None' }, 'another hook');
  const afterRef = { point: 'AfterEgress', hook: hook('audit') } as const;
  const afterEvent = { ...event, point: 'AfterEgress', status: 200 } as const;
  const afterRecorded = [{ effect, index: 0, hook: afterRef, event: afterEvent, answer }];
  assert.deepEqual(recordedEgressAnswer(afterRecorded, 0, afterRef, { ...afterEvent, status: 500 }), { kind: 'None' }, 'another status');
});

function driver0Effect(): EffectId {
  const driver = new Driver(parameters());
  driver.user('go');
  return driver.last('CallModel').id;
}

test('hooks: a stopping hook may deny completion, a bounded number of times', () => {
  const driver = new Driver(parameters({ hooks: [hookAt('checks', 'BeforeStop')] }));
  driver.user('go');
  const deny = () =>
    driver.send({ kind: 'HookVerdict', at: driver.at(), effect: driver.last('RunHook').id, answer: { kind: 'Verdict', verdict: { kind: 'Deny', reason: 'tests are failing' } } , decision: { kind: 'NoDecision' }, ahead: [], egress: [] });
  driver.reply([text('finished')]);
  const first = deny();
  assert.deepEqual(first.events.map((e) => e.kind), ['hook_verdict', 'model_call'], 'the agent is sent back to work');
  assert.match(JSON.stringify(request(driver).items), /You may not finish yet: tests are failing/);
  driver.reply([text('finished again')]);
  deny();
  driver.reply([text('finished a third time')]);
  const third = deny();
  assert.deepEqual(third.events.map((e) => e.kind), ['hook_verdict', 'limit_reached', 'stopped']);
  assert.deepEqual(driver.state.phase, { kind: 'Stopped', reason: { kind: 'LimitReached', bound: 'StopDenialsPerUserTurn' } });
});

test('H6, 30.4: a stop denied after a goal\'s checks passed sends the agent back to the model with the reason; the checks run again when it next finishes', () => {
  const driver = new Driver(parameters({ hooks: [hookAt('checks', 'BeforeStop')] }));
  driver.send({ kind: 'UserGoal', at: driver.at(), priority: 'Next', goal: { objective: 'Do it.', acceptance: [{ kind: 'Executable', name: 'passes', tool: tool('run_code'), program: { kind: 'Shell', command: 'true' } }] } });
  const passCheck = () =>
    driver.send({ kind: 'WorkspaceResult', at: driver.at(), effect: driver.last('WorkspaceOp').id, body: { kind: 'ProcessEnded', end: { kind: 'Exited', code: 0 }, content: textPayload(''), changes: [] } });
  assert.deepEqual(driver.reply([text('done')]).events.map((e) => e.kind), ['assistant_message', 'tool_call'], 'the check runs first');
  passCheck();
  const denied = driver.send({ kind: 'HookVerdict', at: driver.at(), effect: driver.last('RunHook').id, answer: { kind: 'Verdict', verdict: { kind: 'Deny', reason: 'the docs are not updated' } }, decision: { kind: 'NoDecision' }, ahead: [], egress: [] });
  assert.deepEqual(denied.events.map((e) => e.kind), ['hook_verdict', 'model_call'], 'the model is asked again, not the checks');
  assert.match(JSON.stringify(request(driver).items), /You may not finish yet: the docs are not updated/);
  assert.deepEqual(driver.reply([text('done, docs too')]).events.map((e) => e.kind), ['assistant_message', 'tool_call'], 'the checks run again');
  passCheck();
  const passed = driver.send({ kind: 'HookVerdict', at: driver.at(), effect: driver.last('RunHook').id, answer: { kind: 'Verdict', verdict: { kind: 'Allow' } }, decision: { kind: 'NoDecision' }, ahead: [], egress: [] });
  assert.deepEqual(passed.events.map((e) => e.kind), ['hook_verdict', 'stopped']);
  assert.deepEqual(driver.state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
});

test('R1: tool calls denied past the bound end the user turn, and the next message starts afresh', () => {
  const driver = new Driver(parameters({ hooks: [hookAt('guard', 'BeforeToolCall')] }));
  driver.user('go');
  const denyNext = (i: number) => {
    driver.reply([use(`c${i}`, write(`/workspace/f${i}`, 'y'))]);
    return driver.send({ kind: 'HookVerdict', at: driver.at(), effect: driver.last('RunHook').id, answer: { kind: 'Verdict', verdict: { kind: 'Deny', reason: `not file ${i}` } }, decision: { kind: 'NoDecision' }, ahead: [], egress: [] });
  };
  // The bound is 5: five different calls, each denied for its own reason, leave the agent working.
  for (let i = 1; i <= 5; i++) assert.deepEqual(denyNext(i).events.map((e) => e.kind), ['hook_verdict', 'policy_denied', 'model_call'], `denial ${i}`);
  const sixth = denyNext(6);
  assert.deepEqual(sixth.events.map((e) => e.kind), ['hook_verdict', 'policy_denied', 'limit_reached', 'stopped']);
  const limit = sixth.events.find((e) => e.kind === 'limit_reached');
  assert.deepEqual(limit?.kind === 'limit_reached' && [limit.bound, limit.limit, limit.value], ['ToolDenialsPerUserTurn', 5, 6]);
  assert.deepEqual(driver.state.phase, { kind: 'Stopped', reason: { kind: 'LimitReached', bound: 'ToolDenialsPerUserTurn' } });
  // A per-turn bound: the next message opens a new turn, and the count starts again.
  driver.user('try something else');
  assert.equal(driver.state.counters.toolDenialsThisUserTurn, 0);
  assert.equal(driver.state.phase.kind === 'Stopped', false);
});

test('hooks: added context is placed in the next turn', () => {
  const driver = new Driver(parameters({ hooks: [hookAt('tip', 'BeforeModelCall')] }));
  driver.user('go');
  driver.send({ kind: 'HookVerdict', at: driver.at(), effect: driver.last('RunHook').id, answer: { kind: 'Verdict', verdict: { kind: 'AddContext', text: 'remember the style guide' } } , decision: { kind: 'NoDecision' }, ahead: [], egress: [] });
  assert.match(JSON.stringify(request(driver).items), /\[hook tip\] remember the style guide/);
});

test('tool output above the configured size is written to a file; context gets a preview and the path', () => {
  const driver = new Driver(parameters());
  driver.user('go');
  driver.reply([use('c1', lookup('big'))]);
  const big = 'x'.repeat(20_000);
  const out = driver.send({ kind: 'ToolResult', at: driver.at(), effect: driver.last('RunTool').id, outcome: { kind: 'Succeeded', content: textPayload(big) }, egress: [] });
  const result = out.events.find((e) => e.kind === 'tool_result');
  assert.ok(result?.kind === 'tool_result' && result.outcome.kind === 'Succeeded');
  assert.equal(result.outcome.offload.kind, 'Offloaded');
  assert.ok(result.outcome.content.bytes.length < 400);
  const offload = effectsOf(out.effects, 'WorkspaceOp')[0];
  assert.ok(offload !== undefined && offload.mode === 'Detached');
  assert.ok(offload.body.kind === 'WorkspaceOp' && offload.body.op.kind === 'Fs' && offload.body.op.request.kind === 'Write');
  assert.equal(offload.body.op.request.content.bytes.length, 20_000);
});

test('an interrupting user message: running calls finish, queued ones are not run', () => {
  const driver = new Driver(parameters());
  driver.user('go');
  driver.reply([use('w1', write('/workspace/a', '1')), use('w2', write('/workspace/b', '2'))]);
  const firstWrite = driver.last('WorkspaceOp');
  driver.user('stop that, do this instead', 'Interrupt');
  const out = driver.fs(firstWrite.id, written('/workspace/a'));
  assert.deepEqual(out.events.map((e) => e.kind), ['tool_result', 'tool_result', 'model_call']);
  assert.equal(effectsOf(out.effects, 'WorkspaceOp').length, 0, 'the second write never starts');
  const items = request(driver).items;
  assert.equal(items[items.length - 1]?.kind, 'User');
});

test('a provider error is reported as it is and ends the turn; nothing else is tried', () => {
  const driver = new Driver(parameters());
  driver.user('go');
  const out = driver.send({ kind: 'ModelResult', at: driver.at(), effect: driver.last('CallModel').id, result: { kind: 'Failed', failure: { kind: 'ProviderError', status: 529, detail: 'overloaded', retried: 2 } }, egress: [] });
  assert.deepEqual(out.events.map((e) => e.kind), ['error', 'stopped']);
  assert.deepEqual(out.effects.map((e) => e.body.kind), ['RecordLink']);
  assert.deepEqual(driver.state.modelCalls, []);
});

test('A8: a reply with two tool calls under one id is a provider error; neither call is run', () => {
  const driver = new Driver(parameters());
  driver.user('go');
  const out = driver.reply([use('same', read('/workspace/a')), use('same', read('/workspace/b'))]);
  assert.deepEqual(out.events.map((e) => e.kind), ['assistant_message', 'error', 'stopped']);
  assert.equal(driver.state.counters.tokens, 110);
  assert.deepEqual(driver.state.modelCalls, []);
  const error = out.events[1];
  assert.ok(error?.kind === 'error' && error.error.kind === 'ModelFailed' && error.error.failure.kind === 'ResponseUnparseable' && error.error.failure.found === 'same');
  assert.ok(!out.effects.some((e) => e.body.kind === 'WorkspaceOp'), 'no call is run');
  assert.equal(driver.state.phase.kind, 'Stopped');
  driver.user('continue');
  assert.deepEqual(request(driver).items.map((item) => item.kind), ['User', 'Note', 'User']);
});

test('a message the current state does not expect is an error event, not a silent success', () => {
  const driver = new Driver(parameters());
  driver.user('go');
  const stale = driver.last('CallModel').id;
  driver.reply([text('done')]);
  const out = driver.send({ kind: 'ToolResult', at: driver.at(), effect: stale, outcome: { kind: 'Succeeded', content: textPayload('again') }, egress: [] });
  assert.deepEqual(out.events.map((e) => e.kind), ['error']);
  assert.equal(out.events[0]?.kind === 'error' && out.events[0].error.kind, 'LateAnswer');
  assert.equal(driver.state.phase.kind, 'Stopped');
});

test('the same message sequence always produces identical output', () => {
  const run = (): { log: AgentEvent[]; effects: Effect[] } => {
    const driver = new Driver(parameters({ hooks: [hookAt('guard', 'BeforeToolCall')] }));
    driver.user('go');
    driver.reply([use('c1', read('/workspace/a')), use('c2', write('/workspace/b', 'x'))]);
    driver.send({ kind: 'HookVerdict', at: driver.at(), effect: driver.effects.filter((e) => e.body.kind === 'RunHook')[0]!.id, answer: { kind: 'Verdict', verdict: { kind: 'Allow' } } , decision: { kind: 'NoDecision' }, ahead: [], egress: [] });
    driver.fs(driver.last('WorkspaceOp').id, statted('/workspace/a'));
    return { log: driver.log, effects: driver.effects };
  };
  assert.deepEqual(run(), run());
});

test('state is the fold of apply over the log, and a checkpoint is part of the log', () => {
  const driver = new Driver(parameters({ checkpointInterval: count(4) }));
  driver.user('go');
  for (let i = 0; i < 3; i++) {
    driver.reply([use(`c${i}`, lookup(`q${i}`))]);
    driver.send({ kind: 'ToolResult', at: driver.at(), effect: driver.last('RunTool').id, outcome: { kind: 'Succeeded', content: textPayload(`r${i}`) }, egress: [] });
  }
  const checkpoints = driver.log.filter((event) => event.kind === 'checkpoint');
  assert.ok(checkpoints.length >= 2);
  assert.deepEqual(fold(driver.actor.apply, driver.actor.initial, driver.log), driver.state);
  // Folding from the latest checkpoint alone gives the same state (K8).
  const lastIndex = driver.log.lastIndexOf(checkpoints[checkpoints.length - 1]!);
  const checkpoint = driver.log[lastIndex]!;
  assert.ok(checkpoint.kind === 'checkpoint');
  const fromCheckpoint = fold(driver.actor.apply, driver.actor.apply({ ...checkpoint.state }, checkpoint), driver.log.slice(lastIndex + 1));
  assert.deepEqual(fromCheckpoint, driver.state);
});

test('compaction: at the threshold the core asks for a summary and starts a new epoch', () => {
  const params = parameters();
  const driver = new Driver({ ...params, compaction: { mode: 'SummariseWithRecall', thresholdTokens: tokens(500), keepRecentRounds: count(1) } });
  driver.user('a long task');
  driver.reply([use('c1', lookup('one'))], 100);
  driver.send({ kind: 'ToolResult', at: driver.at(), effect: driver.last('RunTool').id, outcome: { kind: 'Succeeded', content: textPayload('first result') }, egress: [] });
  driver.reply([use('c2', lookup('two'))], 600);
  const out = driver.send({ kind: 'ToolResult', at: driver.at(), effect: driver.last('RunTool').id, outcome: { kind: 'Succeeded', content: textPayload('second result') }, egress: [] });
  assert.deepEqual(out.events.map((e) => e.kind), ['tool_result', 'model_call']);
  const summaryCall = driver.last('CallModel');
  assert.equal(summaryCall.body.kind === 'CallModel' && summaryCall.body.purpose, 'Summary');
  assert.equal(driver.state.phase.kind, 'Compacting');
  const summaryRequest = request(driver);
  assert.equal(summaryRequest.items[summaryRequest.items.length - 1]?.kind, 'Note');

  const after = driver.reply([text('Goal: the long task. Decisions: none.')]);
  assert.deepEqual(after.events.map((e) => e.kind), ['assistant_message', 'compaction', 'epoch_start', 'model_call']);
  assert.equal(driver.state.epoch.index, 1);
  const next = request(driver);
  // The new epoch: the summary, then the most recent round verbatim. The first round is gone from context.
  assert.equal(next.items[0]?.kind, 'Note');
  assert.match(next.items[0]?.kind === 'Note' ? next.items[0].text : '', /Goal: the long task/);
  const serialised = JSON.stringify(next.items.map((item) => (item.kind === 'ToolResults' ? item.results.map((r) => new TextDecoder().decode(r.content.bytes)) : item.kind)));
  assert.match(serialised, /second result/);
  assert.doesNotMatch(serialised, /first result/);
  // Nothing is lost: the full log still holds the first round (C2).
  assert.ok(driver.log.some((event) => event.kind === 'tool_result' && new TextDecoder().decode(event.outcome.content.bytes) === 'first result'));
});

test('project instructions are read at the start of every epoch', () => {
  const driver = new Driver(parameters({ projectInstructions: [path('/workspace/AGENTS.md')] }));
  const out = driver.user('go');
  assert.deepEqual(out.events.map((e) => e.kind), ['user_message', 'tool_call']);
  const done = driver.fs(driver.last('WorkspaceOp').id, statted('/workspace/AGENTS.md'), 'Use tabs.');
  assert.deepEqual(done.events.map((e) => e.kind), ['tool_result', 'model_call']);
  const data = request(driver).items.find((item) => item.kind === 'Data');
  assert.deepEqual(data?.kind === 'Data' && data.content, textPayload('Use tabs.'));
});

test('recovery: an unanswered model call is re-issued under its original key', () => {
  const driver = new Driver(parameters());
  driver.user('go');
  const original = driver.last('CallModel');
  // The process dies here. A new one folds the log and delivers Resumed.
  const revived = new Driver(parameters());
  revived.state = fold(revived.actor.apply, revived.actor.initial, driver.log);
  const out = revived.send({ kind: 'Resumed', at: millis(9_000), unanswered: [original.id] });
  assert.deepEqual(out.events, []);
  assert.deepEqual(out.effects, [original]);
});

test('recovery: a tool call without a result becomes outcome unknown, and the model is told to verify', () => {
  const driver = new Driver(parameters());
  driver.user('go');
  driver.reply([use('c1', write('/workspace/a', 'x'))]);
  const pending = driver.last('WorkspaceOp');
  const revived = new Driver(parameters());
  revived.state = fold(revived.actor.apply, revived.actor.initial, driver.log);
  revived.log.push(...driver.log);
  const out = revived.send({ kind: 'Resumed', at: millis(9_000), unanswered: [pending.id] });
  assert.deepEqual(out.events.map((e) => e.kind), ['tool_outcome_unknown', 'model_call']);
  assert.match(JSON.stringify(request(revived).items.map((item) => (item.kind === 'ToolResults' ? new TextDecoder().decode(item.results[0].content.bytes) : ''))), /outcome unknown/);
});

test('recovery: killing at every event boundary, the fold and resumption converge on a consistent state', () => {
  const script = (driver: Driver): void => {
    driver.user('go');
    driver.reply([use('c1', read('/workspace/a')), use('c2', write('/workspace/b', 'x'))]);
    driver.fs(driver.effects.filter((e) => e.body.kind === 'WorkspaceOp')[0]!.id, statted('/workspace/a'));
    driver.fs(driver.last('WorkspaceOp').id, written('/workspace/b'));
    driver.reply([text('done')]);
  };
  const full = new Driver(parameters());
  script(full);
  for (let cut = 1; cut <= full.log.length; cut++) {
    const prefix = full.log.slice(0, cut);
    const revived = new Driver(parameters());
    revived.state = fold(revived.actor.apply, revived.actor.initial, prefix);
    revived.log.push(...prefix);
    // Every awaited effect issued so far whose answer is not in the prefix is unanswered.
    const answered = new Set<string>();
    for (const event of prefix) {
      if (event.kind === 'assistant_message') answered.add(event.effect);
      if (event.kind === 'tool_result' || event.kind === 'tool_outcome_unknown') {
        const call = prefix.find((e) => e.kind === 'tool_call' && JSON.stringify(e.ref) === JSON.stringify(event.ref));
        if (call?.kind === 'tool_call') answered.add(call.effect);
      }
    }
    const unanswered = prefix.flatMap((event) =>
      (event.kind === 'model_call' || event.kind === 'tool_call') && !answered.has(event.effect) ? [event.effect] : [],
    );
    revived.send({ kind: 'Resumed', at: millis(50_000), unanswered });
    const phase = revived.state.phase.kind;
    // Nothing is left waiting on an effect that no one will answer.
    if (phase === 'AwaitingTools') {
      const waiting = revived.state.phase.kind === 'AwaitingTools' ? revived.state.phase.slots.filter((s) => s.stage.kind === 'Running') : [];
      assert.ok(waiting.length > 0 || revived.effects.length > 0, `cut ${cut}: awaiting tools with nothing in flight`);
    }
    if (phase === 'AwaitingModel') {
      const built = request(revived);
      for (const item of built.items) {
        if (item.kind !== 'Assistant') continue;
        const uses = item.message.parts.filter((p) => p.kind === 'ToolUse').length;
        if (uses > 0) assert.ok(built.items[built.items.indexOf(item) + 1]?.kind === 'ToolResults', `cut ${cut}: a tool use has no result`);
      }
    }
    assert.deepEqual(fold(revived.actor.apply, revived.actor.initial, revived.log), revived.state, `cut ${cut}`);
  }
});

test('the system prompt carries identity and the pointer to /self, and tools are in a fixed order', () => {
  const driver = new Driver(parameters());
  driver.user('go');
  const built = request(driver);
  assert.match(built.system, /fun-with-agents 0\.1\.0 \(commit abc1234\)/);
  assert.match(built.system, /\/self/);
  assert.match(built.system, /work unattended\. Never ask for approval/);
  assert.match(built.system, /Continue with permitted work/);
  const names = built.tools.map((t) => t.name);
  assert.deepEqual(names, [...names].sort());
  assert.ok(!names.includes(tool('forbidden')), 'a tool the role may not use is not offered');
  void layer;
  void leadRole;
});

test('a notice of the sandbox is recorded at once, opens no turn, and is read by the model in its next request (section 28)', () => {
  const driver = new Driver(parameters());
  const joined = driver.send({ kind: 'SandboxNotice', at: driver.at(), text: 'This session joined sandbox "web".' });
  assert.deepEqual(joined.events.map((e) => e.kind), ['sandbox_notice']);
  assert.deepEqual(joined.effects, [], 'nothing is asked of the model for it');
  assert.equal(driver.state.phase.kind, 'Idle');
  driver.user('hello');
  const notes = (): string[] => request(driver).items.flatMap((item) => (item.kind === 'Note' ? [item.text] : []));
  assert.deepEqual(notes(), ['[sandbox] This session joined sandbox "web".']);
  driver.reply([text('hi')]);
  driver.send({ kind: 'SandboxNotice', at: driver.at(), text: 'Session "b" rewound the shared working tree.' });
  assert.equal(driver.state.phase.kind, 'Stopped', 'a stopped turn stays stopped');
  driver.user('again');
  assert.ok(notes().includes('[sandbox] Session "b" rewound the shared working tree.'));
});

test('tool call ids are local to a reply even when a provider reuses them on the next round', () => {
  const driver = new Driver(parameters());
  driver.user('read both');
  for (const file of ['a', 'b']) {
    driver.reply([use('call_0', read('/workspace/' + file))]);
    driver.fs(driver.last('WorkspaceOp').id, statted('/workspace/' + file), file);
  }
  const contents = request(driver).items.flatMap((item) => item.kind === 'ToolResults' ? item.results.map((result) => new TextDecoder().decode(result.content.bytes)) : []);
  assert.deepEqual(contents, ['a', 'b']);
});

test('refused and truncated replies are paid for and end the turn without dispatch or retry', () => {
  for (const stop of [{ kind: 'Refusal', detail: 'declined' }, { kind: 'MaxOutputTokens' }] as const) {
    const driver = new Driver(parameters());
    driver.user('go');
    const end = driver.reply([text('partial'), use('c1', write('/workspace/a', 'partial'))], 100, stop);
    assert.deepEqual(end.events.map((event) => event.kind), ['assistant_message', 'tool_result', 'stopped']);
    assert.ok(driver.state.phase.kind === 'Stopped' && driver.state.phase.reason.kind === 'Failed');
    assert.equal(driver.state.counters.tokens, 110);
    assert.deepEqual(fold(driver.actor.apply, driver.actor.initial, driver.log), driver.state);
    assert.equal(effectsOf(driver.user('next turn').effects, 'CallModel').length, 1);
    assert.ok(request(driver).items.some((item) => item.kind === 'ToolResults' && item.results[0].status === 'Error'));
  }
});

test('an unfinished or tool-calling summary cannot replace the original conversation', () => {
  for (const stop of [{ kind: 'MaxOutputTokens' }, { kind: 'Refusal', detail: 'no' }, { kind: 'ToolUse' }, { kind: 'EndTurn' }] as const) {
    const driver = new Driver(parameters());
    driver.user('remember this');
    driver.reply([text('remembered')]);
    const original = driver.state.model;
    driver.send({ kind: 'ModelChanged', at: driver.at(), model: { ...original, pricing: { ...original.pricing, inputPerMillion: original.pricing.outputPerMillion } } });
    const parts = stop.kind === 'ToolUse' ? [text('summary'), use('c1', lookup('why'))] : [text(stop.kind === 'EndTurn' ? '  ' : 'partial')];
    const end = driver.reply(parts, 100, stop);
    assert.deepEqual(end.events.map((event) => event.kind), ['assistant_message', 'stopped']);
    assert.ok(driver.state.phase.kind === 'Stopped' && driver.state.phase.reason.kind === 'Failed');
    assert.equal(driver.state.epoch.index, 0);
    assert.deepEqual(driver.state.model, original);
    driver.user('what did I say?');
    const history = JSON.stringify(request(driver).items);
    assert.match(history, /remember this/);
    assert.doesNotMatch(history, /partial/);
  }
});
