// The pure parts of the hooks of 26.4: matching by glob, role and host, the
// verdict a command hook's exit status gives, what a rewrite must be to be
// taken, and the core's own handling of the new points and answers.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ANY_FILTER, CONFIGURED_DECISIONS, HostName, ToolPattern, commandVerdict, fold, globMatches, hooksAt, judgeHookAnswer, textPayload } from '../src/index.ts';
import type { HookAnswer, HookDefinition, HookPoint } from '../src/index.ts';
import { Driver, count, hook, hookAt, millis, must, parameters, path, read, roleName, text, use, write } from './support.ts';

test('26.4: a tool glob matches a whole name, * any run of characters and ? one character', () => {
  const cases: readonly (readonly [string, string, boolean])[] = [
    ['write_file', 'write_file', true],
    ['write_file', 'write_files', false],
    ['write_*', 'write_file', true],
    ['write_*', 'write_', true],
    ['write_*', 'read_file', false],
    ['*_file', 'read_file', true],
    ['*', 'anything', true],
    ['make_di?', 'make_dir', true],
    ['make_di?', 'make_di', false],
    ['*o*o*', 'memory_todo', true],
    ['a*b*c', 'axxbyyc', true],
    ['a*b*c', 'axxbyy', false],
  ];
  for (const [pattern, name, expected] of cases) assert.equal(globMatches(pattern, name), expected, `${pattern} ~ ${name}`);
});

test('26.4: the core picks the hooks of a point by tool glob, role and host, in declared order', () => {
  const any = { kind: 'Any' } as const;
  const hooks: HookDefinition[] = [
    { name: hook('writes'), kind: 'Program', points: ['BeforeToolCall'], filter: { tools: { kind: 'Only', values: [must(ToolPattern.parse('write_*'))] }, roles: any, hosts: any, stops: any, paths: any, prompts: 'All' } },
    { name: hook('implementers'), kind: 'Program', points: ['BeforeToolCall'], filter: { tools: any, roles: { kind: 'Only', values: [roleName('implementer')] }, hosts: any, stops: any, paths: any, prompts: 'All' } },
    { name: hook('one-host'), kind: 'Command', points: ['BeforeToolCall'], filter: { tools: any, roles: any, hosts: { kind: 'Only', values: [must(HostName.parse('blocked.example'))] }, stops: any, paths: any, prompts: 'All' } },
    hookAt('every', 'BeforeToolCall', 'UserPromptSubmit'),
  ];
  const names = (point: HookPoint, role: string, toolName: string | undefined, host: string | undefined): string[] =>
    hooksAt(hooks, point, {
      role: roleName(role),
      tool: toolName === undefined ? { kind: 'NoTool' } : { kind: 'Tool', name: toolName },
      host: host === undefined ? { kind: 'NoHost' } : { kind: 'Host', name: host },
      stop: { kind: 'NoStop' },
      written: [],
      firstPrompt: false,
    }).map((ref) => ref.hook);
  assert.deepEqual(names('BeforeToolCall', 'lead', 'write_file', undefined), ['writes', 'every']);
  assert.deepEqual(names('BeforeToolCall', 'implementer', 'read_file', undefined), ['implementers', 'every']);
  assert.deepEqual(names('BeforeToolCall', 'lead', 'web_fetch', 'blocked.example'), ['one-host', 'every']);
  assert.deepEqual(names('BeforeToolCall', 'lead', 'web_fetch', 'open.example'), ['every']);
  // A point with no tool is reached only by hooks that name none.
  assert.deepEqual(names('UserPromptSubmit', 'lead', undefined, undefined), ['every']);
});

test('27.4: a hook may be kept to a kind of stop, to calls that write a path matching a glob, or to the message that opens the session', () => {
  const hooks: HookDefinition[] = [
    { name: hook('blocked-check'), kind: 'Decision', points: ['BeforeStop'], filter: { ...ANY_FILTER, stops: { kind: 'Only', values: ['Blocked'] } } },
    { name: hook('answer-check'), kind: 'Decision', points: ['BeforeStop'], filter: { ...ANY_FILTER, stops: { kind: 'Only', values: ['Completed'] } } },
    { name: hook('ci-files'), kind: 'Decision', points: ['BeforeToolCall'], filter: { ...ANY_FILTER, paths: { kind: 'Only', values: ['/workspace/.github/*', '*/package.json'] } } },
    { name: hook('reach'), kind: 'Decision', points: ['UserPromptSubmit'], filter: { ...ANY_FILTER, prompts: 'First' } },
    hookAt('every', 'BeforeStop', 'BeforeToolCall', 'UserPromptSubmit'),
  ];
  const at = (point: HookPoint, about: { stop?: 'Completed' | 'Blocked'; written?: string[]; firstPrompt?: boolean }): string[] =>
    hooksAt(hooks, point, {
      role: roleName('lead'),
      tool: point === 'BeforeToolCall' ? { kind: 'Tool', name: 'write_file' } : { kind: 'NoTool' },
      host: { kind: 'NoHost' },
      stop: about.stop === undefined ? { kind: 'NoStop' } : { kind: 'Stop', reason: about.stop },
      written: about.written ?? [],
      firstPrompt: about.firstPrompt ?? false,
    }).map((ref) => ref.hook);
  assert.deepEqual(at('BeforeStop', { stop: 'Blocked' }), ['blocked-check', 'every']);
  assert.deepEqual(at('BeforeStop', { stop: 'Completed' }), ['answer-check', 'every']);
  // `*` crosses `/`: a file deep under .github matches.
  assert.deepEqual(at('BeforeToolCall', { written: ['/workspace/.github/workflows/ci.yml'] }), ['ci-files', 'every']);
  assert.deepEqual(at('BeforeToolCall', { written: ['/workspace/packages/a/package.json', '/workspace/notes.md'] }), ['ci-files', 'every']);
  assert.deepEqual(at('BeforeToolCall', { written: ['/workspace/src/main.ts'] }), ['every']);
  assert.deepEqual(at('BeforeToolCall', {}), ['every'], 'a call that writes no file is not one a path filter is asked about');
  assert.deepEqual(at('UserPromptSubmit', { firstPrompt: true }), ['reach', 'every']);
  assert.deepEqual(at('UserPromptSubmit', { firstPrompt: false }), ['every'], 'a message that steers a task already set is not asked about');
});

test('27.4: the core tells the hooks which stop it is, which paths a call writes, and whether a message opens the session', () => {
  const hooks: HookDefinition[] = [
    { name: hook('blocked-check'), kind: 'Decision', points: ['BeforeStop'], filter: { ...ANY_FILTER, stops: { kind: 'Only', values: ['Blocked'] } } },
    { name: hook('ci-files'), kind: 'Decision', points: ['BeforeToolCall'], filter: { ...ANY_FILTER, paths: { kind: 'Only', values: ['*/.github/*'] } } },
    { name: hook('reach'), kind: 'Decision', points: ['UserPromptSubmit'], filter: { ...ANY_FILTER, prompts: 'First' } },
  ];
  const driver = new Driver(parameters({ hooks }));
  const first = driver.user('fix the build');
  assert.ok(first.events.some((e) => e.kind === 'hook_call' && e.hook.hook === 'reach'), 'the opening message is asked about');
  driver.send({ kind: 'HookVerdict', at: driver.at(), effect: driver.last('RunHook').id, answer: { kind: 'Verdict', verdict: { kind: 'Allow' } }, decision: { kind: 'NoDecision' }, ahead: [], egress: [] });
  const notes = driver.reply([use('w1', write('/workspace/notes.md', 'x'))]);
  assert.equal(notes.events.some((e) => e.kind === 'hook_call'), false, 'a write elsewhere is not asked about');
  driver.fs(driver.last('WorkspaceOp').id, { kind: 'Written', change: { kind: 'DirectoryAdded', path: path('/workspace/notes') } });
  const ci = driver.reply([use('w2', write('/workspace/.github/workflows/ci.yml', 'x'))]);
  assert.ok(ci.events.some((e) => e.kind === 'hook_call' && e.hook.hook === 'ci-files'));
  driver.send({ kind: 'HookVerdict', at: driver.at(), effect: driver.last('RunHook').id, answer: { kind: 'Verdict', verdict: { kind: 'Allow' } }, decision: { kind: 'NoDecision' }, ahead: [], egress: [] });
  driver.fs(driver.last('WorkspaceOp').id, { kind: 'Written', change: { kind: 'DirectoryAdded', path: path('/workspace/.github/workflows') } });
  const done = driver.reply([text('Done.')]);
  assert.equal(done.events.some((e) => e.kind === 'hook_call'), false, 'a completed end is not what the blocked check is asked about');
  assert.equal(driver.state.phase.kind === 'Stopped' && driver.state.phase.reason.kind, 'Completed');
  const steer = driver.user('also update the docs');
  assert.equal(steer.events.some((e) => e.kind === 'hook_call' && e.hook.hook === 'reach'), false, 'a later message is not');
});

test('D52, H4: a command hook\'s exit status is its verdict: 0 allows with its output as context, 2 denies with its stderr, anything else is a failure', () => {
  const ran = (code: number, stdout = '', stderr = ''): Extract<HookAnswer, { kind: 'Ran' }> => ({ kind: 'Ran', end: { kind: 'Exited', code }, stdout: textPayload(stdout), stderr: textPayload(stderr), changes: [] });
  assert.deepEqual(commandVerdict('BeforeToolCall', ran(0)), { kind: 'Verdict', verdict: { kind: 'Allow' } });
  assert.deepEqual(commandVerdict('BeforeToolCall', ran(0, ' checked \n')), { kind: 'Verdict', verdict: { kind: 'AddContext', text: 'checked' } });
  assert.deepEqual(commandVerdict('BeforeToolCall', ran(2, 'ignored', 'not this file\n')), { kind: 'Verdict', verdict: { kind: 'Deny', reason: 'not this file' } });
  assert.deepEqual(commandVerdict('BeforeStop', ran(2)), { kind: 'Verdict', verdict: { kind: 'Deny', reason: 'the hook command exited with status 2' } });
  // After a call nothing can be denied: what it says on stderr is context, as the other harness gives it.
  assert.deepEqual(commandVerdict('AfterToolCall', ran(2, '', 'the file is long')), { kind: 'Verdict', verdict: { kind: 'AddContext', text: 'the file is long' } });
  assert.deepEqual(commandVerdict('BeforeToolCall', ran(1, '', 'broken')), { kind: 'Failed', detail: 'the command exited with status 1: broken' });
  const over: Extract<HookAnswer, { kind: 'Ran' }> = { ...ran(0), end: { kind: 'LimitExceeded', limit: 'Output' } };
  assert.deepEqual(commandVerdict('BeforeToolCall', over), { kind: 'Failed', detail: 'the command went over its Output limit' });
  assert.deepEqual(judgeHookAnswer('BeforeToolCall', ran(1)), { kind: 'Broken', detail: 'the command exited with status 1' });
  assert.deepEqual(judgeHookAnswer('BeforeToolCall', ran(2, '', 'no')), { kind: 'Deny', reason: 'no' });
});

test('D51: a rewrite is taken only before a call, only of the same tool, and only when its arguments parse', () => {
  const original = write('/workspace/a.txt', 'a');
  const rewritten = write('/workspace/notes/a.txt', 'a');
  const answer = (into: typeof original): HookAnswer => ({ kind: 'Rewritten', reason: 'kept together', arguments: textPayload('{}'), original, rewritten: into });
  assert.deepEqual(judgeHookAnswer('BeforeToolCall', answer(rewritten)), { kind: 'Rewrite', invocation: rewritten, reason: 'kept together' });
  assert.deepEqual(judgeHookAnswer('AfterToolCall', answer(rewritten)), { kind: 'Broken', detail: 'a hook at AfterToolCall may not rewrite a call' });
  assert.equal(judgeHookAnswer('BeforeToolCall', answer(read('/workspace/a.txt'))).kind, 'Broken');
  const invalid = { kind: 'Invalid', tool: 'write_file', args: textPayload('{}'), problem: '$.content: expected text' } as const;
  assert.deepEqual(judgeHookAnswer('BeforeToolCall', answer(invalid)), { kind: 'Broken', detail: 'the rewritten arguments do not parse: $.content: expected text' });
});

test('D52: a command hook is a RunHookCommand effect, run as the agent in its layer under its role\'s program limits', () => {
  const definition: HookDefinition = { ...hookAt('guard', 'BeforeToolCall'), kind: 'Command' };
  const driver = new Driver(parameters({ hooks: [definition] }));
  driver.user('go');
  driver.reply([text('writing'), use('c1', write('/workspace/b', 'x'))]);
  const effect = driver.last('RunHookCommand');
  assert.ok(effect.body.kind === 'RunHookCommand');
  assert.equal(effect.body.hook, 'guard');
  assert.equal(effect.body.event.point, 'BeforeToolCall');
  assert.equal(effect.body.request.layer, driver.state.layer, 'it runs in the agent\'s own layer');
  driver.send({
    kind: 'HookVerdict',
    at: driver.at(),
    effect: effect.id,
    answer: { kind: 'Ran', end: { kind: 'Exited', code: 2 }, stdout: textPayload(''), stderr: textPayload('no writes'), changes: [] },
    decision: { kind: 'NoDecision' },
    ahead: [],
    egress: [],
  });
  const denied = driver.log.find((event) => event.kind === 'policy_denied');
  assert.ok(denied?.kind === 'policy_denied' && denied.denial.kind === 'HookDenied' && denied.denial.reason === 'no writes');
  assert.equal(driver.effects.some((each) => each.body.kind === 'WorkspaceOp' && each.body.op.kind === 'Fs'), false, 'the write never ran');
});

test('26.4: a message waits on its UserPromptSubmit hooks beside the main line; a denial at rest stops the agent and the model is not asked', () => {
  const driver = new Driver(parameters({ hooks: [hookAt('screen', 'UserPromptSubmit')] }));
  driver.user('a key: -----BEGIN PRIVATE KEY-----');
  const asked = driver.last('RunHook');
  assert.ok(asked.body.kind === 'RunHook' && asked.body.event.point === 'UserPromptSubmit');
  assert.equal(driver.state.asides.length, 1);
  assert.equal(driver.log.some((event) => event.kind === 'user_message'), false);
  driver.send({ kind: 'HookVerdict', at: driver.at(), effect: asked.id, answer: { kind: 'Verdict', verdict: { kind: 'Deny', reason: 'it holds a key' } }, decision: { kind: 'NoDecision' }, ahead: [], egress: [] });
  assert.equal(driver.state.asides.length, 0);
  assert.deepEqual(driver.state.phase, { kind: 'Stopped', reason: { kind: 'Failed', detail: 'the message was refused by hook "screen": it holds a key' } });
  assert.equal(driver.effects.some((each) => each.body.kind === 'CallModel'), false);
});

test('26.4, 30.4: after a refused first message, the next message or goal opens the first turn: the conversation is recorded and the session-start hooks run', () => {
  for (const next of ['Message', 'Goal'] as const) {
    const driver = new Driver(parameters({ hooks: [hookAt('screen', 'UserPromptSubmit'), hookAt('start', 'SessionStart')] }));
    driver.user('a key: -----BEGIN PRIVATE KEY-----');
    driver.send({ kind: 'HookVerdict', at: driver.at(), effect: driver.last('RunHook').id, answer: { kind: 'Verdict', verdict: { kind: 'Deny', reason: 'it holds a key' } }, decision: { kind: 'NoDecision' }, ahead: [], egress: [] });
    assert.equal(driver.state.phase.kind, 'Stopped');
    let opened;
    if (next === 'Message') {
      driver.user('no key this time');
      opened = driver.send({ kind: 'HookVerdict', at: driver.at(), effect: driver.last('RunHook').id, answer: { kind: 'Verdict', verdict: { kind: 'Allow' } }, decision: { kind: 'NoDecision' }, ahead: [], egress: [] });
    } else {
      opened = driver.send({ kind: 'UserGoal', at: driver.at(), priority: 'Next', goal: { objective: 'Do it.', acceptance: [{ kind: 'ModelJudged', name: 'done', criterion: 'It is done.' }] } });
    }
    const conversation = opened.effects.filter((each) => each.body.kind === 'RecordLink' && each.body.record.kind === 'Conversation');
    assert.equal(conversation.length, 1, `${next}: the conversation is recorded`);
    const start = driver.last('RunHook');
    assert.ok(start.body.kind === 'RunHook' && start.body.event.point === 'SessionStart', `${next}: the session-start hooks run`);
    assert.equal(driver.state.counters.userTurns, 1);
  }
});

test('8.6, 27.4, 27.7: a decision hook left unanswered by a restart is asked again as it was asked, after the user changed the decision settings', () => {
  const decision = (name: string): HookDefinition => ({ ...hookAt(name, 'BeforeToolCall'), kind: 'Decision' });
  const params = parameters({ hooks: [decision('first'), decision('second')], decisions: { kind: 'On', deadlineMs: count(5_000) } });
  const driver = new Driver(params);
  driver.user('go');
  driver.reply([use('c1', write('/workspace/b', 'x'))]);
  const asked = driver.last('RunHook');
  assert.ok(asked.body.kind === 'RunHook' && asked.body.hook === 'first');
  assert.deepEqual(asked.body.alongside, ['second'], 'the next decision hook at the point goes in the same request');
  assert.equal(asked.deadlineMs, 6_000, 'a decision hook has the hook deadline and the decision service\'s');
  // The user turns both hooks off before the answer comes, and the session restarts.
  driver.send({ kind: 'DecisionSettingsChanged', at: driver.at(), settings: { ...CONFIGURED_DECISIONS, off: [hook('first'), hook('second')] } });
  const revived = new Driver(params);
  revived.state = fold(revived.actor.apply, revived.actor.initial, driver.log);
  const again = revived.send({ kind: 'Resumed', at: millis(9_000), unanswered: [asked.id] });
  assert.deepEqual(again.events, []);
  assert.deepEqual(again.effects, [asked], 'the same request, with the same hooks alongside and the same deadline');
});

test('a later prompt waits for the current submit hook, and an unavailable decision ends its own turn', () => {
  const driver = new Driver(parameters({ hooks: [hookAt('screen', 'UserPromptSubmit')] }));
  for (const prompt of ['one', 'two']) {
    driver.user(prompt, 'Later');
    assert.equal(driver.actor.accepts(driver.state, 'Later'), false);
    const end = driver.send({ kind: 'HookVerdict', at: driver.at(), effect: driver.last('RunHook').id, answer: { kind: 'Unavailable', detail: 'offline' }, decision: { kind: 'NoDecision' }, ahead: [], egress: [] });
    assert.deepEqual(end.events.map((event) => event.kind), ['hook_verdict', 'stopped']);
    assert.equal(driver.actor.accepts(driver.state, 'Later'), true);
  }
  assert.equal(driver.effects.some((effect) => effect.body.kind === 'CallModel'), false);
});

test('stopping a prompt during submission prevents a late allow from starting the model', () => {
  const driver = new Driver(parameters({ hooks: [hookAt('screen', 'UserPromptSubmit')] }));
  driver.user('pending');
  const effect = driver.last('RunHook').id;
  driver.send({ kind: 'StopRequested', at: driver.at() });
  assert.deepEqual(driver.state.phase, { kind: 'Stopped', reason: { kind: 'UserStopped' } });
  assert.deepEqual(driver.state.asides, []);
  const late = driver.send({ kind: 'HookVerdict', at: driver.at(), effect, answer: { kind: 'Verdict', verdict: { kind: 'Allow' } }, decision: { kind: 'NoDecision' }, ahead: [], egress: [] });
  assert.equal(late.events[0]?.kind === 'error' && late.events[0].error.kind, 'LateAnswer');
  assert.equal(driver.effects.some((item) => item.body.kind === 'CallModel'), false);
  assert.deepEqual(fold(driver.actor.apply, driver.actor.initial, driver.log), driver.state);
});
