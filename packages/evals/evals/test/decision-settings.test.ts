// 27.7: the user changes a session's decisions while it runs: a hook of the
// configuration turned off or changed, a question of the user's own, the
// judge's setting. Every agent follows the change, it is recorded, and it
// holds when the session is opened again.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { client } from '@fwa/codec';
import { none, some } from '@fwa/core';
import type { AgentEvent, DecisionRecord } from '@fwa/core';
import { DEFAULT_EXAMPLE, HOSTED_DECISION_SERVICE, call, exampleConfig, exampleDecisionHooks, fakeDecisionService, heldProvider, reply, say, scriptedProvider, scriptedProviderByAgent } from '../src/index.ts';
import type { ExampleDecisionHook, FakeDecisionService } from '../src/index.ts';
import { log, open, settled, tempDirectory, toolResults } from './support.ts';
import type { Opened } from './support.ts';

const HOST = 'settings.test';
// Defined here and not in a source file: `/self` holds the sources, and a key written there would be found in the workspace.
const KEY = 'sk-settings-test-5b7e21a0';
const ENVIRONMENT = { FWA_DECISIONS_KEY: KEY, ANTHROPIC_API_KEY: 'sk-ant-test-settings-77c1' };

function alwaysYes(): FakeDecisionService {
  return fakeDecisionService({ host: HOST, path: '/v1/systemone', token: KEY, answer: () => ({ kind: 'Yes', probability: 0.97 }), applied: () => undefined });
}

function config(hooks: readonly ExampleDecisionHook[]): string {
  return exampleConfig({ ...DEFAULT_EXAMPLE, decisions: { kind: 'On', services: [{ ...HOSTED_DECISION_SERVICE, baseUrl: `https://${HOST}` }], hooks, decideFirst: { kind: 'Off' } } });
}

const GATE = exampleDecisionHooks({ kind: 'Act', whenUnavailable: 'Undecided' }, []).filter((hook) => hook.name === 'destructive-command');

function decisions(events: readonly AgentEvent[]): DecisionRecord[] {
  return events.flatMap((event) => (event.kind === 'decision' ? [event.record] : []));
}

function changed(opened: Opened, change: client.DecisionChange): client.DecisionsView {
  const view = opened.session.changeDecisions(change);
  if (!view.ok) throw new Error(`the change was refused: ${view.error}`);
  return view.value;
}

/** A hook as the user writes it: before every write_file, denied on a "yes". */
function noWrites(): client.DecisionHookDraft {
  return {
    name: 'no-writes',
    points: ['BeforeToolCall'],
    tools: 'write_file',
    service: HOSTED_DECISION_SERVICE.name,
    instructions: 'The state is one tool call. Decide whether it writes a file.',
    yes: 'The call writes a file.',
    no: 'The call writes nothing.',
    onYes: 'The user asked that no file be written in this session.',
    yesAtLeast: '0.9',
    noAtMost: '0.1',
    mode: 'act',
  };
}

test('27.7: a hook the user turns off is not asked, the change is in the log, and it holds when the session is opened again', async () => {
  const service = alwaysYes();
  const directory = tempDirectory('settings-off');
  const scripted = scriptedProvider('anthropic', [reply(call('c1', 'shell', { command: 'echo ran' })), reply(say('Done.'))]);
  const opened = await open(directory, config(GATE), scripted.provider, service.fetch, ENVIRONMENT);
  try {
    const before = opened.session.decisions();
    assert.deepEqual(
      before.hooks.map((hook) => [hook.spec.name, hook.origin, hook.on]),
      [['destructive-command', 'Configured', true]],
    );
    const view = changed(opened, { kind: 'Off', hook: GATE[0]!.name as never });
    assert.deepEqual(view.hooks.map((hook) => hook.on), [false]);
    opened.session.send('Say something in the shell.', 'Next');
    assert.deepEqual((await settled(opened)).phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
    assert.equal(service.requests().length, 0, 'nothing was asked');
    assert.match(toolResults(scripted.requests[1]!.items)[0]!, /ran/, 'the command ran');
    const recorded = log(opened).filter((event) => event.kind === 'decision_settings');
    assert.equal(recorded.length, 1, 'the change is one event of the main agent');
    // The same change again is not recorded again.
    changed(opened, { kind: 'Off', hook: GATE[0]!.name as never });
  } finally {
    await opened.workspace.terminate();
  }
  const again = await open(directory, config(GATE), scriptedProvider('anthropic', []).provider, service.fetch, ENVIRONMENT);
  try {
    assert.deepEqual(again.session.decisions().hooks.map((hook) => hook.on), [false], 'the session opened again has the hook off');
    assert.equal(log(again).filter((event) => event.kind === 'decision_settings').length, 1);
    const on = changed(again, { kind: 'On', hook: GATE[0]!.name as never });
    assert.deepEqual(on.hooks.map((hook) => [hook.origin, hook.on]), [['Configured', true]]);
  } finally {
    await again.workspace.terminate();
  }
});

test('27.7: a hook changed to shadow is asked and recorded, and the agent does what it would have done; set back, it is the configuration\'s again', async () => {
  const service = alwaysYes();
  const scripted = scriptedProvider('anthropic', [reply(call('c1', 'shell', { command: 'echo shadowed' })), reply(say('Done.'))]);
  const opened = await open(tempDirectory('settings-shadow'), config(GATE), scripted.provider, service.fetch, ENVIRONMENT);
  try {
    const [configured] = opened.session.decisions().hooks;
    const draft = client.decisionHookDraft(configured!.spec);
    const shadow = client.decisionHookFromDraft({ ...draft, mode: 'shadow' }, some(configured!.spec));
    assert.ok(shadow.ok);
    const view = changed(opened, { kind: 'Set', hook: shadow.value });
    assert.deepEqual(view.hooks.map((hook) => [hook.origin, hook.spec.mode.kind]), [['Changed', 'Shadow']]);
    opened.session.send('Say something in the shell.', 'Next');
    assert.deepEqual((await settled(opened)).phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
    assert.match(toolResults(scripted.requests[1]!.items)[0]!, /shadowed/, 'the command ran');
    const [record, ...more] = decisions(log(opened));
    assert.equal(more.length, 0);
    assert.deepEqual(record!.mode, { kind: 'Shadow' });
    assert.deepEqual(record!.outcome, { kind: 'Decided', answer: 'Yes', yes: 0.97 });
    // Set back exactly as configured, the hook is no longer a change.
    const back = changed(opened, { kind: 'Set', hook: configured!.spec });
    assert.deepEqual(back.hooks.map((hook) => hook.origin), ['Configured']);
    assert.deepEqual(back.settings, { off: [], hooks: [], judge: none });
  } finally {
    await opened.workspace.terminate();
  }
});

test('27.7, DM4: a change the configuration could not hold is refused with the reason, and nothing is recorded', async () => {
  const service = alwaysYes();
  const opened = await open(tempDirectory('settings-refused'), config(GATE), scriptedProvider('anthropic', []).provider, service.fetch, ENVIRONMENT);
  try {
    const written = client.decisionHookFromDraft(noWrites(), none);
    assert.ok(written.ok);
    const refusals: [client.DecisionChange, RegExp][] = [
      [{ kind: 'Add', hook: { ...written.value, service: 'elsewhere' as never } }, /asks the decision service "elsewhere", and decisions has no service of that name/],
      [{ kind: 'Add', hook: { ...written.value, onYes: { kind: 'AddContext', text: 'More.' } } }, /at BeforeToolCall a "yes" can only be "Deny", and onYes is "AddContext"/],
      [{ kind: 'Add', hook: { ...written.value, name: GATE[0]!.name as never } }, /has a hook named "destructive-command" already/],
      [{ kind: 'Add', hook: { ...written.value, question: { ...written.value.question, yes: ' ' } } }, /question\.yes is empty/],
      [{ kind: 'Set', hook: written.value }, /no decision hook named "no-writes"; add it instead/],
      [{ kind: 'Off', hook: 'unknown' as never }, /no decision hook named "unknown"/],
      [{ kind: 'Remove', hook: GATE[0]!.name as never }, /is as configured: turn it off instead/],
      [{ kind: 'Judge', decideFirst: some({ kind: 'On', service: 'elsewhere' as never, passAtLeast: 0.9 as never, failAtMost: 0.1 as never, mode: { kind: 'Shadow' } }) }, /the judge would ask the decision service "elsewhere"/],
    ];
    for (const [change, reason] of refusals) {
      const answer = opened.session.changeDecisions(change);
      assert.ok(!answer.ok, `${change.kind} was accepted`);
      assert.match(answer.error, reason);
    }
    // A draft says what is wrong with it before the session is asked.
    const mixed = client.decisionHookFromDraft({ ...noWrites(), points: ['BeforeToolCall', 'AfterToolCall'] }, none);
    assert.ok(!mixed.ok && /all before an action/.test(mixed.error));
    const nowhere = client.decisionHookFromDraft({ ...noWrites(), points: ['BeforeModelCall'] }, none);
    assert.ok(!nowhere.ok && /not a point a decision hook attaches to/.test(nowhere.error));
    assert.ok(!client.decisionHookFromDraft({ ...noWrites(), yesAtLeast: '1.5' }, none).ok);
    assert.equal(log(opened).filter((event) => event.kind === 'decision_settings').length, 0);
    assert.deepEqual(opened.session.decisions().settings, { off: [], hooks: [], judge: none });
  } finally {
    await opened.workspace.terminate();
  }
});

test('27.7: a question the user writes is asked of the agents, a child spawned after it included, and its "yes" acts as a configured one\'s', async () => {
  const service = alwaysYes();
  const brief = {
    role: 'implementer',
    objective: 'Write /workspace/notes.txt.',
    context: [{ kind: 'Note', text: 'Any text will do.' }],
    boundaries: { kind: 'WriteScope', paths: ['/workspace'] },
    output: { kind: 'Text' },
    acceptance: [{ kind: 'Executable', name: 'nothing', language: 'Python', code: 'pass' }],
    step_cap: 4,
    budget: { tokens: 100000, spend_micro_usd: 2000000, wall_ms: 120000 },
  };
  const scripted = scriptedProviderByAgent('anthropic', {
    main: [reply(call('m1', 'spawn', brief)), reply(call('m2', 'wait', { children: ['main.1'] })), reply(say('The child could not write.'))],
    'main.1': [reply(call('s1', 'write_file', { path: 'notes.txt', content: 'notes' })), reply(say('I was not allowed to write.'))],
  });
  const opened = await open(tempDirectory('settings-written'), config([]), scripted.provider, service.fetch, ENVIRONMENT);
  try {
    const written = client.decisionHookFromDraft(noWrites(), none);
    assert.ok(written.ok);
    const view = changed(opened, { kind: 'Add', hook: written.value });
    assert.deepEqual(view.hooks.map((hook) => [hook.spec.name, hook.origin, hook.on]), [['no-writes', 'Written', true]]);
    opened.session.send('Have a child write notes.', 'Next');
    assert.deepEqual((await settled(opened)).phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
    const child = opened.session.stateOf('main.1' as never);
    assert.deepEqual(child.decisionSettings.hooks.map((hook) => hook.name), ['no-writes'], 'the child started with the settings');
    const told = toolResults(scripted.requestsOf('main.1')[1]!.items);
    assert.match(told[0]!, /The user asked that no file be written in this session/);
    const asked = decisions([...opened.session.read('main.1' as never, 0, Number.MAX_SAFE_INTEGER)]);
    assert.deepEqual(asked.map((record) => [record.use, record.service]), [[{ kind: 'Hook', hook: 'no-writes', point: 'BeforeToolCall', onYes: 'Deny', probe: { kind: 'None' } }, HOSTED_DECISION_SERVICE.name]]);
    // Removed, it is asked no more, and every agent has the change.
    const removed = changed(opened, { kind: 'Remove', hook: written.value.name });
    assert.deepEqual(removed.hooks, []);
  } finally {
    await opened.workspace.terminate();
  }
});

test('27.7: a question the user writes while a child runs reaches that child at its next step, and acts there', async () => {
  const service = alwaysYes();
  const brief = {
    role: 'implementer',
    objective: 'Write /workspace/notes.txt.',
    context: [{ kind: 'Note', text: 'Any text will do.' }],
    boundaries: { kind: 'WriteScope', paths: ['/workspace'] },
    output: { kind: 'Text' },
    acceptance: [{ kind: 'Executable', name: 'nothing', language: 'Python', code: 'pass' }],
    step_cap: 4,
    budget: { tokens: 100000, spend_micro_usd: 2000000, wall_ms: 120000 },
  };
  const scripted = scriptedProviderByAgent('anthropic', {
    main: [reply(call('m1', 'spawn', brief)), reply(call('m2', 'wait', { children: ['main.1'] })), reply(say('The child could not write.'))],
    'main.1': [reply(call('s1', 'write_file', { path: 'notes.txt', content: 'notes' })), reply(say('I was not allowed to write.'))],
  });
  const held = heldProvider(scripted.provider, 'main.1', 1);
  const opened = await open(tempDirectory('settings-running'), config([]), held.provider, service.fetch, ENVIRONMENT);
  try {
    opened.session.send('Have a child write notes.', 'Next');
    // The child runs, its first step not yet answered, with the settings it started with: no hook.
    await held.steps[0]?.reached;
    assert.deepEqual(opened.session.stateOf('main.1' as never).decisionSettings.hooks, []);
    const written = client.decisionHookFromDraft(noWrites(), none);
    assert.ok(written.ok);
    changed(opened, { kind: 'Add', hook: written.value });
    assert.deepEqual(opened.session.stateOf('main.1' as never).decisionSettings.hooks.map((hook) => hook.name), ['no-writes'], 'the running child has the change');
    held.steps[0]?.release();
    assert.deepEqual((await settled(opened)).phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
    const told = toolResults(scripted.requestsOf('main.1')[1]!.items);
    assert.match(told[0]!, /The user asked that no file be written in this session/);
    const asked = decisions([...opened.session.read('main.1' as never, 0, Number.MAX_SAFE_INTEGER)]);
    assert.deepEqual(asked.map((record) => [record.use, record.service]), [[{ kind: 'Hook', hook: 'no-writes', point: 'BeforeToolCall', onYes: 'Deny', probe: { kind: 'None' } }, HOSTED_DECISION_SERVICE.name]]);
  } finally {
    held.steps.forEach((step) => step.release());
    await opened.workspace.terminate();
  }
});

test('H1, L5: self_state and self_events show a hook the user wrote by name, with neither its question nor its probes\' questions', async () => {
  const scripted = scriptedProvider('anthropic', [reply(call('c1', 'self_state', {}), call('c2', 'self_events', { kind: 'decision_settings' })), reply(say('Done.'))]);
  const opened = await open(tempDirectory('settings-hidden'), config([]), scripted.provider, alwaysYes().fetch, ENVIRONMENT);
  try {
    const written = client.decisionHookFromDraft(noWrites(), none);
    assert.ok(written.ok);
    const probe = { name: 'other-tool', question: { instructions: 'Decide whether another tool would do.', yes: 'Another tool would do.', no: 'Only this one will do.' }, thresholds: written.value.thresholds };
    changed(opened, { kind: 'Add', hook: { ...written.value, probes: [probe] } });
    opened.session.send('Look at yourself.', 'Next');
    assert.deepEqual((await settled(opened)).phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
    const [state, events] = toolResults(scripted.requests[1]!.items);
    assert.match(events!, /"kind":"decision_settings"/);
    for (const shown of [state!, events!]) {
      assert.match(shown, /"name":"no-writes"/);
      assert.match(shown, /"name":"other-tool"/);
      for (const text of [noWrites().instructions, noWrites().yes, noWrites().no, probe.question.instructions, probe.question.yes, probe.question.no]) assert.ok(!shown.includes(text), `shown: ${text}`);
    }
  } finally {
    await opened.workspace.terminate();
  }
});
