// Project tools on a real session with a scripted model: read before write
// (PJ5) and apply_patch (PJ4), as the model sees them in tool results.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import { open, readFile, settled, tempDirectory, toolResults } from './support.ts';

const config = exampleConfig(DEFAULT_EXAMPLE);

test('PJ5: a write to a file the agent has not read, or that changed since, is refused and the refusal says which', async () => {
  const scripted = scriptedProvider('anthropic', [
    reply(call('c1', 'write_file', { path: 'notes.txt', content: 'one\n' })),
    // Written by the agent itself, so it knows the content; then changed by a command it ran.
    reply(call('c2', 'edit_file', { path: 'notes.txt', old_text: 'one', new_text: 'two' }), call('c3', 'shell', { command: 'echo three > notes.txt' })),
    reply(call('c4', 'write_file', { path: 'notes.txt', content: 'four\n' })),
    reply(call('c5', 'read_file', { path: 'notes.txt' }), call('c6', 'write_file', { path: 'notes.txt', content: 'five\n' })),
    // A file a command made is one the agent has not read.
    reply(call('c7', 'shell', { command: 'echo made > other.txt' })),
    reply(call('c8', 'write_file', { path: 'other.txt', content: 'replaced\n' })),
    reply(say('Done.')),
  ]);
  const opened = await open(tempDirectory('read-before-write'), config, scripted.provider);
  try {
    opened.session.send('Keep notes.', 'Next');
    await settled(opened);
    const results = toolResults(scripted.requests[6]!.items);
    assert.equal(results[0], 'Ok: added /workspace/notes.txt', 'a new file needs no read');
    assert.equal(results[1], 'Ok: modified /workspace/notes.txt (1 replacement)', 'the agent knows what it wrote');
    assert.match(results[3]!, /^Error: refused: \/workspace\/notes\.txt has changed since you read it .*your own `shell` call \(event \d+\) changed it after you read it/);
    assert.equal(results[4], 'Ok: three\n');
    assert.equal(results[5], 'Ok: modified /workspace/notes.txt', 'after reading it again the write goes through');
    assert.match(results[7]!, /^Error: refused: \/workspace\/other\.txt exists and you have not read it in this layer\./);
    assert.equal(await readFile(opened, '/workspace/notes.txt'), 'five\n');
  } finally {
    await opened.workspace.terminate();
  }
});

test('PJ4: apply_patch changes several files at once, and a hunk that does not apply changes none', async () => {
  const patch = [
    '--- /dev/null',
    '+++ b/src/new.txt',
    '@@ -0,0 +1,2 @@',
    '+alpha',
    '+beta',
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -1,3 +1,3 @@',
    ' 1',
    '-2',
    '+two',
    ' 3',
    'diff --git a/b.txt b/c.txt',
    'rename from b.txt',
    'rename to c.txt',
    '',
  ].join('\n');
  const failing = ['--- a/a.txt', '+++ b/a.txt', '@@ -1 +1 @@', '-1', '+one', '--- a/c.txt', '+++ b/c.txt', '@@ -4 +4 @@', '-nothing', '+here', ''].join('\n');
  const scripted = scriptedProvider('anthropic', [
    reply(call('c1', 'write_file', { path: 'a.txt', content: '1\n2\n3\n' }), call('c2', 'write_file', { path: 'b.txt', content: 'bee\n' })),
    reply(call('c3', 'apply_patch', { patch })),
    reply(call('c4', 'apply_patch', { patch: failing })),
    reply(call('c5', 'apply_patch', { patch: 'not a diff' })),
    reply(say('Done.')),
  ]);
  const opened = await open(tempDirectory('apply-patch'), config, scripted.provider);
  try {
    opened.session.send('Patch the files.', 'Next');
    await settled(opened);
    const results = toolResults(scripted.requests[4]!.items);
    assert.match(results[2]!, /^Ok: patch applied:/);
    for (const line of ['added /workspace/src/new.txt', 'modified /workspace/a.txt', 'removed /workspace/b.txt', 'added /workspace/c.txt']) assert.ok(results[2]!.includes(line), `${line} in ${results[2]}`);
    assert.equal(await readFile(opened, '/workspace/src/new.txt'), 'alpha\nbeta\n');
    assert.equal(await readFile(opened, '/workspace/c.txt'), 'bee\n');
    assert.match(results[3]!, /^Error: the patch was not applied, no file was changed: hunk 1 of \/workspace\/c\.txt does not apply/);
    assert.equal(await readFile(opened, '/workspace/a.txt'), '1\ntwo\n3\n', 'the hunk that applied to a.txt was not kept');
    assert.match(results[4]!, /^Error: invalid tool call "apply_patch": patch: the patch names no file/);
  } finally {
    await opened.workspace.terminate();
  }
});
