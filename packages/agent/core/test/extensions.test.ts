import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HostName, SKILL_INDEX, ToolSource, assembleRequest, describeDenial, needsWithinPolicy, textPayload, unknownShape } from '../src/index.ts';
import type { AgentParameters, EgressRule, ExtensionNeeds, ToolDescriptor, ToolInvocation } from '../src/index.ts';
import { Driver, TOOLS, actorId, count, leadRole, lookup, must, parameters, path, roleName, text, tokens, tool, usd, use } from './support.ts';

const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

function request(driver: Driver) {
  const call = driver.last('CallModel');
  if (call.body.kind !== 'CallModel') throw new Error('not a model call');
  const from = call.body.fromSeq;
  const through = call.body.throughSeq;
  return assembleRequest(driver.params, {
    purpose: call.body.purpose,
    model: call.body.model,
    loadedTools: call.body.tools,
    injected: [],
    events: driver.log.filter((event) => event.seq >= from && event.seq <= through),
  });
}

function deferred(name: string, description: string): ToolDescriptor {
  return {
    name: tool(name),
    source: must(ToolSource.parse('tracker')),
    description,
    input: unknownShape,
    output: unknownShape,
    access: 'ReadOnly',
    polling: { kind: 'NotPolling' },
    loading: 'Deferred',
  };
}

const builtin = must(ToolSource.parse('builtin'));
const withDeferred = (): AgentParameters =>
  parameters({
    role: leadRole({ tools: [...leadRole().tools, tool('issue_get'), tool('issue_list')] }),
    tools: [...TOOLS, deferred('issue_get', 'Reads one issue.'), deferred('issue_list', 'Lists issues.'), deferred('issue_close', 'Closes an issue.')],
    sources: [
      { source: builtin, style: 'Direct' },
      { source: must(ToolSource.parse('tracker')), style: 'Direct' },
    ],
  });

const load = (...names: string[]): ToolInvocation => ({ kind: 'LoadTools', tool: tool('lookup'), query: 'issue', tools: names.map(tool) });

test('deferred loading (T4): a deferred tool is not defined until it is loaded, then it is from the next request on', () => {
  const driver = new Driver(withDeferred());
  driver.user('go');
  const before = request(driver).tools.map((t) => t.name);
  assert.ok(!before.includes(tool('issue_get')), 'a deferred tool is not in the first request');

  const out = driver.reply([use('c1', load('issue_get', 'issue_close', 'read_file'))]);
  // Answered at once: nothing runs outside the core.
  assert.deepEqual(out.events.map((e) => e.kind), ['assistant_message', 'tool_call', 'tool_result', 'model_call']);
  const call = out.events.find((e) => e.kind === 'tool_call');
  // Only what the role holds and is deferred is loaded: not issue_close (not held), not read_file (never deferred).
  assert.deepEqual(call?.kind === 'tool_call' && call.invocation.kind === 'LoadTools' && call.invocation.tools, [tool('issue_get')]);
  assert.deepEqual(driver.state.loadedTools, [tool('issue_get')]);
  // The next call carries what was loaded when it was decided: the shell offers that, not what its state says then.
  const next = driver.last('CallModel');
  assert.deepEqual(next.body.kind === 'CallModel' && next.body.tools, [tool('issue_get')]);

  const after = request(driver);
  assert.ok(after.tools.map((t) => t.name).includes(tool('issue_get')));
  assert.ok(!after.tools.map((t) => t.name).includes(tool('issue_list')), 'a deferred tool that was not asked for stays out');
  const results = after.items.find((item) => item.kind === 'ToolResults');
  assert.ok(results?.kind === 'ToolResults');
  assert.match(decode(results.results[0]!.content.bytes), /^Found\..*\n- issue_get \(tracker, direct\): Reads one issue\.$/);
});

test('deferred loading: loading again adds to what is loaded, and a search with no match says so', () => {
  const driver = new Driver(withDeferred());
  driver.user('go');
  driver.reply([use('c1', load('issue_get'))]);
  driver.reply([use('c2', load('issue_list', 'issue_get'))]);
  assert.deepEqual([...driver.state.loadedTools].sort(), [tool('issue_get'), tool('issue_list')]);
  driver.reply([use('c3', load())]);
  const results = request(driver).items.filter((item) => item.kind === 'ToolResults').at(-1);
  assert.ok(results?.kind === 'ToolResults');
  assert.match(decode(results.results[0]!.content.bytes), /no deferred tool matches/);
});

test('a tool that answers with a denial is recorded as a policy denial, not as a failure', () => {
  const driver = new Driver(parameters());
  driver.user('go');
  driver.reply([use('c1', lookup('x'))]);
  const denial = { kind: 'ExtensionNeedsExceedPolicy', extension: '/workspace/skills/deploy', role: roleName('lead'), need: { kind: 'Tool', tool: 'run_code' } } as const;
  const out = driver.send({ kind: 'ToolResult', at: driver.at(), effect: driver.last('RunTool').id, outcome: { kind: 'Denied', denial }, egress: [] });
  assert.deepEqual(out.events.map((e) => e.kind), ['policy_denied', 'model_call']);
  const denied = out.events[0];
  assert.deepEqual(denied?.kind === 'policy_denied' && denied.denial, denial);
  const results = request(driver).items.filter((item) => item.kind === 'ToolResults').at(-1);
  assert.ok(results?.kind === 'ToolResults');
  assert.equal(decode(results.results[0]!.content.bytes), describeDenial(denial));
  assert.match(describeDenial(denial), /denied: "\/workspace\/skills\/deploy" needs the tool "run_code", which no policy rule allows role "lead"/);
});

function skilled(): AgentParameters {
  const index: ToolDescriptor = { ...deferred('skill_index', 'Lists skills.'), source: builtin, loading: 'Upfront' };
  return parameters({ role: leadRole({ tools: [...leadRole().tools, SKILL_INDEX] }), tools: [...TOOLS, index] });
}

test('the skills index is read at the start of every epoch and reaches the model as data (C5, D21)', () => {
  const driver = new Driver(skilled());
  const out = driver.user('go');
  assert.deepEqual(out.events.map((e) => e.kind), ['user_message', 'tool_call']);
  const run = driver.last('RunTool');
  assert.ok(run.body.kind === 'RunTool' && run.body.tool === SKILL_INDEX);
  assert.deepEqual(run.body.caller, { kind: 'System', purpose: 'SkillIndex', index: 0 });
  const done = driver.send({ kind: 'ToolResult', at: driver.at(), effect: run.id, outcome: { kind: 'Succeeded', content: textPayload('- deploy: ships it') }, egress: [] });
  assert.deepEqual(done.events.map((e) => e.kind), ['tool_result', 'model_call']);
  const built = request(driver);
  const data = built.items.find((item) => item.kind === 'Data');
  assert.deepEqual(data, { kind: 'Data', label: 'Skills', content: textPayload('- deploy: ships it') });
  // Appended once, like project instructions (C6): later turns only add after it, so the prefix stays the same (C5).
  const position = built.items.findIndex((item) => item.kind === 'Data');
  driver.reply([text('done')]);
  driver.user('more');
  assert.equal(driver.log.filter((event) => event.kind === 'tool_call').length, 1, 'the index is not read again within the epoch');
  const later = request(driver);
  assert.deepEqual(later.items.slice(0, position + 1), built.items.slice(0, position + 1));
});

test('a role without the skills index tool gets no index call', () => {
  const driver = new Driver(parameters());
  const out = driver.user('go');
  assert.deepEqual(out.events.map((e) => e.kind), ['user_message', 'model_call']);
});

const host = must(HostName.parse('api.example.com'));
const RULES: readonly EgressRule[] = [{ id: 'api', roles: [roleName('lead')], host, methods: ['GET'], path: { kind: 'Prefix', prefix: '/v1' } }];
const NONE: ExtensionNeeds = { tools: [], paths: [], egress: [] };

test('extension needs: every tool, path and egress need must be covered by the loading role (D21, 18.5)', () => {
  const params = parameters();
  const check = (needs: Partial<ExtensionNeeds>) => needsWithinPolicy(params, RULES, 'deploy', { ...NONE, ...needs });
  assert.deepEqual(check({}), { ok: true, value: true });
  assert.deepEqual(
    check({
      tools: ['read_file', 'run_code'],
      paths: [
        { prefix: path('/workspace/src'), access: 'ReadWrite' },
        { prefix: path('/etc/hosts'), access: 'Read' },
      ],
      egress: [{ host, methods: ['GET'], pathPrefix: '/v1/items' }],
    }),
    { ok: true, value: true },
  );

  const denied = (needs: Partial<ExtensionNeeds>) => {
    const result = check(needs);
    assert.ok(!result.ok && result.error.kind === 'ExtensionNeedsExceedPolicy');
    assert.equal(result.error.extension, 'deploy');
    assert.equal(result.error.role, roleName('lead'));
    return result.error.need;
  };
  // In the manifest but not in the role; and not in the manifest at all.
  assert.deepEqual(denied({ tools: ['read_file', 'forbidden'] }), { kind: 'Tool', tool: 'forbidden' });
  assert.deepEqual(denied({ tools: ['no_such_tool'] }), { kind: 'Tool', tool: 'no_such_tool' });
  // Outside every path rule; readable but not writable; wider than the rule.
  assert.deepEqual(denied({ paths: [{ prefix: path('/memory'), access: 'Read' }] }), { kind: 'Path', prefix: path('/memory'), access: 'Read' });
  assert.deepEqual(denied({ paths: [{ prefix: path('/etc'), access: 'ReadWrite' }] }), { kind: 'Path', prefix: path('/etc'), access: 'ReadWrite' });
  assert.deepEqual(denied({ paths: [{ prefix: path('/'), access: 'Read' }] }), { kind: 'Path', prefix: path('/'), access: 'Read' });
  // Another method, another host, a path above the rule's, a look-alike prefix.
  assert.deepEqual(denied({ egress: [{ host, methods: ['GET', 'POST'], pathPrefix: '/v1' }] }), { kind: 'Egress', host, method: 'POST', pathPrefix: '/v1' });
  const other = must(HostName.parse('other.example.com'));
  assert.deepEqual(denied({ egress: [{ host: other, methods: ['GET'], pathPrefix: '/v1' }] }), { kind: 'Egress', host: other, method: 'GET', pathPrefix: '/v1' });
  assert.deepEqual(denied({ egress: [{ host, methods: ['GET'], pathPrefix: '/' }] }), { kind: 'Egress', host, method: 'GET', pathPrefix: '/' });
  assert.deepEqual(denied({ egress: [{ host, methods: ['GET'], pathPrefix: '/v10' }] }), { kind: 'Egress', host, method: 'GET', pathPrefix: '/v10' });
});

test('extension needs: a rule for another role does not cover the need, and a read-only task cannot grant writes', () => {
  const reader = parameters({ role: leadRole({ name: roleName('reader') }) });
  const egress = needsWithinPolicy(reader, RULES, 'deploy', { ...NONE, egress: [{ host, methods: ['GET'], pathPrefix: '/v1' }] });
  assert.ok(!egress.ok && egress.error.kind === 'ExtensionNeedsExceedPolicy' && egress.error.need.kind === 'Egress');

  const delegated = parameters({
    task: {
      kind: 'Delegated',
      parent: actorId('main'),
      depth: 1,
      inputs: [],
      brief: {
        role: { role: roleName('lead'), withoutTools: [], extraInstructions: '' },
        objective: 'Look.',
        context: [{ kind: 'File', path: path('/workspace/a.md') }],
        boundaries: { kind: 'ReadOnly' },
        output: { kind: 'String' },
        acceptance: [{ kind: 'ModelJudged', name: 'complete', criterion: 'Looked.' }],
        stepCap: count(5),
        budget: { tokens: tokens(50_000), spend: usd(1_000_000), wallMs: count(60_000) },
      },
    },
  });
  const write = needsWithinPolicy(delegated, RULES, 'deploy', { ...NONE, paths: [{ prefix: path('/workspace'), access: 'ReadWrite' }] });
  assert.ok(!write.ok && write.error.kind === 'ExtensionNeedsExceedPolicy' && write.error.need.kind === 'Path');
  assert.ok(needsWithinPolicy(delegated, RULES, 'deploy', { ...NONE, paths: [{ prefix: path('/workspace'), access: 'Read' }] }).ok);
});
