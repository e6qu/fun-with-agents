// Replacing a read-only mount beneath the layers that stand on it (design 16,
// X2): what a host does when a session is opened by another build than the
// one that wrote `/self`. Checked against a real process kill.

import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { Count, LayerId, Millis, textPayload, utf8Decode, WorkspacePath } from '@fwa/core';
import { hashContent } from '@fwa/workspace-core';
import type { MountTree } from '../src/index.ts';
import { WorkspaceFs } from '../src/index.ts';
import { openNodeBlockStore } from '../src/node-store.ts';

const directories: string[] = [];

function freshDatabase(): string {
  const directory = mkdtempSync(join(tmpdir(), 'fwa-mounts-'));
  directories.push(directory);
  return join(directory, 'workspace.db');
}

after(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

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
    maxFileBytes: 1024 * 1024,
    maxLayerDepth: 8,
  };
}

function path(text: string): WorkspacePath {
  if (WorkspacePath.is(text)) return text;
  throw new Error(`not a path: ${text}`);
}

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

function tree(root: string, files: { readonly [path: string]: string | Uint8Array }, directories: readonly string[] = []): MountTree {
  return {
    path: path(root),
    directories: directories.map(path),
    files: Object.entries(files).map(([name, content]) => ({ path: path(name), bytes: typeof content === 'string' ? bytes(content) : content })),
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
  fs.replaceMounts([OLD_SELF, OLD_TOOLS]);
  assert.equal(fs.handle({ kind: 'Write', layer: root, path: path('/work.txt'), content: textPayload('work'), mode: 'Create' }).kind, 'Written');
  return { fs, root };
}

test('X2: a mount is replaced in the base layer although it is sealed, and every layer built on it shows the new content', () => {
  const file = freshDatabase();
  const { fs, root } = created(file);
  const snapshot = fs.handle({ kind: 'Snapshot', layer: root, label: 'turn', key: 'k1' });
  assert.equal(snapshot.kind, 'Snapshotted');
  if (snapshot.kind !== 'Snapshotted') return;
  const upper = snapshot.opened;
  assert.equal(fs.handle({ kind: 'Write', layer: upper, path: path('/later.txt'), content: textPayload('later'), mode: 'Create' }).kind, 'Written');
  const forked = fs.handle({ kind: 'Fork', base: root, label: 'child', key: 'k2' });
  assert.equal(forked.kind, 'Forked');
  if (forked.kind !== 'Forked') return;
  // The base is sealed: an agent's request cannot change it.
  const refused = fs.handle({ kind: 'Write', layer: root, path: path('/self/x'), content: textPayload('no'), mode: 'Create' });
  assert.ok(refused.kind === 'FsFailed' && refused.error.kind === 'LayerSealed');

  const large = new Uint8Array(700_000).fill(66);
  fs.replaceMounts([
    tree('/self', { '/self/manifest.json': 'new manifest', '/self/src/a.ts': 'new a', '/self/src/added/b.ts': large }, ['/self/runtime']),
    tree('/tools', { '/tools/new.d.ts': 'new stub' }),
  ]);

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
  assert.equal(hashes.get(path('/self/manifest.json')), hashContent(bytes('new manifest')));
  assert.equal(hashes.get(path('/self/src/added/b.ts')), hashContent(large), 'also for a file of several chunks');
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

  // Each of these fails after `/self` has been cleared and partly written.
  assert.throws(() => fs.replaceMounts([tree('/self', { '/self/manifest.json': 'new', '/work.txt': 'stray' })]), /\/work\.txt is not inside the mount \/self/);
  unchanged();
  assert.throws(() => fs.replaceMounts([tree('/self', { '/self/manifest.json': 'new', '/selfish/x': 'stray' })]), /\/selfish\/x is not inside the mount \/self/);
  unchanged();
  assert.throws(() => fs.replaceMounts([tree('/self', { '/self/a': 'one', '/self/a/b': 'two' })]), /could not make the directory \/self\/a|given twice/);
  unchanged();
  assert.throws(() => fs.replaceMounts([tree('/self', { '/self/big': new Uint8Array(1024 * 1024 + 1) })]), /a file may hold 1048576/);
  unchanged();
  // The first mount is fine and the second is not: neither is replaced.
  assert.throws(() => fs.replaceMounts([tree('/self', { '/self/manifest.json': 'new' }), tree('/tools', { '/elsewhere': 'stray' })]), /\/elsewhere is not inside the mount \/tools/);
  unchanged();
  assert.throws(() => fs.replaceMounts([tree('/', { '/x': 'x' })]), /the root of the workspace is not a mount/);
  unchanged();

  // The file system itself has no policy: a layer above the base can be given a file under the mount, and
  // then the mount cannot be replaced beneath it without that layer showing a mixture.
  const snapshot = fs.handle({ kind: 'Snapshot', layer: root, label: 'turn', key: 'k1' });
  assert.equal(snapshot.kind, 'Snapshotted');
  if (snapshot.kind !== 'Snapshotted') return;
  assert.deepEqual(fs.mountOverlays([path('/self'), path('/tools')], 8), []);
  assert.equal(fs.handle({ kind: 'Write', layer: snapshot.opened, path: path('/self/src/a.ts'), content: textPayload('edited'), mode: 'CreateOrOverwrite' }).kind, 'Written');
  assert.equal(fs.handle({ kind: 'Remove', layer: snapshot.opened, path: path('/self/src/removed.ts'), recursive: false }).kind, 'Removed');
  assert.equal(fs.handle({ kind: 'Write', layer: snapshot.opened, path: path('/selfish.txt'), content: textPayload('beside'), mode: 'Create' }).kind, 'Written');
  // A changed file and a removed one both count; a neighbour whose name only starts the same does not.
  assert.deepEqual(fs.mountOverlays([path('/self'), path('/tools')], 8), ['/self/src/a.ts', '/self/src/removed.ts']);
  assert.deepEqual(fs.mountOverlays([path('/self'), path('/tools')], 1), ['/self/src/a.ts']);
  assert.throws(() => fs.replaceMounts([tree('/self', { '/self/manifest.json': 'new' })]), /a layer above the base holds \/self\/src\/a\.ts: the mount \/self cannot be replaced beneath it/);
  assert.deepEqual(listing(fs, root), OLD_LISTING);
  assert.equal(read(fs, root, '/self/manifest.json'), 'old manifest');
  // The other mount has nothing above it and can still be replaced.
  fs.replaceMounts([tree('/tools', { '/tools/new.d.ts': 'new stub' })]);
  assert.equal(read(fs, snapshot.opened, '/tools/new.d.ts'), 'new stub');
  assert.equal(read(fs, snapshot.opened, '/tools/old.d.ts'), '<NotFound>');
});

function killedReplacing(file: string, dieAt: 'before-commit' | 'after-commit'): void {
  const child = spawnSync(process.execPath, [join(import.meta.dirname, 'killed-mounts.ts'), file, dieAt], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
}

test('X2: a process killed while it replaces the mounts leaves the old ones whole', () => {
  const file = freshDatabase();
  const { root } = created(file);
  killedReplacing(file, 'before-commit');

  const after = WorkspaceFs.open(options(file));
  assert.deepEqual(listing(after, root), OLD_LISTING);
  assert.equal(read(after, root, '/self/manifest.json'), 'old manifest');
  assert.equal(read(after, root, '/self/src/a.ts'), 'old a');
  assert.equal(read(after, root, '/self/src/removed.ts'), 'old only');
  assert.equal(read(after, root, '/tools/old.d.ts'), 'old stub');
  // And the job can be done again from the start.
  after.replaceMounts([tree('/self', { '/self/manifest.json': 'new manifest' }), tree('/tools', {})]);
  assert.deepEqual(listing(after, root), ['/self', '/self/manifest.json', '/tools', '/work.txt']);
});

test('X2: a process killed once the replacement is durable leaves the new mounts whole', () => {
  const file = freshDatabase();
  const { root } = created(file);
  killedReplacing(file, 'after-commit');

  const after = WorkspaceFs.open(options(file));
  assert.deepEqual(listing(after, root), NEW_LISTING);
  assert.equal(read(after, root, '/self/manifest.json'), 'new manifest');
  assert.equal(read(after, root, '/self/src/a.ts'), 'new a');
  assert.equal(read(after, root, '/tools/new.d.ts'), 'new stub');
  const large = after.view(root).read(path('/self/src/added/b.ts'), 0, 1024 * 1024);
  assert.ok(large.ok && large.value.length === 700_000 && large.value.every((byte) => byte === 66));
});
