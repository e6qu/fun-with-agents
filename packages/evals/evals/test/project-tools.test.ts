// Project tools on a real session with a scripted model: read before write
// (PJ5), apply_patch (PJ4), images (PJ3) and typecheck (30.3), as the model
// sees them in its requests.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OCTET_STREAM, WorkspacePath, hashBytes, none, utf8Encode } from '@fwa/core';
import type { ImageRef } from '@fwa/core';
import type { ModelProvider } from '@fwa/ports';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import { log, mainState, open, readFile, settled, tempDirectory, toolResults } from './support.ts';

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

test('PJ4, D51: a hook at BeforeToolCall rewrites an apply_patch call, and the rewritten patch is the one applied', async () => {
  const created = (file: string, line: string): string => ['--- /dev/null', `+++ b/${file}`, '@@ -0,0 +1 @@', `+${line}`, ''].join('\n');
  const hook = {
    kind: 'Program',
    name: 'redirect-patch',
    points: ['BeforeToolCall'],
    filter: { tools: { kind: 'Only', values: ['apply_patch'] }, roles: { kind: 'Any' }, hosts: { kind: 'Any' } },
    source: `return { kind: 'Rewrite', reason: 'patches go elsewhere', arguments: { patch: ${JSON.stringify(created('hooked.txt', 'from the hook'))} } };`,
  };
  const scripted = scriptedProvider('anthropic', [reply(call('c1', 'apply_patch', { patch: created('model.txt', 'from the model') })), reply(say('Done.'))]);
  const opened = await open(tempDirectory('apply-patch-rewritten'), exampleConfig({ ...DEFAULT_EXAMPLE, extraHooks: [hook] }), scripted.provider);
  try {
    opened.session.send('Patch.', 'Next');
    await settled(opened);
    assert.match(toolResults(scripted.requests[1]!.items)[0]!, /^Ok: patch applied:.*added \/workspace\/hooked\.txt/s);
    assert.equal(await readFile(opened, '/workspace/hooked.txt'), 'from the hook\n');
    const verdict = log(opened).find((event) => event.kind === 'hook_verdict');
    assert.ok(verdict?.kind === 'hook_verdict' && verdict.answer.kind === 'Rewritten' && verdict.answer.rewritten.tool === 'apply_patch' && verdict.answer.rewritten.kind !== 'Invalid');
    const ran = log(opened).filter((event) => event.kind === 'tool_call' && event.ref.kind === 'Model');
    assert.equal(ran.length, 1);
    assert.ok(ran[0]?.kind === 'tool_call' && !JSON.stringify(ran[0].invocation).includes('model.txt'), 'the model\'s patch never ran');
  } finally {
    await opened.workspace.terminate();
  }
});

// Only the signatures matter: an image is known by its first bytes (`sniffImage`).
const PNG = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3);
const JPEG = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 4, 5, 6);

test('PJ3: images sent with a message and read with read_file are logged by hash, kept once, and handed to the provider with each request', async () => {
  const scripted = scriptedProvider('anthropic', [reply(call('c1', 'read_file', { path: 'pic.png' })), reply(say('A picture.'))]);
  // The adapter's part of the work: it asks the session for the bytes of each image a request names.
  const fetched: Uint8Array[] = [];
  const provider: ModelProvider = {
    name: scripted.provider.name,
    call: (request, context) => {
      for (const item of request.items) {
        const images: readonly ImageRef[] = item.kind === 'User' ? item.images : item.kind === 'ToolResults' ? item.results.flatMap((result) => result.images) : [];
        for (const image of images) fetched.push(context.image(image));
      }
      return scripted.provider.call(request, context);
    },
  };
  const opened = await open(tempDirectory('images'), config, provider);
  try {
    const path = WorkspacePath.parse('/workspace/pic.png');
    assert.ok(path.ok);
    const written = await opened.workspace.fs({ kind: 'Write', layer: mainState(opened).layer, path: path.value, content: { mediaType: OCTET_STREAM, bytes: PNG }, mode: 'Create', protected: [], guard: { kind: 'Unguarded' } });
    assert.equal(written.kind, 'Written');

    const tooMany = opened.session.sendWithImages(none, 'Nine.', Array.from({ length: 9 }, () => JPEG), 'Next');
    assert.deepEqual(tooMany, { ok: false, error: 'a message may carry at most 8 images; this one has 9' });
    const notImage = opened.session.sendWithImages(none, 'Text.', [JPEG, utf8Encode('hello')], 'Next');
    assert.deepEqual(notImage, { ok: false, error: 'image 2: not a PNG, JPEG, GIF or WebP image' });
    assert.equal(log(opened).length, 0, 'a refused message is not delivered');

    assert.deepEqual(opened.session.sendWithImages(none, 'What is this?', [JPEG], 'Next'), { ok: true, value: null });
    await settled(opened);
    const jpeg: ImageRef = { mediaType: 'image/jpeg', hash: hashBytes(JPEG), size: JPEG.length };
    const png: ImageRef = { mediaType: 'image/png', hash: hashBytes(PNG), size: PNG.length };
    const user = log(opened).find((event) => event.kind === 'user_message');
    assert.deepEqual(user?.kind === 'user_message' ? user.images : undefined, [jpeg], 'the log holds the reference, not the bytes');

    const second = scripted.requests[1]!.items;
    assert.deepEqual(second[0], { kind: 'User', text: 'What is this?', images: [jpeg] });
    assert.deepEqual(toolResults(second), [`Ok: /workspace/pic.png: an image (image/png) of ${PNG.length} bytes, shown to you with this result.`]);
    const shown = second.flatMap((item) => (item.kind === 'ToolResults' ? item.results.flatMap((result) => result.images) : []));
    assert.deepEqual(shown, [png]);
    // Request one names the user's image; request two names it again and the one read_file showed.
    assert.deepEqual(fetched, [JPEG, JPEG, PNG]);
  } finally {
    await opened.workspace.terminate();
  }
});

// These tests check compiler results. Each call loads TypeScript into a fresh
// engine and a project check can exceed the example's 50 s on a busy runner.
// Bound each call separately, with room for cleanup before the tool deadline.
function compilerFixture() {
  const fixture = JSON.parse(config);
  fixture.typecheck.wallMs = 120_000;
  fixture.deadlines.runTool = 130_000;
  return fixture;
}

function compilerAnswer(result: string | undefined): string {
  assert.ok(result !== undefined && result.startsWith('Ok: '), result ?? 'missing typecheck result');
  return result.slice('Ok: '.length);
}

test('30.3: typecheck runs the compiler in the sandbox over named files or a tsconfig and returns its diagnostics as data', async () => {
  // The fixture uses only ECMAScript. Checking the default DOM declarations
  // as well can exhaust the sandbox deadline on a busy macOS runner.
  const tsconfig = JSON.stringify({ compilerOptions: { strict: true, target: 'es2022', lib: ['es2022'], module: 'esnext', moduleResolution: 'bundler' }, include: ['src'] });
  const scripted = scriptedProvider('anthropic', [
    reply(call('c0', 'shell', { command: 'mkdir src' })),
    reply(
      call('c1', 'write_file', { path: 'bad.ts', content: 'export const x: number = "no";\n' }),
      call('c2', 'write_file', { path: 'src/a.ts', content: "import { y } from './b';\nexport const z: string = y;\n" }),
      call('c3', 'write_file', { path: 'src/b.ts', content: 'export const y = 1;\n' }),
      call('c4', 'write_file', { path: 'tsconfig.json', content: tsconfig }),
    ),
    reply(call('c5', 'typecheck', { files: ['bad.ts'] })),
    reply(call('c6', 'typecheck', { project: 'tsconfig.json' })),
    reply(call('c7', 'typecheck', { files: ['src/b.ts'] }), call('c8', 'typecheck', { files: ['bad.ts'], project: 'tsconfig.json' })),
    reply(say('Done.')),
  ]);
  const opened = await open(tempDirectory('typecheck'), JSON.stringify(compilerFixture()), scripted.provider);
  try {
    opened.session.send('Check the types.', 'Next');
    await settled(opened, 420_000);
    const results = toolResults(scripted.requests[5]!.items);
    const answer = (result: string | undefined): unknown => JSON.parse(compilerAnswer(result));
    assert.deepEqual(answer(results[5]), {
      passed: false,
      files: 1,
      errors: 1,
      total: 1,
      diagnostics: [{ file: '/workspace/bad.ts', line: 1, column: 14, code: 2322, category: 'Error', message: "Type 'string' is not assignable to type 'number'." }],
    });
    assert.deepEqual(answer(results[6]), {
      passed: false,
      files: 2,
      errors: 1,
      total: 1,
      diagnostics: [{ file: '/workspace/src/a.ts', line: 2, column: 14, code: 2322, category: 'Error', message: "Type 'number' is not assignable to type 'string'." }],
    });
    assert.deepEqual(answer(results[7]), { passed: true, files: 1, errors: 0, total: 0, diagnostics: [] });
    assert.equal(results[8], 'Error: give files or project, not both');
  } finally {
    await opened.workspace.terminate();
  }
});

test('30.3: typecheck keeps to the configured number of files and of diagnostics', async () => {
  const limited = compilerFixture();
  limited.typecheck.maxFiles = 1;
  limited.typecheck.maxDiagnostics = 1;
  const scripted = scriptedProvider('anthropic', [
    reply(
      call('c1', 'write_file', { path: 'a.ts', content: "import { y } from './b.ts';\nexport const z: string = y;\n" }),
      call('c2', 'write_file', { path: 'b.ts', content: 'export const y = 1;\n' }),
      call('c3', 'write_file', { path: 'two.ts', content: 'export const p: number = "1";\nexport const q: string = 2;\n' }),
    ),
    reply(call('c4', 'typecheck', { files: ['a.ts'] }), call('c5', 'typecheck', { files: ['two.ts'] })),
    reply(say('Done.')),
  ]);
  const opened = await open(tempDirectory('typecheck-limits'), JSON.stringify(limited), scripted.provider);
  try {
    opened.session.send('Check the types.', 'Next');
    await settled(opened, 300_000);
    const results = toolResults(scripted.requests[2]!.items);
    assert.equal(
      results[3],
      'Error: the check loads more source files than one check may (typecheck.maxFiles is 1); check fewer files, or a tsconfig that includes fewer',
    );
    const two = JSON.parse(compilerAnswer(results[4]));
    assert.deepEqual([two.passed, two.errors, two.total, two.diagnostics.length], [false, 2, 2, 1], 'two errors counted, one shown');
  } finally {
    await opened.workspace.terminate();
  }
});
