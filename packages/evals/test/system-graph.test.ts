import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProviderByAgent } from '../src/index.ts';
import { open, settled, tempDirectory, toolResults } from './support.ts';

const config = exampleConfig(DEFAULT_EXAMPLE);

const node = {
  role: 'reader',
  context: [{ kind: 'Note', text: 'Part of a two-stage job.' }],
  acceptance: [{ kind: 'ModelJudged', name: 'done', criterion: 'The step is complete.' }],
  boundaries: { kind: 'ReadOnly' },
  output: { kind: 'Text' },
  step_cap: 5,
  budget: { tokens: 20000, spend_micro_usd: 500000, wall_ms: 60000 },
};

const workflow = {
  nodes: [
    { ...node, id: 'plan', objective: 'Say what to look at.' },
    { ...node, id: 'check', objective: 'Look at it.', inputs: ['plan'] },
  ],
  edges: [{ from: 'plan', to: 'check', input: 'plan' }],
  inputs: [],
  results: ['check'],
  on_failure: 'cancel_running',
  concurrency: 1,
  budget: { tokens: 100000, spend_micro_usd: 2500000, wall_ms: 300000 },
};

const conversation = (actor: string) => ({ kind: 'Conversation', actor });
const workflowNode = (actor: string) => ({ kind: 'WorkflowNode', actor });
const text = (value: string) => ({ kind: 'Literal', value: { kind: 'Text', text: value } });

test('F8: an agent reads the session\'s links, a workflow\'s graph and the build as facts, and cannot write them', async () => {
  const scripted = scriptedProviderByAgent('anthropic', {
    main: [
      reply(call('m1', 'spawn_workflow', workflow)),
      reply(call('m2', 'wait', { children: ['main.w1'] })),
      reply(
        // Which conversations ran as nodes of the workflow I started?
        call('q1', 'facts_query', { patterns: [{ subject: conversation('main'), predicate: 'spawned', object: '?workflow' }, { subject: '?agent', predicate: 'node_of', object: '?workflow' }], include: 'Current' }),
        // What fed the last node, as which role, and how did it end?
        call('q2', 'facts_query', {
          patterns: [
            { subject: '?node', predicate: 'feeds', object: workflowNode('main.w1.check') },
            { subject: '?node', predicate: 'node_role', object: '?role' },
            { subject: '?node', predicate: 'node_state', object: '?state' },
            { subject: '?node', predicate: 'in_workflow', object: '?workflow' },
          ],
          include: 'Current',
        }),
        call('q3', 'facts_query', { patterns: [{ subject: workflowNode('main.w1.check'), predicate: 'node_state', object: '?state' }], include: 'Current' }),
        // Can this build index code?
        call('q4', 'facts_query', { patterns: [{ subject: '?build', predicate: 'has_tool', object: text('facts_index') }], include: 'Current' }),
        call('q5', 'facts_vocabulary', {}),
        call('w1', 'facts_assert', { facts: [{ subject: conversation('main'), predicate: 'spawned', object: conversation('main.7'), origin: 'agent_observed' }] }),
        call('w2', 'facts_assert', { facts: [{ subject: workflowNode('main.w1.check'), predicate: 'node_state', object: text('Failed'), origin: 'agent_observed' }] }),
        call('w3', 'facts_retract', { fact: 'self#0.0', reason: 'I would rather it were another commit.' }),
      ),
      reply(say('Looked.')),
    ],
    'main.w1.plan': [reply(say('Look at the README.'))],
    'main.w1.check': [reply(say('It is there.'))],
  });
  const opened = await open(tempDirectory('system-graph'), config, scripted.provider);
  try {
    opened.session.send('Run the two stages, then say what ran.', 'Next');
    const state = await settled(opened, 120_000);
    assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } });

    const results = toolResults(scripted.requestsOf('main')[3]!.items).slice(-8);
    const rows = (result: string | undefined) => {
      assert.ok(result !== undefined && result.startsWith('Ok: '), result);
      return JSON.parse(result.slice('Ok: '.length)).rows;
    };
    const bound = (row: { bindings: { variable: string; node: unknown }[] }, name: string) => row.bindings.find((binding) => binding.variable === `?${name}`)?.node;

    const agents = rows(results[0]);
    assert.deepEqual(agents.map((row: never) => bound(row, 'agent')), [conversation('main.w1.plan'), conversation('main.w1.check')]);
    assert.deepEqual(bound(agents[0], 'workflow'), conversation('main.w1'));

    const fed = rows(results[1]);
    assert.equal(fed.length, 1);
    assert.deepEqual(bound(fed[0], 'node'), workflowNode('main.w1.plan'));
    assert.deepEqual(bound(fed[0], 'role'), text('reader'));
    assert.deepEqual(bound(fed[0], 'state'), text('Succeeded'));
    assert.deepEqual(bound(fed[0], 'workflow'), conversation('main.w1'));
    // Each fact says which event of which log it comes from: here, the workflow's own.
    assert.deepEqual(fed[0].facts.map((fact: { provenance: { conversation: string } }) => fact.provenance.conversation), ['main.w1', 'main.w1', 'main.w1', 'main.w1']);
    const ended = rows(results[2]);
    assert.equal(ended.length, 1, 'a node has one state: the one it is in now');
    assert.deepEqual(bound(ended[0], 'state'), text('Succeeded'));

    const builds = rows(results[3]);
    assert.equal(builds.length, 1);
    assert.equal(builds[0].facts[0].id.startsWith('self#0.'), true);

    // The vocabulary says which predicates an agent may write with.
    assert.ok(results[4]!.startsWith('Ok: '));
    const vocabulary: { predicate: { name: string }; access: string }[] = JSON.parse(results[4]!.slice('Ok: '.length)).predicates;
    const access = (name: string) => vocabulary.find((entry) => entry.predicate.name === name)?.access;
    assert.equal(access('imports'), 'Writable');
    for (const name of ['spawned', 'node_of', 'mail', 'feeds', 'node_state', 'has_tool', 'bug_summary']) assert.equal(access(name), 'ReadOnly', name);

    // Read-only: the refusals are typed, and nothing was added.
    assert.equal(results[5], 'Error: {"kind":"ReadOnlyPredicate","predicate":"spawned","graph":"conversations"}');
    assert.equal(results[6], 'Error: {"kind":"ReadOnlyPredicate","predicate":"node_state","graph":"workflows"}');
    assert.equal(results[7], 'Error: {"kind":"ReadOnlyFact","fact":"self#0.0","graph":"self"}');
  } finally {
    await opened.workspace.terminate();
  }
});
