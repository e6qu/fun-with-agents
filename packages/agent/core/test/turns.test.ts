// How turns begin and end around stops, late input, delegated work and
// budgets; and what programs and acceptance checks may do.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CONFIGURED_DECISIONS, authorize, childParameters, invocationHash, programAccess, textPayload, usageCost } from '../src/index.ts';
import type { AgentMessage, Brief, Effect, RoleDefinition, ToolInvocation } from '../src/index.ts';
import { Driver, TOOLS, actorId, callId, count, descriptor, hookAt, layer, leadRole, lookup, millis, parameters, path, roleName, text, tokens, tool, usd, use, write } from './support.ts';

const AGENT_TOOLS = [descriptor('spawn'), descriptor('send'), descriptor('wait', 'ReadOnly'), descriptor('cancel'), descriptor('snapshot'), descriptor('poll', 'ReadOnly'), descriptor('poll_other', 'ReadOnly')].map((d) =>
  d.name === 'poll' || d.name === 'poll_other' ? { ...d, polling: { kind: 'Polling' as const, maxPolls: count(3) } } : d,
);
const tools = [...TOOLS, ...AGENT_TOOLS];
const lead = leadRole({ tools: [...leadRole().tools, ...AGENT_TOOLS.map((d) => d.name)] });
const reader: RoleDefinition = {
  name: roleName('reader'),
  tier: 'economy',
  instructions: '',
  tools: [tool('read_file'), tool('write_file'), tool('run_code'), tool('spawn'), tool('wait')],
  paths: [{ prefix: path('/workspace/docs'), access: 'ReadWrite' }],
  model: lead.model,
};
const noPrograms: RoleDefinition = { name: roleName('noprograms'), tier: 'economy', instructions: '', tools: [tool('read_file')], paths: [{ prefix: path('/workspace/docs'), access: 'Read' }], model: lead.model };

function brief(overrides: Partial<Brief> = {}): Brief {
  return {
    role: { role: roleName('reader'), withoutTools: [], extraInstructions: '' },
    objective: 'Summarise.',
    context: [{ kind: 'Note', text: 'x' }],
    boundaries: { kind: 'ReadOnly' },
    output: { kind: 'String' },
    acceptance: [{ kind: 'ModelJudged', name: 'c', criterion: 'c' }],
    stepCap: count(3),
    budget: { tokens: tokens(50_000), spend: usd(1_000_000), wallMs: count(60_000) },
    ...overrides,
  };
}

const params = parameters({ role: lead, catalogue: [lead, reader, noPrograms], tools });
const spawn = (b: Brief): ToolInvocation => ({ kind: 'Spawn', tool: tool('spawn'), brief: b });
const wait = (child: string): ToolInvocation => ({ kind: 'Wait', tool: tool('wait'), target: { kind: 'Children', children: [actorId(child)] } });
const model = { kind: 'Model' as const, call: callId('x') };

function spawnChild(driver: Driver, call: string, b: Brief, sealed = 'L1', opened = 'L2', forked = 'C1') {
  driver.reply([use(call, spawn(b))]);
  driver.fs(driver.last('WorkspaceOp').id, { kind: 'Snapshotted', sealed: layer(sealed), opened: layer(opened) });
  return driver.fs(driver.last('WorkspaceOp').id, { kind: 'Forked', opened: layer(forked) });
}

function report(child: string, succeeded: boolean, used = 100): AgentMessage {
  return {
    kind: 'Mail',
    at: millis(99_000),
    from: actorId(child),
    body: {
      kind: 'TaskResult',
      result: {
        child: actorId(child),
        outcome: succeeded ? { kind: 'Succeeded', output: textPayload('done'), provenance: { kind: 'Unverified' } } : { kind: 'Failed', reason: 'stopped: Cancelled' },
        layer: layer('C1'),
        base: layer('L1'),
        tokens: used,
        spend: 0,
      },
    },
  };
}

const modelCalls = (effects: readonly Effect[]) => effects.filter((e) => e.body.kind === 'CallModel').length;
const mailOf = (effects: readonly Effect[], kind: 'Cancel' | 'TaskResult') => effects.filter((e) => e.body.kind === 'SendMail' && e.body.body.kind === kind);

test('a stop stays a stop: a cancelled child\'s report is recorded and starts nothing', () => {
  const driver = new Driver(params);
  driver.user('delegate');
  spawnChild(driver, 'c1', brief());
  driver.reply([use('w', wait('main.1'))]);
  const stopping = driver.send({ kind: 'StopRequested', at: driver.at() });
  assert.equal(mailOf(stopping.effects, 'Cancel').length, 1, 'the running child is cancelled');
  assert.equal(driver.state.children[0]?.status.kind, 'Cancelling');
  assert.equal(driver.state.counters.reservedTokens, 50_000, 'its share stays set aside until it says what it used');

  const reported = driver.send(report('main.1', false, 700));
  assert.deepEqual(reported.events.map((e) => e.kind), ['mail_in']);
  assert.deepEqual(reported.effects, []);
  assert.deepEqual(driver.state.phase, { kind: 'Stopped', reason: { kind: 'UserStopped' } });
  assert.equal(driver.state.children[0]?.status.kind, 'Cancelled');
  assert.equal(driver.state.counters.reservedTokens, 0);
});

test('a turn ended by a limit is not reopened, and its counters not reset, by a child\'s report', () => {
  const driver = new Driver({ ...params, bounds: { ...params.bounds, modelTurnsPerUserTurn: count(2) } });
  driver.user('delegate');
  spawnChild(driver, 'c1', brief());
  driver.reply([use('t', { kind: 'Todo', tool: tool('todo'), items: [] })]);
  assert.deepEqual(driver.state.phase, { kind: 'Stopped', reason: { kind: 'LimitReached', bound: 'ModelTurnsPerUserTurn' } });
  const reported = driver.send(report('main.1', false));
  assert.equal(modelCalls(reported.effects), 0);
  assert.equal(driver.state.counters.modelTurnsThisUserTurn, 2);
  assert.equal(driver.state.phase.kind, 'Stopped');
});

test('a completed root agent is woken by a child\'s report; mail that is not a report is refused once it has ended', () => {
  const driver = new Driver(params);
  driver.user('delegate');
  spawnChild(driver, 'c1', brief());
  driver.reply([text('Started a helper.')]);
  assert.deepEqual(driver.state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
  assert.equal(driver.state.children[0]?.status.kind, 'Running', 'a root that completed its turn leaves its children running');
  const reported = driver.send(report('main.1', true));
  assert.equal(modelCalls(reported.effects), 1, 'the report opens a turn so the model can use it');

  const stopped = new Driver(params);
  stopped.user('go');
  stopped.send({ kind: 'StopRequested', at: stopped.at() });
  const note = stopped.send({ kind: 'Mail', at: stopped.at(), from: actorId('main.9'), body: { kind: 'Text', text: 'hello' } });
  assert.deepEqual(note.events.map((e) => (e.kind === 'error' ? e.error.kind : e.kind)), ['UnexpectedMessage']);
});

test('input that arrives while the model answers is not left unanswered', () => {
  const driver = new Driver(parameters());
  driver.user('first');
  driver.user('second, sent while the model is thinking');
  const answered = driver.reply([text('answer to first')]);
  assert.deepEqual(answered.events.map((e) => e.kind), ['assistant_message', 'model_call'], 'the turn does not end over unseen input');
  assert.deepEqual(driver.state.unseen, { kind: 'None' });
  const done = driver.reply([text('answer to second')]);
  assert.deepEqual(done.events.map((e) => e.kind), ['assistant_message', 'stopped']);

  const delegating = new Driver(params);
  delegating.user('delegate');
  spawnChild(delegating, 'c1', brief());
  delegating.send(report('main.1', true));
  const after = delegating.reply([text('I started a helper and will report.')]);
  assert.equal(modelCalls(after.effects), 1, 'a report that arrived during the call is shown to the model before the turn ends');
});

test('R1: a model answer that arrives after the agent changed model is priced at the rates of the model it was sent to', () => {
  const driver = new Driver(parameters());
  const first = driver.state.model;
  driver.user('go');
  const call = driver.last('CallModel');
  driver.send({ kind: 'EffectFailed', at: driver.at(), effect: call.id, failure: { kind: 'DeadlineExceeded' } });
  assert.deepEqual(driver.state.modelCalls.map((open) => open.effect), [call.id], 'given up on, the call may still be answered');
  // The user changes to a model ten times dearer; its summary is answered in time.
  const dearer = { ...first, pricing: { ...first.pricing, inputPerMillion: usd(first.pricing.inputPerMillion * 10), outputPerMillion: usd(first.pricing.outputPerMillion * 10) } };
  driver.send({ kind: 'ModelChanged', at: driver.at(), model: dearer });
  driver.reply([text('summary')]);
  assert.deepEqual(driver.state.model, dearer);
  const before = driver.state.counters.spend;
  const usage = { input: tokens(1_000), output: tokens(500), cacheRead: tokens(0), cacheWrite: tokens(0) };
  driver.send({ kind: 'ModelResult', at: driver.at(), effect: call.id, result: { kind: 'Completed', message: { parts: [text('too late')], stop: { kind: 'EndTurn' }, usage } }, egress: [] });
  assert.equal(driver.state.counters.spend - before, usageCost(usage, first.pricing), 'at the first model\'s rates, not the dearer one\'s');
  assert.deepEqual(driver.state.modelCalls, [], 'answered, late, the call is no longer open');
});

test('a user message that arrives while a model-switch summary is written is kept out of the summary and answered', () => {
  const driver = new Driver(parameters());
  driver.user('one');
  driver.reply([text('done')]);
  driver.send({ kind: 'ModelChanged', at: driver.at(), model: { ...driver.state.model } });
  assert.equal(driver.state.phase.kind, 'Compacting');
  driver.user('two');
  const summarised = driver.reply([text('summary of one')]);
  const second = driver.log.find((e) => e.kind === 'user_message' && e.text === 'two');
  assert.ok(second !== undefined);
  assert.ok(driver.state.epoch.fromSeq <= second.seq, 'the new epoch still shows the message verbatim');
  assert.equal(modelCalls(summarised.effects), 1, 'and the model is asked to answer it');
  assert.equal(driver.state.phase.kind, 'AwaitingModel');
});

test('a session stopped by a loop check continues with the next user message', () => {
  const driver = new Driver(parameters());
  driver.user('go');
  for (let i = 0; i < 8 && driver.state.phase.kind !== 'Stopped'; i++) {
    driver.reply([use(`c${i}`, lookup('same'))]);
    driver.send({ kind: 'ToolResult', at: driver.at(), effect: driver.last('RunTool').id, outcome: { kind: 'Succeeded', content: textPayload('same') }, egress: [] });
  }
  assert.deepEqual(driver.state.phase, { kind: 'Stopped', reason: { kind: 'LoopDetected', pattern: 'IdenticalCall' } });
  const next = driver.user('please continue differently');
  assert.deepEqual(next.events.map((e) => e.kind), ['user_message', 'model_call']);
  assert.deepEqual(driver.state.loop.window, [], 'the new turn starts with a clean record');
  driver.reply([use('d1', lookup('same'))]);
  assert.equal(driver.state.phase.kind, 'AwaitingTools', 'and is not stopped again by the old one');
});

test('identical calls whose large results are offloaded still count as identical', () => {
  const driver = new Driver(parameters());
  driver.user('go');
  const large = 'A'.repeat(20_000);
  let rounds = 0;
  for (; rounds < 12 && driver.state.phase.kind === 'AwaitingModel'; rounds++) {
    driver.reply([use(`c${rounds}`, lookup('same'))]);
    driver.send({ kind: 'ToolResult', at: driver.at(), effect: driver.last('RunTool').id, outcome: { kind: 'Succeeded', content: textPayload(large) }, egress: [] });
  }
  assert.deepEqual(driver.state.phase, { kind: 'Stopped', reason: { kind: 'LoopDetected', pattern: 'IdenticalCall' } });
  assert.equal(rounds, 5);
});

test('each polling tool has its own bound, and polling does not count as a loop', () => {
  const driver = new Driver(params);
  driver.user('watch');
  const poll = (name: string, n: number) => {
    driver.reply([use(`${name}${n}`, { kind: 'Opaque', tool: tool(name), args: textPayload('job') })]);
    return driver.send({ kind: 'ToolResult', at: driver.at(), effect: driver.last('RunTool').id, outcome: { kind: 'Succeeded', content: textPayload('pending') }, egress: [] });
  };
  for (let i = 0; i < 3; i++) poll('poll', i);
  for (let i = 0; i < 3; i++) poll('poll_other', i);
  assert.equal(driver.state.phase.kind, 'AwaitingModel', 'three polls of each tool are within each tool\'s bound of three');
  assert.equal(driver.log.filter((e) => e.kind === 'loop_detected').length, 0);
  poll('poll', 3);
  assert.deepEqual(driver.state.phase, { kind: 'Stopped', reason: { kind: 'LimitReached', bound: 'Polls' } });
});

test('budget set aside for a child counts against its parent\'s limit', () => {
  const driver = new Driver({ ...params, bounds: { ...params.bounds, tokensPerSession: tokens(100_000) } });
  driver.user('delegate');
  spawnChild(driver, 'c1', brief({ budget: { tokens: tokens(90_000), spend: usd(1), wallMs: count(1) } }));
  const next = driver.reply([use('t', { kind: 'Todo', tool: tool('todo'), items: [] })], 9_990);
  assert.deepEqual(driver.state.phase, { kind: 'Stopped', reason: { kind: 'LimitReached', bound: 'TokensPerSession' } });
  assert.equal(modelCalls(next.effects), 0, 'the parent may not spend what it gave away');
});

test('a brief may not ask for more steps or wall time than its parent has left', () => {
  const child = childParameters(params, actorId('main.1'), brief({ role: { role: roleName('lead'), withoutTools: [], extraInstructions: '' }, stepCap: count(2), budget: { tokens: tokens(50_000), spend: usd(1_000_000), wallMs: count(1_000) } }), layer('C1'), 1, params.self, [], CONFIGURED_DECISIONS);
  assert.ok(child.ok);
  const denied = (b: Brief) => {
    const driver = new Driver(child.value);
    driver.send({ kind: 'Resumed', at: driver.at(), unanswered: [] });
    const out = driver.reply([use('s', spawn(b))]);
    return out.events.flatMap((e) => (e.kind === 'policy_denied' ? [e.denial] : []));
  };
  const steps = denied(brief({ stepCap: count(400), budget: { tokens: tokens(1_000), spend: usd(1), wallMs: count(10) } }));
  assert.equal(steps[0]?.kind, 'WouldWidenAuthority');
  const wall = denied(brief({ stepCap: count(1), budget: { tokens: tokens(1_000), spend: usd(1), wallMs: count(5_000_000) } }));
  assert.equal(wall[0]?.kind, 'WouldWidenAuthority');
  assert.deepEqual(denied(brief({ stepCap: count(1), budget: { tokens: tokens(1_000), spend: usd(1), wallMs: count(10) } })), []);
});

test('a delegated agent that ends with a child still running cancels it, reports its share as used, and stays ended', () => {
  const child = childParameters(params, actorId('main.1'), brief(), layer('C1'), 1, params.self, [], CONFIGURED_DECISIONS);
  assert.ok(child.ok);
  const driver = new Driver(child.value);
  driver.send({ kind: 'Resumed', at: driver.at(), unanswered: [] });
  spawnChild(driver, 'g1', brief({ stepCap: count(1), budget: { tokens: tokens(40_000), spend: usd(1), wallMs: count(1) } }), 'C1', 'C2', 'G1');
  driver.reply([text('delegated; done')]);
  const ended = driver.judge('VERDICT: PASS\nDone.');
  assert.equal(mailOf(ended.effects, 'Cancel').length, 1, 'nothing it started outlives it');
  const result = mailOf(ended.effects, 'TaskResult')[0];
  assert.ok(result?.body.kind === 'SendMail' && result.body.body.kind === 'TaskResult');
  assert.ok(result.body.body.result.tokens >= 40_000, 'what it set aside for its child is reported as used');

  const late = driver.send({ ...report('main.1.1', true, 39_000), at: driver.at() });
  assert.deepEqual(late.events.map((e) => e.kind), ['mail_in']);
  assert.deepEqual(late.effects, [], 'it does not start again and does not report twice');
  const more = driver.user('carry on');
  assert.equal(modelCalls(more.effects), 0, 'a delegated task that ended does not resume');
});

test('a child that has ended cannot be sent to; cancelling one that is not running says so', () => {
  const driver = new Driver(params);
  driver.user('delegate');
  spawnChild(driver, 'c1', brief());
  driver.send(report('main.1', true));
  const sent = driver.reply([use('s', { kind: 'Send', tool: tool('send'), to: actorId('main.1'), text: 'one more thing' })]);
  const failed = sent.events.find((e) => e.kind === 'tool_result');
  assert.ok(failed?.kind === 'tool_result' && failed.outcome.kind === 'Failed');
  assert.equal(mailOf(sent.effects, 'TaskResult').length + sent.effects.filter((e) => e.body.kind === 'SendMail').length, 0);
});

test('tool calls wait for the model-call hook: the per-turn bound is checked before anything is dispatched', () => {
  const base = parameters();
  const driver = new Driver(parameters({ hooks: [hookAt('audit', 'AfterModelCall')], bounds: { ...base.bounds, toolCallsPerModelTurn: count(2) } }));
  driver.user('go');
  const out = driver.reply([use('a', lookup('1')), use('b', lookup('2')), use('c', lookup('3'))]);
  assert.deepEqual(out.effects.map((e) => e.body.kind), ['RunHook'], 'nothing runs while the hook is deciding');
  const allowed = driver.send({ kind: 'HookVerdict', at: driver.at(), effect: driver.last('RunHook').id, answer: { kind: 'Verdict', verdict: { kind: 'Allow' } } , decision: { kind: 'NoDecision' }, ahead: [], egress: [] });
  assert.equal(allowed.effects.filter((e) => e.body.kind === 'RunTool').length, 0);
  assert.deepEqual(driver.state.phase, { kind: 'Stopped', reason: { kind: 'LimitReached', bound: 'ToolCallsPerModelTurn' } });
});

test('a program that outlives its effect is killed', () => {
  const driver = new Driver(parameters());
  driver.user('go');
  driver.reply([use('x', { kind: 'Exec', tool: tool('run_code'), program: { kind: 'JavaScript', code: 'while (1) {}' } })]);
  const exec = driver.last('WorkspaceOp');
  const out = driver.send({ kind: 'EffectFailed', at: driver.at(), effect: exec.id, failure: { kind: 'DeadlineExceeded' } });
  const kill = out.effects.find((e) => e.body.kind === 'WorkspaceOp' && e.body.op.kind === 'Kill');
  assert.ok(kill?.body.kind === 'WorkspaceOp' && kill.body.op.kind === 'Kill');
  assert.equal(kill.body.op.execution, exec.id);
  assert.equal(kill.mode, 'Detached');
});

test('a program is told which paths it may read and write: the role\'s, narrowed by the task', () => {
  assert.deepEqual(programAccess(params), { readable: lead.paths.map((rule) => rule.prefix), writable: lead.paths.filter((rule) => rule.access === 'ReadWrite').map((rule) => rule.prefix), protected: [] });
  const scoped = childParameters(params, actorId('main.1'), brief({ boundaries: { kind: 'WriteScope', paths: [path('/workspace/docs/out')] } }), layer('C1'), 1, params.self, [], CONFIGURED_DECISIONS);
  assert.ok(scoped.ok);
  assert.deepEqual(programAccess(scoped.value), { readable: ['/workspace/docs'], writable: ['/workspace/docs/out'], protected: [] });
  const readOnly = childParameters(params, actorId('main.2'), brief(), layer('C1'), 1, params.self, [], CONFIGURED_DECISIONS);
  assert.ok(readOnly.ok);
  assert.deepEqual(programAccess(readOnly.value), { readable: ['/workspace/docs'], writable: [], protected: [] });
  // A read-only task may still run programs: they can read and compute, and the workspace refuses their writes.
  assert.ok(authorize(readOnly.value, { kind: 'Exec', tool: tool('run_code'), program: { kind: 'JavaScript', code: '1' } }, model).ok);

  const driver = new Driver(scoped.value);
  driver.send({ kind: 'Resumed', at: driver.at(), unanswered: [] });
  driver.reply([use('x', { kind: 'Exec', tool: tool('run_code'), program: { kind: 'JavaScript', code: '1' } })]);
  const exec = driver.last('WorkspaceOp');
  assert.ok(exec.body.kind === 'WorkspaceOp' && exec.body.op.kind === 'Exec');
  assert.deepEqual(exec.body.op.request.access, { readable: ['/workspace/docs'], writable: ['/workspace/docs/out'], protected: [] });
});

test('an acceptance check is a program the child must be allowed to run, and it only reads', () => {
  const check = { kind: 'Executable' as const, name: 'chk', tool: tool('run_code'), program: { kind: 'JavaScript' as const, code: 'return 1' } };
  const driver = new Driver(params);
  driver.user('delegate');
  const out = driver.reply([use('s', spawn(brief({ role: { role: roleName('noprograms'), withoutTools: [], extraInstructions: '' }, acceptance: [check] })))]);
  assert.deepEqual(out.events.flatMap((e) => (e.kind === 'policy_denied' ? [e.denial.kind] : [])), ['WouldWidenAuthority'], 'a role without the tool cannot be given a check that uses it');

  const child = childParameters(params, actorId('main.1'), brief({ boundaries: { kind: 'WriteScope', paths: [path('/workspace/docs')] }, acceptance: [check, { ...check, name: 'second' }] }), layer('C1'), 1, params.self, [], CONFIGURED_DECISIONS);
  assert.ok(child.ok);
  const checked = new Driver(child.value);
  checked.send({ kind: 'Resumed', at: checked.at(), unanswered: [] });
  const finishing = checked.reply([text('finished')]);
  const runs = finishing.effects.filter((e) => e.body.kind === 'WorkspaceOp' && e.body.op.kind === 'Exec');
  assert.equal(runs.length, 1, 'checks run one at a time');
  const first = runs[0];
  assert.ok(first?.body.kind === 'WorkspaceOp' && first.body.op.kind === 'Exec');
  assert.deepEqual(first.body.op.request.access.writable, [], 'a check cannot change the work it judges');

  // A check that asks for a mutating tool is refused; the call is recorded and denied.
  const asked = checked.send({ kind: 'WorkspaceResult', at: checked.at(), effect: first.id, body: { kind: 'HostCall', index: 0, invocation: write('/workspace/docs/x', 'y'), argHash: invocationHash(write('/workspace/docs/x', 'y')) } });
  assert.deepEqual(asked.events.flatMap((e) => (e.kind === 'policy_denied' ? [e.denial.kind] : [])), ['WouldWidenAuthority']);
});

test('a model answer that arrives after its call was given up on is still paid for', () => {
  const driver = new Driver(parameters());
  driver.user('go');
  const call = driver.last('CallModel');
  driver.send({ kind: 'EffectFailed', at: driver.at(), effect: call.id, failure: { kind: 'DeadlineExceeded' } });
  const before = driver.state.counters;
  const late = driver.send({
    kind: 'ModelResult',
    at: driver.at(),
    effect: call.id,
    result: { kind: 'Completed', message: { parts: [text('too late')], stop: { kind: 'EndTurn' }, usage: { input: tokens(1_000), output: tokens(500), cacheRead: tokens(0), cacheWrite: tokens(0) } } },
    egress: [],
  });
  assert.deepEqual(late.events.map((e) => (e.kind === 'error' ? e.error.kind : e.kind)), ['LateModelAnswer']);
  assert.equal(driver.state.counters.tokens, before.tokens + 1_500);
  assert.ok(driver.state.counters.spend > before.spend);
});
