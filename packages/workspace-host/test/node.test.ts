// Runs the conformance suite against the Node backend, and checks S4 against
// a real process kill.

import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { Count, LayerId, Millis, utf8Decode, WorkspacePath } from '@fwa/core';
import type { BlockStore } from '../src/index.ts';
import { conformanceCases, WorkspaceFs } from '../src/index.ts';
import { openNodeBlockStore } from '../src/fs/node-store.ts';

const directories: string[] = [];

function freshDatabase(): string {
  const directory = mkdtempSync(join(tmpdir(), 'fwa-workspace-'));
  directories.push(directory);
  return join(directory, 'workspace.db');
}

after(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

const cases = conformanceCases(() => {
  const file = freshDatabase();
  return { store: openNodeBlockStore(file), reopen: () => openNodeBlockStore(file) };
});

for (const { name, run } of cases) test(name, run);

test('there is no in-memory mode', () => {
  assert.throws(() => openNodeBlockStore(':memory:'), /no in-memory mode/);
  assert.throws(() => openNodeBlockStore(''), /no in-memory mode/);
  assert.throws(() => openNodeBlockStore('file::memory:?cache=shared'), /no in-memory mode/);
});

test('opening fails when the database cannot be a file', () => {
  assert.throws(() => openNodeBlockStore(join(freshDatabase(), 'missing-directory', 'workspace.db')));
});

test('a transaction that rolls back or throws leaves nothing behind', () => {
  const store = openNodeBlockStore(freshDatabase());
  store.exec('CREATE TABLE t (v INTEGER)');
  const insert = store.prepare('INSERT INTO t (v) VALUES (?)');
  const count = (): unknown => {
    const row = store.prepare('SELECT COUNT(*) FROM t').get([]);
    return row.kind === 'Some' ? row.value[0] : undefined;
  };
  assert.equal(insert.run([1]), 1);
  const rolledBack = store.transaction(() => {
    insert.run([2]);
    return { kind: 'Rollback', value: 'undone' };
  });
  assert.equal(rolledBack, 'undone');
  assert.throws(() =>
    store.transaction(() => {
      insert.run([3]);
      throw new Error('boom');
    }),
  );
  store.transaction(() => {
    insert.run([4]);
    return { kind: 'Commit', value: true };
  });
  assert.throws(
    () =>
      store.transaction(() => {
        store.transaction(() => ({ kind: 'Commit', value: 1 }));
        return { kind: 'Commit', value: 1 };
      }),
    /do not nest/,
  );
  assert.equal(count(), 2);
  store.commit();
  assert.equal(count(), 2);
});

function options(store: BlockStore) {
  let layers = 100;
  let clock = 1_800_000_000_000;
  return {
    store,
    now: () => {
      clock += 1;
      if (Millis.is(clock)) return clock;
      throw new Error('clock out of range');
    },
    newLayerId: () => {
      layers += 1;
      const id = `K${layers}`;
      if (LayerId.is(id)) return id;
      throw new Error('bad layer id');
    },
    pageCacheBytes: 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    maxLayerDepth: 8,
  };
}

function path(text: string): WorkspacePath {
  if (WorkspacePath.is(text)) return text;
  throw new Error(`not a path: ${text}`);
}

test('S4: a process killed with SIGKILL loses nothing it committed', () => {
  const file = freshDatabase();
  const child = spawnSync(process.execPath, [join(import.meta.dirname, 'killed-writer.ts'), file], {
    encoding: 'utf8',
  });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const root = child.stdout.trim();
  assert.ok(LayerId.is(root), `the child reported its root layer, got "${child.stdout}"`);

  const fs = WorkspaceFs.open(options(openNodeBlockStore(file)));
  const read = (name: string) => fs.handle({ kind: 'Read', layer: root, path: path(name), range: { kind: 'Whole' } });

  const committed = read('/committed.txt');
  assert.equal(committed.kind, 'ReadDone');
  if (committed.kind === 'ReadDone') assert.deepEqual(utf8Decode(committed.content.bytes), { kind: 'Text', text: 'kept' });

  const large = fs.view(root).read(path('/large.bin'), 0, 4 * 1024 * 1024);
  assert.ok(large.ok);
  if (large.ok) {
    assert.equal(large.value.length, 3 * 1024 * 1024);
    assert.ok(large.value.every((byte, index) => byte === (index * 7 + (index >>> 9)) % 256));
  }

  // Written after the last commit: gone as a whole, and the database is consistent without it.
  const uncommitted = read('/uncommitted.txt');
  assert.equal(uncommitted.kind, 'FsFailed');
  if (uncommitted.kind === 'FsFailed') assert.equal(uncommitted.error.kind, 'NotFound');
  const depth = 9;
  assert.ok(Count.is(depth));
  const listed = fs.handle({ kind: 'List', layer: root, path: path('/'), depth });
  assert.equal(listed.kind, 'Listed');
  if (listed.kind === 'Listed') {
    assert.deepEqual(listed.entries.map((entry) => entry.path), ['/committed.txt', '/large.bin']);
  }
});
