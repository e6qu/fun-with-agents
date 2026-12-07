// Replacing a read-only mount beneath the layers that stand on it (design 16,
// X2): what a host does when a session is opened by another build than the
// one that wrote `/self`. Checked against a real process kill.

import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { Count, LayerId, Millis, programMayWrite, textPayload, utf8Decode } from '@fwa/core';
import { MOUNT_PIECE_BYTES, hashContent } from '@fwa/workspace-core';
import { WorkspaceFs } from '../src/index.ts';
import { openNodeBlockStore } from '../src/fs/node-store.ts';
import { LARGE, NEW_TREES, bytes, path, pieces, replace, stage, tree } from './staging.ts';

const directories: string[] = [];

function freshDatabase(): string {
  const directory = mkdtempSync(join(tmpdir(), 'fwa-mounts-'));
  directories.push(directory);
  return join(directory, 'workspace.db');
}

after(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const CHUNKING = { minBytes: 16_384, averageBytes: 65_536, maxBytes: 262_144 };

function options(file: string) {
  let layers = 0;
  let clock = 1_800_000_000_000;
  return {
    store: openNodeBlockStore(file),
    now: () => {
      clock += 1;
      if (Millis.is(clock)) return clock;
      throw new Error('clock out of range');
    },
    newLayerId: () => {
      layers += 1;
      const id = `T${Date.now().toString(36)}${layers}`;
      if (LayerId.is(id)) return id;
      throw new Error('bad layer id');
    },
    pageCacheBytes: 1024 * 1024,
    maxFileBytes: MAX_FILE_BYTES,
    maxLayerDepth: 8,
    chunking: CHUNKING,
  };
}

const OLD_SELF = tree('/self', { '/self/manifest.json': 'old manifest', '/self/src/a.ts': 'old a', '/self/src/removed.ts': 'old only' }, ['/self/runtime']);
const OLD_TOOLS = tree('/tools', { '/tools/old.d.ts': 'old stub' });
const OLD_LISTING = ['/self', '/self/manifest.json', '/self/runtime', '/self/src', '/self/src/a.ts', '/self/src/removed.ts', '/tools', '/tools/old.d.ts', '/work.txt'];
const NEW_LISTING = ['/self', '/self/manifest.json', '/self/runtime', '/self/src', '/self/src/a.ts', '/self/src/added', '/self/src/added/b.ts', '/tools', '/tools/new.d.ts', '/work.txt'];

function read(fs: WorkspaceFs, layer: LayerId, name: string): string {
  const reply = fs.handle({ kind: 'Read', layer, path: path(name), range: { kind: 'Whole' } });
  if (reply.kind !== 'ReadDone') return reply.kind === 'FsFailed' ? `<${reply.error.kind}>` : `<${reply.kind}>`;
  const decoded = utf8Decode(reply.content.bytes);
  return decoded.kind === 'Text' ? decoded.text : '<binary>';
}

function listing(fs: WorkspaceFs, layer: LayerId, name = '/'): readonly string[] {
  const depth = 16;
  assert.ok(Count.is(depth));
  const reply = fs.handle({ kind: 'List', layer, path: path(name), depth });
  assert.equal(reply.kind, 'Listed');
  return reply.kind === 'Listed' ? reply.entries.map((entry) => entry.path) : [];
}

/** A workspace as a host leaves it: the mounts in the base, and a file beside them. */
function created(file: string): { readonly fs: WorkspaceFs; readonly root: LayerId } {
  const { fs, root } = WorkspaceFs.create(options(file));
  replace(fs, [OLD_SELF, OLD_TOOLS]);
  assert.equal(fs.handle({ kind: 'Write', layer: root, path: path('/work.txt'), content: textPayload('work'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } }).kind, 'Written');
  return { fs, root };
}

test('X2: a mount is replaced in the base layer although it is sealed, and every layer built on it shows the new content', () => {
  const file = freshDatabase();
  const { fs, root } = created(file);
  const snapshot = fs.handle({ kind: 'Snapshot', layer: root, label: 'turn', key: 'k1' });
  assert.equal(snapshot.kind, 'Snapshotted');
  if (snapshot.kind !== 'Snapshotted') return;
  const upper = snapshot.opened;
  assert.equal(fs.handle({ kind: 'Write', layer: upper, path: path('/later.txt'), content: textPayload('later'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } }).kind, 'Written');
  const forked = fs.handle({ kind: 'Fork', base: root, label: 'child', key: 'k2' });
  assert.equal(forked.kind, 'Forked');
  if (forked.kind !== 'Forked') return;
  // The base is sealed: an agent's request cannot change it.
  const refused = fs.handle({ kind: 'Write', layer: root, path: path('/self/x'), content: textPayload('no'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } });
  assert.ok(refused.kind === 'FsFailed' && refused.error.kind === 'LayerSealed');

  // Staged a piece at a time: until it is committed no layer shows any of it, and the workspace is used as before.
  assert.equal(stage(fs, NEW_TREES), 5, 'the large file came in two requests, each other file in one');
  for (const layer of [root, upper, forked.opened]) {
    assert.equal(read(fs, layer, '/self/manifest.json'), 'old manifest');
    assert.equal(read(fs, layer, '/tools/new.d.ts'), '<NotFound>');
  }
  assert.deepEqual(listing(fs, root), OLD_LISTING);
  assert.deepEqual(fs.mountOverlays([path('/self'), path('/tools')], 8), [], 'what is staged is no layer above the base');
  assert.equal(fs.handle({ kind: 'Write', layer: upper, path: path('/meanwhile.txt'), content: textPayload('meanwhile'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } }).kind, 'Written');
  assert.equal(fs.handle({ kind: 'Remove', layer: upper, path: path('/meanwhile.txt'), recursive: false, protected: [] }).kind, 'Removed');
  fs.commitMounts();

  for (const layer of [root, upper, forked.opened]) {
    assert.equal(read(fs, layer, '/self/manifest.json'), 'new manifest');
    assert.equal(read(fs, layer, '/self/src/a.ts'), 'new a');
    assert.equal(read(fs, layer, '/self/src/removed.ts'), '<NotFound>', 'what the old mount alone held is gone');
    assert.equal(read(fs, layer, '/tools/new.d.ts'), 'new stub');
    assert.equal(read(fs, layer, '/tools/old.d.ts'), '<NotFound>');
    assert.equal(read(fs, layer, '/work.txt'), 'work', 'nothing outside the mounts is touched');
  }
  assert.deepEqual(listing(fs, root), NEW_LISTING);
  assert.equal(read(fs, upper, '/later.txt'), 'later');
  assert.deepEqual(listing(fs, upper), [...NEW_LISTING, '/later.txt'].sort());

  // A listing gives each file the hash a host can work out from the bytes alone, so a mount is checked without reading it.
  const depth = 16;
  assert.ok(Count.is(depth));
  const listed = fs.handle({ kind: 'List', layer: upper, path: path('/self'), depth });
  assert.equal(listed.kind, 'Listed');
  if (listed.kind !== 'Listed') return;
  const hashes = new Map(listed.entries.map((entry) => [entry.path, entry.content.kind === 'FileContent' ? entry.content.hash : 'directory']));
  assert.equal(hashes.get(path('/self/manifest.json')), hashContent(CHUNKING, bytes('new manifest')));
  assert.equal(hashes.get(path('/self/src/added/b.ts')), hashContent(CHUNKING, LARGE), 'also for a file that came in several requests');
  assert.equal(hashes.get(path('/self/runtime')), 'directory');

  // Durable: another opening of the same database sees the same.
  const reopened = WorkspaceFs.open(options(file));
  assert.deepEqual(listing(reopened, root), NEW_LISTING);
  assert.equal(read(reopened, forked.opened, '/self/src/a.ts'), 'new a');
});

test('X2: a replacement that cannot be made whole is not made at all', () => {
  const file = freshDatabase();
  const { fs, root } = created(file);
  const unchanged = (): void => {
    assert.deepEqual(listing(fs, root), OLD_LISTING);
    assert.equal(read(fs, root, '/self/manifest.json'), 'old manifest');
    assert.equal(read(fs, root, '/self/src/removed.ts'), 'old only');
    assert.equal(read(fs, root, '/tools/old.d.ts'), 'old stub');
  };

  const refused = (trees: Parameters<typeof replace>[1], why: RegExp): void => {
    assert.throws(() => replace(fs, trees), why);
    // A replacement that a step of has failed is over: nothing of it can be committed.
    assert.throws(() => fs.commitMounts(), /no replacement of the mounts is under way/);
    unchanged();
  };

  // Each of these fails after part of the new content has been staged.
  refused([tree('/self', { '/self/manifest.json': 'new', '/work.txt': 'stray' })], /\/work\.txt is not inside a mount that is being replaced/);
  refused([tree('/self', { '/self/manifest.json': 'new', '/selfish/x': 'stray' })], /\/selfish\/x is not inside a mount that is being replaced/);
  refused([tree('/self', { '/self/a': 'one', '/self/a/b': 'two' })], /\/self\/a is given as a file and as a directory/);
  refused([tree('/self', { '/self/a/b': 'two', '/self/a': 'one' })], /\/self\/a is given twice, or is also a directory/);
  refused([tree('/self', { '/self/big': new Uint8Array(MAX_FILE_BYTES + 1) })], /a file may hold 2097152/);
  // The first mount is fine and the second is not: neither is replaced.
  refused([tree('/self', { '/self/manifest.json': 'new' }), tree('/tools', { '/elsewhere': 'stray' })], /\/elsewhere is not inside a mount that is being replaced/);
  refused([tree('/', { '/x': 'x' })], /the root of the workspace is not a mount/);
  refused([tree('/self', {}), tree('/self/src', {})], /the mounts \/self and \/self\/src are not apart/);

  // What one request may bring is bounded, whatever the mounts hold in all (S1).
  const small = tree('/self', { '/self/manifest.json': 'new' });
  const [first, second] = pieces({ path: path('/self/two'), bytes: new Uint8Array(MOUNT_PIECE_BYTES + 1) });
  assert.ok(first !== undefined && second !== undefined);
  stage(fs, [small]);
  assert.throws(() => fs.stageFiles([first, second]), /1048577 bytes were given at once; a request may bring 1048576 to a mount/);
  assert.throws(() => fs.commitMounts(), /no replacement of the mounts is under way/);
  // A piece that is not a file's last holds some bytes, and each piece starts where the one before it ended.
  stage(fs, [small]);
  assert.throws(() => fs.stageFiles([{ path: path('/self/x'), offset: 0, bytes: new Uint8Array(0), end: 'More' }]), /a piece of \/self\/x that is not its last holds no bytes/);
  stage(fs, [small]);
  assert.throws(() => fs.stageFiles([{ path: path('/self/x'), offset: 5, bytes: new Uint8Array(1), end: 'Last' }]), /a piece of \/self\/x starts at 5, and 0 bytes of it were given/);
  // A file whose end never came stops the commit.
  stage(fs, [small]);
  fs.stageFiles([{ path: path('/self/x'), offset: 0, bytes: new Uint8Array(1000), end: 'More' }]);
  assert.throws(() => fs.commitMounts(), /\/self\/x was not given to its end/);
  unchanged();
  // Nothing is staged without a replacement having been started.
  assert.throws(() => fs.stageFiles([{ path: path('/self/x'), offset: 0, bytes: bytes('x'), end: 'Last' }]), /no replacement of the mounts is under way/);
  unchanged();

  // The file system itself has no policy: a layer above the base can be given a file under the mount, and
  // then the mount cannot be replaced beneath it without that layer showing a mixture.
  const snapshot = fs.handle({ kind: 'Snapshot', layer: root, label: 'turn', key: 'k1' });
  assert.equal(snapshot.kind, 'Snapshotted');
  if (snapshot.kind !== 'Snapshotted') return;
  assert.deepEqual(fs.mountOverlays([path('/self'), path('/tools')], 8), []);
  assert.equal(fs.handle({ kind: 'Write', layer: snapshot.opened, path: path('/self/src/a.ts'), content: textPayload('edited'), mode: 'CreateOrOverwrite', protected: [], guard: { kind: 'Unguarded' } }).kind, 'Written');
  assert.equal(fs.handle({ kind: 'Remove', layer: snapshot.opened, path: path('/self/src/removed.ts'), recursive: false, protected: [] }).kind, 'Removed');
  assert.equal(fs.handle({ kind: 'Write', layer: snapshot.opened, path: path('/selfish.txt'), content: textPayload('beside'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } }).kind, 'Written');
  // A changed file and a removed one both count; a neighbour whose name only starts the same does not.
  assert.deepEqual(fs.mountOverlays([path('/self'), path('/tools')], 8), ['/self/src/a.ts', '/self/src/removed.ts']);
  assert.deepEqual(fs.mountOverlays([path('/self'), path('/tools')], 1), ['/self/src/a.ts']);
  assert.throws(() => replace(fs, [tree('/self', { '/self/manifest.json': 'new' })]), /a layer above the base holds \/self\/src\/a\.ts: the mount \/self cannot be replaced beneath it/);
  assert.deepEqual(listing(fs, root), OLD_LISTING);
  assert.equal(read(fs, root, '/self/manifest.json'), 'old manifest');
  // The other mount has nothing above it and can still be replaced.
  replace(fs, [tree('/tools', { '/tools/new.d.ts': 'new stub' })]);
  assert.equal(read(fs, snapshot.opened, '/tools/new.d.ts'), 'new stub');
  assert.equal(read(fs, snapshot.opened, '/tools/old.d.ts'), '<NotFound>');
});

function killedReplacing(file: string, dieAt: 'staged' | 'before-commit' | 'after-commit'): void {
  const child = spawnSync(process.execPath, [join(import.meta.dirname, 'killed-mounts.ts'), file, dieAt], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
}

function count(file: string, sql: string): number {
  const store = openNodeBlockStore(file);
  const row = store.prepare(sql).get([]);
  const value = row.kind === 'Some' ? row.value[0] : undefined;
  assert.ok(typeof value === 'number');
  return value;
}

for (const dieAt of ['staged', 'before-commit'] as const) {
  test(`X2: a process killed while it replaces the mounts leaves the old ones whole (killed ${dieAt})`, () => {
    const file = freshDatabase();
    const { root } = created(file);
    const chunksBefore = count(file, 'SELECT COUNT(*) FROM chunks');
    killedReplacing(file, dieAt);
    assert.ok(count(file, 'SELECT COUNT(*) FROM entries WHERE layer_id = 0') > 0, 'the staged content was durable when the process died');

    const after = WorkspaceFs.open(options(file));
    assert.deepEqual(listing(after, root), OLD_LISTING);
    assert.equal(read(after, root, '/self/manifest.json'), 'old manifest');
    assert.equal(read(after, root, '/self/src/a.ts'), 'old a');
    assert.equal(read(after, root, '/self/src/removed.ts'), 'old only');
    assert.equal(read(after, root, '/tools/old.d.ts'), 'old stub');
    // What was staged is dropped when the workspace is opened, its content with it, and cannot be committed now.
    assert.equal(count(file, 'SELECT COUNT(*) FROM entries WHERE layer_id = 0'), 0);
    assert.equal(count(file, 'SELECT COUNT(*) FROM file_chunks WHERE layer_id = 0'), 0);
    assert.equal(count(file, 'SELECT COUNT(*) FROM chunks'), chunksBefore);
    assert.throws(() => after.commitMounts(), /no replacement of the mounts is under way/);
    // And the job can be done again from the start.
    replace(after, [tree('/self', { '/self/manifest.json': 'new manifest' }), tree('/tools', {})]);
    assert.deepEqual(listing(after, root), ['/self', '/self/manifest.json', '/tools', '/work.txt']);
  });
}

test('X2: a process killed once the replacement is durable leaves the new mounts whole', () => {
  const file = freshDatabase();
  const { root } = created(file);
  killedReplacing(file, 'after-commit');

  const after = WorkspaceFs.open(options(file));
  assert.deepEqual(listing(after, root), NEW_LISTING);
  assert.equal(read(after, root, '/self/manifest.json'), 'new manifest');
  assert.equal(read(after, root, '/self/src/a.ts'), 'new a');
  assert.equal(read(after, root, '/tools/new.d.ts'), 'new stub');
  const large = after.view(root).read(path('/self/src/added/b.ts'), 0, 4 * 1024 * 1024);
  assert.ok(large.ok && large.value.length === LARGE.length && large.value.every((byte) => byte === 66));
  assert.equal(count(file, 'SELECT COUNT(*) FROM entries WHERE layer_id = 0'), 0, 'nothing is left staged');
});

test('X2: no rename moves a read-only mount: the mounts are at the top, and the root that holds them cannot be moved', () => {
  const { fs, root } = created(freshDatabase());
  // A role that may write everywhere still may not write at a mount, so neither end of a rename can be one.
  const everywhere = { readable: [path('/')], writable: [path('/')], protected: [] };
  for (const name of ['/self', '/self/src', '/tools/old.d.ts', '/.agent', '/.agent/git']) assert.equal(programMayWrite(everywhere, path(name)), false, name);
  assert.equal(programMayWrite(everywhere, path('/')), true, 'the root itself passes the path check');
  // The only directory that holds a mount is the root, and the filesystem refuses to move it, by a program's rename or a tool's move.
  const renamed = fs.view(root).rename(path('/'), path('/moved'));
  assert.equal(renamed.ok ? 'renamed' : renamed.error.kind, 'ReadOnlyMount');
  const moved = fs.handle({ kind: 'Move', layer: root, from: path('/'), to: path('/moved'), protected: [] });
  assert.equal(moved.kind === 'FsFailed' ? moved.error.kind : moved.kind, 'ReadOnlyMount');
  assert.deepEqual(listing(fs, root), OLD_LISTING);
});
