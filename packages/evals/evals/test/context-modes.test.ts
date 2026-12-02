// Memory (C6), handoff compaction (9.2) and configured fact injection (F7), end to end on Node.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ModelRequest } from '@fwa/core';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import type { ScriptedReply } from '../src/index.ts';
import { log, mainState, open, readFile, settled, tempDirectory, text, toolResults } from './support.ts';

const big = (parts: ScriptedReply, inputTokens: number): ScriptedReply => ({ ...parts, inputTokens });
const SUMMARY = 'Goal: scripted. Decisions: none. Files touched: none. Open work: none. State: none.';

function notes(request: ModelRequest): string[] {
  return request.items.flatMap((item) => (item.kind === 'Note' ? [item.text] : []));
}

test('C6: the memory tools keep notes in the memory directory; names are plain file names and nothing else', async () => {
  const script = [
    reply(
      call('m1', 'memory_write', { name: 'build.md', content: 'Run pnpm check before a commit.' }),
      call('m2', 'memory_write', { name: 'MEMORY.md', content: '- build.md: how to check a change' }),
      call('m3', 'memory_write', { name: '../workspace/escape.md', content: 'no' }),
    ),
    reply(call('m4', 'memory_list', {}), call('m5', 'memory_read', { name: 'build.md' }), call('m6', 'memory_remove', { name: 'build.md' })),
    reply(call('m7', 'memory_list', {})),
    reply(say('Noted.')),
  ];
  const scripted = scriptedProvider('anthropic', script);
  const opened = await open(tempDirectory('memory'), exampleConfig(DEFAULT_EXAMPLE), scripted.provider);
  try {
    opened.session.send('Note how to check a change.', 'Next');
    const state = await settled(opened);
    assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
    const first = toolResults(scripted.requests[1]!.items);
    assert.match(first[0]!, /^Ok: /);
    assert.match(first[2]!, /^Error: .*expected one file name/, 'a name that is a path is refused before anything runs');
    const second = toolResults(scripted.requests[2]!.items).slice(3);
    assert.match(second[0]!, /MEMORY\.md/);
    assert.match(second[0]!, /build\.md/);
    assert.equal(second[1], 'Ok: Run pnpm check before a commit.');
    const third = toolResults(scripted.requests[3]!.items).at(-1)!;
    assert.doesNotMatch(third, /build\.md/);
    assert.equal(await readFile(opened, '/memory/MEMORY.md'), '- build.md: how to check a change');
  } finally {
    await opened.workspace.terminate();
  }
});

test('9.2: in handoff mode the summary becomes the agent’s plan file and the next epoch starts from it alone', async () => {
  const config = exampleConfig({ ...DEFAULT_EXAMPLE, compactionMode: 'Handoff', compactionThreshold: 5000, memory: 'NoMemory' });
  const before = [
    reply(call('c1', 'write_file', { path: 'zebra.txt', content: 'the quokka fact' })),
    big(reply(call('c2', 'todo', { items: [{ text: 'ship the release', status: 'InProgress' }] })), 9000),
  ];
  const after = [reply(call('d1', 'edit_file', { path: '/plans/main.md', old_text: 'Open work: none.', new_text: 'Open work: the release.' })), reply(say('Continuing from the plan.'))];
  const directory = tempDirectory('handoff');
  const scripted = scriptedProvider('anthropic', before, after);
  const opened = await open(directory, config, scripted.provider);
  try {
    opened.session.send('Plan the release.', 'Next');
    const state = await settled(opened);
    assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
    const epochs = log(opened).flatMap((event) => (event.kind === 'epoch_start' ? [event.reason] : []));
    assert.deepEqual(epochs, ['Handoff']);

    const summary = scripted.requests.find((request) => request.purpose === 'Summary')!;
    assert.match(notes(summary).at(-1)!, /^The context is full and the work is being handed off\./);

    // The first request after the handoff: the plan and the todo list. No turn from before, and no round kept.
    const next = scripted.requests[scripted.requests.indexOf(summary) + 1]!;
    assert.deepEqual(next.items.map((item) => item.kind), ['Note', 'Note']);
    assert.equal(notes(next)[0], `Earlier work was handed off: its history is not shown to you. The plan written at the handoff is in /plans/main.md and reads:\n\n${SUMMARY}\n\nKeep that file current as the work goes on: the next handoff starts from what it then says.`);
    assert.equal(notes(next)[1], 'Current todo list:\n[~] ship the release');
    assert.equal(JSON.stringify(next.items).includes('quokka'), false);
    // The plan is a file like any other: the agent keeps it current.
    assert.equal(await readFile(opened, '/plans/main.md'), SUMMARY.replace('Open work: none.', 'Open work: the release.'));
  } finally {
    await opened.workspace.terminate();
  }

  // A new process carries on in the epoch the handoff started.
  const reopened = await open(directory, config, scriptedProvider('anthropic', before, [...after, reply(say('Still here.'))]).provider);
  try {
    assert.equal(mainState(reopened).epoch.index, 1);
    reopened.session.send('And then?', 'Next');
    assert.deepEqual((await settled(reopened)).phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
  } finally {
    await reopened.workspace.terminate();
  }
});

test('F7: a query named in configuration is run for every turn request and its result follows the conversation', async () => {
  const file = (path: string) => ({ kind: 'File', path });
  const config = exampleConfig({
    ...DEFAULT_EXAMPLE,
    memory: 'NoMemory',
    injectedFacts: [
      { name: 'imports', query: { patterns: [{ subject: '?from', predicate: 'imports', object: '?to' }], include: 'Current' } },
      { name: 'meals', query: { patterns: [{ subject: '?a', predicate: 'eats', object: '?b' }], include: 'Current' } },
    ],
  });
  const script = [
    reply(call('f1', 'facts_assert', { facts: [{ subject: file('/workspace/src/app.ts'), predicate: 'imports', object: file('/workspace/src/db.ts'), origin: 'agent_observed' }] })),
    reply(say('Recorded.')),
  ];
  const scripted = scriptedProvider('anthropic', script);
  const opened = await open(tempDirectory('injected'), config, scripted.provider);
  try {
    opened.session.send('Record the import.', 'Next');
    await settled(opened);
    const [first, second] = scripted.requests;
    assert.deepEqual(first!.injected.map((entry) => entry.name), ['imports', 'meals (the query failed)']);
    assert.deepEqual(JSON.parse(text(first!.injected[0]!.content.bytes)), { kind: 'Complete', rows: [] });
    // The graph changed between the two requests, and the second request shows it without a tool call.
    const rows = text(second!.injected[0]!.content.bytes);
    assert.match(rows, /\/workspace\/src\/app\.ts/);
    assert.match(rows, /\/workspace\/src\/db\.ts/);
    // A query that fails is shown as its error, as the query tool would show it.
    assert.match(text(second!.injected[1]!.content.bytes), /eats/);
    assert.equal(second!.items.some((item) => item.kind === 'Data'), false, 'the results are not among the conversation items');
  } finally {
    await opened.workspace.terminate();
  }
});

test('configuration: settings for memory, handoff and injected queries that contradict themselves are refused', async () => {
  const base = JSON.parse(exampleConfig(DEFAULT_EXAMPLE)) as { [key: string]: unknown };
  const provider = scriptedProvider('anthropic', []).provider;
  const refused = (change: { [key: string]: unknown }, problem: RegExp) =>
    assert.rejects(open(tempDirectory('context-config'), JSON.stringify({ ...base, ...change }), provider), problem);
  await refused({ memory: { kind: 'NoMemory' } }, /role "lead" has the tool memory_read but memory is "NoMemory"/);
  await refused({ memory: { kind: 'Directory', path: '/self/memory' } }, /role "lead" has the tool memory_read but may not write under the memory directory \/self\/memory/);
  await refused({ compaction: { mode: 'Handoff', thresholdTokens: 5000, planDirectory: '/self/plans' } }, /compaction\.planDirectory \/self\/plans is not under a path role "lead" may write/);
  await refused({ compaction: { mode: 'Handoff', thresholdTokens: 5000, keepRecentRounds: 2 } }, /planDirectory/);
  const query = { patterns: [{ subject: '?a', predicate: 'imports', object: '?b' }], include: 'Current' };
  await refused({ injectedFacts: [{ name: 'imports', query }, { name: 'imports', query }] }, /the query "imports" is defined twice/);
});
