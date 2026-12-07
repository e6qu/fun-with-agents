// A task ends when it is done or when the agent says it is blocked (Y1): no
// one is asked in between. A blocked end is the agent's own stop, with its
// reason; the stopping hooks may send it back, within the bound on stop
// denials, and input it has not seen keeps the turn going.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CONFIGURED_DECISIONS, assembleRequest, childParameters, describeInvocation, invocationHash, stopExchange } from '../src/index.ts';
import { Driver, actorId, blocked, count, hookAt, layer, leadRole, parameters, path, roleName, text, tokens, tool, usd, use, write } from './support.ts';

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

const REASON = 'The registry answers 401 to every install (tool result: "401 Unauthorized"), and the vendored copy is missing too.';

test('Y1: a blocked call ends the turn as blocked with its reason, once the round is done; the next message starts a new turn', () => {
  const driver = new Driver(parameters());
  driver.user('install the dependencies and run the tests');
  const out = driver.reply([text('I cannot go on.'), use('b1', blocked(REASON))]);
  assert.deepEqual(out.events.map((e) => e.kind), ['assistant_message', 'tool_call', 'tool_result', 'stopped']);
  assert.deepEqual(driver.state.phase, { kind: 'Stopped', reason: { kind: 'Blocked', detail: REASON } });
  const again = driver.user('the token is fixed now, try again');
  assert.ok(again.events.some((e) => e.kind === 'model_call'), 'the user may unblock it with the next message');
});

test('H6: a stopping hook is told the stop is a blocked one; its denial sends the agent back, within the bound on stop denials', () => {
  const driver = new Driver(parameters({ hooks: [hookAt('blocked-check', 'BeforeStop')] }));
  driver.user('go');
  const asked = driver.reply([use('b1', blocked(REASON))]);
  assert.deepEqual(asked.events.map((e) => e.kind), ['assistant_message', 'tool_call', 'tool_result', 'hook_call']);
  const hookRun = driver.last('RunHook');
  assert.ok(hookRun.body.kind === 'RunHook' && hookRun.body.event.point === 'BeforeStop');
  assert.equal(hookRun.body.event.reason, 'Blocked');
  const deny = () =>
    driver.send({ kind: 'HookVerdict', at: driver.at(), effect: driver.last('RunHook').id, answer: { kind: 'Verdict', verdict: { kind: 'Deny', reason: 'try the vendored copy first' } }, decision: { kind: 'NoDecision' }, ahead: [], egress: [] });
  const first = deny();
  assert.deepEqual(first.events.map((e) => e.kind), ['hook_verdict', 'model_call'], 'the agent is sent back to work');
  assert.match(JSON.stringify(request(driver).items), /try the vendored copy first/);
  // Sent back, it works on; a blocked call later ends the turn again, through the same hook.
  driver.reply([use('w1', write('/workspace/notes.md', 'tried'))]);
  driver.fs(driver.last('WorkspaceOp').id, { kind: 'Written', change: { kind: 'DirectoryAdded', path: path('/workspace/notes') } });
  driver.reply([use('b2', blocked(`${REASON} The vendored copy is absent: ls shows no vendor directory.`))]);
  const passed = driver.send({ kind: 'HookVerdict', at: driver.at(), effect: driver.last('RunHook').id, answer: { kind: 'Verdict', verdict: { kind: 'Allow' } }, decision: { kind: 'NoDecision' }, ahead: [], egress: [] });
  assert.deepEqual(passed.events.map((e) => e.kind), ['hook_verdict', 'stopped']);
  assert.equal(driver.state.phase.kind === 'Stopped' && driver.state.phase.reason.kind, 'Blocked');
});

test('H6, R1: a hook that always denies a blocked end cannot keep the turn alive', () => {
  const driver = new Driver(parameters({ hooks: [hookAt('blocked-check', 'BeforeStop')] }));
  driver.user('go');
  const deny = () =>
    driver.send({ kind: 'HookVerdict', at: driver.at(), effect: driver.last('RunHook').id, answer: { kind: 'Verdict', verdict: { kind: 'Deny', reason: 'no' } }, decision: { kind: 'NoDecision' }, ahead: [], egress: [] });
  for (let i = 1; i <= 2; i++) {
    driver.reply([use(`b${i}`, blocked(`${REASON} (${i})`))]);
    deny();
  }
  driver.reply([use('b3', blocked(`${REASON} (3)`))]);
  const third = deny();
  assert.deepEqual(third.events.map((e) => e.kind), ['hook_verdict', 'limit_reached', 'stopped']);
  assert.deepEqual(driver.state.phase, { kind: 'Stopped', reason: { kind: 'LimitReached', bound: 'StopDenialsPerUserTurn' } });
});

test('A2: a message the model has not seen keeps a blocked turn going: the user may have just unblocked it', () => {
  const driver = new Driver(parameters());
  driver.user('go');
  driver.user('the token is in /workspace/.npmrc now');
  const out = driver.reply([use('b1', blocked(REASON))]);
  assert.ok(out.events.some((e) => e.kind === 'model_call'), 'the model is asked again, with the new message');
  assert.equal(out.events.some((e) => e.kind === 'stopped'), false);
  assert.match(JSON.stringify(request(driver).items), /the token is in \/workspace\/\.npmrc now/);
});

test('Y1: a program cannot end the task: a blocked call from code is denied', () => {
  const driver = new Driver(parameters());
  driver.user('go');
  driver.reply([use('c1', { kind: 'Exec', tool: tool('run_code'), program: { kind: 'JavaScript', code: 'await tools.blocked({ reason: "x" })' } })]);
  const run = driver.last('WorkspaceOp');
  assert.ok(run.body.kind === 'WorkspaceOp' && run.body.op.kind === 'Exec');
  const out = driver.send({ kind: 'WorkspaceResult', at: driver.at(), effect: run.id, body: { kind: 'HostCall', index: 0, invocation: blocked('from code'), argHash: invocationHash(blocked('from code')) } });
  const denied = out.events.find((e) => e.kind === 'policy_denied');
  assert.deepEqual(denied?.kind === 'policy_denied' && denied.denial, { kind: 'NotFromCode', tool: 'blocked' });
});

test('MA5, MA12: a delegated task that ends as blocked fails at once, its checks not run, and its parent is told the reason', () => {
  const lead = leadRole();
  const reader = leadRole({ name: roleName('reader') });
  const params = parameters({ role: lead, catalogue: [lead, reader] });
  const child = childParameters(
    params,
    actorId('main.1'),
    {
      role: { role: roleName('reader'), withoutTools: [], extraInstructions: '' },
      objective: 'Read the release notes.',
      context: [{ kind: 'File', path: path('/workspace/NOTES.md') }],
      boundaries: { kind: 'ReadOnly' },
      output: { kind: 'String' },
      acceptance: [{ kind: 'ModelJudged', name: 'complete', criterion: 'Lists every breaking change.' }],
      stepCap: count(5),
      budget: { tokens: tokens(50_000), spend: usd(1_000_000), wallMs: count(60_000) },
    },
    layer('C1'),
    1,
    params.self,
    [],
    CONFIGURED_DECISIONS,
  );
  assert.ok(child.ok);
  const driver = new Driver(child.value);
  driver.send({ kind: 'Resumed', at: driver.at(), unanswered: [] });
  const ended = driver.reply([use('b1', blocked(REASON))]);
  // A blocked end claims nothing is finished: no acceptance check is put to a judge before it.
  assert.deepEqual(ended.events.map((e) => e.kind), ['assistant_message', 'tool_call', 'tool_result', 'stopped']);
  const mail = ended.effects.find((e) => e.body.kind === 'SendMail');
  assert.ok(mail?.body.kind === 'SendMail' && mail.body.body.kind === 'TaskResult');
  assert.deepEqual(mail.body.body.result.outcome, { kind: 'Failed', reason: `Blocked: ${REASON}` });
});

test('DM6: the state a stopping question sees holds the blocked reason as the answer', () => {
  const driver = new Driver(parameters());
  driver.user('install and test');
  driver.reply([text('Trying the registry.'), use('b1', blocked(REASON))]);
  const exchange = stopExchange({ kind: 'Root' }, driver.log);
  assert.equal(exchange.request, 'install and test');
  assert.equal(exchange.answer, `blocked: ${REASON}`);
  assert.equal(describeInvocation(blocked(REASON)), `end the task as blocked: ${REASON}`);
});
