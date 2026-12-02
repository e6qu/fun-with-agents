// Goals (30.4): a root session given a goal with acceptance checks keeps
// working until the checks and the judge pass, or a bound is reached. Real
// session, real workspace and realm, scripted model.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ToolName } from '@fwa/core';
import type { Goal, ModelRequest } from '@fwa/core';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import { log, open, settled, tempDirectory } from './support.ts';

function tool(name: string): ToolName {
  const parsed = ToolName.parse(name);
  if (!parsed.ok) throw new Error(`not a tool name: ${name}`);
  return parsed.value;
}

const GOAL: Goal = {
  objective: 'Write /workspace/answer.txt holding the word yes.',
  acceptance: [
    { kind: 'Executable', name: 'answer-written', tool: tool('run_python'), program: { kind: 'Python', code: 'assert open("answer.txt").read().strip() == "yes"' } },
    { kind: 'ModelJudged', name: 'plain', criterion: 'The answer is one plain word.' },
  ],
};

function notes(request: ModelRequest | undefined): string {
  return (request?.items ?? []).flatMap((item) => (item.kind === 'Note' ? [item.text] : [])).join('\n');
}

test('30.4: a goal whose checks fail sends the model back with the failures; the turn ends when the checks and the judge pass', async () => {
  const scripted = scriptedProvider(
    'anthropic',
    [
      // It says it is done before it is: the executable check fails, and the judge is not asked.
      reply(say('Done.')),
      reply(call('c1', 'write_file', { path: 'answer.txt', content: 'yes\n' })),
      reply(say('Written.')),
    ],
    [],
    () => 'VERDICT: PASS\nOne plain word.',
  );
  const opened = await open(tempDirectory('goal'), exampleConfig(DEFAULT_EXAMPLE), scripted.provider);
  try {
    opened.session.sendGoal(GOAL, 'Next');
    const state = await settled(opened, 90_000);
    assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
    assert.equal(state.goal.kind, 'None', 'a goal lasts one turn');

    const turns = scripted.requests.filter((request) => request.purpose === 'Turn');
    assert.equal(turns.length, 3);
    // The model is told the goal and its checks from the start.
    assert.match(notes(turns[0]), /\[goal\] This turn has a goal[\s\S]*"answer-written": a program run with run_python[\s\S]*"plain": judged by another model: The answer is one plain word\./);
    // After the first finish, it is told which check failed.
    assert.match(notes(turns[1]), /\[goal\] Not met yet\. These acceptance checks failed: answer-written\. Keep working/);

    const kinds = log(opened).map((event) => event.kind);
    assert.equal(kinds.filter((kind) => kind === 'goal_set').length, 1);
    assert.equal(kinds.filter((kind) => kind === 'goal_unmet').length, 1);
    // The judge was asked once, after the executable check passed, and was shown the goal as the objective.
    const judged = scripted.requests.filter((request) => request.purpose === 'Judge');
    assert.equal(judged.length, 1);
    const first = judged[0]?.items[0];
    assert.ok(first?.kind === 'User' && first.text.includes(GOAL.objective));
    assert.ok(kinds.lastIndexOf('judge_message') > kinds.lastIndexOf('assistant_message'));
  } finally {
    await opened.workspace.terminate();
  }
});

test('30.4: a goal the judge keeps failing stops at the bound on model turns per user turn', async () => {
  const scripted = scriptedProvider('anthropic', [reply(call('c1', 'write_file', { path: 'answer.txt', content: 'yes\n' })), reply(say('Done.')), reply(say('Done, again.')), reply(say('Still done.'))], [], () => 'VERDICT: FAIL\nIt is not plain enough.');
  const opened = await open(tempDirectory('goal-bound'), exampleConfig({ ...DEFAULT_EXAMPLE, modelTurnsPerUserTurn: 3 }), scripted.provider);
  try {
    opened.session.sendGoal(GOAL, 'Next');
    const state = await settled(opened, 90_000);
    assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'LimitReached', bound: 'ModelTurnsPerUserTurn' } });
    const unmet = log(opened).flatMap((event) => (event.kind === 'goal_unmet' ? [event.failed] : []));
    assert.equal(unmet.length, 2);
    // The judge's reasons reach the model.
    assert.deepEqual(unmet[0], ['plain (It is not plain enough.)']);
    assert.match(notes(scripted.requests.filter((request) => request.purpose === 'Turn').at(-1)), /These acceptance checks failed: plain \(It is not plain enough\.\)/);
  } finally {
    await opened.workspace.terminate();
  }
});

test('30.4: a goal whose check needs a tool the root role lacks is refused, and opens no turn', async () => {
  const scripted = scriptedProvider('anthropic', []);
  const opened = await open(tempDirectory('goal-refused'), exampleConfig(DEFAULT_EXAMPLE), scripted.provider);
  try {
    opened.session.sendGoal({ objective: 'x', acceptance: [{ kind: 'Executable', name: 'odd', tool: tool('no_such_executor'), program: { kind: 'Python', code: 'pass' } }] }, 'Next');
    const deadline = Date.now() + 10_000;
    while (!log(opened).some((event) => event.kind === 'error') && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    const error = log(opened).find((event) => event.kind === 'error');
    assert.ok(error?.kind === 'error' && error.error.kind === 'UnexpectedMessage');
    assert.match(error.error.detail, /the goal's check "odd" runs with no_such_executor, and role "lead" may not use it/);
    assert.equal(log(opened).some((event) => event.kind === 'goal_set' || event.kind === 'user_message'), false);
    assert.equal(scripted.requests.length, 0);
  } finally {
    await opened.workspace.terminate();
  }
});
