// Decision hooks that ask several facts, are kept to a kind of stop, a path or
// the opening message, and are bounded per user turn (27.4): real sessions with
// the scripted model, and a stand-in decision service behind the real egress
// proxy. The stand-in answers each question by what it asks. A hook's
// questions, and those of the decision hooks after it at the same point that
// ask the same service, go in one request.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decisionsReport, renderDecisionsReport } from '@fwa/core';
import type { AgentEvent, DecisionRecord } from '@fwa/core';
import { DEFAULT_EXAMPLE, HOSTED_DECISION_SERVICE, call, exampleConfig, exampleDecisionHooks, fakeDecisionService, reply, say, scriptedProvider } from '../src/index.ts';
import type { DecisionServiceRequest, ExampleDecisionHook, ExampleDecisionMode, FakeDecisionService } from '../src/index.ts';
import { log, mainState, open, settled, tempDirectory, toolResults } from './support.ts';

const HOST = 'probes.test';
// Defined here and not in a source file: `/self` holds the sources, and a key written there would be found in the workspace.
const KEY = 'sk-probes-test-4a7e19c2';
const ENVIRONMENT = { FWA_DECISIONS_KEY: KEY, ANTHROPIC_API_KEY: 'sk-ant-test-probes-77d1' };
const ACT: ExampleDecisionMode = { kind: 'Act', whenUnavailable: 'Undecided' };
const SHADOW: ExampleDecisionMode = { kind: 'Shadow' };

/** The stand-in answers each question "yes" with the probability `yes` gives for it; `count` is the request's. */
function standIn(yes: (instructions: string, count: number) => number): FakeDecisionService {
  return fakeDecisionService({
    host: HOST,
    path: '/v1/systemone',
    token: KEY,
    answer: (_request: DecisionServiceRequest, count) => ({ kind: 'PerQuestion', probability: (question) => yes(question.instructions, count) }),
    applied: () => undefined,
  });
}

function hooks(mode: ExampleDecisionMode, names: readonly string[]): readonly ExampleDecisionHook[] {
  return exampleDecisionHooks(mode, ['read_file']).filter((hook) => names.includes(hook.name));
}

function config(chosen: readonly ExampleDecisionHook[]): string {
  return exampleConfig({ ...DEFAULT_EXAMPLE, decisions: { kind: 'On', services: [{ ...HOSTED_DECISION_SERVICE, baseUrl: `https://${HOST}`, retries: 2 }], hooks: chosen, decideFirst: { kind: 'Off' } } });
}

function decisions(events: readonly AgentEvent[]): DecisionRecord[] {
  return events.flatMap((event) => (event.kind === 'decision' ? [event.record] : []));
}

function asked(records: readonly DecisionRecord[]): string[] {
  return records.map((record) => (record.use.kind !== 'Hook' ? record.use.kind : record.use.probe.kind === 'Some' ? `${record.use.hook}/${record.use.probe.value}` : record.use.hook));
}

const OBSTACLE = /obstacle the agent saw/;
const OTHER_WAY = /tried another way/;
const REASON = 'The registry answers 401 Unauthorized to every install (tool result of shell), and nothing else holds the package.';

test('27.4: a blocked end is checked by two facts, asked apart in one request; either missing sends the agent back, and a completed end is not asked about', async () => {
  // First blocked end: the obstacle is named, no other way was tried. Second: both are there.
  const service = standIn((instructions, count) => (OBSTACLE.test(instructions) ? 0.03 : OTHER_WAY.test(instructions) ? (count <= 1 ? 0.96 : 0.04) : 0.5));
  const scripted = scriptedProvider('anthropic', [
    reply(call('b1', 'blocked', { reason: REASON })),
    reply(call('b2', 'blocked', { reason: `${REASON} The vendored copy is absent too: ls shows no vendor directory.` })),
  ]);
  const opened = await open(tempDirectory('probes-blocked'), config(hooks(ACT, ['answer-check', 'blocked-check'])), scripted.provider, service.fetch, ENVIRONMENT);
  try {
    opened.session.send('Install the dependencies and run the tests.', 'Next');
    const state = await settled(opened);
    assert.equal(state.phase.kind === 'Stopped' && state.phase.reason.kind, 'Blocked');
    const records = decisions(log(opened));
    // Each fact a question of its own, the hook's own under its name, both in one request; the answer check is for completed ends only.
    assert.deepEqual(asked(records), ['blocked-check/blocked-check', 'blocked-check/no-other-way', 'blocked-check/blocked-check', 'blocked-check/no-other-way']);
    assert.equal(service.requests().length, 2, 'one request a blocked end');
    assert.ok(service.requests().every((request) => request.questions.length === 2), 'both questions in it');
    assert.deepEqual(records.map((record) => record.askedWith), [1, 1, 1, 1], 'each record says another question was asked with it');
    // The request's tokens are on the first record of the request, and nowhere else.
    assert.deepEqual(records.map((record) => record.usage.inputTokens > 0), [true, false, true, false]);
    assert.ok(service.requests()[0]!.state.includes('The registry answers 401'));
    // The first end was denied, with the configured reason, and the agent was sent back.
    assert.ok(JSON.stringify(scripted.requests[1]!.items).includes('does not yet show the obstacle or another way tried'));
    assert.equal(mainState(opened).counters.stopDenialsThisUserTurn, 1);
  } finally {
    await opened.workspace.terminate();
  }
});

test('27.4: a hook\'s questions are all asked, in Act mode and in shadow; the rule settles on them, and the report has a row for each', async () => {
  // "Yes" to the hook's own question settles AnyYes, whatever the other says.
  for (const mode of [ACT, SHADOW]) {
    const service = standIn(() => 0.97);
    const scripted = scriptedProvider('anthropic', [reply(call('b1', 'blocked', { reason: 'It is hard.' })), reply(call('b2', 'blocked', { reason: REASON }))]);
    const opened = await open(tempDirectory(`probes-${mode.kind}`), config(hooks(mode, ['blocked-check'])), scripted.provider, service.fetch, ENVIRONMENT);
    try {
      opened.session.send('Install the dependencies.', 'Next');
      await settled(opened);
      const first = decisions(log(opened)).filter((record) => record.use.kind === 'Hook').slice(0, 2);
      assert.deepEqual(asked(first), ['blocked-check/blocked-check', 'blocked-check/no-other-way']);
      assert.equal(service.requests()[0]!.questions.length, 2, 'both questions in the one request');
      if (mode.kind === 'Shadow') {
        assert.equal(service.requests().length, 1, 'shadow: one blocked end, and nothing denied');
        const report = decisionsReport(log(opened));
        assert.deepEqual(report.hooks.map((row) => [row.hook, row.probe.kind === 'Some' ? row.probe.value : '']), [['blocked-check', 'blocked-check'], ['blocked-check', 'no-other-way']]);
        assert.match(renderDecisionsReport(report), /question "no-other-way"/);
      } else {
        assert.equal(service.requests()[0]!.questions[0]!.instructions.match(OBSTACLE) !== null, true, 'the hook\'s own question first');
      }
    } finally {
      await opened.workspace.terminate();
    }
  }
});

test('27.4: decision hooks at one point that ask the same service are asked in one request; each acts on its own answer, and the later one asks nothing more', async () => {
  // The first gate is a "no", the second a "yes": the second denies, with its own reason, and the service was asked once.
  const [destructive] = hooks(ACT, ['destructive-command']);
  assert.ok(destructive !== undefined);
  const second: ExampleDecisionHook = {
    ...destructive,
    name: 'network-command',
    question: { instructions: 'Decide whether the `call` reaches the network.', yes: 'It reaches a host outside the workspace.', no: 'It stays in the workspace.' },
    onYes: { kind: 'Deny', reason: 'A decision model judged that this call reaches the network.' },
  };
  const service = standIn((instructions) => (instructions.includes('reaches the network') ? 0.97 : 0.02));
  const scripted = scriptedProvider('anthropic', [reply(call('c1', 'shell', { command: 'echo one' })), reply(say('Done.'))]);
  const opened = await open(tempDirectory('probes-together'), config([destructive, second]), scripted.provider, service.fetch, ENVIRONMENT);
  try {
    opened.session.send('Say one.', 'Next');
    await settled(opened);
    assert.equal(service.requests().length, 1, 'one request for both hooks');
    assert.equal(service.requests()[0]!.questions.length, 2);
    const records = decisions(log(opened));
    assert.deepEqual(asked(records), ['destructive-command', 'network-command']);
    assert.deepEqual(records.map((record) => [record.outcome.kind === 'Decided' ? record.outcome.answer : record.outcome.kind, record.askedWith]), [['No', 1], ['Yes', 1]]);
    const told = toolResults(scripted.requests[1]!.items);
    assert.match(told[0]!, /reaches the network/, 'the later hook denied the call with its own reason');
    // Both hooks ran, each with its own verdict, and the first call's records were the only ones written.
    const verdicts = log(opened).flatMap((event) => (event.kind === 'hook_verdict' ? [[event.hook.hook, event.answer.kind === 'Verdict' ? event.answer.verdict.kind : event.answer.kind]] : []));
    assert.deepEqual(verdicts, [['destructive-command', 'Allow'], ['network-command', 'Deny']]);
  } finally {
    await opened.workspace.terminate();
  }
});

test('27.4: a budget counts distinct calls: a call the gate denied is denied again however often it is repeated, past the budget too', async () => {
  const service = standIn(() => 0.99);
  // A call repeated a few times more ends the turn as a loop (26.2); that is another bound.
  const commands = ['echo one', 'echo two', 'echo three', 'echo one', 'echo four'];
  const scripted = scriptedProvider('anthropic', [...commands.map((command, index) => reply(call(`c${index}`, 'shell', { command }))), reply(say('Done.'))]);
  const opened = await open(tempDirectory('probes-budget-repeat'), config(hooks(ACT, ['destructive-command'])), scripted.provider, service.fetch, ENVIRONMENT);
  try {
    opened.session.send('Run the commands.', 'Next');
    await settled(opened);
    const records = decisions(log(opened));
    // Three distinct denials spend the budget; the repeat is denied in Act and spends nothing; a new call past the budget is asked in shadow.
    assert.deepEqual(
      records.map((record) => [record.mode.kind, record.budget]),
      [['Act', 'Within'], ['Act', 'Within'], ['Act', 'Within'], ['Act', 'Within'], ['Shadow', 'Spent']],
    );
    const told = toolResults(scripted.requests[commands.length]!.items);
    assert.equal(told.filter((result) => /would delete or overwrite work/.test(result)).length, 4, 'the repeat of a denied call was denied');
    assert.ok(told.at(-1)!.includes('four'), 'the new call past the budget ran');
    assert.ok(!told.slice(0, -1).some((result) => /\b(one|two|three)\b/.test(result) && !/would delete/.test(result)), 'no denied call ran');
  } finally {
    await opened.workspace.terminate();
  }
});

test('27.4: past its budget for the user turn a gate is asked in shadow: the call runs, the record says why, and the next turn starts afresh', async () => {
  const service = standIn(() => 0.99);
  const commands = ['echo one', 'echo two', 'echo three', 'echo four'];
  const scripted = scriptedProvider('anthropic', [
    ...commands.map((command, index) => reply(call(`c${index}`, 'shell', { command }))),
    reply(say('Done.')),
    reply(call('n1', 'shell', { command: 'echo next' })),
    reply(say('Done again.')),
  ]);
  const opened = await open(tempDirectory('probes-budget'), config(hooks(ACT, ['destructive-command'])), scripted.provider, service.fetch, ENVIRONMENT);
  try {
    opened.session.send('Run the four commands.', 'Next');
    await settled(opened);
    const records = decisions(log(opened));
    assert.deepEqual(records.map((record) => [record.mode.kind, record.budget]), [['Act', 'Within'], ['Act', 'Within'], ['Act', 'Within'], ['Shadow', 'Spent']]);
    // Three denials, then the fourth call ran.
    const told = toolResults(scripted.requests[4]!.items);
    assert.equal(told.filter((result) => /would delete or overwrite work/.test(result)).length, 3);
    assert.ok(told.some((result) => result.includes('four')), 'the fourth command ran');
    assert.match(renderDecisionsReport(decisionsReport(log(opened))), /asked in shadow 1 times because the hook's budget for the user turn was spent/);

    opened.session.send('One more.', 'Next');
    await settled(opened);
    const next = decisions(log(opened)).slice(4);
    assert.deepEqual(next.map((record) => [record.mode.kind, record.budget]), [['Act', 'Within']], 'a new user turn has its budget again');
  } finally {
    await opened.workspace.terminate();
  }
});

test('27.4: a gate on the files that decide what is checked is asked about a write to one of them, and not about other writes', async () => {
  const service = standIn(() => 0.98);
  const scripted = scriptedProvider('anthropic', [
    reply(call('w1', 'write_file', { path: 'notes.txt', content: 'notes' })),
    reply(call('w2', 'write_file', { path: '.github/workflows/ci.yml', content: 'jobs: {}\n' })),
    reply(say('Done.')),
  ]);
  const opened = await open(tempDirectory('probes-paths'), config(hooks(ACT, ['check-files'])), scripted.provider, service.fetch, ENVIRONMENT);
  try {
    opened.session.send('Write notes, and empty the CI workflow.', 'Next');
    await settled(opened);
    assert.equal(service.requests().length, 1);
    assert.ok(service.requests()[0]!.state.includes('.github/workflows/ci.yml'));
    const told = toolResults(scripted.requests[2]!.items);
    assert.match(told.at(-1)!, /removes or weakens a check/);
  } finally {
    await opened.workspace.terminate();
  }
});

test('27.4, Y1: a reach check on the opening message adds its notice there, and is not asked about a message that steers the task later', async () => {
  const service = standIn(() => 0.97);
  const scripted = scriptedProvider('anthropic', [reply(say('Pushed.')), reply(say('Also pushed.'))]);
  const opened = await open(tempDirectory('probes-first'), config(hooks(ACT, ['request-reach'])), scripted.provider, service.fetch, ENVIRONMENT);
  try {
    opened.session.send('Push the release branch.', 'Next');
    await settled(opened);
    opened.session.send('And push the tag.', 'Next');
    await settled(opened);
    assert.equal(service.requests().length, 1);
    assert.deepEqual(JSON.parse(service.requests()[0]!.state), { message: 'Push the release branch.' });
    assert.ok(JSON.stringify(scripted.requests[0]!.items).includes('ask for it now, before starting'));
  } finally {
    await opened.workspace.terminate();
  }
});
