// How a task ends without a person (Y4, 25.4): the agent calls `blocked` with
// its reason, and the turn ends as blocked; a goal's checks are not run for
// it. Real session, real workspace and realm, scripted model.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ToolName } from '@fwa/core';
import type { Goal } from '@fwa/core';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import { log, open, settled, tempDirectory } from './support.ts';

const REASON = 'The task needs /workspace/data.csv, which does not exist (read_file: not found), and nothing in the workspace says where it comes from.';

function tool(name: string): ToolName {
  const parsed = ToolName.parse(name);
  if (!parsed.ok) throw new Error(`not a tool name: ${name}`);
  return parsed.value;
}

test('Y4: the agent ends a task as blocked with its reason; the session says so and takes the next message', async () => {
  const scripted = scriptedProvider('anthropic', [
    reply(call('r1', 'read_file', { path: 'data.csv' })),
    reply(say('The input is missing.'), call('b1', 'blocked', { reason: REASON })),
    reply(say('Understood, starting again.')),
  ]);
  const opened = await open(tempDirectory('blocked'), exampleConfig(DEFAULT_EXAMPLE), scripted.provider);
  try {
    opened.session.send('Summarise data.csv.', 'Next');
    const state = await settled(opened, 60_000);
    assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'Blocked', detail: REASON } });
    const call = log(opened).find((event) => event.kind === 'tool_call' && event.invocation.kind === 'Blocked');
    assert.ok(call?.kind === 'tool_call' && call.invocation.kind === 'Blocked');
    assert.equal(call.invocation.reason, REASON);
    // The tool is offered to the model like any other, with what it is for.
    const offered = scripted.requests[0]?.tools.find((descriptor) => descriptor.name === 'blocked');
    assert.match(offered?.description ?? '', /cannot work around/);

    opened.session.send('It is in /workspace/input/ now.', 'Next');
    const next = await settled(opened, 60_000);
    assert.deepEqual(next.phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
  } finally {
    await opened.workspace.terminate();
  }
});

test('Y4, 30.4: a blocked end runs no goal check: it claims nothing is finished', async () => {
  const goal: Goal = {
    objective: 'Summarise data.csv into summary.txt.',
    acceptance: [
      { kind: 'Executable', name: 'summary-written', tool: tool('run_python'), program: { kind: 'Python', code: 'assert open("summary.txt").read()' } },
      { kind: 'ModelJudged', name: 'faithful', criterion: 'The summary matches the data.' },
    ],
  };
  const scripted = scriptedProvider('anthropic', [reply(call('b1', 'blocked', { reason: REASON }))], [], () => 'VERDICT: PASS\nfine');
  const opened = await open(tempDirectory('blocked-goal'), exampleConfig(DEFAULT_EXAMPLE), scripted.provider);
  try {
    opened.session.sendGoal(goal, 'Next');
    const state = await settled(opened, 60_000);
    assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'Blocked', detail: REASON } });
    assert.equal(scripted.requests.filter((request) => request.purpose === 'Judge').length, 0, 'the judge is not asked');
    const ran = log(opened).filter((event) => event.kind === 'tool_call' && event.invocation.kind === 'Exec');
    assert.equal(ran.length, 0, 'no check program runs');
  } finally {
    await opened.workspace.terminate();
  }
});
