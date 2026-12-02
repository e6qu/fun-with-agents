import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import type { ScriptedReply } from '../src/index.ts';
import { log, mainState, open, settled, tempDirectory, text, toolResults } from './support.ts';

const config = exampleConfig({ ...DEFAULT_EXAMPLE, compactionThreshold: 5000, keepRecentRounds: 0, projectInstructions: ['/workspace/AGENTS.md'] });

const big = (parts: ScriptedReply, inputTokens: number): ScriptedReply => ({ ...parts, inputTokens });

test('M3: the session survives compaction and a restart; the summary, the todo list and memory carry over; history stays searchable', async () => {
  const before = [
    reply(call('c1', 'memory_write', { name: 'MEMORY.md', content: 'The user prefers tabs over spaces.' }), call('c2', 'write_file', { path: 'zebra.txt', content: 'the quokka fact' })),
    // This reply reports a context above the threshold: the core compacts before the next model call.
    big(reply(call('c3', 'todo', { items: [{ text: 'ship the release', status: 'InProgress' }, { text: 'write notes', status: 'Pending' }] })), 9000),
  ];
  const after = [reply(say('Continuing after compaction.')), reply(call('d1', 'recall', { query: 'quokka' })), reply(say('Found it in the stored history.'))];
  const directory = tempDirectory('compaction');
  const first = scriptedProvider('anthropic', before, after);
  const opened = await open(directory, config, first.provider);
  try {
    opened.session.send('Remember my preferences and plan the release.', 'Next');
    const state = await settled(opened);
    assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
    assert.equal(state.epoch.index, 1, 'one compaction happened');
    const kinds = log(opened).map((event) => event.kind);
    assert.ok(kinds.includes('compaction') && kinds.includes('epoch_start'));

    const summaryRequest = first.requests.find((request) => request.purpose === 'Summary');
    assert.ok(summaryRequest !== undefined, 'the core asked for a summary');
    // The first request of the new epoch: summary, todo list and the memory file; the old turns are gone from context.
    const next = first.requests[first.requests.length - 1]!;
    const notes = next.items.flatMap((item) => (item.kind === 'Note' ? [item.text] : []));
    assert.match(notes[0]!, /^Earlier history was compacted\. Summary of it:\n\nGoal: scripted\./);
    assert.match(notes[0]!, /search it with the recall tool/);
    assert.equal(notes[1], 'Current todo list:\n[~] ship the release\n[ ] write notes');
    const memory = next.items.flatMap((item) => (item.kind === 'Data' ? [`${item.label}: ${text(item.content.bytes)}`] : []));
    assert.deepEqual(memory, ['Memory index (/memory/MEMORY.md); the notes it lists are in /memory: The user prefers tabs over spaces.'], 'the memory index was read again for the new epoch (C6)');
    // Before anything was noted, the first epoch said so.
    const first0 = first.requests[0]!.items.flatMap((item) => (item.kind === 'Note' ? [item.text] : []));
    assert.deepEqual(first0, ['The memory index /memory/MEMORY.md could not be read: no such file or directory: /memory/MEMORY.md']);
    assert.equal(next.items.some((item) => item.kind === 'User'), false, 'the turns before the compaction are not replayed');
    assert.equal(JSON.stringify(next.items).includes('quokka'), false);
  } finally {
    await opened.workspace.terminate();
  }

  // The process is gone. A new one opens the same session and carries on in the same epoch.
  const second = scriptedProvider('anthropic', before, after);
  const reopened = await open(directory, config, second.provider);
  try {
    assert.equal(mainState(reopened).epoch.index, 1);
    assert.deepEqual(mainState(reopened).todo.map((item) => item.text), ['ship the release', 'write notes']);
    reopened.session.send('What was in zebra.txt?', 'Next');
    await settled(reopened);
    // C2: compaction is non-destructive. The recall tool finds what was compacted away.
    const found = toolResults(second.requests[second.requests.length - 1]!.items).at(-1)!;
    assert.match(found, /#\d+ tool_call: .*\/workspace\/zebra\.txt.*the quokka fact/, 'the write from before the compaction is found');
  } finally {
    await reopened.workspace.terminate();
  }
});
