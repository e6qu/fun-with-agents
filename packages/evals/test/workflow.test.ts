import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ActorId } from '@fwa/core';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProviderByAgent } from '../src/index.ts';
import { open, settled, tempDirectory, text, toolResults } from './support.ts';

const config = exampleConfig(DEFAULT_EXAMPLE);

const common = {
  context: [{ kind: 'Note', text: 'Part of a three-stage job.' }],
  acceptance: [{ kind: 'ModelJudged', name: 'done', criterion: 'The step is complete.' }],
  step_cap: 5,
  budget: { tokens: 20000, spend_micro_usd: 500000, wall_ms: 60000 },
};

const workflow = {
  nodes: [
    { ...common, id: 'plan', role: 'reader', objective: 'Decide which two files to write.', boundaries: { kind: 'ReadOnly' }, output: { kind: 'Json', schema: '{"type":"object","properties":{"files":{"type":"array","items":{"type":"string"}}},"required":["files"]}' } },
    { ...common, id: 'build-a', role: 'implementer', objective: 'Write the first file.', inputs: ['plan'], boundaries: { kind: 'WriteScope', paths: ['/workspace/out/a'] }, output: { kind: 'Text' } },
    { ...common, id: 'build-b', role: 'implementer', objective: 'Write the second file.', inputs: ['plan'], boundaries: { kind: 'WriteScope', paths: ['/workspace/out/b'] }, output: { kind: 'Text' } },
    { ...common, id: 'check', role: 'reader', objective: 'Check what was built.', inputs: ['a', 'b'], base: 'build-a', boundaries: { kind: 'ReadOnly' }, output: { kind: 'Text' } },
  ],
  edges: [
    { from: 'plan', to: 'build-a', input: 'plan' },
    { from: 'plan', to: 'build-b', input: 'plan' },
    { from: 'build-a', to: 'check', input: 'a' },
    { from: 'build-b', to: 'check', input: 'b' },
  ],
  inputs: [],
  results: ['check'],
  on_failure: 'cancel_running',
  concurrency: 2,
  budget: { tokens: 100000, spend_micro_usd: 2500000, wall_ms: 300000 },
};

test('M4: a three-stage workflow with a parallel middle stage completes, and every conversation and link is viewable', async () => {
  const cyclic = { ...workflow, nodes: [{ ...workflow.nodes[0], inputs: ['loop'] }, ...workflow.nodes.slice(1)], edges: [...workflow.edges, { from: 'check', to: 'plan', input: 'loop' }] };
  const scripted = scriptedProviderByAgent('anthropic', {
    main: [
      reply(call('m1', 'make_dir', { path: 'out' }), call('m2', 'make_dir', { path: 'out/a' }), call('m3', 'make_dir', { path: 'out/b' })),
      reply(call('m4', 'spawn_workflow', cyclic), call('m5', 'spawn_workflow', workflow)),
      reply(call('m6', 'wait', { children: ['main.w1'] })),
      reply(say('The workflow finished.')),
    ],
    'main.w1.plan': [reply(say('{"files":["a.txt","b.txt"]}'))],
    'main.w1.build-a': [reply(call('a1', 'write_file', { path: 'out/a/a.txt', content: 'from a' })), reply(say('a.txt written'))],
    'main.w1.build-b': [reply(call('b1', 'write_file', { path: 'out/b/b.txt', content: 'from b' })), reply(say('b.txt written'))],
    'main.w1.check': [reply(call('k1', 'read_file', { path: 'out/a/a.txt' }), call('k2', 'read_file', { path: 'out/b/b.txt' })), reply(say('a.txt is present; b.txt arrives only as a payload'))],
  });
  const opened = await open(tempDirectory('workflow'), config, scripted.provider);
  try {
    opened.session.send('Run the build as a workflow.', 'Next');
    const state = await settled(opened, 120_000);
    assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } });

    const main = scripted.requestsOf('main');
    // MA7: the cyclic graph was rejected when it was parsed, before anything ran.
    const spawnResults = toolResults(main[2]!.items).slice(-2);
    assert.match(spawnResults[0]!, /^Error: invalid tool call "spawn_workflow": not a valid workflow: the graph has a cycle/);
    assert.match(spawnResults[1]!, /^Ok: spawned workflow main\.w1 with 4 nodes/);

    // MA8: each node received exactly its declared inputs, as data.
    const builderInputs = scripted.requestsOf('main.w1.build-a')[0]!.items.filter((item) => item.kind === 'Data');
    assert.equal(builderInputs.length, 1);
    assert.ok(builderInputs[0]!.kind === 'Data');
    assert.equal(builderInputs[0]!.label, 'Input "plan" from plan');
    assert.equal(text(builderInputs[0]!.content.bytes), '{"files":["a.txt","b.txt"]}');
    const checkInputs = scripted.requestsOf('main.w1.check')[0]!.items.flatMap((item) => (item.kind === 'Data' ? [`${item.label}=${text(item.content.bytes)}`] : []));
    assert.deepEqual(checkInputs.sort(), ['Input "a" from build-a=a.txt written', 'Input "b" from build-b=b.txt written']);

    // D27: check's layer forks from build-a only. It sees a.txt as a file; b.txt it does not.
    const seen = toolResults(scripted.requestsOf('main.w1.check')[1]!.items);
    assert.equal(seen[0], 'Ok: from a');
    assert.match(seen[1]!, /^Error: no such file or directory: \/workspace\/out\/b\/b\.txt/);

    // The spawning agent got one result: the declared output and each node's final state.
    const afterWait = main[3]!.items;
    const note = afterWait.find((item) => item.kind === 'Note' && item.text.startsWith('Workflow main.w1 finished'));
    assert.ok(note?.kind === 'Note');
    assert.match(note.text, /plan: Succeeded/);
    assert.match(note.text, /check: Succeeded/);
    const result = afterWait.find((item) => item.kind === 'Data' && item.label.startsWith('Result of node check'));
    assert.ok(result?.kind === 'Data');
    assert.equal(text(result.content.bytes), 'a.txt is present; b.txt arrives only as a payload');

    // G1, G2: every conversation is listed, and the graph of links matches what happened.
    const directory = opened.session.directoryState();
    assert.deepEqual(directory.conversations.map((entry) => `${entry.id}:${entry.conversation}:${entry.state}`).sort(), [
      'main.w1.build-a:Agent:Completed',
      'main.w1.build-b:Agent:Completed',
      'main.w1.check:Agent:Completed',
      'main.w1.plan:Agent:Completed',
      'main.w1:Workflow:Completed',
      'main:Agent:Completed',
    ]);
    const links = directory.links.map((link) => `${link.link}:${link.source}>${link.target}`).sort();
    assert.deepEqual(links, [
      'data:main.w1.build-a>main.w1.check',
      'data:main.w1.build-b>main.w1.check',
      'data:main.w1.plan>main.w1.build-a',
      'data:main.w1.plan>main.w1.build-b',
      'node_of:main.w1.build-a>main.w1',
      'node_of:main.w1.build-b>main.w1',
      'node_of:main.w1.check>main.w1',
      'node_of:main.w1.plan>main.w1',
      'spawned:main>main.w1',
      'workspace_base:main.w1.check>main.w1.build-a',
    ]);
    const id = ActorId.parse('main.w1');
    assert.ok(id.ok);
    assert.equal(opened.session.workflowState(id.value).status, 'Finished');
  } finally {
    await opened.workspace.terminate();
  }
});

test('MA9: a node whose output does not have its declared shape fails, and the workflow with it', async () => {
  const scripted = scriptedProviderByAgent('anthropic', {
    main: [reply(call('m1', 'make_dir', { path: 'out' }), call('m2', 'make_dir', { path: 'out/a' }), call('m3', 'make_dir', { path: 'out/b' })), reply(call('m5', 'spawn_workflow', workflow)), reply(call('m6', 'wait', {})), reply(say('It failed.'))],
    'main.w1.plan': [reply(say('I think we should write two files.'))],
  });
  const opened = await open(tempDirectory('workflow-shape'), config, scripted.provider);
  try {
    opened.session.send('Run the build as a workflow.', 'Next');
    await settled(opened, 120_000);
    const note = scripted.requestsOf('main')[3]!.items.find((item) => item.kind === 'Note' && item.text.startsWith('Workflow main.w1 failed'));
    assert.ok(note?.kind === 'Note');
    assert.match(note.text, /plan: Failed \(its output does not have the declared shape: at \$, expected JSON text/);
    assert.match(note.text, /build-a: Skipped/);
    assert.match(note.text, /check: Skipped/);
    assert.equal(scripted.requestsOf('main.w1.build-a').length, 0, 'nothing downstream of the failed node ran');
  } finally {
    await opened.workspace.terminate();
  }
});
