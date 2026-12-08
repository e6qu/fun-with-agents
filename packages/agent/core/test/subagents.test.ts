import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ANY_FILTER, CONFIGURED_DECISIONS, NodeId, agentHalt, childParameters, fold, makeAgent, parseWorkflow, textPayload } from '../src/index.ts';
import type { AgentEvent, AgentMessage, Brief, Effect, RoleDefinition, ToolInvocation } from '../src/index.ts';
import { Driver, TOOLS, actorId, count, descriptor, hook, layer, leadRole, millis, must, parameters, path, roleName, text, tokens, tool, usd, use, write } from './support.ts';

const AGENT_TOOLS = [descriptor('spawn'), descriptor('send'), descriptor('wait', 'ReadOnly'), descriptor('cancel'), descriptor('list_agents', 'ReadOnly')];
const tools = [...TOOLS, ...AGENT_TOOLS];
const lead = leadRole({ tools: [...leadRole().tools, ...AGENT_TOOLS.map((d) => d.name)] });
const reader: RoleDefinition = {
  name: roleName('reader'),
  tier: 'economy',
  instructions: 'Read and summarise.',
  tools: [tool('read_file'), tool('write_file'), tool('forbidden')],
  paths: [
    { prefix: path('/workspace/docs'), access: 'ReadWrite' },
    { prefix: path('/secret'), access: 'Read' },
  ],
  model: lead.model,
};

function brief(overrides: Partial<Brief> = {}): Brief {
  return {
    role: { role: roleName('reader'), withoutTools: [], extraInstructions: '' },
    objective: 'Summarise the docs.',
    context: [{ kind: 'File', path: path('/workspace/docs/a.md') }],
    boundaries: { kind: 'ReadOnly' },
    output: { kind: 'String' },
    acceptance: [{ kind: 'ModelJudged', name: 'complete', criterion: 'Covers every section.' }],
    stepCap: count(5),
    budget: { tokens: tokens(50_000), spend: usd(1_000_000), wallMs: count(60_000) },
    ...overrides,
  };
}

const params = parameters({ role: lead, catalogue: [lead, reader], tools });
const spawn = (b: Brief): ToolInvocation => ({ kind: 'Spawn', tool: tool('spawn'), brief: b });
const effectsOf = (effects: readonly Effect[], kind: Effect['body']['kind']) => effects.filter((effect) => effect.body.kind === kind);

/** Drives a spawn through its two workspace steps. Returns the child's id and layer. */
function spawnChild(driver: Driver, call: string, b: Brief) {
  driver.reply([use(call, spawn(b))]);
  const snapshot = driver.last('WorkspaceOp');
  assert.ok(snapshot.body.kind === 'WorkspaceOp' && snapshot.body.op.kind === 'Fs' && snapshot.body.op.request.kind === 'Snapshot');
  driver.fs(snapshot.id, { kind: 'Snapshotted', sealed: layer('L1'), opened: layer('L2') });
  const fork = driver.last('WorkspaceOp');
  assert.ok(fork.body.kind === 'WorkspaceOp' && fork.body.op.kind === 'Fs' && fork.body.op.request.kind === 'Fork');
  assert.equal(fork.body.op.request.base, 'L1', 'the child is forked from the layer the parent just sealed');
  return driver.fs(fork.id, { kind: 'Forked', opened: layer('C1') });
}

test('MA1, MA4: a spawn seals the parent layer, forks the child from it, and starts the child in the background', () => {
  const driver = new Driver(params);
  driver.user('delegate');
  const done = spawnChild(driver, 'c1', brief());
  assert.deepEqual(done.events.map((e) => e.kind), ['spawn', 'tool_result', 'model_call']);
  const started = effectsOf(done.effects, 'SpawnAgent')[0];
  assert.ok(started?.body.kind === 'SpawnAgent');
  assert.equal(started.body.child, 'main.1');
  assert.equal(started.body.layer, 'C1');
  assert.equal(started.body.depth, 1);
  assert.equal(started.mode, 'Detached');
  // G3: the links are recorded by effects committed with the event that created them.
  const links = effectsOf(done.effects, 'RecordLink').map((e) => (e.body.kind === 'RecordLink' && e.body.record.kind === 'Link' ? e.body.record.link : ''));
  assert.deepEqual(links, ['spawned', 'workspace_base']);
  assert.equal(driver.state.layer, 'L2', 'the parent continues in a new layer');
  assert.deepEqual(driver.state.children.map((c) => [c.id, c.layer, c.base, c.status.kind]), [['main.1', 'C1', 'L1', 'Running']]);
  assert.equal(driver.state.counters.reservedTokens, 50_000, 'the child holds an explicit share of the budget');
});

test('L4: a child holds the intersection of its parent\'s grants and its role\'s, never more', () => {
  const child = childParameters(params, actorId('main.1'), brief(), layer('C1'), 1, params.self, [], CONFIGURED_DECISIONS);
  assert.ok(child.ok);
  // `forbidden` is in the role but the parent may not use it; it is not passed down.
  assert.deepEqual(child.value.role.tools, ['read_file', 'write_file']);
  // /secret is in the role but outside every parent rule; /workspace/docs is inside the parent's /workspace.
  assert.deepEqual(child.value.role.paths, [{ prefix: '/workspace/docs', access: 'ReadWrite' }]);
  assert.equal(child.value.task.kind, 'Delegated');
});

test('a spawn that would widen authority is denied: unknown role, too much budget, a write scope the parent lacks', () => {
  const driver = new Driver(params);
  driver.user('delegate');
  const out = driver.reply([
    use('a', spawn(brief({ role: { role: roleName('ghost'), withoutTools: [], extraInstructions: '' } }))),
    use('b', spawn(brief({ budget: { tokens: tokens(999_999_999), spend: usd(1), wallMs: count(1) } }))),
    use('c', spawn(brief({ boundaries: { kind: 'WriteScope', paths: [path('/etc/cron.d')] } }))),
  ]);
  const denials = out.events.flatMap((e) => (e.kind === 'policy_denied' ? [e.denial.kind] : []));
  assert.deepEqual(denials, ['RoleNotInCatalogue', 'WouldWidenAuthority', 'WouldWidenAuthority']);
  assert.equal(effectsOf(driver.effects, 'SpawnAgent').length, 0);
});

test('R1: the spawn count is a hard bound', () => {
  const driver = new Driver({ ...params, bounds: { ...params.bounds, spawnsPerAgent: count(1) } });
  driver.user('delegate');
  spawnChild(driver, 'c1', brief());
  driver.reply([use('c2', spawn(brief({ objective: 'Another.' })))]);
  assert.deepEqual(driver.state.phase, { kind: 'Stopped', reason: { kind: 'LimitReached', bound: 'SpawnsPerAgent' } });
  // MA3: stopping cancels the child that is still running.
  const cancels = driver.effects.filter((e) => e.body.kind === 'SendMail' && e.body.body.kind === 'Cancel');
  assert.equal(cancels.length, 1);
});

test('MA2, MA5: wait blocks until the child reports by mail; the parent gets the distilled result, marked unverified', () => {
  const driver = new Driver(params);
  driver.user('delegate');
  spawnChild(driver, 'c1', brief());
  const waiting = driver.reply([use('c2', { kind: 'Wait', tool: tool('wait'), target: { kind: 'Children', children: [actorId('main.1')] } })]);
  assert.deepEqual(waiting.events.map((e) => e.kind), ['assistant_message', 'tool_call']);
  assert.deepEqual(waiting.effects, [], 'waiting asks nothing of any port');

  const reported = driver.send({
    kind: 'Mail',
    at: driver.at(),
    from: actorId('main.1'),
    body: { kind: 'TaskResult', result: { child: actorId('main.1'), outcome: { kind: 'Succeeded', output: textPayload('The docs describe X.'), provenance: { kind: 'Unverified' } }, layer: layer('C1'), base: layer('L1'), tokens: 1200, spend: 300 } },
  });
  assert.deepEqual(reported.events.map((e) => e.kind), ['mail_in', 'tool_result', 'model_call']);
  assert.equal(driver.state.counters.reservedTokens, 0, 'the reservation is released');
  assert.equal(driver.state.children[0]?.status.kind, 'Finished');
  const call = driver.last('CallModel');
  assert.ok(call.body.kind === 'CallModel');
  // Rendered for the lead: the result, and that nothing verified it (MA13).
  const mail = driver.log.find((e) => e.kind === 'mail_in');
  assert.ok(mail?.kind === 'mail_in' && mail.body.kind === 'TaskResult');
  assert.deepEqual(mail.body.result.outcome.kind === 'Succeeded' && mail.body.result.outcome.provenance, { kind: 'Unverified' });
});

test('a delegated agent starts from its brief, works within its write scope, and reports to its parent when it stops', () => {
  const b = brief({ boundaries: { kind: 'WriteScope', paths: [path('/workspace/docs/out')] } });
  const child = childParameters(params, actorId('main.1'), b, layer('C1'), 1, params.self, [], CONFIGURED_DECISIONS);
  assert.ok(child.ok);
  const driver = new Driver(child.value);
  const start = driver.send({ kind: 'Resumed', at: driver.at(), unanswered: [] });
  assert.deepEqual(start.events.map((e) => e.kind), ['user_message', 'model_call']);
  const first = start.events[0];
  assert.ok(first?.kind === 'user_message');
  assert.match(first.text, /# Task\n\nSummarise the docs\./);
  assert.match(first.text, /You may change files only under: \/workspace\/docs\/out/);

  const out = driver.reply([use('w1', write('/workspace/docs/out/summary.md', 'ok')), use('w2', write('/workspace/docs/a.md', 'overwritten'))]);
  assert.equal(effectsOf(out.effects, 'WorkspaceOp').length, 1, 'only the write inside the scope is issued');
  driver.fs(driver.last('WorkspaceOp').id, { kind: 'Written', change: { kind: 'DirectoryAdded', path: path('/workspace/docs/out') } });
  assert.deepEqual(driver.log.flatMap((e) => (e.kind === 'policy_denied' ? [e.denial.kind] : [])), ['OutsideWriteScope']);

  const judging = driver.reply([text('Summary written.')]);
  assert.deepEqual(judging.events.map((e) => e.kind), ['assistant_message', 'tool_call'], 'its judged check is put to a judge before it may end');
  const end = driver.judge('VERDICT: PASS\nEvery section is covered.');
  assert.deepEqual(end.events.map((e) => e.kind), ['judge_message', 'tool_result', 'stopped']);
  const sealed = end.effects.find((e) => e.body.kind === 'WorkspaceOp' && e.body.op.kind === 'Fs' && e.body.op.request.kind === 'Seal');
  assert.ok(sealed !== undefined, 'its layer is sealed so the parent can merge it');
  const mail = end.effects.find((e) => e.body.kind === 'SendMail');
  assert.ok(mail?.body.kind === 'SendMail' && mail.body.to === 'main' && mail.body.body.kind === 'TaskResult');
  assert.deepEqual(mail.body.body.result.outcome, { kind: 'Succeeded', output: textPayload('Summary written.'), provenance: { kind: 'Unverified' } });
});

test('MA12, MA13: executable acceptance checks run when the task ends; passing makes the result verified, failing fails the task', () => {
  const b = brief({ acceptance: [{ kind: 'Executable', name: 'tests-pass', tool: descriptor('run_python').name, program: { kind: 'Python', code: 'import sys; sys.exit(0)' } }] });
  const run = (exitCode: number) => {
    const child = childParameters(params, actorId('main.1'), b, layer('C1'), 1, params.self, [], CONFIGURED_DECISIONS);
    assert.ok(child.ok);
    const driver = new Driver({ ...child.value, tools: [...tools, descriptor('run_python')] });
    driver.send({ kind: 'Resumed', at: driver.at(), unanswered: [] });
    const finishing = driver.reply([text('Done.')]);
    assert.deepEqual(finishing.events.map((e) => e.kind), ['assistant_message', 'tool_call'], 'the check runs before the task may end');
    const check = driver.last('WorkspaceOp');
    assert.ok(check.body.kind === 'WorkspaceOp' && check.body.op.kind === 'Exec');
    const ended = driver.send({ kind: 'WorkspaceResult', at: driver.at(), effect: check.id, body: { kind: 'ProcessEnded', end: { kind: 'Exited', code: exitCode }, content: textPayload('check output'), changes: [] } });
    const mail = ended.effects.find((e) => e.body.kind === 'SendMail');
    assert.ok(mail?.body.kind === 'SendMail' && mail.body.body.kind === 'TaskResult');
    return { phase: driver.state.phase, outcome: mail.body.body.result.outcome };
  };
  const passed = run(0);
  assert.deepEqual(passed.phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
  assert.deepEqual(passed.outcome.kind === 'Succeeded' && passed.outcome.provenance, { kind: 'Verified', checks: ['tests-pass'] });
  const failed = run(1);
  assert.equal(failed.phase.kind === 'Stopped' && failed.phase.reason.kind, 'Failed');
  assert.deepEqual(failed.outcome, { kind: 'Failed', reason: 'Failed: acceptance check failed: tests-pass' });
});

test('recovery holds for the multi-agent states too: the fold of the log is the state', () => {
  const driver = new Driver(params);
  driver.user('delegate');
  spawnChild(driver, 'c1', brief());
  driver.reply([use('c2', { kind: 'Send', tool: tool('send'), to: actorId('main.1'), text: 'also check b.md' }), use('c3', { kind: 'ListAgents', tool: tool('list_agents') })]);
  const actor = makeAgent(params, millis(0));
  const events: AgentEvent[] = driver.log;
  assert.deepEqual(fold(actor.apply, actor.initial, events), driver.state);
  const sent = driver.effects.find((e) => e.body.kind === 'SendMail');
  assert.ok(sent?.body.kind === 'SendMail' && sent.body.body.kind === 'Text');
  const message: AgentMessage = { kind: 'UserMessage', at: driver.at(), text: 'x', images: [], priority: 'Next' };
  assert.doesNotThrow(() => actor.step(driver.state, message));
});

test('8.6, 20.8: the snapshot a plan is handed on from, left unanswered by a restart, is asked again under its key, as it was asked', () => {
  const planTool = descriptor('plan');
  const planner = parameters({ role: leadRole({ tools: [...lead.tools, planTool.name] }), catalogue: [lead, reader], tools: [...tools, planTool] });
  const driver = new Driver(planner);
  driver.user('plan it');
  const task = { id: must(NodeId.parse('summary')), text: 'Summarise the docs.', after: [], work: { kind: 'Delegated', brief: brief(), base: { kind: 'Planner' }, retries: count(0), cancelled: false } } as const;
  driver.reply([use('c1', { kind: 'Plan', tool: planTool.name, plan: { tasks: [task], concurrency: count(1), budget: { tokens: tokens(100_000), spend: usd(2_000_000), wallMs: count(600_000) } } })]);
  const asked = driver.last('WorkspaceOp');
  assert.ok(asked.body.kind === 'WorkspaceOp' && asked.body.op.kind === 'Fs' && asked.body.op.request.kind === 'Snapshot');
  const revived = new Driver(planner);
  revived.state = fold(revived.actor.apply, revived.actor.initial, driver.log);
  const again = revived.send({ kind: 'Resumed', at: millis(9_000), unanswered: [asked.id] });
  assert.deepEqual(again.events, [], 'the call is still in flight, not of unknown outcome');
  assert.deepEqual(again.effects, [asked]);
  // The workspace answers as it did the first time, and the task is handed on.
  const handed = revived.fs(asked.id, { kind: 'Snapshotted', sealed: layer('L1'), opened: layer('L2') });
  assert.ok(handed.events.some((event) => event.kind === 'plan_released'));
});

test('8.6, D52, 26.4: a command hook beside the main line runs in the layer it was asked in, sealed or not, and a restart asks it again in that layer', () => {
  const notes = { name: hook('notes'), kind: 'Command', points: ['SubagentStop'], filter: ANY_FILTER } as const;
  const hooked = { ...params, hooks: [notes] };
  const driver = new Driver(hooked);
  driver.user('delegate');
  spawnChild(driver, 'c1', brief());
  // The child reports while the model is asked: its SubagentStop hook is asked beside the main line, in the parent's layer.
  driver.send({
    kind: 'Mail',
    at: driver.at(),
    from: actorId('main.1'),
    body: { kind: 'TaskResult', result: { child: actorId('main.1'), outcome: { kind: 'Succeeded', output: textPayload('X.'), provenance: { kind: 'Unverified' } }, layer: layer('C1'), base: layer('L1'), tokens: 1200, spend: 300 } },
  });
  const asked = driver.last('RunHookCommand');
  assert.ok(asked.body.kind === 'RunHookCommand');
  assert.equal(asked.body.request.layer, 'L2');
  // The main line goes on: a second spawn seals that layer while the hook is still awaited.
  driver.reply([use('c2', spawn(brief()))]);
  const snapshot = driver.last('WorkspaceOp');
  assert.ok(snapshot.body.kind === 'WorkspaceOp' && snapshot.body.op.kind === 'Fs' && snapshot.body.op.request.kind === 'Snapshot');
  assert.equal(snapshot.body.op.request.layer, 'L2');
  driver.fs(snapshot.id, { kind: 'Snapshotted', sealed: layer('L2'), opened: layer('L3') });
  assert.equal(driver.state.layer, 'L3');
  assert.equal(driver.state.asides.length, 1, 'the hook is still awaited');
  // After a restart the hook is asked again as it was: in the layer it was asked in, now sealed, which it reads as it was.
  const revived = new Driver(hooked);
  revived.state = fold(revived.actor.apply, revived.actor.initial, driver.log);
  const again = revived.send({ kind: 'Resumed', at: millis(9_000), unanswered: [asked.id] });
  assert.deepEqual(again.events, []);
  assert.deepEqual(again.effects, [asked]);
});

test('D4.4: mail that reopens a completed root goes on with its user turn: the bound on model turns per user turn holds over every turn a child\'s messages open', () => {
  const driver = new Driver({ ...params, bounds: { ...params.bounds, modelTurnsPerUserTurn: count(3) } });
  driver.user('Delegate.');
  spawnChild(driver, 'c1', brief());
  driver.reply([text('Started a helper.')]);
  assert.ok(driver.state.phase.kind === 'Stopped' && driver.state.phase.reason.kind === 'Completed');
  assert.equal(driver.state.counters.userTurns, 1);
  assert.equal(driver.state.counters.modelTurnsThisUserTurn, 2);

  // The child writes; the root's turn reopens, with its count of model turns as it was.
  driver.send({ kind: 'Mail', at: driver.at(), from: actorId('main.1'), body: { kind: 'Text', text: 'ping' } });
  assert.equal(driver.state.counters.userTurns, 1, 'mail is not a user turn');
  assert.equal(driver.state.counters.modelTurnsThisUserTurn, 2);
  driver.reply([text('Nothing yet.')]);
  assert.equal(driver.state.counters.modelTurnsThisUserTurn, 3);

  // A second message: the third model turn was the last this user turn allows.
  const woke = driver.send({ kind: 'Mail', at: driver.at(), from: actorId('main.1'), body: { kind: 'Text', text: 'ping again' } });
  assert.equal(effectsOf(woke.effects, 'CallModel').length, 0, 'no model turn past the bound');
  assert.deepEqual(driver.state.phase, { kind: 'Stopped', reason: { kind: 'LimitReached', bound: 'ModelTurnsPerUserTurn' } });

  // The user's next message starts a user turn of its own.
  driver.user('Go on.');
  assert.equal(driver.state.counters.userTurns, 2);
  assert.equal(driver.state.counters.modelTurnsThisUserTurn, 0);
});

test('R1, 20.8: a plan\'s workflow and each task it hands on count against spawnsPerAgent; tasks past the bound are not handed on', () => {
  const planTool = descriptor('plan');
  const planner = parameters({ role: leadRole({ tools: [...lead.tools, planTool.name] }), catalogue: [lead, reader], tools: [...tools, planTool] });
  const small = { tokens: tokens(1_000), spend: usd(1_000), wallMs: count(60_000) };
  const task = (id: string) => ({ id: must(NodeId.parse(id)), text: id, after: [], work: { kind: 'Delegated', brief: brief({ budget: small }), base: { kind: 'Planner' }, retries: count(0), cancelled: false } }) as const;
  const planOf = (ids: readonly [string, ...string[]]) => ({ tasks: [task(ids[0]), ...ids.slice(1).map(task)] as const, concurrency: count(ids.length), budget: { tokens: tokens(100_000), spend: usd(2_000_000), wallMs: count(600_000) } });

  // Four agents allowed: the workflow and three tasks.
  const fits = new Driver({ ...planner, bounds: { ...planner.bounds, spawnsPerAgent: count(4) } });
  fits.user('plan it');
  fits.reply([use('c1', { kind: 'Plan', tool: planTool.name, plan: planOf(['a', 'b', 'c']) })]);
  const handed = fits.fs(fits.last('WorkspaceOp').id, { kind: 'Snapshotted', sealed: layer('L1'), opened: layer('L2') });
  assert.ok(handed.events.some((event) => event.kind === 'plan_released'));
  assert.equal(fits.state.counters.spawns + fits.state.counters.delegated, 4);

  const over = new Driver({ ...planner, bounds: { ...planner.bounds, spawnsPerAgent: count(3) } });
  over.user('plan it');
  const asked = over.reply([use('c1', { kind: 'Plan', tool: planTool.name, plan: planOf(['a', 'b', 'c']) })]);
  assert.equal(effectsOf(asked.effects, 'WorkspaceOp').length, 0, 'nothing is handed on');
  assert.deepEqual(over.state.phase, { kind: 'Stopped', reason: { kind: 'LimitReached', bound: 'SpawnsPerAgent' } });
});

test('R1, 20.8: a workflow counts as one agent and each of its nodes as another', () => {
  const small = { tokens: tokens(1_000), spend: usd(1_000), wallMs: count(60_000) };
  const node = (id: string) => ({ id: must(NodeId.parse(id)), brief: brief({ budget: small }), inputs: [], base: { kind: 'Start' as const }, retries: count(0) });
  const a = node('a');
  const parsed = parseWorkflow({ nodes: [a, node('b')], edges: [], inputs: [], results: [a.id], onFailure: 'cancel_running', concurrency: count(2), budget: { tokens: tokens(10_000), spend: usd(10_000), wallMs: count(600_000) }, plan: false });
  assert.ok(parsed.ok);
  const workflow = parsed.value;
  const flowTool = descriptor('workflow');
  const flows = parameters({ role: leadRole({ tools: [...lead.tools, flowTool.name] }), catalogue: [lead, reader], tools: [...tools, flowTool] });
  const over = new Driver({ ...flows, bounds: { ...flows.bounds, spawnsPerAgent: count(2) } });
  over.user('run it');
  over.reply([use('c1', { kind: 'SpawnWorkflow', tool: flowTool.name, workflow })]);
  assert.deepEqual(over.state.phase, { kind: 'Stopped', reason: { kind: 'LimitReached', bound: 'SpawnsPerAgent' } });

  const fits = new Driver({ ...flows, bounds: { ...flows.bounds, spawnsPerAgent: count(3) } });
  fits.user('run it');
  fits.reply([use('c1', { kind: 'SpawnWorkflow', tool: flowTool.name, workflow })]);
  assert.equal(fits.state.counters.delegated, 2, 'its nodes are counted when it is asked for');
  fits.fs(fits.last('WorkspaceOp').id, { kind: 'Snapshotted', sealed: layer('L1'), opened: layer('L2') });
  assert.equal(fits.state.counters.spawns + fits.state.counters.delegated, 3);
  // A further spawn is past the bound.
  fits.reply([use('c2', spawn(brief()))]);
  assert.deepEqual(fits.state.phase, { kind: 'Stopped', reason: { kind: 'LimitReached', bound: 'SpawnsPerAgent' } });
});

test('K6, K7, MA3: a halt the shell decides reports on the agent\'s behalf, in effects committed with it', () => {
  // A root with a running child: the child is cancelled, the directory records the end, and nobody is mailed.
  const root = new Driver(params);
  root.user('delegate');
  spawnChild(root, 'c1', brief());
  const fault = { kind: 'CoreFault', detail: 'the core threw' } as const;
  const rootHalt = agentHalt(params, root.state, 30, millis(9), fault, []);
  assert.deepEqual(rootHalt.events, [{ kind: 'stopped', seq: 30, at: 9, reason: fault }]);
  assert.ok(rootHalt.effects.every((effect) => effect.mode === 'Detached' && effect.id.startsWith('main#30:')));
  assert.deepEqual(
    rootHalt.effects.map((effect) => (effect.body.kind === 'SendMail' ? `${effect.body.body.kind} ${effect.body.to}` : effect.body.kind === 'RecordLink' && effect.body.record.kind === 'State' ? `State ${effect.body.record.state}` : effect.body.kind)),
    ['State CoreFault', 'Cancel main.1'],
  );

  // A delegated agent: its parent is told it failed, and a child its state does not record is cancelled and counted.
  const child = childParameters(params, actorId('main.1'), brief(), layer('C1'), 1, params.self, [], CONFIGURED_DECISIONS);
  assert.ok(child.ok);
  const delegated = new Driver(child.value);
  delegated.send({ kind: 'Resumed', at: delegated.at(), unanswered: [] });
  const lost = { kind: 'RecoveryFailed', detail: 'recovery failed 4 times at event 3' } as const;
  const halt = agentHalt(child.value, delegated.state, 4, millis(9), lost, [{ id: actorId('main.1.1'), tokens: 700, spend: 3 }]);
  const mail = halt.effects.flatMap((effect) => (effect.body.kind === 'SendMail' ? [effect.body] : []));
  assert.deepEqual(mail.map((body) => `${body.body.kind} ${body.to}`), ['Cancel main.1.1', 'TaskResult main']);
  const report = mail[1]?.body;
  assert.ok(report?.kind === 'TaskResult');
  assert.deepEqual(report.result.outcome, { kind: 'Failed', reason: 'the agent was halted: recovery failed 4 times at event 3' });
  const c = delegated.state.counters;
  assert.equal(report.result.tokens, c.tokens + c.reservedTokens + 700);
  assert.equal(report.result.spend, c.spend + c.reservedSpend + 3);
});
