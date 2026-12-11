import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HostName, hashText, textPayload } from '@fwa/core';
import type { AgentEvent, AgentMessage, Denial, FsReply, HookAnswer, HookDefinition, Program, ToolInvocation } from '@fwa/core';
import type { Codec } from '../src/index.ts';
import { parseJson, wire } from '../src/index.ts';
import { Driver, count, effect, hookAt, lookup, must, parameters, path, read, roleName, statted, text, tool, use, write } from '../../core/test/support.ts';

const written = (file: string): FsReply => ({ kind: 'Written', change: { kind: 'Added', path: path(file), hash: hashText(file) } });

/** A session touching most event, effect and state variants. */
function session(): Driver {
  const driver = new Driver(parameters({ hooks: [hookAt('guard', 'BeforeToolCall'), hookAt('audit', 'AfterToolCall')], checkpointInterval: count(5) }));
  const allow = (): void => {
    driver.send({ kind: 'HookVerdict', at: driver.at(), effect: driver.last('RunHook').id, answer: { kind: 'Verdict', verdict: { kind: 'Allow' } } , decision: { kind: 'NoDecision' }, ahead: [], egress: [] });
  };
  driver.user('go');
  driver.reply([text('working'), use('c1', read('/workspace/a')), use('c2', write('/workspace/b', 'x')), use('c3', read('/secret'))]);
  allow();
  driver.fs(driver.last('WorkspaceOp').id, statted('/workspace/a'), 'contents');
  allow();
  allow();
  driver.fs(driver.last('WorkspaceOp').id, written('/workspace/b'));
  allow();
  driver.reply([use('c4', lookup('x'.repeat(10)))]);
  allow();
  driver.send({ kind: 'ToolResult', at: driver.at(), effect: driver.last('RunTool').id, outcome: { kind: 'Succeeded', content: textPayload('y'.repeat(20_000)) }, egress: [] });
  allow();
  driver.reply([text('done')]);
  return driver;
}

test('every event of a session survives encoding and parsing unchanged', () => {
  const driver = session();
  const kinds = new Set(driver.log.map((event) => event.kind));
  for (const expected of ['user_message', 'model_call', 'assistant_message', 'hook_call', 'hook_verdict', 'tool_call', 'tool_result', 'policy_denied', 'checkpoint', 'stopped']) {
    assert.ok(kinds.has(expected as never), `the session should produce ${expected}`);
  }
  for (const event of driver.log) {
    const parsed = parseJson(wire.agentEvent, wire.agentEvent.encode(event));
    assert.ok(parsed.ok, parsed.ok ? '' : `${event.kind}: ${parsed.error.path} expected ${parsed.error.expected}, found ${parsed.error.found}`);
    assert.deepEqual(parsed.value, event);
  }
});

test('every effect and the folded state survive encoding and parsing unchanged', () => {
  const driver = session();
  for (const effect of driver.effects) {
    const parsed = parseJson(wire.effect, wire.effect.encode(effect));
    assert.ok(parsed.ok, parsed.ok ? '' : `${effect.body.kind}: ${parsed.error.path} ${parsed.error.expected}`);
    assert.deepEqual(parsed.value, effect);
  }
  const state = parseJson(wire.agentState, wire.agentState.encode(driver.state));
  assert.ok(state.ok);
  assert.deepEqual(state.value, driver.state);
});

test('the extension variants survive encoding and parsing unchanged (D21, T4)', () => {
  const round = <T>(codec: Codec<T>, value: T): void => {
    assert.deepEqual(parseJson(codec, codec.encode(value)), { ok: true, value });
  };
  const at = new Driver(parameters()).at();
  const denials: Denial[] = [
    { kind: 'ExtensionNeedsExceedPolicy', extension: '/workspace/skills/deploy', role: roleName('lead'), need: { kind: 'Tool', tool: 'run_code' } },
    { kind: 'ExtensionNeedsExceedPolicy', extension: 'deploy', role: roleName('lead'), need: { kind: 'Path', prefix: path('/memory'), access: 'ReadWrite' } },
    { kind: 'ExtensionNeedsExceedPolicy', extension: 'deploy', role: roleName('lead'), need: { kind: 'Egress', host: must(HostName.parse('api.example.com')), method: 'POST', pathPrefix: '/v1' } },
  ];
  for (const denial of denials) {
    round(wire.denial, denial);
    const message: AgentMessage = { kind: 'ToolResult', at, effect: effect('e1'), outcome: { kind: 'Denied', denial }, egress: [] };
    round(wire.agentMessage, message);
  }
  const driver = new Driver(parameters());
  driver.user('go');
  driver.reply([use('c1', { kind: 'LoadTools', tool: tool('lookup'), query: 'issues', tools: [tool('issue_get')] })]);
  const loaded = driver.log.find((event) => event.kind === 'tool_call');
  assert.ok(loaded?.kind === 'tool_call' && loaded.invocation.kind === 'LoadTools');
  round(wire.agentEvent, loaded);
  const index: AgentEvent = { ...loaded, ref: { kind: 'System', purpose: 'SkillIndex', index: 0 }, invocation: lookup('{}') };
  round(wire.agentEvent, index);
  const program: Program = { kind: 'Plugin', module: path('/workspace/plugins/words/plugin.wasm'), tool: 'count_words', input: '{"text":"a b"}' };
  round(wire.program, program);
  // A need of a kind that does not exist is a parse error, not a pass.
  const unknown = wire.denial.encode(denials[0]!).replace('"kind":"Tool"', '"kind":"Everything"');
  const parsed = parseJson(wire.denial, unknown);
  assert.ok(!parsed.ok && parsed.error.path === '$.need.kind', JSON.stringify(parsed));
});

test('a malformed event names the path of the fault', () => {
  const driver = session();
  const call = driver.log.find((event) => event.kind === 'tool_call');
  assert.ok(call !== undefined);
  const broken = wire.agentEvent.encode(call).replace('"kind":"Read"', '"kind":"Reed"');
  const parsed = parseJson(wire.agentEvent, broken);
  assert.equal(parsed.ok, false);
  if (!parsed.ok) assert.equal(parsed.error.path, '$.invocation.op.kind');
});

test('a brief missing any part does not parse (MA11)', () => {
  const complete = {
    role: { role: 'reader', withoutTools: [], extraInstructions: '' },
    objective: 'Summarise the module',
    context: [{ kind: 'File', path: '/workspace/src/a.ts' }],
    boundaries: { kind: 'ReadOnly' },
    output: { kind: 'String' },
    acceptance: [{ kind: 'ModelJudged', name: 'covers-exports', criterion: 'Every export is mentioned' }],
    stepCap: 10,
    budget: { tokens: 10000, spend: 100000, wallMs: 60000 },
  };
  assert.ok(wire.brief.read(complete, '$').ok);
  for (const key of Object.keys(complete)) {
    const partial: { [key: string]: unknown } = { ...complete };
    delete partial[key];
    const parsed = wire.brief.read(partial, '$');
    assert.equal(parsed.ok, false, `a brief without "${key}" must not parse`);
    if (!parsed.ok) assert.equal(parsed.error.path, `$.${key}`);
  }
  assert.equal(wire.brief.read({ ...complete, context: [] }, '$').ok, false, 'curated context may not be empty');
  assert.equal(wire.brief.read({ ...complete, acceptance: [] }, '$').ok, false, 'every task has acceptance checks');
});

test('MA7: a workflow that is not a valid graph does not parse, and the error says why in full', () => {
  const brief = {
    role: { role: 'reader', withoutTools: [], extraInstructions: '' },
    objective: 'Do the step',
    context: [{ kind: 'Note', text: 'x' }],
    boundaries: { kind: 'ReadOnly' },
    output: { kind: 'String' },
    acceptance: [{ kind: 'ModelJudged', name: 'ok', criterion: 'It is done' }],
    stepCap: 5,
    budget: { tokens: 1000, spend: 1000, wallMs: 60000 },
  };
  const node = (id: string, inputs: string[]) => ({ id, brief, inputs, base: { kind: 'Start' }, retries: 0 });
  const spec = {
    nodes: [node('first-step-of-the-plan', []), node('second-step-of-the-plan', ['the-plan-to-follow'])],
    edges: [],
    inputs: [],
    results: ['second-step-of-the-plan'],
    onFailure: 'cancel_running',
    concurrency: 1,
    budget: { tokens: 10000, spend: 10000, wallMs: 600000 },
  };
  const parsed = wire.workflow.read(spec, '$');
  assert.ok(!parsed.ok);
  assert.deepEqual(parsed.error, {
    path: '$',
    expected: 'a valid workflow graph',
    found: 'input "the-plan-to-follow" of node "second-step-of-the-plan" is fed by no edge and no supplied input',
  });
});

test('an indexer run is a program: its language, its files and the program it runs inside (22.7, D35)', () => {
  for (const within of ['', ',"within":"main:7:code"']) {
    const json = `{"kind":"Index","language":"Python","files":["/src/a.py","/src/b.py"]${within}}`;
    const parsed = parseJson(wire.program, json);
    assert.ok(parsed.ok);
    assert.ok(parsed.value.kind === 'Index');
    assert.equal(parsed.value.within.kind, within === '' ? 'None' : 'Some');
    assert.equal(wire.program.encode(parsed.value), json);
  }
  assert.ok(!parseJson(wire.program, '{"kind":"Index","language":"Ruby","files":[],"within":null}').ok);
  assert.ok(!parseJson(wire.program, '{"kind":"Index","language":"Python","files":["src/a.py"],"within":null}').ok);
  assert.ok(!parseJson(wire.program, '{"kind":"Index","language":"Python","files":[],"within":"not an id"}').ok);
});

test('X16: events and messages written before images and read records are upgraded to the current version', () => {
  const driver = session();
  const strip = (text: string): string =>
    JSON.stringify(JSON.parse(text), (key, value: unknown) => (key === 'images' || key === 'seen' || key === 'files' ? undefined : value));
  let changed = 0;
  for (const event of driver.log) {
    const current = wire.agentEvent.encode(event);
    // Text already at the current version passes through the upgrades unchanged, so text with no version may be read as the oldest.
    assert.deepEqual(parseJson(wire.agentEvent, wire.upgradedEventText(current, wire.OLDEST_WIRE_VERSION)), { ok: true, value: event });
    const old = strip(current);
    if (old !== current) changed++;
    assert.equal(parseJson(wire.agentEvent, old).ok, old === current, `${event.kind} at version 4 parses only after the upgrade`);
    const upgraded = parseJson(wire.agentEvent, wire.upgradedEventText(old, 4));
    assert.ok(upgraded.ok, `${event.kind}: ${upgraded.ok ? '' : upgraded.error.path}`);
  }
  assert.ok(changed > 3, 'the session has events that version 4 wrote differently');
  const message: AgentMessage = { kind: 'UserMessage', at: driver.at(), text: 'hi', images: [], priority: 'Next' };
  const old = strip(wire.agentMessage.encode(message));
  assert.deepEqual(parseJson(wire.agentMessage, wire.upgradedMessageText(old, wire.OLDEST_WIRE_VERSION)), { ok: true, value: message });
  assert.throws(() => wire.upgradedEventText(old, wire.EVENT_SCHEMA_VERSION + 1), /newer than this build/);
});

test('X16, 26.4: a user message held for its hooks in a checkpoint written at version 4 is delivered with no images', () => {
  const driver = new Driver(parameters({ hooks: [hookAt('screen', 'UserPromptSubmit')] }));
  driver.user('go');
  assert.equal(driver.state.asides.length, 1);
  const checkpoint = session().log.find((event) => event.kind === 'checkpoint');
  assert.ok(checkpoint?.kind === 'checkpoint');
  const held: AgentEvent = { ...checkpoint, state: driver.state };
  const current = wire.agentEvent.encode(held);
  const old = current.replace(/"kind":"Deliver","text":"go","images":\[\],/, '"kind":"Deliver","text":"go",');
  assert.notEqual(old, current);
  assert.ok(!parseJson(wire.agentEvent, old).ok, 'the version 4 text does not parse as version 5');
  assert.deepEqual(parseJson(wire.agentEvent, wire.upgradedEventText(old, 4)), { ok: true, value: held });
});

test('X16, 30.2: a checkpoint written before skills narrowed tools reads as one with none in use; a narrowed one round-trips', () => {
  const log = session().log;
  const checkpoint = log.find((event) => event.kind === 'checkpoint');
  assert.ok(checkpoint !== undefined && checkpoint.kind === 'checkpoint');
  const scoped: AgentEvent = { ...checkpoint, state: { ...checkpoint.state, skills: { kind: 'Scoped', skills: ['review'], tools: [tool('read_file')] } } };
  assert.deepEqual(parseJson(wire.agentEvent, wire.agentEvent.encode(scoped)), { ok: true, value: scoped });

  const current = wire.agentEvent.encode(checkpoint);
  const old = current.replace(/,"skills":\{"kind":"Unscoped"\}/, '');
  assert.notEqual(old, current, 'the version 1 text has no skills field');
  assert.ok(!parseJson(wire.agentEvent, old).ok, 'it does not parse as version 2');
  assert.deepEqual(parseJson(wire.agentEvent, wire.upgradedEventText(old, 1)), { ok: true, value: checkpoint });
  // Current text, and events other than checkpoints, are left as they are.
  assert.equal(wire.upgradedEventText(current, wire.EVENT_SCHEMA_VERSION), current);
  const stopped = log.find((event) => event.kind === 'stopped');
  assert.ok(stopped !== undefined);
  assert.equal(wire.upgradedEventText(wire.agentEvent.encode(stopped), 1), wire.agentEvent.encode(stopped));
});

test('X16: a checkpoint written at event version 1, with neither skills, asides, a sealed turn nor read records, is upgraded through every version', () => {
  const checkpoint = session().log.find((event) => event.kind === 'checkpoint');
  assert.ok(checkpoint?.kind === 'checkpoint');
  const current: { state: Record<string, unknown> } = JSON.parse(wire.agentEvent.encode(checkpoint));
  const { asides: _asides, skills: _skills, snapshotTurn: _snapshotTurn, files: _files, ...versionOne } = current.state;
  const older = JSON.stringify({ ...current, state: versionOne });
  assert.ok(!parseJson(wire.agentEvent, older).ok);
  const upgraded = { ...checkpoint, state: { ...checkpoint.state, snapshotTurn: checkpoint.state.counters.userTurns } };
  assert.deepEqual(parseJson(wire.agentEvent, wire.upgradedEventText(older, 1)), { ok: true, value: upgraded });
});

test('X16, R1: a checkpoint written at version 9 holds the model call its phase awaits, sent to the agent\'s model then', () => {
  const driver = new Driver(parameters());
  driver.user('go');
  assert.equal(driver.state.phase.kind, 'AwaitingModel');
  const checkpoint = session().log.find((event) => event.kind === 'checkpoint');
  assert.ok(checkpoint?.kind === 'checkpoint');
  const awaiting: AgentEvent = { ...checkpoint, state: driver.state };
  assert.equal(driver.state.modelCalls.length, 1);
  const current: { state: Record<string, unknown> } = JSON.parse(wire.agentEvent.encode(awaiting));
  const { modelCalls: _modelCalls, ...versionNine } = current.state;
  const older = JSON.stringify({ ...current, state: versionNine });
  assert.ok(!parseJson(wire.agentEvent, older).ok, 'the version 9 text does not parse as version 10');
  assert.deepEqual(parseJson(wire.agentEvent, wire.upgradedEventText(older, 9)), { ok: true, value: awaiting });
  // A checkpoint of an agent awaiting no model call holds none.
  const idle: { state: Record<string, unknown> } = JSON.parse(wire.agentEvent.encode(checkpoint));
  const { modelCalls: _none, ...idleNine } = idle.state;
  const upgraded = parseJson(wire.agentEvent, wire.upgradedEventText(JSON.stringify({ ...idle, state: idleNine }), 9));
  assert.ok(upgraded.ok && upgraded.value.kind === 'checkpoint');
  assert.deepEqual(upgraded.value.state.modelCalls, checkpoint.state.phase.kind === 'AwaitingModel' || checkpoint.state.phase.kind === 'Compacting' ? [{ effect: checkpoint.state.phase.effect, model: checkpoint.state.model }] : []);
});

test('26.4: the new hook events, answers, effects and asides survive encoding and parsing unchanged', () => {
  const guard: HookDefinition = { ...hookAt('guard', 'BeforeToolCall'), kind: 'Command' };
  const driver = new Driver(parameters({ hooks: [hookAt('screen', 'UserPromptSubmit'), guard, hookAt('mover', 'BeforeToolCall')] }));
  driver.user('go');
  // The message waits on its hook beside the main line: the state holds the aside.
  const screen = driver.last('RunHook');
  const waiting = parseJson(wire.agentState, wire.agentState.encode(driver.state));
  assert.ok(waiting.ok && waiting.value.asides.length === 1);
  assert.deepEqual(waiting.value, driver.state);
  driver.send({ kind: 'HookVerdict', at: driver.at(), effect: screen.id, answer: { kind: 'Verdict', verdict: { kind: 'Allow' } }, decision: { kind: 'NoDecision' }, ahead: [], egress: [] });
  const original = write('/workspace/a.txt', 'a');
  driver.reply([use('c1', original)]);
  const command = driver.last('RunHookCommand');
  const ran: HookAnswer = { kind: 'Ran', end: { kind: 'Exited', code: 0 }, stdout: textPayload('ok'), stderr: textPayload(''), changes: [] };
  driver.send({ kind: 'HookVerdict', at: driver.at(), effect: command.id, answer: ran, decision: { kind: 'NoDecision' }, ahead: [], egress: [] });
  const rewritten = write('/workspace/notes/a.txt', 'a');
  const answer: HookAnswer = { kind: 'Rewritten', reason: 'kept together', arguments: textPayload('{"path":"notes/a.txt","content":"a"}'), original, rewritten };
  driver.send({ kind: 'HookVerdict', at: driver.at(), effect: driver.last('RunHook').id, answer, decision: { kind: 'NoDecision' }, ahead: [], egress: [] });
  for (const event of driver.log) {
    const parsed = parseJson(wire.agentEvent, wire.agentEvent.encode(event));
    assert.ok(parsed.ok, parsed.ok ? '' : `${event.kind}: ${parsed.error.path} expected ${parsed.error.expected}`);
    assert.deepEqual(parsed.value, event);
  }
  for (const each of driver.effects) assert.deepEqual(parseJson(wire.effect, wire.effect.encode(each)), { ok: true, value: each });
  assert.ok(driver.log.some((event) => event.kind === 'hook_verdict' && event.answer.kind === 'Rewritten'));
  assert.ok(driver.log.some((event) => event.kind === 'tool_call' && event.invocation.kind === 'File' && event.invocation.op.kind === 'Write' && event.invocation.op.path === '/workspace/notes/a.txt'));
});

test('D51: what a program hook returns parses as a verdict or a rewrite of the call, and nothing else', () => {
  const rewrite = parseJson(wire.hookOutput, '{"kind":"Rewrite","reason":"r","arguments":{"path":"x"}}');
  assert.ok(rewrite.ok && rewrite.value.kind === 'Rewrite');
  assert.equal(new TextDecoder().decode(rewrite.value.arguments.bytes), '{"path":"x"}');
  assert.ok(!parseJson(wire.hookOutput, '{"kind":"Rewrite","reason":"r","arguments":[1]}').ok, 'arguments are an object');
  assert.ok(!parseJson(wire.hookOutput, '{"kind":"Rewrite","arguments":{}}').ok, 'a rewrite says why');
  assert.ok(!parseJson(wire.hookOutput, '{"kind":"Replace"}').ok);
});

test('X16, 26.4: a checkpoint written at event version 2 loads with no hooks beside the main line, and other events pass unchanged', () => {
  const driver = session();
  const checkpoint = driver.log.find((event) => event.kind === 'checkpoint');
  assert.ok(checkpoint?.kind === 'checkpoint');
  const current: { state: Record<string, unknown> } = JSON.parse(wire.agentEvent.encode(checkpoint));
  const { asides: _asides, ...olderState } = current.state;
  const older = JSON.stringify({ ...current, state: olderState });
  assert.ok(!parseJson(wire.agentEvent, older).ok, 'the version 2 text does not parse as version 3');
  const upgrade = (text: string): string => wire.upgradedEventText(text, 2);
  const upgraded = parseJson(wire.agentEvent, upgrade(older));
  assert.ok(upgraded.ok);
  assert.deepEqual(upgraded.value, checkpoint);
  const other = wire.agentEvent.encode(driver.log[0]!);
  assert.equal(upgrade(other), other);
});

test('X16, 30.4: a checkpoint written at event version 3 loads with its own turn as the last one sealed, so a turn under way is not sealed halfway', () => {
  const driver = session();
  const checkpoint = driver.log.find((event) => event.kind === 'checkpoint');
  assert.ok(checkpoint?.kind === 'checkpoint');
  const current: { state: Record<string, unknown> } = JSON.parse(wire.agentEvent.encode(checkpoint));
  const { snapshotTurn: _snapshotTurn, ...olderState } = current.state;
  const older = JSON.stringify({ ...current, state: olderState });
  assert.ok(!parseJson(wire.agentEvent, older).ok, 'the version 3 text does not parse as version 4');
  const upgrade = (text: string): string => wire.upgradedEventText(text, 3);
  const upgraded = parseJson(wire.agentEvent, upgrade(older));
  assert.ok(upgraded.ok && upgraded.value.kind === 'checkpoint');
  assert.deepEqual(upgraded.value, { ...checkpoint, state: { ...checkpoint.state, snapshotTurn: checkpoint.state.counters.userTurns } });
  const other = wire.agentEvent.encode(driver.log[0]!);
  assert.equal(upgrade(other), other);
});

/** `value` with every `protected` field taken out: what version 6 logged. */
function withoutZones(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutZones);
  if (typeof value !== 'object' || value === null) return value;
  const out: { [key: string]: unknown } = {};
  for (const [key, item] of Object.entries(value)) if (key !== 'protected') out[key] = withoutZones(item);
  return out;
}

test('X16, 18.4, 30.1: what version 6 logged, a write with its read guard among it, loads at version 7 with no read-only zones on a program\'s access, a write or a removal, and a waiting request is upgraded however old', () => {
  assert.ok(wire.EVENT_SCHEMA_VERSION >= 7);
  const calls: readonly ToolInvocation[] = [
    { kind: 'Exec', tool: tool('run_code'), program: { kind: 'JavaScript', code: '1' } },
    { kind: 'File', tool: tool('write_file'), op: { kind: 'Remove', path: path('/workspace/old'), recursive: true } },
    { kind: 'File', tool: tool('write_file'), op: { kind: 'Write', path: path('/workspace/new'), content: textPayload('x'), mode: 'CreateOrOverwrite' } },
  ];
  for (const call of calls) {
    const driver = new Driver(parameters());
    driver.user('go');
    driver.reply([use('c1', call)]);
    // The log holds the call as the model made it; the zones are on the request the agent makes of it.
    assert.ok(driver.log.some((event) => event.kind === 'tool_call' && event.invocation.kind === call.kind), `${call.kind}: the log holds the call`);
    for (const event of driver.log) {
      const current = wire.agentEvent.encode(event);
      assert.equal(wire.upgradedEventText(JSON.stringify(withoutZones(JSON.parse(current))), 6), current, event.kind);
    }
    // The request itself waits in the outbox, which has no version.
    const request = driver.last('WorkspaceOp');
    const current = wire.effect.encode(request);
    const older = JSON.stringify(withoutZones(JSON.parse(current)));
    assert.notEqual(older, current, call.kind);
    if (call.kind === 'File' && call.op.kind === 'Write') assert.ok(older.includes('"guard":{"kind":"'), 'a version 6 write carries its read guard');
    assert.ok(!parseJson(wire.effect, older).ok, 'the version 6 text does not parse as version 7');
    for (const version of [wire.OLDEST_WIRE_VERSION, 6]) assert.deepEqual(parseJson(wire.effect, wire.upgradedEffectText(older, version)), { ok: true, value: request });
    assert.equal(wire.upgradedEffectText(current, wire.OLDEST_WIRE_VERSION), current, 'a current effect is left as it is');
  }
});

/** `value` with the read guard taken off every request to write or edit: what version 4 stored. */
function withoutGuards(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutGuards);
  if (typeof value !== 'object' || value === null) return value;
  const out: { [key: string]: unknown } = {};
  for (const [key, item] of Object.entries(value)) out[key] = withoutGuards(item);
  if ((out['kind'] === 'Write' || out['kind'] === 'Edit') && 'layer' in out) delete out['guard'];
  return out;
}

test('X16, PJ5, 18.4: each step of the effect chain changes only what its version changed, and an effect stored at version 4 is read as version 7 writes it', () => {
  assert.equal(wire.EFFECT_UPGRADES.length, wire.EVENT_SCHEMA_VERSION - 1, 'one step per past version, as for events');
  const calls: readonly ToolInvocation[] = [
    { kind: 'File', tool: tool('write_file'), op: { kind: 'Write', path: path('/workspace/new'), content: textPayload('x'), mode: 'CreateOrOverwrite' } },
    { kind: 'File', tool: tool('edit_file'), op: { kind: 'Edit', path: path('/workspace/new'), find: 'x', replace: 'y', occurrence: 'ExactlyOne' } },
    { kind: 'Exec', tool: tool('run_code'), program: { kind: 'JavaScript', code: '1' } },
  ];
  for (const call of calls) {
    const driver = new Driver(parameters());
    driver.user('go');
    driver.reply([use('c1', call)]);
    const request = driver.last('WorkspaceOp');
    const current = wire.effect.encode(request);
    // What each version stored: version 7 added the zones, version 5 the guards.
    const atSix = JSON.stringify(withoutZones(JSON.parse(current)));
    const atFour = JSON.stringify(withoutGuards(JSON.parse(atSix)));
    const step = (from: number, text: string): string => {
      const upgrade = wire.EFFECT_UPGRADES[from - 1];
      assert.ok(upgrade !== undefined);
      return upgrade(text);
    };
    // 1 to 4, 5 to 6: nothing an effect holds changed; the text passes as it is.
    for (const from of [1, 2, 3, 5]) for (const text of [atFour, atSix, current]) assert.equal(step(from, text), text, `${call.kind}: step from ${from}`);
    // 4 to 5: a write or an edit made then had no read check.
    const atFive = step(4, atFour);
    const guarded = call.kind === 'File';
    if (guarded) {
      assert.notEqual(atFour, atSix, `${call.kind}: version 4 had no guard`);
      assert.deepEqual(JSON.parse(atFive).body.op.request.guard, { kind: 'Unguarded' });
    }
    assert.deepEqual(JSON.parse(atFive), JSON.parse(guarded ? JSON.stringify(withGuard(JSON.parse(atSix))) : atSix), `${call.kind}: step from 4`);
    assert.equal(step(4, atSix), atSix, 'a guard already there is kept');
    // 6 to 7: the zones, where missing.
    assert.deepEqual(JSON.parse(step(6, atSix)), JSON.parse(current), `${call.kind}: step from 6`);
    assert.equal(step(6, current), current);
    // The whole chain, from the version stored or from none recorded.
    const expected = guarded ? JSON.parse(JSON.stringify(withGuard(JSON.parse(current)))) : JSON.parse(current);
    for (const version of [wire.OLDEST_WIRE_VERSION, 4]) {
      const parsed = parseJson(wire.effect, wire.upgradedEffectText(atFour, version));
      assert.ok(parsed.ok, `${call.kind}: the version 4 effect parses once upgraded from ${version}`);
      assert.deepEqual(JSON.parse(wire.effect.encode(parsed.value)), expected);
    }
    if (guarded) assert.ok(!parseJson(wire.effect, atFour).ok, 'the version 4 text does not parse as version 7');
  }
});

/** `value` with the guard of its one write or edit set to `Unguarded`, as the version 4 upgrade sets it. */
function withGuard(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withGuard);
  if (typeof value !== 'object' || value === null) return value;
  const out: { [key: string]: unknown } = {};
  for (const [key, item] of Object.entries(value)) out[key] = withGuard(item);
  if ((out['kind'] === 'Write' || out['kind'] === 'Edit') && 'layer' in out) out['guard'] = { kind: 'Unguarded' };
  return out;
}

test('X16, 30.4: a checkpoint written at event version 5 loads with no turn snapshot taken yet, so Interval snapshots its next turn', () => {
  const driver = session();
  const checkpoint = driver.log.find((event) => event.kind === 'checkpoint');
  assert.ok(checkpoint?.kind === 'checkpoint');
  const current: { state: Record<string, unknown> } = JSON.parse(wire.agentEvent.encode(checkpoint));
  const { turnSnapshotAt: _turnSnapshotAt, ...olderState } = current.state;
  const older = JSON.stringify({ ...current, state: olderState });
  const upgrade = (text: string): string => wire.upgradedEventText(text, 5);
  const upgradedText = upgrade(older);
  const fields: { state: Record<string, unknown> } = JSON.parse(upgradedText);
  assert.equal(fields.state['turnSnapshotAt'], null, 'the upgrade writes the field');
  const upgraded = parseJson(wire.agentEvent, upgradedText);
  assert.ok(upgraded.ok && upgraded.value.kind === 'checkpoint');
  assert.deepEqual(upgraded.value, { ...checkpoint, state: { ...checkpoint.state, turnSnapshotAt: { kind: 'None' } } });
  // A snapshot time the checkpoint holds round-trips, and other events pass unchanged.
  const taken = { ...checkpoint, state: { ...checkpoint.state, turnSnapshotAt: { kind: 'Some' as const, value: checkpoint.at } } };
  assert.deepEqual(parseJson(wire.agentEvent, upgrade(wire.agentEvent.encode(taken))), { ok: true, value: taken });
  const other = wire.agentEvent.encode(driver.log[0]!);
  assert.equal(upgrade(other), other);
});

test('X16, 27.2: a decision logged at version 7, and an answer waiting with one, load at version 8 naming the one service such a log was asked of', () => {
  const record = {
    use: { kind: 'Judge', check: 'documented' },
    mode: { kind: 'Shadow' },
    thresholds: { yesAtLeast: 0.9, noAtMost: 0.1 },
    outcome: { kind: 'Decided', answer: 'Yes', yes: 0.97 },
    usage: { inputTokens: 400, outputTokens: 1 },
    cost: 17,
    elapsedMs: 80,
  };
  const old = JSON.stringify({ kind: 'decision', seq: 7, at: 1000, effect: 'e-7', record });
  const upgraded = parseJson(wire.agentEvent, wire.upgradedEventText(old, 7));
  assert.ok(upgraded.ok && upgraded.value.kind === 'decision', JSON.stringify(upgraded));
  assert.equal(upgraded.value.record.service, wire.UNNAMED_DECISION_SERVICE);
  // A record that names its service already keeps the name; other events pass unchanged.
  const named = wire.agentEvent.encode(upgraded.value).replace(`"service":"${wire.UNNAMED_DECISION_SERVICE}"`, '"service":"jev"');
  assert.equal(wire.upgradedEventText(named, 7), named);
  const other = JSON.stringify({ kind: 'user_message', seq: 1, at: 1, text: 'took 80 ms', images: [], priority: 'Next' });
  assert.equal(wire.upgradedEventText(other, 7), other);
  const waiting = JSON.stringify({ kind: 'HookVerdict', at: 1000, effect: 'e-7', answer: { kind: 'Verdict', verdict: { kind: 'Allow' } }, decision: { kind: 'Asked', record }, egress: [] });
  const message = parseJson(wire.agentMessage, wire.upgradedMessageText(waiting, 7));
  assert.ok(message.ok && message.value.kind === 'HookVerdict' && message.value.decision.kind === 'Asked', JSON.stringify(message));
  assert.equal(message.value.decision.record.service, wire.UNNAMED_DECISION_SERVICE);
});

/** `text` with `asked` taken out wherever it is: what version 8 logged of a hook's ask. */
function withoutAsks(text: string): string {
  return JSON.stringify(JSON.parse(text), (key, value: unknown) => (key === 'asked' ? undefined : value));
}

test('X16, 8.6: a hook asked at version 8, and the gates a checkpoint held then, load at version 9 with what the request was built from unrecorded, and are asked again as then', () => {
  const guard: HookDefinition = { ...hookAt('guard', 'BeforeToolCall'), kind: 'Command' };
  const params = parameters({ hooks: [hookAt('screen', 'UserPromptSubmit'), guard] });
  const driver = new Driver(params);
  driver.user('go');
  driver.send({ kind: 'HookVerdict', at: driver.at(), effect: driver.last('RunHook').id, answer: { kind: 'Verdict', verdict: { kind: 'Allow' } }, decision: { kind: 'NoDecision' }, ahead: [], egress: [] });
  driver.reply([use('c1', write('/workspace/b', 'x'))]);
  const command = driver.last('RunHookCommand');
  // A message during the call: its hook waits beside the main line, so the state holds two gates.
  driver.user('more');
  assert.equal(driver.state.asides.length, 1);
  const unrecorded = { kind: 'Unrecorded' } as const;

  const calls = driver.log.filter((event) => event.kind === 'hook_call');
  assert.equal(calls.length, 3);
  for (const call of calls) {
    const current = wire.agentEvent.encode(call);
    const old = withoutAsks(current);
    assert.ok(!parseJson(wire.agentEvent, old).ok, 'the version 8 text does not parse as version 9');
    assert.deepEqual(parseJson(wire.agentEvent, wire.upgradedEventText(old, 8)), { ok: true, value: { ...call, asked: unrecorded } });
    // Text at version 9, and text with no version read as the oldest, keep what they recorded.
    assert.equal(wire.upgradedEventText(current, 8), current);
    assert.deepEqual(parseJson(wire.agentEvent, wire.upgradedEventText(current, wire.OLDEST_WIRE_VERSION)), { ok: true, value: call });
  }

  const checkpoint = session().log.find((event) => event.kind === 'checkpoint');
  assert.ok(checkpoint?.kind === 'checkpoint');
  const held: AgentEvent = { ...checkpoint, state: driver.state };
  const current = wire.agentEvent.encode(held);
  const old = withoutAsks(current);
  assert.ok(!parseJson(wire.agentEvent, old).ok, 'the version 8 checkpoint does not parse as version 9');
  const upgraded = parseJson(wire.agentEvent, wire.upgradedEventText(old, 8));
  assert.ok(upgraded.ok && upgraded.value.kind === 'checkpoint');
  assert.equal(upgraded.value.state.asides[0]?.gate.asked.kind, 'Unrecorded');
  const slot = upgraded.value.state.phase.kind === 'AwaitingTools' ? upgraded.value.state.phase.slots[0] : undefined;
  assert.ok(slot?.stage.kind === 'BeforeHooks' && slot.stage.gate.asked.kind === 'Unrecorded');
  assert.equal(JSON.stringify(JSON.parse(wire.agentEvent.encode(upgraded.value)), (key, value: unknown) => (key === 'asked' ? unrecorded : value)), JSON.stringify(JSON.parse(current), (key, value: unknown) => (key === 'asked' ? unrecorded : value)));
  assert.equal(wire.upgradedEventText(current, 8), current);

  // A log of version 8, upgraded, is asked again as version 8 asked it: from the state at the restart.
  const revived = new Driver(params);
  const log = driver.log.map((event) => {
    const parsed = parseJson(wire.agentEvent, wire.upgradedEventText(withoutAsks(wire.agentEvent.encode(event)), 8));
    assert.ok(parsed.ok);
    return parsed.value;
  });
  for (const event of log) revived.state = revived.actor.apply(revived.state, event);
  const again = revived.send({ kind: 'Resumed', at: driver.at(), unanswered: [command.id] });
  assert.deepEqual(again.effects, [command]);
});

test('X16, 8.6: version 11 gives a model call waiting in an outbox the tools it was decided with; an older one is read with none, and only that step changes it', () => {
  const driver = new Driver(parameters());
  driver.user('go');
  const call = driver.last('CallModel');
  assert.ok(call.body.kind === 'CallModel');
  const current = wire.effect.encode(call);
  const stored = JSON.parse(current);
  delete stored.body.tools;
  const atTen = JSON.stringify(stored);
  assert.ok(!parseJson(wire.effect, atTen).ok, 'the version 10 text does not parse as version 11');
  const step = wire.EFFECT_UPGRADES[9];
  assert.ok(step !== undefined);
  assert.deepEqual(JSON.parse(step(atTen)).body.tools, []);
  assert.equal(step(current), current, 'tools already there are kept');
  for (const [index, upgrade] of wire.EFFECT_UPGRADES.entries()) if (index !== 9) assert.equal(upgrade(atTen), atTen, `step from ${index + 1}`);
  const parsed = parseJson(wire.effect, wire.upgradedEffectText(atTen, wire.OLDEST_WIRE_VERSION));
  assert.ok(parsed.ok && parsed.value.body.kind === 'CallModel');
  assert.deepEqual(parsed.value.body.tools, []);
});

test('X16: stored text that is not JSON, or not the structure an upgrade changes, upgrades to text whose parse is a typed error', () => {
  // Found by fuzzing: the upgrades threw a SyntaxError on text that is not JSON ("8?"), and an Error on an effect whose body is not a structure.
  const texts = ['8?', '', '[]', 'null', '"text"', '{"body":5}', '{"body":{"kind":"WorkspaceOp","op":[]}}', '{"kind":"tool_result","outcome":1}', '{"kind":"checkpoint","state":"x"}', '{"kind":"checkpoint","state":{"phase":null}}', `${'['.repeat(100_000)}${']'.repeat(100_000)}`];
  for (const text of texts) {
    for (const version of [wire.OLDEST_WIRE_VERSION, 4, 9, wire.EVENT_SCHEMA_VERSION]) {
      assert.equal(parseJson(wire.agentEvent, wire.upgradedEventText(text, version)).ok, false, text);
      assert.equal(parseJson(wire.effect, wire.upgradedEffectText(text, version)).ok, false, text);
      assert.equal(parseJson(wire.agentMessage, wire.upgradedMessageText(text, version)).ok, false, text);
    }
  }
});
