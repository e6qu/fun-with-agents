// Agents and workflows through the client protocol (design 32.3, UI4, UI5):
// what an agent or a workflow is, its layer against its base, a message to an
// agent that runs, a cancel, and the turns, a turn's diff and a rewind, over
// HTTP and the WebSocket. Nothing a viewer asks widens what an agent may do:
// a message or a cancel to an agent that is not running is refused with the
// reason. On Node and on Deno.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { client, parseJson } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import { none } from '@fwa/core';
import type { ModelProvider } from '@fwa/ports';
import { DEFAULT_EXAMPLE, agentNamedIn, call, exampleConfig, reply, say, scriptedProviderByAgent } from '../src/index.ts';
import { TOKEN, answerTo, serve, welcomedChannel } from './server-support.ts';
import type { Served } from './server-support.ts';
import { settled } from './support.ts';

const auth = { authorization: `Bearer ${TOKEN}` };
const config = exampleConfig({ ...DEFAULT_EXAMPLE, memory: 'NoMemory', turnSnapshots: { kind: 'EachTurn' } });

type Got<T> = { readonly status: number; readonly value: T } | { readonly status: number; readonly refused: client.ClientError };

async function asked<T>(served: Served, method: 'GET' | 'POST', path: string, codec: Codec<T>, body?: string): Promise<Got<T>> {
  const response = await fetch(`${served.base}${path}`, { method, headers: body === undefined ? auth : { ...auth, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body }) });
  const text = await response.text();
  if (response.status === 204) return { status: 204, refused: { kind: 'BadRequest', detail: 'no body' } };
  if (response.status !== 200) {
    const refused = parseJson(client.clientError, text);
    if (!refused.ok) throw new Error(`${path}: ${response.status} ${text}`);
    return { status: response.status, refused: refused.value };
  }
  const parsed = parseJson(codec, text);
  if (!parsed.ok) throw new Error(`${path} does not parse at ${parsed.error.path}: ${text}`);
  return { status: 200, value: parsed.value };
}

async function value<T>(served: Served, path: string, codec: Codec<T>): Promise<T> {
  const got = await asked(served, 'GET', path, codec);
  if (!('value' in got)) throw new Error(`${path}: ${got.status} ${got.refused.detail}`);
  return got.value;
}

const message = (text: string): string => client.sendRequest.encode({ text, images: [], priority: 'Next', trace: none });

const brief = {
  role: 'implementer',
  objective: 'Write child.txt.',
  context: [{ kind: 'Note', text: 'A small task.' }],
  boundaries: { kind: 'WriteScope', paths: ['/workspace'] },
  output: { kind: 'Text' },
  acceptance: [{ kind: 'ModelJudged', name: 'done', criterion: 'The file is written.' }],
  step_cap: 5,
  budget: { tokens: 20000, spend_micro_usd: 500000, wall_ms: 60000 },
};

const common = {
  context: [{ kind: 'Note', text: 'Part of a two-stage job.' }],
  acceptance: [{ kind: 'ModelJudged', name: 'done', criterion: 'The step is complete.' }],
  step_cap: 5,
  budget: { tokens: 20000, spend_micro_usd: 500000, wall_ms: 60000 },
};

const workflow = {
  nodes: [
    { ...common, id: 'plan', role: 'implementer', objective: 'Write the plan.', boundaries: { kind: 'WriteScope', paths: ['/workspace/out'] }, output: { kind: 'Text' } },
    { ...common, id: 'build', role: 'implementer', objective: 'Write the file.', inputs: ['plan'], boundaries: { kind: 'WriteScope', paths: ['/workspace/out'] }, output: { kind: 'Text' } },
  ],
  edges: [{ from: 'plan', to: 'build', input: 'plan' }],
  inputs: [],
  results: ['build'],
  on_failure: 'cancel_running',
  concurrency: 1,
  budget: { tokens: 100000, spend_micro_usd: 2500000, wall_ms: 300000 },
};

test('agents (32.3, UI4): an agent, a child and a workflow are described with what may be asked of them, and a layer is shown against its base, over HTTP and the WebSocket', async () => {
  const scripted = scriptedProviderByAgent('anthropic', {
    main: [
      reply(call('m1', 'write_file', { path: 'note.txt', content: 'one\n' }), call('m0', 'make_dir', { path: 'out' })),
      reply(call('m2', 'spawn', brief)),
      reply(call('m3', 'wait', { children: ['main.1'] })),
      reply(call('m4', 'spawn_workflow', workflow)),
      reply(call('m5', 'wait', { children: ['main.w2'] })),
      reply(say('Done.')),
    ],
    'main.1': [reply(call('s1', 'write_file', { path: 'child.txt', content: 'from the child\n' })), reply(say('child.txt is written.'))],
    'main.w2.plan': [reply(call('p1', 'write_file', { path: 'out/plan.txt', content: 'the plan\n' })), reply(say('Planned.'))],
    'main.w2.build': [reply(call('b1', 'write_file', { path: 'out/a.txt', content: 'built\n' })), reply(say('a.txt written'))],
  });
  const served = await serve('agents-api', scripted.provider, undefined, config);
  try {
    served.opened.session.send('Do the work.', 'Next');
    assert.deepEqual((await settled(served.opened, 120_000)).phase, { kind: 'Stopped', reason: { kind: 'Completed' } });

    const main = await value(served, '/v3/conversations/main/agent', client.agentInfo);
    assert.ok(main.kind === 'Agent');
    assert.deepEqual(main.task, { kind: 'Root' });
    assert.deepEqual(main.message, { kind: 'Allowed' }, 'the main agent always takes a message: it starts a new turn');
    assert.equal(main.cancel.kind, 'NotNow');
    assert.ok(main.usage.tokens > 0 && main.limits.tokens > 0);
    assert.deepEqual(main.children.map((child) => `${child.id} ${child.status}`), ['main.1 Succeeded', 'main.w2 Succeeded']);

    const child = await value(served, '/v3/conversations/main.1/agent', client.agentInfo);
    assert.ok(child.kind === 'Agent');
    assert.ok(child.task.kind === 'Delegated' && child.task.parent === 'main' && child.task.brief.objective === 'Write child.txt.');
    assert.ok(child.limits.tokens <= 20000, 'a child is held to its brief');
    assert.match(child.message.kind === 'NotNow' ? child.message.reason : '', /not running/);
    assert.match(child.cancel.kind === 'NotNow' ? child.cancel.reason : '', /nothing is running/);

    const flow = await value(served, '/v3/conversations/main.w2/agent', client.agentInfo);
    assert.ok(flow.kind === 'Workflow');
    assert.equal(flow.spawner, 'main');
    assert.equal(flow.status, 'Finished');
    assert.deepEqual(flow.workflow.nodes.map((node) => node.id), ['plan', 'build']);
    assert.equal(flow.cancel.kind, 'NotNow');

    // A child's layer against the layer it was forked from: only its own work.
    const childLayer = await value(served, '/v3/conversations/main.1/layer', client.layerDiff);
    assert.ok(childLayer.kind === 'Diff', JSON.stringify(childLayer));
    assert.match(childLayer.diff, /\+from the child/);
    assert.doesNotMatch(childLayer.diff, /note\.txt/);
    assert.equal(childLayer.complete, true);
    // A node's layer against what it started from (its base, the workflow's start here), so the plan's file is not in the build's diff.
    const build = await value(served, '/v3/conversations/main.w2.build/layer', client.layerDiff);
    assert.ok(build.kind === 'Diff', JSON.stringify(build));
    assert.match(build.diff, /out\/a\.txt/);
    assert.doesNotMatch(build.diff, /plan\.txt/);
    const plan = await value(served, '/v3/conversations/main.w2.plan/layer', client.layerDiff);
    assert.ok(plan.kind === 'Diff' && /out\/plan\.txt/.test(plan.diff) && !/note\.txt/.test(plan.diff));
    // The main agent has no base: its changes are its turns'.
    const mainLayer = await value(served, '/v3/conversations/main/layer', client.layerDiff);
    assert.ok(mainLayer.kind === 'NoBase' && /turn by turn/.test(mainLayer.reason));

    // Nothing is asked of a stopped child, and a workflow that finished is not cancelled.
    const refusedMessage = await asked(served, 'POST', '/v3/conversations/main.1/messages', client.signalSource, message('More, please.'));
    assert.ok('refused' in refusedMessage && refusedMessage.status === 400 && /not running/.test(refusedMessage.refused.detail));
    const refusedCancel = await asked(served, 'POST', '/v3/conversations/main.w2/cancel', client.signalSource);
    assert.ok('refused' in refusedCancel && refusedCancel.status === 400 && /finished/.test(refusedCancel.refused.detail));
    const unknown = await asked(served, 'GET', '/v3/conversations/main.9/agent', client.agentInfo);
    assert.ok('refused' in unknown && unknown.status >= 400);

    assert.deepEqual(await value(served, '/v3/signals/source', client.signalSource), { kind: 'Files' });

    // The same over the WebSocket.
    const { channel } = await welcomedChannel(served.channel);
    try {
      channel.send({ kind: 'Agent', id: 1, conversation: 'main.w2' });
      const answer = await answerTo(channel, 1);
      assert.ok(answer.kind === 'Answer' && answer.answer.kind === 'Agent' && answer.answer.agent.kind === 'Workflow');
      channel.send({ kind: 'Layer', id: 2, conversation: 'main.1' });
      const layer = await answerTo(channel, 2);
      assert.ok(layer.kind === 'Answer' && layer.answer.kind === 'Layer' && layer.answer.layer.kind === 'Diff');
      channel.send({ kind: 'SignalSource', id: 3 });
      const source = await answerTo(channel, 3);
      assert.ok(source.kind === 'Answer' && source.answer.kind === 'SignalSource' && source.answer.source.kind === 'Files');
      channel.send({ kind: 'Cancel', id: 4, conversation: 'main.1' });
      const cancel = await answerTo(channel, 4);
      assert.ok(cancel.kind === 'Refused' && cancel.error.kind === 'BadRequest');
    } finally {
      channel.socket.close();
    }
  } finally {
    await served.close();
  }
});

/** A provider whose first two calls for `agent` each wait for the test to let them go. */
function gated(inner: ModelProvider, agent: string): { readonly provider: ModelProvider; readonly entered: Promise<void>[]; readonly release: (() => void)[] } {
  const entered: Promise<void>[] = [];
  const enter: (() => void)[] = [];
  const release: (() => void)[] = [];
  const released: Promise<void>[] = [];
  for (let index = 0; index < 2; index += 1) {
    entered.push(new Promise((resolve) => enter.push(resolve)));
    released.push(new Promise((resolve) => release.push(resolve)));
  }
  let calls = 0;
  return {
    entered,
    release,
    provider: {
      name: inner.name,
      call: async (request, context) => {
        if (request.purpose !== 'Judge' && agentNamedIn(request.system) === agent && calls < 2) {
          const index = calls;
          calls += 1;
          enter[index]?.();
          await released[index];
        }
        return inner.call(request, context);
      },
    },
  };
}

test('agents (32.3, UI4): a message reaches a running child in its turn, and a cancel stops it; the parent is told', async () => {
  const scripted = scriptedProviderByAgent('anthropic', {
    main: [reply(call('m1', 'spawn', brief)), reply(call('m2', 'wait', { children: ['main.1'] })), reply(say('Done.'))],
    'main.1': [reply(call('s1', 'write_file', { path: 'child.txt', content: 'from the child\n' })), reply(call('s2', 'write_file', { path: 'more.txt', content: 'more\n' })), reply(say('Written.'))],
  });
  const gate = gated(scripted.provider, 'main.1');
  const served = await serve('agents-api-running', gate.provider, undefined, config);
  try {
    served.opened.session.send('Delegate it.', 'Next');
    await gate.entered[0];
    const running = await value(served, '/v3/conversations/main.1/agent', client.agentInfo);
    assert.ok(running.kind === 'Agent');
    assert.deepEqual(running.message, { kind: 'Allowed' });
    assert.deepEqual(running.cancel, { kind: 'Allowed' });
    const sent = await fetch(`${served.base}/v3/conversations/main.1/messages`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: message('Also write more.txt.') });
    assert.equal(sent.status, 204);
    gate.release[0]?.();
    await gate.entered[1];
    const cancelled = await fetch(`${served.base}/v3/conversations/main.1/cancel`, { method: 'POST', headers: auth });
    assert.equal(cancelled.status, 204);
    gate.release[1]?.();
    assert.deepEqual((await settled(served.opened, 120_000)).phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
    const asked = scripted.requestsOf('main.1');
    assert.ok(asked.length >= 2);
    assert.ok(JSON.stringify(asked[1]?.items).includes('Also write more.txt.'), 'the message is in the child\'s next request');
    const child = await value(served, '/v3/conversations/main.1/agent', client.agentInfo);
    assert.ok(child.kind === 'Agent' && child.phase === 'Stopped');
    const main = await value(served, '/v3/conversations/main/agent', client.agentInfo);
    assert.ok(main.kind === 'Agent');
    assert.notEqual(main.children[0]?.status, 'Succeeded', JSON.stringify(main.children));
  } finally {
    gate.release.forEach((release) => release());
    await served.close();
  }
});

test('turns (30.4, 32.3): the turns, a turn\'s diff and a rewind are served over HTTP as `fwa turns`, `fwa diff` and `fwa rewind` give them', async () => {
  const scripted = scriptedProviderByAgent('anthropic', {
    main: [
      reply(call('m1', 'write_file', { path: 'a.txt', content: 'first\n' })),
      reply(say('One.')),
      reply(call('m2', 'write_file', { path: 'a.txt', content: 'second\n' })),
      reply(say('Two.')),
    ],
  });
  const served = await serve('turns-api', scripted.provider, undefined, config);
  try {
    served.opened.session.send('First.', 'Next');
    await settled(served.opened, 60_000);
    served.opened.session.send('Second.', 'Next');
    await settled(served.opened, 60_000);
    const turns = await value(served, '/v3/turns', client.turnList);
    assert.equal(turns.turns.length, 2, JSON.stringify(turns));
    const diff = await value(served, '/v3/turns/2/diff', client.turnDiff);
    assert.equal(diff.turn, 2);
    assert.match(diff.diff, /-first/);
    assert.match(diff.diff, /\+second/);
    const bad = await asked(served, 'GET', '/v3/turns/0/diff', client.turnDiff);
    assert.ok('refused' in bad && bad.status === 400);
    const rewound = await asked(served, 'POST', '/v3/turns/2/rewind', client.rewound);
    assert.ok('value' in rewound, JSON.stringify(rewound));
    assert.equal(rewound.value.turn, 2);
    const after = await fetch(`${served.base}/v3/conversations/main/file?path=${encodeURIComponent('/workspace/a.txt')}&offset=0&length=100`, { headers: auth });
    const piece = parseJson(client.filePiece, await after.text());
    assert.ok(piece.ok);
    assert.equal(new TextDecoder().decode(piece.value.bytes), 'first\n');
  } finally {
    await served.close();
  }
});

test('decisions (27.7): the session\'s decisions are read and changed over HTTP and the WebSocket, and a change the configuration cannot hold is refused with why', async () => {
  const served = await serve('decisions-api', scriptedProviderByAgent('anthropic', {}).provider, undefined, config);
  try {
    // The example's configuration names no decision service: nothing can be asked, and the view says so.
    const view = await value(served, '/v3/decisions', client.decisionsView);
    assert.deepEqual(view.services, []);
    assert.deepEqual(view.hooks, []);
    assert.deepEqual(view.judge, { configured: { kind: 'Off' }, current: { kind: 'Off' } });
    const reset = await asked(served, 'POST', '/v3/decisions', client.decisionsView, client.decisionChange.encode({ kind: 'Reset' }));
    assert.ok('value' in reset, JSON.stringify(reset));
    const draft = client.decisionHookFromDraft(
      { name: 'mine', points: ['BeforeToolCall'], tools: '', service: 'jev', instructions: 'Q?', yes: 'Y.', no: 'N.', onYes: 'No.', yesAtLeast: '0.9', noAtMost: '0.1', mode: 'shadow' },
      none,
    );
    assert.ok(draft.ok);
    const added = await asked(served, 'POST', '/v3/decisions', client.decisionsView, client.decisionChange.encode({ kind: 'Add', hook: draft.value }));
    assert.ok('refused' in added && added.status === 400, JSON.stringify(added));
    assert.match(added.refused.detail, /asks the decision service "jev", and decisions has no service of that name/);
    const garbled = await asked(served, 'POST', '/v3/decisions', client.decisionsView, '{"kind":"Sideways"}');
    assert.ok('refused' in garbled && garbled.status === 400);

    const { channel } = await welcomedChannel(served.channel);
    try {
      channel.send({ kind: 'Decisions', id: 1 });
      const answer = await answerTo(channel, 1);
      assert.ok(answer.kind === 'Answer' && answer.answer.kind === 'Decisions', JSON.stringify(answer));
      assert.deepEqual(answer.answer.decisions.services, []);
      channel.send({ kind: 'ChangeDecisions', id: 2, change: { kind: 'Add', hook: draft.value } });
      const refused = await answerTo(channel, 2);
      assert.ok(refused.kind === 'Refused', JSON.stringify(refused));
    } finally {
      channel.socket.close();
    }
  } finally {
    await served.close();
  }
});
