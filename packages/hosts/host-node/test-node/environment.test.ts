import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkspacePath, hashBytes } from '@fwa/core';
import { millis } from '../../../agent/core/test/support.ts';
import { environmentOption } from '../src/cli/cli-environment.ts';
import { parseCommandLine } from '../src/cli/cli-main.ts';
import { unpack } from '../src/sandbox/environment/tree.ts';
import { MAIN_AGENT } from '@fwa/runtime';
import { openSqliteStore } from '../src/session/sqlite-store.ts';
import { saveSnapshot, snapshots } from '../src/sandbox/environment/snapshots.ts';
import { nodeSecretStore } from '../src/sign-in/sign-in-store.ts';
import { SecretId } from '@fwa/core';
import { tempDirectory } from '../test/support.ts';

test('workspace selection requires a name and a directory, independently of the session and shell', () => {
  const parse = (...args: string[]) => parseCommandLine(['run', '--config', 'config', '--dir', 'sessions', '--session', 'one', ...args, 'hello']);
  const named = ['--workspace', 'project', '--workspaces', 'projects'];
  const selected = parse(...named, '--environment', 'docker:alpine');
  assert.equal(selected.kind, 'Line');
  assert.equal(selected.line.directory, join('sessions', 'one'));
  assert.equal(selected.line.environment, 'docker:alpine');
  assert.equal(selected.line.sandbox.kind, 'Some');
  assert.deepEqual(selected.line.sandbox.value, { name: 'project', sandboxes: 'projects', autoStart: true });
  assert.equal(parse('--workspace', 'project').kind, 'Wrong');
  assert.equal(parse('--workspaces', 'projects').kind, 'Wrong');
  assert.equal(parse('--workspace', '../other', '--workspaces', 'projects').kind, 'Wrong');
  assert.equal(parse(...named, '--sandbox', 'other').kind, 'Wrong');
});

test('environment profiles parse explicitly and never fall back on a typo', () => {
  assert.deepEqual(environmentOption('sandbox'), { kind: 'Wasm' });
  assert.deepEqual(environmentOption('docker:example:2'), { kind: 'Docker', image: 'example:2' });
  const file = join(tempDirectory('profiles'), 'profile.json');
  writeFileSync(file, '{"kind":"Wasm"}');
  assert.deepEqual(environmentOption(file), { kind: 'Wasm' });
  for (const bad of ['{"kind":"Docker"}', '{"kind":"Doker"}', 'not JSON']) {
    writeFileSync(file, bad);
    assert.throws(() => environmentOption(file), /invalid environment/);
  }
});

test('a Docker response must contain one complete tree of distinct normalized paths', () => {
  const root = '/workspace';
  assert.ok(WorkspacePath.is(root));
  const read = (...fields: string[]) => {
    const data = Buffer.from(['0', '0', '0', ...fields, ''].join('\0'));
    return unpack({ length: data.length, read: (offset, length) => data.subarray(offset, offset + length) }, root, 1024);
  };
  const tree = read('D', 'sub', 'X', 'sub/a\nb', '2', 'hiEND');
  assert.equal(tree.executables.size, 1);
  assert.equal([...tree.files.values()][1]?.size, 2);
  assert.throws(() => read('D', '../outside', 'END'), /invalid/);
  assert.throws(() => read('D', 'sub', 'D', 'sub', 'END'), /duplicate/);
  assert.throws(() => read('D', 'sub/missing', 'END'), /parent/);
  assert.throws(() => read('F', 'file', '4', 'hi'), /incomplete/);
  assert.throws(() => read('D', 'dir'), /malformed/);
  assert.throws(() => read('END', 'more'), /trailing/);
  assert.throws(() => read('R', 'F', 'absent', 'abc', 'END'), /reference/);
  assert.throws(() => read('R', 'D', 'dir', 'abc', 'END'), /reference/);
});

test('references are limited to the exact visible checkout and count toward the tree budget', () => {
  const root = '/workspace';
  const file = '/workspace/data';
  assert.ok(WorkspacePath.is(root) && WorkspacePath.is(file));
  const read = (name: string, digest: string, size: number, extra: string[] = ['END']) => {
    const data = Buffer.from(['0', '0', '0', 'R', 'X', name, digest, ...extra, ''].join('\0'));
    return unpack({ length: data.length, read: (offset, length) => data.subarray(offset, offset + length) }, root, 1024, new Map([
      [file, { kind: 'File', mode: 0o644, path: file, size, mtime: millis(0), digest: 'abc',
        content: { kind: 'FileContent', hash: hashBytes(data) } }],
    ]));
  };
  const max = 256 * 1024 * 1024;
  assert.equal(read('data', 'abc', max).files.get(file)?.kind, 'Reuse');
  assert.throws(() => read('other', 'abc', max), /reference/);
  assert.throws(() => read('data', 'wrong', max), /reference/);
  assert.throws(() => read('data', 'abc', 1), /reference/);
  assert.throws(() => read('data', 'abc', max, ['F', 'more', '1', 'xEND']), /exceeds/);
  assert.throws(() => read('data', 'abc', max, ['R', 'F', 'data', 'abc', 'END']), /duplicate/);
});

test('a session cannot switch executors during recovery, including between effects', () => {
  const store = openSqliteStore(join(tempDirectory('swap'), 'session.sqlite'));
  const docker = { kind: 'Docker', image: 'sha256:' + '1'.repeat(64) } as const;
  const wasm = { kind: 'Wasm' } as const;
  store.putActor({ id: MAIN_AGENT, kind: 'Agent', spec: '{}', createdAt: 0 });
  saveSnapshot(store, docker);
  store.putEffect(MAIN_AGENT, { id: 'run', mode: 'Awaited', deadlineAt: 0, body: '{}' });
  assert.throws(() => saveSnapshot(store, wasm), /unfinished/);
  saveSnapshot(store, docker);
  store.settleEffect(MAIN_AGENT, 'run');
  store.appendEvents(MAIN_AGENT, [{ seq: 1, at: 1, kind: 'user_message', version: 1, body: '{}' }]);
  assert.throws(() => saveSnapshot(store, wasm), /unfinished/);
  assert.equal(snapshots(store).current, 'Docker');
  store.appendEvents(MAIN_AGENT, [{ seq: 2, at: 2, kind: 'stopped', version: 1, body: '{}' }]);
  saveSnapshot(store, wasm);
  assert.equal(snapshots(store).current, 'Wasm');
  assert.equal(snapshots(store).image, docker.image);
});

test('host secret resolution is scoped, fails closed and never passes through exception text', async () => {
  const id = 'account';
  const unknown = 'other';
  assert.ok(SecretId.is(id) && SecretId.is(unknown));
  let reads = 0;
  const store = nodeSecretStore({ names: [{ id, variable: 'ACCOUNT' }], signIns: [] }, { ACCOUNT: 'unwanted-fallback' },
    async () => { reads++; throw new Error('confidential vault details'); });
  for (const name of [id, id, unknown]) {
    assert.deepEqual(await store.secrets.read(name), { ok: false, error: { kind: 'SecretMissing', id: name } });
  }
  assert.equal(reads, 1);
});

test('Docker block references are scoped to one visible file, block index and exact length', () => {
  const root = '/workspace';
  const file = '/workspace/data';
  assert.ok(WorkspacePath.is(file) && WorkspacePath.is(root));
  const size = 262144;
  const bytes = Buffer.from('new');
  const hash = createHash('sha256').update(bytes).digest('hex');
  const read = (length: number, records: string[], name = 'data') => {
    const data = Buffer.from(['0', '0', '0', 'P', 'F', name, String(length), hash, ...records, ''].join('\0'));
    return unpack({ length: data.length, read: (offset, count) => data.subarray(offset, offset + count) }, root, 1024, new Map([
      [file, { kind: 'File', mode: 0o644, path: file, size: size + 3, mtime: millis(0), digest: 'original',
        blocks: ['first', 'second'], content: { kind: 'FileContent', hash: hashBytes(data) } }],
    ])).files.get(file);
  };
  assert.equal(read(size + 3, ['R', 'first', 'R', 'second', 'END'])?.kind, 'Reuse');
  const changed = read(size + 3, ['R', 'first', 'B', hash, 'newEND']);
  assert.ok(changed?.kind === 'Ranges');
  assert.equal(changed.reused, size);
  assert.equal(changed.changed[0]?.destination, size);
  assert.equal(read(size, ['R', 'first', 'END'])?.kind, 'Ranges');
  assert.throws(() => read(size, ['R', 'first', 'END'], 'unseen'), /range reference/);
  assert.throws(() => read(size, ['R', 'second', 'END']), /block reference/);
  assert.throws(() => read(size + 4, ['R', 'first', 'R', 'second', 'END']), /block reference/);
  assert.throws(() => read(size + 3, ['R', 'first', 'B', hash, 'badEND']), /block data/);
  assert.throws(() => read(size + 3, ['R', 'first', 'B', hash, 'n']), /block data/);
  assert.throws(() => read(268435457, ['END']), /exceeds/);
});

test('Docker copies require a cached visible source with the exact length and charge each result', () => {
  const root = '/workspace';
  const file = '/workspace/data';
  const other = '/workspace/copy';
  assert.ok(WorkspacePath.is(root) && WorkspacePath.is(file) && WorkspacePath.is(other));
  const raw = 'a'.repeat(64);
  const size = 4194304;
  const hash = hashBytes(Buffer.from('source'));
  const info = { kind: 'File', mode: 0o644, path: file, size, mtime: millis(0), digest: 'abc',
    content: { kind: 'FileContent', hash } } as const;
  const input = { ...info, raw, blocks: [raw] };
  const read = (fields: string[], visible: Parameters<typeof unpack>[3] = new Map([[file, input]])) => {
    const data = Buffer.from(['0', '0', '0', ...fields, 'END', ''].join('\0'));
    return unpack({ length: data.length, read: (offset, length) => data.subarray(offset, offset + length) }, root, 1024, visible);
  };
  const copy = ['L', 'X', 'copy', String(size), raw];
  const result = read(copy);
  assert.deepEqual(result.files.get(other), { kind: 'Copy', size, copy: { path: other, from: file, hash } });
  assert.ok(result.executables.has(other));
  assert.throws(() => read(copy, new Map()), /reference/);
  assert.throws(() => read(copy, new Map([[file, info]])), /reference/);
  assert.throws(() => read(copy, new Map([[other, input]])), /reference/);
  assert.throws(() => read(['L', 'F', 'copy', '1', raw]), /reference/);
  assert.throws(() => read(['L', 'F', 'copy', String(size), 'b'.repeat(64)]), /reference/);
  assert.throws(() => read(['L', 'D', 'copy', String(size), raw]), /reference/);
  assert.throws(() => read([...copy, ...copy]), /duplicate/);
  assert.throws(() => read(Array.from({ length: 65 }, (_, i) => ['L', 'F', String(i), String(size), raw]).flat()), /256 MiB/);
});
