// A plan run in a session (20.8, D61): the lead writes a plan with a task of
// its own between delegated ones. The first delegated task is handed on at
// once; the next ones only once the lead has done its own task, and they start
// from its files as they were then. Each task's end reaches the lead as it
// comes, and a plan written again may not change what was handed on.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ActorId } from '@fwa/core';
import { err } from '@fwa/core';
import type { ModelProvider } from '@fwa/ports';
import { DEFAULT_EXAMPLE, agentNamedIn, call, exampleConfig, reply, say, scriptedProviderByAgent } from '../src/index.ts';
import { open, settled, tempDirectory, text, toolResults } from './support.ts';

const config = exampleConfig(DEFAULT_EXAMPLE);

const brief = {
  context: [{ kind: 'Note', text: 'Part of a planned change.' }],
  acceptance: [{ kind: 'ModelJudged', name: 'done', criterion: 'The task is complete.' }],
  step_cap: 5,
  budget: { tokens: 20000, spend_micro_usd: 500000, wall_ms: 60000 },
};

const survey = { id: 'survey', text: 'Find what the change touches.', delegate: { ...brief, role: 'reader', objective: 'List what the change touches.', boundaries: { kind: 'ReadOnly' }, output: { kind: 'Text' } } };
const build = { id: 'build', text: 'Make the change.', after: ['survey', 'design'], delegate: { ...brief, role: 'implementer', objective: 'Write out/build.txt as out/design.md says.', boundaries: { kind: 'WriteScope', paths: ['/workspace/out/build.txt'] }, output: { kind: 'Text' } } };
const check = { id: 'check', text: 'Check the change.', after: ['build'], delegate: { ...brief, role: 'reviewer', objective: 'Read out/build.txt and say whether it is right.', base: 'build', boundaries: { kind: 'ReadOnly' }, output: { kind: 'Text' } } };
const budget = { tokens: 100000, spend_micro_usd: 2500000, wall_ms: 300000 };

function planWith(status: 'Pending' | 'Done'): object {
  return { tasks: [survey, { id: 'design', text: 'Write the design.', after: ['survey'], status }, build, check], budget };
}

test('20.8: a plan hands on its delegated tasks as the lead\'s own work allows; each starts from the right files, gets what it waits for, and its end reaches the lead', async () => {
  const scripted = scriptedProviderByAgent('anthropic', {
    main: [
      reply(call('m1', 'make_dir', { path: 'out' }), call('m2', 'plan', { tasks: [{ id: 'design', text: 'Write the design.', status: 'Done', after: ['survey'] }, survey], budget })),
      reply(call('m3', 'plan', planWith('Pending'))),
      reply(call('m4', 'wait', { children: ['main.w1'] })),
      reply(
        call('m5', 'write_file', { path: 'out/design.md', content: 'build.txt says hello' }),
        call('m6', 'plan', { tasks: [{ id: 'design', text: 'Write the design.', status: 'Done' }, { ...build, after: ['design'] }, check], budget }),
        call('m7', 'plan', planWith('Done')),
      ),
      reply(call('m8', 'wait', { children: ['main.w1'] })),
      reply(say('The plan is done.')),
    ],
    'main.w1.survey': [reply(say('Only out/build.txt.'))],
    'main.w1.build': [reply(call('b1', 'read_file', { path: 'out/design.md' })), reply(call('b2', 'write_file', { path: 'out/build.txt', content: 'hello' })), reply(say('build.txt written'))],
    'main.w1.check': [reply(call('c1', 'read_file', { path: 'out/build.txt' })), reply(say('It says hello, as designed.'))],
  });
  const opened = await open(tempDirectory('plan'), config, scripted.provider);
  try {
    opened.session.send('Make the change, with a plan.', 'Next');
    const state = await settled(opened, 120_000);
    assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
    const main = scripted.requestsOf('main');

    // An own task is not done before what it waits for; nothing was changed or handed on.
    assert.match(toolResults(main[1]!.items).at(-1)!, /^Error: the plan was not changed: task "design" cannot be done before "survey"/);
    // Written whole, only survey could be handed on: build waits for design, which is the lead's.
    const first = toolResults(main[2]!.items).at(-1)!;
    assert.match(first, /^Ok: Plan \(0 of 4 done\):\n- survey \[reader, handed on\]: Find what the change touches\.\n- design \[yours, to do\] after survey/);
    assert.match(first, /Handed on: survey\./);
    // The wait on the plan ended with survey's end, which the lead was shown as its output.
    const reported = main[3]!.items.find((item) => item.kind === 'Data' && item.label.startsWith('Task "survey" of your plan succeeded'));
    assert.ok(reported?.kind === 'Data');
    assert.equal(text(reported.content.bytes), 'Only out/build.txt.');

    // A plan written again may not drop what was handed on; once design is done, build and check are handed on.
    const replans = toolResults(main[4]!.items).slice(-2);
    assert.match(replans[0]!, /^Error: the plan was not changed: task "survey" has been handed on and cannot be removed/);
    assert.match(replans[1]!, /Handed on: build, check\./);

    // build started from the lead's files as they were when it was handed on, and got survey's output as its input.
    const buildFirst = scripted.requestsOf('main.w1.build')[0]!.items.flatMap((item) => (item.kind === 'Data' ? [`${item.label}=${text(item.content.bytes)}`] : []));
    assert.deepEqual(buildFirst, ['Input "survey" from survey=Only out/build.txt.']);
    assert.equal(toolResults(scripted.requestsOf('main.w1.build')[1]!.items)[0], 'Ok: build.txt says hello');
    // check started from build's files.
    assert.equal(toolResults(scripted.requestsOf('main.w1.check')[1]!.items)[0], 'Ok: hello');

    // The lead's last turn had both ends, and its plan says every task is done.
    const last = main[5]!.items.flatMap((item) => (item.kind === 'Data' ? [item.label.replace(/ \(.*$/, '')] : []));
    assert.deepEqual(last.filter((label) => label.startsWith('Task ')), ['Task "survey" of your plan succeeded', 'Task "build" of your plan succeeded', 'Task "check" of your plan succeeded']);
    assert.ok(state.plan.kind === 'Some');
    assert.deepEqual(state.plan.value.reports.map((report) => `${report.task}:${report.end}`), ['survey:Succeeded', 'build:Succeeded', 'check:Succeeded']);
    assert.deepEqual(state.plan.value.released.map((entry) => `${entry.task}:${entry.base.kind}`), ['survey:Start', 'build:Layer', 'check:Node']);
    assert.deepEqual(state.counters.reservedTokens, 0, 'each task\'s share was reserved while it ran, and what it used was spent');

    // The plan's workflow grew once, and every task is one of its nodes.
    const id = ActorId.parse('main.w1');
    assert.ok(id.ok);
    const workflow = opened.session.workflowState(id.value);
    assert.equal(workflow.status, 'Finished');
    assert.deepEqual(workflow.nodes.map((node) => `${node.id}:${node.state.kind}`), ['survey:Succeeded', 'build:Succeeded', 'check:Succeeded']);
    const links = opened.session.directoryState().links.map((link) => `${link.link}:${link.source}>${link.target}`).sort();
    assert.ok(links.includes('spawned:main>main.w1'));
    assert.ok(links.includes('node_of:main.w1.build>main.w1'));
    assert.ok(links.includes('data:main.w1.survey>main.w1.build'));
    assert.ok(links.includes('workspace_base:main.w1.check>main.w1.build'));
  } finally {
    await opened.workspace.terminate();
  }
});

test('20.8: the lead cancels a task while it runs and hands its work to another; the run stops, its share is counted as used, and the plan goes on', async () => {
  const slow = { id: 'slow', text: 'Read everything.', delegate: { ...brief, role: 'reader', objective: 'Read every file.', boundaries: { kind: 'ReadOnly' }, output: { kind: 'Text' } } };
  const quick = { id: 'quick', text: 'Read one file.', delegate: { ...brief, role: 'reader', objective: 'Read out/one.txt.', boundaries: { kind: 'ReadOnly' }, output: { kind: 'Text' } } };
  const scripted = scriptedProviderByAgent('anthropic', {
    main: [
      reply(call('m1', 'plan', { tasks: [slow, { id: 'use', text: 'Use what was read.', after: ['slow'] }], budget })),
      reply(
        // An own task cannot go on waiting for a task that is cancelled; one not handed on is taken out, not cancelled.
        call('m2', 'plan', { tasks: [{ ...slow, status: 'Cancelled' }, { id: 'use', text: 'Use what was read.', after: ['slow'] }], budget }),
        call('m3', 'plan', { tasks: [slow, { ...quick, status: 'Cancelled' }, { id: 'use', text: 'Use what was read.', after: ['slow'] }], budget }),
        call('m4', 'plan', { tasks: [{ ...slow, status: 'Cancelled' }, quick, { id: 'use', text: 'Use what was read.', after: ['quick'] }], budget }),
      ),
      reply(call('m5', 'wait', { children: ['main.w1'] })),
      reply(say('Read, by the quick task.')),
    ],
    'main.w1.quick': [reply(say('One file, read.'))],
  });
  // The slow task's model call answers only when it is stopped; the lead's second turn comes once that call is open.
  let opened = (): void => undefined;
  const slowAsked = new Promise<void>((resolve) => {
    opened = resolve;
  });
  const provider: ModelProvider = {
    name: scripted.provider.name,
    call: async (request, context) => {
      const agent = agentNamedIn(request.system);
      if (agent === 'main.w1.slow') {
        opened();
        return new Promise((resolve) => {
          const stop = (): void => resolve(err({ kind: 'ProviderError', status: 499, detail: 'stopped', retried: 0 }));
          if (context.signal.aborted) stop();
          else context.signal.addEventListener('abort', stop);
        });
      }
      if (agent === 'main' && scripted.requestsOf('main').length === 1) await slowAsked;
      return scripted.provider.call(request, context);
    },
  };
  const session = await open(tempDirectory('plan-cancel'), config, provider);
  try {
    session.session.send('Read what is needed, with a plan.', 'Next');
    const state = await settled(session, 120_000);
    assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
    const main = scripted.requestsOf('main');
    const results = toolResults(main[2]!.items).slice(-3);
    assert.match(results[0]!, /^Error: the plan was not changed: task "use" waits for "slow", which is cancelled, so it would never run/);
    assert.match(results[1]!, /^Error: the plan was not changed: task "quick" has not been handed on: take it out of the plan instead/);
    assert.match(results[2]!, /- slow \[reader, cancelled/);
    assert.match(results[2]!, /Handed on: quick\./);

    // The lead heard of both ends; the cancelled one says so.
    assert.ok(state.plan.kind === 'Some');
    assert.deepEqual(state.plan.value.reports.map((report) => `${report.task}:${report.end}`).sort(), ['quick:Succeeded', 'slow:Cancelled']);
    const stopped = state.plan.value.reports.find((report) => report.task === 'slow');
    assert.deepEqual([stopped?.tokens, stopped?.spend, stopped?.detail], [20000, 500000, 'you cancelled it'], 'the run was stopped while it ran: its whole share is counted');
    assert.equal(state.counters.reservedTokens, 0, 'nothing is left set aside');
    assert.ok(main[3]!.items.some((item) => item.kind === 'Note' && item.text.includes('"slow"') && item.text.includes('cancelled')));

    // The slow task's agent stopped; the workflow records it cancelled and the quick one succeeded.
    const id = ActorId.parse('main.w1');
    assert.ok(id.ok);
    assert.deepEqual(session.session.workflowState(id.value).nodes.map((node) => `${node.id}:${node.state.kind}`), ['slow:Cancelled', 'quick:Succeeded']);
    const slowId = ActorId.parse('main.w1.slow');
    assert.ok(slowId.ok);
    assert.equal(session.session.stateOf(slowId.value).phase.kind, 'Stopped');
  } finally {
    await session.workspace.terminate();
  }
});
