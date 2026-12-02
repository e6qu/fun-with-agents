// Runs the conformance suite against the Node backend, and checks S4 against
// a real process kill.

import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { Count, LayerId, Millis, textPayload, utf8Decode, WorkspacePath } from '@fwa/core';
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

test('a snapshot of a shared working tree keeps the tree under its own id, and what it sealed under a new one (section 28)', () => {
  const store = openNodeBlockStore(freshDatabase());
  const { fs, root: tree } = WorkspaceFs.create(options(store));
  const write = (content: string): void => {
    const reply = fs.handle({ kind: 'Write', layer: tree, path: path('/a.txt'), content: textPayload(content), mode: 'CreateOrOverwrite', protected: [], guard: { kind: 'Unguarded' } });
    assert.equal(reply.kind, 'Written');
  };
  const read = (layer: LayerId): string => {
    const reply = fs.handle({ kind: 'Read', layer, path: path('/a.txt'), range: { kind: 'Whole' } });
    assert.ok(reply.kind === 'ReadDone', `read answered ${reply.kind}`);
    const decoded = utf8Decode(reply.content.bytes);
    return decoded.kind === 'Text' ? decoded.text : '';
  };
  write('one');
  const snapshot = fs.handleShared({ kind: 'Snapshot', layer: tree, label: 'before', key: 's1-k1' });
  assert.ok(snapshot.reply.kind === 'Snapshotted', `answered ${snapshot.reply.kind}`);
  assert.equal(snapshot.reply.opened, tree, 'the tree keeps its id');
  const sealed = snapshot.reply.sealed;
  assert.notEqual(sealed, tree);
  write('two');
  assert.equal(read(tree), 'two');
  assert.equal(read(sealed), 'one', 'the snapshot holds what the tree held');
  // A subagent forks from the snapshot as it would from any sealed layer.
  assert.equal(fs.handle({ kind: 'Fork', base: sealed, label: 'child', key: 's1-k2' }).kind, 'Forked');
  // Asked again under its key, the snapshot is answered as before and not taken again.
  assert.deepEqual(fs.handleShared({ kind: 'Snapshot', layer: tree, label: 'before', key: 's1-k1' }).reply, snapshot.reply);
  assert.equal(read(tree), 'two');
  assert.throws(() => fs.handleShared({ kind: 'Seal', layer: tree }), /not an operation on a shared working tree/);
});

test('a rewind of a shared working tree restores it under its own id although another session forked in between (section 28)', () => {
  const store = openNodeBlockStore(freshDatabase());
  const { fs, root: tree } = WorkspaceFs.create(options(store));
  const write = (layer: LayerId, file: string, content: string): void => {
    const reply = fs.handle({ kind: 'Write', layer, path: path(file), content: textPayload(content), mode: 'CreateOrOverwrite', protected: [], guard: { kind: 'Unguarded' } });
    assert.equal(reply.kind, 'Written');
  };
  const exists = (layer: LayerId, file: string): boolean => fs.handle({ kind: 'Stat', layer, path: path(file) }).kind === 'Statted';
  write(tree, '/kept.txt', 'kept');
  const first = fs.handleShared({ kind: 'Snapshot', layer: tree, label: 'first', key: 's1-a' }).reply;
  assert.ok(first.kind === 'Snapshotted');
  write(tree, '/later.txt', 'later');
  const second = fs.handleShared({ kind: 'Snapshot', layer: tree, label: 'second', key: 's2-a' }).reply;
  assert.ok(second.kind === 'Snapshotted');
  // Another session's subagent works in a fork of the second snapshot.
  const fork = fs.handle({ kind: 'Fork', base: second.sealed, label: 'child', key: 's2-b' });
  assert.ok(fork.kind === 'Forked');
  write(fork.opened, '/child.txt', 'child');
  write(tree, '/latest.txt', 'latest');
  // The ordinary rewind refuses, since a layer it would drop has a fork of its own.
  assert.equal(fs.handle({ kind: 'Rewind', layer: tree, to: first.sealed, key: 's1-plain' }).kind, 'FsFailed');

  const rewound = fs.handleShared({ kind: 'Rewind', layer: tree, to: first.sealed, key: 's1-b' });
  assert.ok(rewound.reply.kind === 'Rewound', `answered ${rewound.reply.kind}`);
  assert.equal(rewound.reply.opened, tree, 'the tree keeps its id');
  assert.deepEqual([...rewound.undone.paths].sort(), ['/later.txt', '/latest.txt']);
  assert.equal(rewound.undone.total, 2);
  // Asked again under its key (O4), as after a reply that was lost: answered the same, with what it changed back.
  assert.deepEqual(fs.handleShared({ kind: 'Rewind', layer: tree, to: first.sealed, key: 's1-b' }), rewound);
  assert.ok(exists(tree, '/kept.txt'));
  assert.ok(!exists(tree, '/later.txt') && !exists(tree, '/latest.txt'), 'the tree is as it was at the first snapshot');
  // The fork, and the snapshot it is built on, are still there.
  assert.ok(exists(fork.opened, '/child.txt') && exists(fork.opened, '/later.txt'));
  write(tree, '/after.txt', 'after');
  assert.ok(exists(tree, '/after.txt'));
});
