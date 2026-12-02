import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HostName, hashText, textPayload } from '@fwa/core';
import type { AgentEvent, AgentMessage, Denial, FsReply, Program } from '@fwa/core';
import type { Codec } from '../src/index.ts';
import { parseJson, wire } from '../src/index.ts';
import { Driver, count, effect, hookAt, lookup, must, parameters, path, read, roleName, statted, text, tool, use, write } from '../../core/test/support.ts';

const written = (file: string): FsReply => ({ kind: 'Written', change: { kind: 'Added', path: path(file), hash: hashText(file) } });

/** A session touching most event, effect and state variants. */
function session(): Driver {
  const driver = new Driver(parameters({ hooks: [hookAt('guard', 'BeforeToolCall'), hookAt('audit', 'AfterToolCall')], checkpointInterval: count(5) }));
  const allow = (): void => {
    driver.send({ kind: 'HookVerdict', at: driver.at(), effect: driver.last('RunHook').id, answer: { kind: 'Verdict', verdict: { kind: 'Allow' } } , decision: { kind: 'NoDecision' }, egress: [] });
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
    assert.deepEqual(parseJson(wire.agentEvent, wire.currentEventText(wire.OLDEST_WIRE_VERSION, current)), { ok: true, value: event });
    const old = strip(current);
    if (old !== current) changed++;
    assert.equal(parseJson(wire.agentEvent, old).ok, old === current, `${event.kind} at version 1 parses only after the upgrade`);
    const upgraded = parseJson(wire.agentEvent, wire.currentEventText(1, old));
    assert.ok(upgraded.ok, `${event.kind}: ${upgraded.ok ? '' : upgraded.error.path}`);
  }
  assert.ok(changed > 3, 'the session has events that version 1 wrote differently');
  const message: AgentMessage = { kind: 'UserMessage', at: driver.at(), text: 'hi', images: [], priority: 'Next' };
  const old = strip(wire.agentMessage.encode(message));
  assert.deepEqual(parseJson(wire.agentMessage, wire.currentMessageText(wire.OLDEST_WIRE_VERSION, old)), { ok: true, value: message });
  assert.throws(() => wire.currentEventText(wire.EVENT_SCHEMA_VERSION + 1, old), /newer than this build/);
});
