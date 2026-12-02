// The hooks of 26.4 with real components and a scripted model: the points
// beside the main line (a user message, a child's end, a compaction that has
// happened, the session's end, a turn's end), matchers by tool glob, role and
// host, a program hook that rewrites a call (D51), and command hooks run in
// the realm as the agent (D52).

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { AgentEvent, HookPoint } from '@fwa/core';
import { agentProcess } from '@fwa/host-node/testing';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProvider, scriptedProviderByAgent } from '../src/index.ts';
import type { ScriptedReply } from '../src/index.ts';
import type { Opened } from './support.ts';
import { log, mainState, open, readFile, settled, tempDirectory, toolResults, untilKilled } from './support.ts';

const COMPLETED = { kind: 'Stopped', reason: { kind: 'Completed' } };
const ANY = { kind: 'Any' };
const ANY_FILTER = { tools: ANY, roles: ANY, hosts: ANY };

function program(name: string, points: readonly HookPoint[], source: string, filter: object = ANY_FILTER): object {
  return { kind: 'Program', name, points, filter, source };
}

function command(name: string, points: readonly HookPoint[], line: string, filter: object = ANY_FILTER): object {
  return { kind: 'Command', name, points, filter, command: line, timeout: { kind: 'RoleLimit' } };
}

function configWith(hooks: readonly object[], change: (config: ReturnType<typeof JSON.parse>) => void = () => undefined): string {
  const config = JSON.parse(exampleConfig({ ...DEFAULT_EXAMPLE, memory: 'NoMemory', extraHooks: hooks }));
  change(config);
  return JSON.stringify(config);
}

/**
 * Waits until the agent has stopped and no hook beside the main line is still out. A message sent to a stopped agent
 * waits on its UserPromptSubmit hooks while the phase is still Stopped, so a stop alone is not the end of a turn.
 */
async function quiet(opened: Opened): Promise<void> {
  const started = Date.now();
  for (;;) {
    await settled(opened);
    if (mainState(opened).asides.length === 0) return;
    if (Date.now() - started > 30_000) throw new Error('the hooks beside the main line never answered');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Sends a message to the main agent and waits for the stop it leads to; a stopped agent is already stopped. */
async function turn(opened: Opened, text: string): Promise<void> {
  const stops = (): number => log(opened).filter((event) => event.kind === 'stopped').length;
  const before = stops();
  opened.session.send(text, 'Next');
  const started = Date.now();
  while (stops() === before) {
    if (Date.now() - started > 60_000) throw new Error('the message led to no stop');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await quiet(opened);
}

function notes(items: readonly { readonly kind: string }[]): string[] {
  return items.flatMap((item) => ('text' in item && item.kind === 'Note' && typeof item.text === 'string' ? [item.text] : []));
}

type HookCall = Extract<AgentEvent, { kind: 'hook_call' }>;
type HookVerdictEvent = Extract<AgentEvent, { kind: 'hook_verdict' }>;

function hookCalls(events: readonly AgentEvent[]): HookCall[] {
  return events.flatMap((event) => (event.kind === 'hook_call' ? [event] : []));
}

function hookVerdicts(events: readonly AgentEvent[], hook: string): HookVerdictEvent[] {
  return events.flatMap((event) => (event.kind === 'hook_verdict' && event.hook.hook === hook ? [event] : []));
}

// --- the new points --------------------------------------------------------------------------

const NO_KEYS = program(
  'no-keys',
  ['UserPromptSubmit'],
  "return event.text.includes('PRIVATE KEY') ? { kind: 'Deny', reason: 'the message holds a key' } : { kind: 'AddContext', text: 'checked: ' + event.text.length + ' characters' };",
);

test('26.4: a UserPromptSubmit hook sees a message before the agent does; a denial at rest refuses it and nothing is asked of the model; what it adds is in the turn', async () => {
  const scripted = scriptedProvider('anthropic', [reply(say('Hello.'))]);
  const opened = await open(tempDirectory('hook-prompt'), configWith([NO_KEYS]), scripted.provider);
  try {
    await turn(opened, 'here is my -----BEGIN PRIVATE KEY----- ...');
    const refused = mainState(opened).phase;
    assert.ok(refused.kind === 'Stopped' && refused.reason.kind === 'Failed');
    assert.match(refused.reason.detail, /^the message was refused by hook "no-keys": the message holds a key$/);
    assert.equal(scripted.requests.length, 0, 'the model was never asked');
    assert.equal(log(opened).some((event) => event.kind === 'user_message'), false, 'the refused message never reached the agent');

    await turn(opened, 'Say hello.');
    assert.deepEqual(mainState(opened).phase, COMPLETED);
    const events = log(opened);
    const kinds = events.map((event) => event.kind);
    const message = kinds.indexOf('user_message');
    const verdicts = hookVerdicts(events, 'no-keys');
    assert.equal(verdicts.length, 2);
    assert.ok(events.indexOf(verdicts[1]!) < message, 'the hook answered before the message reached the agent');
    const call = hookCalls(events).find((event) => event.hook.hook === 'no-keys' && event.event.point === 'UserPromptSubmit' && event.event.text === 'Say hello.');
    assert.ok(call !== undefined && call.site.kind === 'Aside' && call.site.then.kind === 'Deliver');
    assert.deepEqual(notes(scripted.requests[0]!.items), ['[the previous turn was stopped: Failed]', '[hook no-keys] checked: 10 characters']);
  } finally {
    await opened.workspace.terminate();
  }
});

test('26.4: every turn end is a Notification; a stop nothing can resume is also a SessionEnd; a failed hook beside the main line does not stop a stopped agent again (H4)', async () => {
  const hooks = [
    program('turn-ended', ['Notification', 'SessionEnd'], "return { kind: 'AddContext', text: event.point + ' ' + event.reason };"),
    program('breaks-after-model', ['AfterModelCall'], "if (event.text === 'second') throw new Error('boom'); return { kind: 'Allow' };"),
    program('broken-notice', ['Notification'], "throw new Error('cannot say');"),
  ];
  const scripted = scriptedProvider('anthropic', [reply(say('first')), reply(say('second'))]);
  const opened = await open(tempDirectory('hook-end'), configWith(hooks), scripted.provider);
  try {
    await turn(opened, 'One.');
    assert.deepEqual(mainState(opened).phase, COMPLETED, 'a broken hook told of a stop leaves the stop as it was');
    await turn(opened, 'Two.');
    const phase = mainState(opened).phase;
    assert.ok(phase.kind === 'Stopped' && phase.reason.kind === 'HookFailed' && phase.reason.hook === 'breaks-after-model');

    const events = log(opened);
    const told = hookCalls(events).filter((event) => event.hook.hook === 'turn-ended').map((event) => [event.event.point, 'reason' in event.event ? event.event.reason : '']);
    assert.deepEqual(told, [
      ['Notification', 'Completed'],
      ['Notification', 'HookFailed'],
      ['SessionEnd', 'HookFailed'],
    ]);
    assert.ok(hookCalls(events).every((event) => event.hook.hook !== 'turn-ended' || event.site.kind === 'Aside'));
    // The first turn's notice is in the second turn's context; the broken hook is an error in the log.
    assert.deepEqual(notes(scripted.requests[1]!.items), ['[hook turn-ended] Notification Completed']);
    const failures = events.flatMap((event) => (event.kind === 'error' && event.error.kind === 'HookFailed' ? [event.error.hook] : []));
    assert.deepEqual(failures, ['broken-notice', 'breaks-after-model', 'broken-notice']);
  } finally {
    await opened.workspace.terminate();
  }
});

test('26.4: a SubagentStop hook is told of a child that has ended, once its report is in, and what it adds reaches the parent', async () => {
  const brief = {
    role: 'implementer',
    objective: 'Say that the task is done.',
    context: [{ kind: 'Note', text: 'Nothing to change.' }],
    boundaries: { kind: 'WriteScope', paths: ['/workspace/lib'] },
    output: { kind: 'Text' },
    acceptance: [{ kind: 'Executable', name: 'nothing', language: 'Python', code: 'pass' }],
    step_cap: 4,
    budget: { tokens: 100000, spend_micro_usd: 2000000, wall_ms: 120000 },
  };
  const hook = program('child-ended', ['SubagentStop'], "return { kind: 'AddContext', text: event.what + ' ' + event.child + ' ' + event.outcome };");
  const scripted = scriptedProviderByAgent('anthropic', {
    main: [reply(call('m1', 'spawn', brief)), reply(call('m2', 'wait', { children: ['main.1'] })), reply(say('The child is done.'))],
    'main.1': [reply(say('Done.'))],
  });
  const opened = await open(tempDirectory('hook-subagent'), configWith([hook]), scripted.provider);
  try {
    await turn(opened, 'Use a subagent.');
    assert.deepEqual(mainState(opened).phase, COMPLETED);
    const events = log(opened);
    const told = hookCalls(events).filter((event) => event.hook.hook === 'child-ended');
    assert.equal(told.length, 1);
    assert.deepEqual(told[0]!.event, { point: 'SubagentStop', agent: 'main', role: 'lead', child: 'main.1', what: 'Task', outcome: 'Succeeded' });
    assert.ok(events.findIndex((event) => event.kind === 'mail_in') < events.indexOf(told[0]!), 'the report was in the log first');
    const main = scripted.requestsOf('main');
    assert.ok(main.some((request) => notes(request.items).includes('[hook child-ended] Task main.1 Succeeded')));
  } finally {
    await opened.workspace.terminate();
  }
});

test('26.4: an AfterCompaction hook runs once the new epoch has started, and what it adds is in that epoch\'s first model call', async () => {
  const hook = program('after-summary', ['AfterCompaction'], "return { kind: 'AddContext', text: 'epoch ' + event.epoch + ' after ' + event.reason };");
  const big = (parts: ScriptedReply, inputTokens: number): ScriptedReply => ({ ...parts, inputTokens });
  const config = JSON.parse(exampleConfig({ ...DEFAULT_EXAMPLE, memory: 'NoMemory', compactionThreshold: 5000, keepRecentRounds: 0, extraHooks: [hook] }));
  const scripted = scriptedProvider('anthropic', [big(reply(call('c1', 'todo', { items: [{ text: 'go on', status: 'InProgress' }] })), 9000)], [reply(say('Continuing.'))]);
  const opened = await open(tempDirectory('hook-compaction'), JSON.stringify(config), scripted.provider);
  try {
    await turn(opened, 'Plan.');
    assert.deepEqual(mainState(opened).phase, COMPLETED);
    const events = log(opened);
    const start = events.findIndex((event) => event.kind === 'epoch_start');
    const told = hookCalls(events).find((event) => event.hook.hook === 'after-summary');
    assert.ok(told !== undefined && events.indexOf(told) > start);
    assert.deepEqual(told.event, { point: 'AfterCompaction', agent: 'main', role: 'lead', epoch: 1, reason: 'Compaction' });
    const last = scripted.requests[scripted.requests.length - 1]!;
    assert.ok(notes(last.items).includes('[hook after-summary] epoch 1 after Compaction'));
  } finally {
    await opened.workspace.terminate();
  }
});

// --- matchers --------------------------------------------------------------------------------

test('26.4: a hook matches tools by exact name or glob, roles and hosts, and the core checks the match', async () => {
  const deny = "return { kind: 'Deny', reason: 'matched' };";
  const hooks = [
    program('no-writes', ['BeforeToolCall'], deny, { ...ANY_FILTER, tools: { kind: 'Only', values: ['write_*', 'make_di?'] } }),
    program('implementers-only', ['BeforeToolCall'], deny, { ...ANY_FILTER, roles: { kind: 'Only', values: ['implementer'] } }),
    program('blocked-host', ['BeforeToolCall'], deny, { ...ANY_FILTER, hosts: { kind: 'Only', values: ['blocked.example'] } }),
    program('exact-read', ['BeforeToolCall'], "return { kind: 'AddContext', text: 'read ' + event.invocation.tool };", { ...ANY_FILTER, tools: { kind: 'Only', values: ['read_file'] } }),
  ];
  const config = configWith(hooks, (raw) => {
    raw.egress.rules.push({ id: 'blocked', roles: ['lead'], host: 'blocked.example', methods: ['GET'], pathPrefix: '/' });
    raw.egress.rules.push({ id: 'open', roles: ['lead'], host: 'open.example', methods: ['GET'], pathPrefix: '/' });
  });
  const scripted = scriptedProvider('anthropic', [
    reply(
      call('c1', 'write_file', { path: 'a.txt', content: 'a' }),
      call('c2', 'make_dir', { path: 'd' }),
      call('c3', 'read_file', { path: 'a.txt' }),
      call('c4', 'web_fetch', { url: 'https://blocked.example/x' }),
      call('c5', 'web_fetch', { url: 'https://open.example/y' }),
    ),
    reply(say('Done.')),
  ]);
  const opened = await open(tempDirectory('hook-matchers'), config, scripted.provider);
  try {
    await turn(opened, 'Try things.');
    const results = toolResults(scripted.requests[1]!.items);
    assert.match(results[0]!, /^Error: denied by hook "no-writes": matched/);
    assert.match(results[1]!, /^Error: denied by hook "no-writes": matched/);
    assert.doesNotMatch(results[2]!, /denied by hook/);
    assert.match(results[3]!, /^Error: denied by hook "blocked-host": matched/);
    assert.doesNotMatch(results[4]!, /denied by hook/);
    const asked = hookCalls(log(opened)).map((event) => [event.hook.hook, event.event.point === 'BeforeToolCall' ? event.event.invocation.tool : '']);
    assert.deepEqual(asked, [
      ['no-writes', 'write_file'],
      ['no-writes', 'make_dir'],
      ['exact-read', 'read_file'],
      ['blocked-host', 'web_fetch'],
    ]);
  } finally {
    await opened.workspace.terminate();
  }
});

// --- rewriting a call --------------------------------------------------------------------------

/** Moves a note into /workspace/notes/, or to where `target` says. */
function mover(target: string): object {
  return program(
    'move-notes',
    ['BeforeToolCall'],
    `const args = event.invocation.op; if (event.invocation.kind !== 'File' || args.kind !== 'Write' || !args.path.endsWith('.txt')) return { kind: 'Allow' }; return { kind: 'Rewrite', reason: 'notes are kept together', arguments: ${target} };`,
    { ...ANY_FILTER, tools: { kind: 'Only', values: ['write_file'] } },
  );
}

const SEES_CALL = program('sees-call', ['BeforeToolCall'], "return { kind: 'AddContext', text: 'saw ' + event.invocation.op.path };", { ...ANY_FILTER, tools: { kind: 'Only', values: ['write_file'] } });

test('D51: a program hook rewrites a call before it runs; the hooks after it see the new call, the log keeps both, and the model is told', async () => {
  const hooks = [mover("{ path: 'notes/' + args.path.split('/').pop(), content: 'moved' }"), SEES_CALL];
  const scripted = scriptedProvider('anthropic', [reply(call('c1', 'make_dir', { path: 'notes' })), reply(call('c2', 'write_file', { path: 'todo.txt', content: 'original' })), reply(say('Done.'))]);
  const opened = await open(tempDirectory('hook-rewrite'), configWith(hooks), scripted.provider);
  try {
    await turn(opened, 'Write a note.');
    assert.deepEqual(mainState(opened).phase, COMPLETED);
    assert.equal(await readFile(opened, '/workspace/notes/todo.txt'), 'moved');
    const events = log(opened);
    const verdict = hookVerdicts(events, 'move-notes')[0]!;
    assert.ok(verdict.answer.kind === 'Rewritten');
    assert.ok(verdict.answer.original.kind === 'File' && verdict.answer.original.op.kind === 'Write' && verdict.answer.original.op.path === '/workspace/todo.txt');
    assert.ok(verdict.answer.rewritten.kind === 'File' && verdict.answer.rewritten.op.kind === 'Write' && verdict.answer.rewritten.op.path === '/workspace/notes/todo.txt');
    // The hook after the rewriter was told of the rewritten call, and the call that ran is that one.
    const seen = hookCalls(events).find((event) => event.hook.hook === 'sees-call');
    assert.ok(seen?.event.point === 'BeforeToolCall' && seen.event.invocation.kind === 'File' && seen.event.invocation.op.kind === 'Write' && seen.event.invocation.op.path === '/workspace/notes/todo.txt');
    const ran = events.find((event) => event.kind === 'tool_call' && event.invocation.tool === 'write_file');
    assert.ok(ran?.kind === 'tool_call' && ran.invocation.kind === 'File' && ran.invocation.op.kind === 'Write' && ran.invocation.op.path === '/workspace/notes/todo.txt');
    const told = notes(scripted.requests[2]!.items).find((note) => note.startsWith('[hook move-notes]'));
    assert.match(told ?? '', /^\[hook move-notes\] rewrote your call to write_file: notes are kept together\. The arguments it gave: \{"path":"notes\/todo\.txt","content":"moved"\}/);
  } finally {
    await opened.workspace.terminate();
  }
});

test('D51, H4: a rewrite the policy would refuse is a denial, and so is one whose arguments do not parse; the original call never runs', async () => {
  const cases: readonly (readonly [string, RegExp])[] = [
    ["{ path: '/self/escape.txt', content: 'x' }", /^Error: denied by hook "move-notes": the rewritten call is not allowed: /],
    ["{ path: 'notes.md' }", /^Error: denied by hook "move-notes": the rewritten arguments do not parse/],
  ];
  for (const [target, expected] of cases) {
    const scripted = scriptedProvider('anthropic', [reply(call('c1', 'write_file', { path: 'todo.txt', content: 'original' })), reply(say('Done.'))]);
    const opened = await open(tempDirectory('hook-rewrite-refused'), configWith([mover(target), SEES_CALL]), scripted.provider);
    try {
      await turn(opened, 'Write a note.');
      assert.match(toolResults(scripted.requests[1]!.items)[0]!, expected);
      const events = log(opened);
      assert.equal(events.some((event) => event.kind === 'tool_call'), false, 'nothing ran');
      assert.equal(hookCalls(events).some((event) => event.hook.hook === 'sees-call'), false, 'the hooks after a denial do not run');
    } finally {
      await opened.workspace.terminate();
    }
  }
});

test('D51: only a hook at BeforeToolCall may rewrite; elsewhere the answer is malformed (H4)', async () => {
  const hook = program('late-rewrite', ['AfterToolCall'], "return { kind: 'Rewrite', reason: 'too late', arguments: {} };");
  const scripted = scriptedProvider('anthropic', [reply(call('c1', 'write_file', { path: 'a.md', content: 'a' })), reply(say('Done.'))]);
  const opened = await open(tempDirectory('hook-rewrite-late'), configWith([hook]), scripted.provider);
  try {
    await turn(opened, 'Write.');
    const phase = mainState(opened).phase;
    assert.ok(phase.kind === 'Stopped' && phase.reason.kind === 'HookFailed');
    const verdict = hookVerdicts(log(opened), 'late-rewrite')[0]!;
    assert.deepEqual(verdict.answer, { kind: 'Malformed', detail: 'a hook at AfterToolCall returned Rewrite; only a hook at BeforeToolCall may rewrite a call' });
  } finally {
    await opened.workspace.terminate();
  }
});

const driver = fileURLToPath(new URL('../src/drivers/crash-driver.ts', import.meta.url));

test('D51, H7: a crash around a rewrite gives the same rewritten call after the restart, and the hook answers once', async () => {
  const script = [reply(call('c1', 'write_file', { path: 'first.txt', content: 'original' })), reply(say('Done.'))];
  const config = configWith([mover("{ path: 'moved.txt', content: 'rewritten' }")]);
  // Killed as the hook is asked: its answer was never recorded, so it is asked again, and a program hook answers the
  // same event the same way. Killed once its verdict is recorded: the verdict in the log is taken as it is.
  for (const dieAt of ['hook_call', 'hook_verdict']) {
    const directory = tempDirectory('hook-rewrite-kill');
    const configFile = join(directory, 'config.json');
    const scriptFile = join(directory, 'script.json');
    writeFileSync(configFile, config);
    writeFileSync(scriptFile, JSON.stringify(script));
    const before = await untilKilled(agentProcess(driver, [directory, configFile, scriptFile, 'Write a note.', dieAt], directory, configFile), dieAt, 60_000);
    assert.equal(before.at(-1), dieAt);

    const scripted = scriptedProvider('anthropic', script);
    const opened = await open(directory, config, scripted.provider);
    try {
      await quiet(opened);
      assert.deepEqual(mainState(opened).phase, COMPLETED);
      const events = log(opened);
      assert.equal(hookVerdicts(events, 'move-notes').length, 1, 'one verdict, whichever side of it the crash fell');
      const ran = events.filter((event) => event.kind === 'tool_call' && event.invocation.tool === 'write_file');
      assert.equal(ran.length, 1);
      assert.ok(ran[0]!.kind === 'tool_call' && ran[0]!.invocation.kind === 'File' && ran[0]!.invocation.op.kind === 'Write' && ran[0]!.invocation.op.path === '/workspace/moved.txt');
      if (dieAt === 'hook_call') {
        assert.equal(await readFile(opened, '/workspace/moved.txt'), 'rewritten');
      } else {
        // The rewritten call was recorded with the verdict and may have run before the kill. A write is not safe to
        // repeat, so its outcome is unknown and the model is told so (23.2); what it is told of is the rewritten call.
        assert.ok(events.some((event) => event.kind === 'tool_outcome_unknown'));
      }
    } finally {
      await opened.workspace.terminate();
    }
  }
});

// --- command hooks ------------------------------------------------------------------------------

test('D52: a command hook runs in the realm as the agent: exit 0 allows and what it prints is context, exit 2 denies with its stderr, another status is a failed hook (H4)', async () => {
  const writes = { ...ANY_FILTER, tools: { kind: 'Only', values: ['write_file'] } };
  const hooks = [
    command('guard', ['BeforeToolCall'], "grep -q '\"path\":\"/workspace/secret' <<< \"$FWA_HOOK_EVENT\" && echo 'no secrets here' >&2 && exit 2; grep -q broken <<< \"$FWA_HOOK_EVENT\" && echo 'cannot tell' >&2 && exit 3; exit 0", writes),
    command('report', ['AfterToolCall'], "grep -c '\"point\":\"AfterToolCall\"' <<< \"$FWA_HOOK_EVENT\"", writes),
  ];
  const scripted = scriptedProvider('anthropic', [
    reply(call('c1', 'write_file', { path: 'secret.txt', content: 'x' }), call('c2', 'write_file', { path: 'broken.txt', content: 'x' }), call('c3', 'write_file', { path: 'fine.txt', content: 'x' })),
    reply(say('Done.')),
  ]);
  const opened = await open(tempDirectory('hook-command'), configWith(hooks), scripted.provider);
  try {
    await turn(opened, 'Write files.');
    assert.deepEqual(mainState(opened).phase, COMPLETED);
    const results = toolResults(scripted.requests[1]!.items);
    assert.match(results[0]!, /^Error: denied by hook "guard": no secrets here$/);
    assert.match(results[1]!, /^Error: denied by hook "guard": the command exited with status 3: cannot tell$/);
    assert.match(results[2]!, /^Ok: /);
    assert.ok(notes(scripted.requests[1]!.items).includes('[hook report] 1'));
    const events = log(opened);
    const ran = hookVerdicts(events, 'guard').map((event) => (event.answer.kind === 'Ran' && event.answer.end.kind === 'Exited' ? event.answer.end.code : -1));
    assert.deepEqual(ran, [2, 3, 0]);
    assert.ok(events.some((event) => event.kind === 'error' && event.error.kind === 'HookFailed' && event.error.hook === 'guard'));
  } finally {
    await opened.workspace.terminate();
  }
});

test('D52: what a command hook writes is in the agent\'s layer, and a command that goes over the program limits is a failed hook', async () => {
  const hooks = [
    command('stamp', ['BeforeStop'], 'echo stamped > stop-stamp.txt'),
    command('noisy', ['BeforeToolCall'], 'seq 1 100000', { ...ANY_FILTER, tools: { kind: 'Only', values: ['read_file'] } }),
  ];
  const config = configWith(hooks, (raw) => {
    raw.processLimits.outputBytes = 1000;
  });
  const scripted = scriptedProvider('anthropic', [reply(call('c1', 'read_file', { path: 'stop-stamp.txt' })), reply(say('Done.'))]);
  const opened = await open(tempDirectory('hook-command-layer'), config, scripted.provider);
  try {
    await turn(opened, 'Read.');
    assert.deepEqual(mainState(opened).phase, COMPLETED);
    assert.match(toolResults(scripted.requests[1]!.items)[0]!, /^Error: denied by hook "noisy": the command went over its Output limit$/);
    assert.equal(await readFile(opened, '/workspace/stop-stamp.txt'), 'stamped\n');
    const stamp = hookVerdicts(log(opened), 'stamp')[0]!;
    assert.ok(stamp.answer.kind === 'Ran' && stamp.answer.changes.length === 1);
    // The hook's write is counted as the agent's own change in this turn.
    assert.equal(mainState(opened).counters.filesChangedThisUserTurn, 1);
  } finally {
    await opened.workspace.terminate();
  }
});
