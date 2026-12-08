import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { ActorId, usageCost } from '@fwa/core';
import type { ModelRequest, ModelUsage } from '@fwa/core';
import { openSqliteStore } from '@fwa/host-node';
import { recordedEgress } from '@fwa/runtime';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProviderByAgent } from '../src/index.ts';
import { open, settled, tempDirectory, text } from './support.ts';

const config = exampleConfig(DEFAULT_EXAMPLE);

const GREET = 'def greet(name):\n    """Returns a greeting for name."""\n    return "hello, " + name\n';

const brief = {
  role: 'implementer',
  objective: 'Create /workspace/lib/greet.py with a documented function greet(name) returning "hello, <name>".',
  context: [{ kind: 'Note', text: 'The project is plain Python with no dependencies.' }],
  boundaries: { kind: 'WriteScope', paths: ['/workspace/lib'] },
  output: { kind: 'Text' },
  acceptance: [
    { kind: 'ModelJudged', name: 'documented', criterion: 'greet has a docstring that says what it returns.' },
    { kind: 'Executable', name: 'greet-works', language: 'Python', code: 'import sys\nsys.path.insert(0, "lib")\nfrom greet import greet\nassert greet("ada") == "hello, ada"' },
  ],
  step_cap: 6,
  budget: { tokens: 100000, spend_micro_usd: 2000000, wall_ms: 120000 },
};

function scripts(judge: (request: ModelRequest) => string) {
  return scriptedProviderByAgent(
    'anthropic',
    {
      main: [
        reply(call('m1', 'make_dir', { path: 'lib' })),
        reply(call('m2', 'spawn', brief)),
        reply(call('m3', 'wait', { children: ['main.1'] })),
        reply(say('Reported.')),
      ],
      'main.1': [
        reply(call('s1', 'write_file', { path: 'lib/greet.py', content: GREET }), call('s2', 'write_file', { path: 'lib/notes.bin', content: 'scratch' }), call('s3', 'remove', { path: 'lib/notes.bin' })),
        reply(say('greet.py is written and documented.')),
      ],
    },
    judge,
  );
}

function shown(request: ModelRequest): { readonly [label: string]: string } {
  const out: { [label: string]: string } = {};
  for (const item of request.items) if (item.kind === 'Data') out[item.label] = text(item.content.bytes);
  return out;
}

test('M4, MA12: a judged check is put to the judging role with the files the task changed, and a pass verifies the result', async () => {
  const scripted = scripts(() => 'VERDICT: PASS\nThe docstring in lib/greet.py says it returns a greeting.');
  const opened = await open(tempDirectory('judge'), config, scripted.provider);
  try {
    opened.session.send('Add a documented greeting function, using a subagent.', 'Next');
    const state = await settled(opened, 90_000);
    assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } });

    const judged = scripted.requests.filter((request) => request.purpose === 'Judge');
    assert.equal(judged.length, 1);
    const request = judged[0]!;
    assert.deepEqual(request.tools, [], 'the judge reads and answers; it has no tools');
    assert.equal(request.system.includes('as agent'), false, 'it is not the task’s conversation');
    assert.deepEqual(shown(request), {
      'the answer the task gave': 'greet.py is written and documented.',
      '/workspace/lib/greet.py': GREET,
    });
    const first = request.items[0]!;
    assert.ok(first.kind === 'User' && first.text.includes(brief.objective) && first.text.includes('greet has a docstring that says what it returns.'));
    const last = request.items.at(-1)!;
    assert.ok(last.kind === 'User');
    assert.match(last.text, /\/workspace\/lib\/notes\.bin: changed by the task, and not there now/);

    // The parent is told which checks passed, the executable one first.
    const afterWait = scripted.requestsOf('main')[3]!.items;
    const result = afterWait.find((item) => item.kind === 'Data' && item.label.startsWith('Result from main.1'));
    assert.ok(result?.kind === 'Data');
    assert.match(result.label, /verified by: greet-works, documented/);

    // The judge's reply is in the task's log, and the task paid for it.
    const child = ActorId.parse('main.1');
    assert.ok(child.ok);
    const events = opened.session.read(child.value, 0, Number.MAX_SAFE_INTEGER);
    const kinds = events.map((event) => event.kind);
    assert.equal(kinds.filter((kind) => kind === 'judge_message').length, 1);
    assert.ok(kinds.indexOf('judge_message') > kinds.lastIndexOf('assistant_message'));
    const turns = events.flatMap((event) => (event.kind === 'assistant_message' ? [event.message.usage] : []));
    const spent = turns.reduce((sum, usage) => sum + usage.input + usage.output, 0);
    assert.equal(opened.session.stateOf(child.value).counters.tokens, spent + 50);
  } finally {
    await opened.workspace.terminate();
  }
});

test('E9, MA12: the usage a reopened session continues from counts the judge’s answer against the judging role, at its model’s rates', async () => {
  const scripted = scripts(() => 'VERDICT: PASS\nThe docstring says what it returns.');
  const directory = tempDirectory('judge-usage');
  const opened = await open(directory, config, scripted.provider);
  try {
    opened.session.send('Add a documented greeting function, using a subagent.', 'Next');
    await settled(opened, 90_000);
  } finally {
    await opened.workspace.terminate();
  }
  const roles = opened.config.roles;
  const pricing = (name: string) => roles.find((role) => role.name === name)!.model.pricing;
  const answers = (agent: string, kind: 'assistant_message' | 'judge_message') => {
    const id = ActorId.parse(agent);
    assert.ok(id.ok);
    return opened.session.read(id.value, 0, Number.MAX_SAFE_INTEGER).flatMap((event) => (event.kind === kind ? [event.message.usage] : []));
  };
  const cost = (usages: readonly ModelUsage[], name: string) => usages.reduce((sum, usage) => sum + usageCost(usage, pricing(name)), 0);
  const judged = answers('main.1', 'judge_message');
  assert.equal(judged.length, 1);
  const judgeRole = opened.config.acceptanceJudge.role;

  const rebuilt = recordedEgress(openSqliteStore(join(directory, 'session.sqlite')), opened.config).usage;
  const spendOf = (name: string) => rebuilt.perRole.find((entry) => entry.role === name)?.usage.spend;
  // The session charged the judge's answer to the judging role when it was given (MA12); so does the rebuilt usage.
  assert.equal(spendOf(judgeRole), cost(judged, judgeRole));
  assert.equal(spendOf('lead'), cost(answers('main', 'assistant_message'), 'lead'));
  assert.equal(spendOf('implementer'), cost(answers('main.1', 'assistant_message'), 'implementer'));
  assert.equal(rebuilt.session.spend, rebuilt.perRole.reduce((sum, entry) => sum + entry.usage.spend, 0));
});

test('M4, MA12: a failed verdict fails the task, and the judge’s reasons reach the parent', async () => {
  const scripted = scripts(() => 'VERDICT: FAIL\nThe docstring does not say what is returned.');
  const opened = await open(tempDirectory('judge-fail'), config, scripted.provider);
  try {
    opened.session.send('Add a documented greeting function, using a subagent.', 'Next');
    await settled(opened, 90_000);
    const afterWait = JSON.stringify(scripted.requestsOf('main')[3]!.items.map((item) => (item.kind === 'Data' ? `${item.label}\n${text(item.content.bytes)}` : item.kind === 'ToolResults' ? item.results.map((r) => text(r.content.bytes)).join('\n') : item.kind === 'Assistant' ? '' : item.text)));
    assert.match(afterWait, /acceptance check failed: documented \(The docstring does not say what is returned\.\)/);
    assert.equal(opened.session.directoryState().conversations.find((entry) => entry.id === 'main.1')?.state, 'Failed');
  } finally {
    await opened.workspace.terminate();
  }
});

test('configuration: the judge must be a lead-tier role of the catalogue', async () => {
  const start = (judge: object | undefined) => {
    const settings = JSON.parse(config);
    settings.acceptanceJudge = judge;
    return open(tempDirectory('judge-config'), JSON.stringify(settings), scripts(() => '').provider);
  };
  await assert.rejects(start({ role: 'nobody', evidenceBytes: 1000, decideFirst: { kind: 'Off' } }), /acceptanceJudge\.role "nobody" is not in the role catalogue/);
  await assert.rejects(start({ role: 'reader', evidenceBytes: 1000, decideFirst: { kind: 'Off' } }), /acceptanceJudge\.role "reader" is in the economy tier; a judge must be in the lead tier/);
  await assert.rejects(start(undefined), /acceptanceJudge/);
});

test('MA12, K4: a check whose deadline passes while the judge’s files are read is not put to the judge model', async () => {
  let asked = 0;
  const scripted = scripts(() => {
    asked++;
    return 'VERDICT: PASS\nThe docstring says what it returns.';
  });
  const settings = JSON.parse(config);
  // The judge's effect has the model call's deadline: short here, so it passes while its evidence is read.
  settings.deadlines = { ...settings.deadlines, callModel: 1_000 };
  const opened = await open(tempDirectory('judge-expired'), JSON.stringify(settings), scripted.provider);
  const workspace = opened.workspace;
  const fs = workspace.fs.bind(workspace);
  let release = (): void => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  let read: Promise<unknown> = Promise.resolve();
  workspace.fs = (request) => {
    // The judge reads the changed files from their start, a bounded number of bytes: that read is held until its deadline has passed.
    if (request.kind === 'Read' && request.range.kind === 'Bytes' && request.path === '/workspace/lib/greet.py') {
      const reply = released.then(() => fs(request));
      read = reply;
      return reply;
    }
    return fs(request);
  };
  try {
    opened.session.send('Add a documented greeting function, using a subagent.', 'Next');
    // The task ends only once its judged check has failed at its deadline.
    await settled(opened, 90_000);
    release();
    await read;
    // The judge would be asked at once after the read.
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(asked, 0, 'nobody waits for the answer, so the judge model is not asked');
    assert.equal(scripted.requests.filter((request) => request.purpose === 'Judge').length, 0);
  } finally {
    release();
    await opened.workspace.terminate();
  }
});
