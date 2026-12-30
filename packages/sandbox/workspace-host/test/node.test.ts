// Runs the conformance suite against the Node backend, and checks S4 against
// a real process kill.

import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { spawn, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { Count, none, hashBytes, sha256Stream, toHex, octetPayload, LayerId, Millis, textPayload, utf8Decode, WorkspacePath } from '@fwa/core';
import { realmRequest } from '@fwa/ports';
import { ProcessRunner } from '../src/realm/process-runner.ts';
import { serveRealm } from '../src/realm/realm-serve.ts';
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

test('an automatic SQLite rollback keeps the first error and cannot leak a later write', () => {
  const file = freshDatabase();
  const store = openNodeBlockStore(file);
  store.exec('CREATE TABLE t (v INTEGER UNIQUE)');
  store.exec('INSERT INTO t VALUES (1)');
  store.commit();
  const write = store.prepare('INSERT INTO t VALUES (?)');
  // A normal constraint failure leaves the savepoint intact and is recoverable.
  assert.throws(() => store.transaction(() => {
    write.run([1]);
    return { kind: 'Commit', value: true };
  }), /UNIQUE constraint failed/);
  write.run([2]);
  assert.throws(() => store.transaction(() => {
    try {
      store.exec('INSERT OR ROLLBACK INTO t VALUES (1)');
    } catch (cause) {
      assert.throws(() => write.run([3]), /must be reopened/);
      throw cause;
    }
    return { kind: 'Commit', value: true };
  }), /UNIQUE constraint failed/);
  assert.throws(() => write.run([3]), /must be reopened/);
  assert.throws(() => store.commit(), /must be reopened/);
  const reopened = openNodeBlockStore(file);
  assert.deepEqual(reopened.prepare('SELECT v FROM t').all([]), [[1]]);
  reopened.commit();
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
    chunking: { minBytes: 16_384, averageBytes: 65_536, maxBytes: 262_144 },
  };
}

function path(text: string): WorkspacePath {
  if (WorkspacePath.is(text)) return text;
  throw new Error(`not a path: ${text}`);
}

test('a rejected asynchronous turn fences the program already queued behind it', async () => {
  const { fs } = WorkspaceFs.create(options(openNodeBlockStore(freshDatabase())));
  const runner = new ProcessRunner({
    fs, quickjs: none, python: none, wasiTools: new Map(), sitePackages: path('/site'), workspaceMount: path('/'),
    typescriptCompiler: none, typescriptLibrary: none, stackBytes: 65536,
    stripTypes: code => ({ ok: true, code }), now: Date.now, after: () => () => {},
    started: () => {}, hostCall: () => {}, hearKills: () => {},
  });
  const executed: string[] = [];
  const first = runner.inTurn(async () => {
    executed.push('first');
    await Promise.resolve();
    throw new Error('injected asynchronous failure');
  });
  const next = runner.inTurn(async () => { executed.push('next'); });
  await Promise.all([
    assert.rejects(first, /injected asynchronous failure/),
    assert.rejects(next, /workspace realm has ended/),
  ]);
  assert.deepEqual(executed, ['first']);
});

test('a realm retires on a failed commit before another request can publish the failed write', () => {
  const file = freshDatabase();
  const actual = openNodeBlockStore(file);
  let broken = false;
  const { fs, root } = WorkspaceFs.create(options({
    ...actual,
    commit() {
      if (broken) throw new Error('injected commit failure');
      actual.commit();
    },
  }));
  let ends = 0;
  const replies: string[] = [];
  const receive = serveRealm({
    fs, quickjs: none, python: none, wasiTools: new Map(), sitePackages: path('/site'), workspaceMount: path('/'),
    typescriptCompiler: none, typescriptLibrary: none, stackBytes: 65536, readWaiting: none,
    stripTypes: code => ({ ok: true, code }),
    send: (id, body) => replies.push(`${id}:${body.kind === 'Fault' ? body.detail : body.kind}`),
    end: () => { ends++; },
  });
  const stat = { kind: 'Stat', layer: root, path: path('/file') } as const;
  const probe = (id: number) => receive(realmRequest.encode({ id, trace: none, body: { kind: 'Fs', request: stat } }));
  probe(1); // NotFound is an ordinary result.
  assert.equal(ends, 0);
  broken = true;
  receive(realmRequest.encode({ id: 2, trace: none, body: { kind: 'Fs', request: {
    kind: 'Write', layer: root, path: stat.path, content: textPayload('never committed'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' },
  } } }));
  broken = false;
  probe(3);
  assert.deepEqual(replies, ['1:FsDone', '2:injected commit failure']);
  assert.equal(ends, 1);
  // A fresh reader sees only the committed snapshot while the old connection
  // is still alive, even on a host where ending the worker is asynchronous.
  const reader = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(reader.prepare("SELECT COUNT(*) AS n FROM entries WHERE path='/file'").get()?.['n'], 0);
  } finally { reader.close(); }
});

test('K1: a replacement waits for the previous workspace connection to release its WAL lock', async () => {
  const file = freshDatabase();
  const writer = spawn(process.execPath, [join(import.meta.dirname, 'closing-writer.ts'), file],
    { stdio: ['ignore', 'pipe', 'inherit'] });
  const done = new Promise<void>((resolve, reject) => {
    writer.once('error', reject);
    writer.once('close', code => code === 0 ? resolve() : reject(new Error('writer failed: ' + code)));
  });
  let observed = false;
  try {
    for await (const chunk of writer.stdout) {
      assert.equal(String(chunk), 'L');
      const store = openNodeBlockStore(file);
      try {
        assert.deepEqual(store.prepare('SELECT v FROM t').all([]), [[1]]);
        store.exec('INSERT INTO t VALUES (3)');
        store.commit();
        observed = true;
      } finally { store.close(); }
    }
  } finally { await done; }
  assert.ok(observed);
});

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

/** One number a query of the store answers. */
function scalar(store: BlockStore, sql: string, params: readonly (string | number)[] = []): unknown {
  const row = store.prepare(sql).get(params);
  return row.kind === 'Some' ? row.value[0] : undefined;
}

/** Bytes of the chunks of `after` that `before` does not hold, cut as layout 3 cut every file: 256 KiB at a time. */
function fixedChunkBytes(before: Uint8Array, after: Uint8Array): number {
  const FIXED = 256 * 1024;
  const pieces = (bytes: Uint8Array): Map<string, number> => {
    const out = new Map<string, number>();
    for (let start = 0; start < bytes.length; start += FIXED) {
      const piece = bytes.subarray(start, Math.min(bytes.length, start + FIXED));
      out.set(hashBytes(piece), piece.length);
    }
    return out;
  };
  const held = pieces(before);
  let bytes = 0;
  for (const [hash, length] of pieces(after)) if (!held.has(hash)) bytes += length;
  return bytes;
}

test('6.2: a one-line edit in the middle of a file costs a snapshot a few chunks, where fixed 256 KiB chunks cost everything after the edit', (t) => {
  for (const kib of [1024, 4096]) {
    const store = openNodeBlockStore(freshDatabase());
    const { fs, root } = WorkspaceFs.create(options(store));
    let text = '';
    for (let line = 0; text.length < kib * 1024; line++) text += `line ${line}: the quick brown fox jumps over the lazy dog ${line * 7919}\n`;
    text = text.slice(0, kib * 1024);
    const middle = text.indexOf('\n', text.length / 2) + 1;
    const end = text.indexOf('\n', middle) + 1;
    const edited = `${text.slice(0, middle)}an edited line, longer than the one it replaces\n${text.slice(end)}`;
    const put = (layer: LayerId, content: string): void => {
      assert.equal(fs.handle({ kind: 'Write', layer, path: path('/big.txt'), content: textPayload(content), mode: 'CreateOrOverwrite', protected: [], guard: { kind: 'Unguarded' } }).kind, 'Written');
    };
    const snapshot = (layer: LayerId, key: string): { sealed: LayerId; opened: LayerId } => {
      const reply = fs.handle({ kind: 'Snapshot', layer, label: key, key });
      assert.equal(reply.kind, 'Snapshotted');
      if (reply.kind !== 'Snapshotted') throw new Error('no snapshot');
      return reply;
    };
    put(root, text);
    const first = snapshot(root, 'first');
    put(first.opened, edited);
    const second = snapshot(first.opened, 'second');
    const described = fs.handle({ kind: 'DescribeSnapshots', layers: [first.sealed, second.sealed] });
    assert.equal(described.kind, 'SnapshotsDescribed');
    if (described.kind !== 'SnapshotsDescribed') return;
    const [whole, edit] = described.snapshots.map((snapshot) => (snapshot.state.kind === 'Held' ? snapshot.state.bytes : -1));
    const fixed = fixedChunkBytes(new TextEncoder().encode(text), new TextEncoder().encode(edited));
    assert.equal(whole, kib * 1024, 'the first snapshot holds the whole file');
    assert.ok(edit !== undefined && edit > 0 && edit <= 3 * 262_144, `the edit holds at most a few chunks, held ${edit}`);
    assert.ok(edit < fixed, `content-defined chunks (${edit}) hold less than fixed ones (${fixed})`);
    t.diagnostic(`${kib} KiB file, one line edited in the middle: ${edit} bytes of new chunks with content-defined chunking, ${fixed} with fixed 256 KiB chunks`);
  }
});

for (const step of ['taken', 'merging', 'recorded', 'committed'] as const) {
  test(`6.3, S4: a compaction killed at step "${step}" is done once, whole, when the snapshot is asked for again`, () => {
    const file = freshDatabase();
    const child = spawnSync(process.execPath, [join(import.meta.dirname, 'killed-compaction.ts'), file, step], { encoding: 'utf8' });
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    const [setup, answered] = child.stdout.trim().split('\n');
    assert.ok(setup !== undefined);
    const built: { layer: string; sealed: string[] } = JSON.parse(setup);
    const layer = built.layer;
    assert.ok(LayerId.is(layer));
    // Only a compaction killed after its commit answered before it died.
    assert.equal(answered !== undefined, step === 'committed');

    const store = openNodeBlockStore(file);
    const fs = WorkspaceFs.open({ ...options(store), maxLayerDepth: 16 });
    const retention = { keepRecent: 1, olderEveryMs: 1_000_000_000, maxBytes: 1_000_000_000 };
    const reply = fs.handle({ kind: 'SnapshotRetained', layer, label: 'turn 6', key: 'turn-6', retention });
    assert.equal(reply.kind, 'Snapshotted');
    if (reply.kind !== 'Snapshotted') return;
    if (answered !== undefined) assert.deepEqual(JSON.parse(answered), reply, 'asked again, the same answer');
    // Asked a third time, nothing more is merged.
    assert.deepEqual(fs.handle({ kind: 'SnapshotRetained', layer, label: 'turn 6', key: 'turn-6', retention }), reply);

    const ids = [...built.sealed, reply.sealed].filter((id): id is LayerId => LayerId.is(id));
    const described = fs.handle({ kind: 'DescribeSnapshots', layers: ids });
    assert.equal(described.kind, 'SnapshotsDescribed');
    if (described.kind === 'SnapshotsDescribed') {
      assert.deepEqual(
        described.snapshots.map((snapshot) => snapshot.state.kind),
        ['Held', 'Held', 'Compacted', 'Compacted', 'Compacted', 'Compacted', 'Held'],
        'the base, the oldest older snapshot and the newest are kept',
      );
    }
    assert.equal(scalar(store, 'SELECT COUNT(*) FROM compactions WHERE key = ?', ['turn-6:compact']), 1, 'one record of the compaction');
    assert.equal(scalar(store, 'SELECT merged FROM compactions WHERE key = ?', ['turn-6:compact']), 4, 'four snapshots merged, once');
    for (let turn = 0; turn < 7; turn++) {
      const read = fs.handle({ kind: 'Read', layer: reply.opened, path: path(`/f${turn}`), range: { kind: 'Whole' } });
      assert.equal(read.kind, 'ReadDone');
      if (read.kind === 'ReadDone') assert.deepEqual(utf8Decode(read.content.bytes), { kind: 'Text', text: `v${turn}` });
    }
    assert.equal(scalar(store, 'SELECT COUNT(*) FROM chunks WHERE refcount <> (SELECT COUNT(*) FROM file_chunks WHERE file_chunks.hash = chunks.hash)'), 0, 'refcounts agree');
    assert.equal(scalar(store, 'SELECT COUNT(*) FROM file_chunks WHERE hash NOT IN (SELECT hash FROM chunks)'), 0, 'no reference without a chunk');
  });
}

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

test('reopen indexes legacy import pins once, preserves used forks, and frees space for another snapshot', () => {
  const file = freshDatabase();
  const store = openNodeBlockStore(file);
  const settings = options(store);
  const { fs, root } = WorkspaceFs.create(settings);
  const pins: LayerId[] = [];
  let live = root;
  for (const seq of [2, 9, 10]) {
    // Reproduce pre-index records. The old implementation accumulated every fork.
    store.exec("DELETE FROM meta WHERE key LIKE 'import_pin%'");
    store.commit();
    const id = `import-${seq}`;
    const closed = fs.handle({ kind: 'Snapshot', layer: live, label: 'import', key: id + ':close' });
    assert.ok(closed.kind === 'Snapshotted');
    const fork = fs.handle({ kind: 'Fork', base: closed.sealed, label: 'kept as the base of fwa diff', key: id + ':keep' });
    assert.ok(fork.kind === 'Forked');
    pins.push(fork.opened);
    live = closed.opened;
  }
  store.exec("DELETE FROM meta WHERE key LIKE 'import_pin%'");
  store.commit();
  const written = fs.handle({ kind: 'Write', layer: pins[0]!, path: path('/saved'), content: textPayload('keep'),
    mode: 'Create', protected: [], guard: { kind: 'Unguarded' } });
  assert.equal(written.kind, 'Written');
  const smaller = { ...settings, maxLayerDepth: 4 };
  for (let i = 0; i < 2; i++) {
    const reopened = WorkspaceFs.open({ ...smaller, store: openNodeBlockStore(file) });
    assert.deepEqual(new Set(reopened.layers().filter(row => !row.sealed).map(row => row.id)), new Set([pins[0], live, pins[2]]));
    assert.equal(reopened.handle({ kind: 'Stat', layer: pins[0]!, path: path('/saved') }).kind, 'Statted');
    const next = reopened.handle({ kind: 'Snapshot', layer: live, label: 'next', key: 'next' + i });
    assert.ok(next.kind === 'Snapshotted');
    live = next.opened;
  }
});

test('legacy shared pins survive a restart and rotate independently for each member', () => {
  const file = freshDatabase();
  const settings = options(openNodeBlockStore(file));
  const created = WorkspaceFs.create(settings);
  const tree = created.root;
  let fs = created.fs;
  const publish = (id: string) => {
    const start = fs.handleShared({ kind: 'Snapshot', layer: tree, key: id + ':seal', label: 'before' }).reply;
    assert.ok(start.kind === 'Snapshotted');
    const stage = fs.handle({ kind: 'Fork', base: start.sealed, key: id + ':stage', label: 'staging shared import' });
    assert.ok(stage.kind === 'Forked');
    const result = fs.finishSharedImport(tree, id, 'Publish');
    assert.ok(result.kind === 'Some');
    return result.value;
  };
  publish('s1-import-1');
  const other = publish('s2-import-1');
  settings.store.exec("DELETE FROM meta WHERE key LIKE 'import_pin%'");
  settings.store.commit();
  fs = WorkspaceFs.open({ ...settings, store: openNodeBlockStore(file) });
  const latest = publish('s1-import-2');
  const pins = fs.layers().filter(row => !row.sealed && row.id !== tree);
  assert.deepEqual(pins.map(row => row.parent), [other, latest].map(value => ({ kind: 'Some', value })));
});

test('native uploads never expose incomplete, superseded or abandoned files', () => {
  const file = freshDatabase();
  const store = openNodeBlockStore(file);
  const { fs, root } = WorkspaceFs.create(options(store));
  const target = path('/result');
  const write = { kind: 'Write', layer: root, path: target, mode: 'Create', protected: [], guard: { kind: 'Unread' }, content: textPayload('') } as const;
  const piece = (offset: number, end: 'More' | 'Last') => ({ path: target, offset, bytes: textPayload('chunk').bytes, end });
  const start = (key: string) => assert.equal(fs.stageEnvironment(key, 'Begin', [piece(0, 'More')]).kind, 'Patched');
  const apply = (key: string) => fs.applyEnvironment(root, path('/'), [], [write], [], key);
  start('old');
  assert.equal(apply('old').kind, 'FsFailed');
  assert.equal(fs.handle({ kind: 'Stat', layer: root, path: target }).kind, 'FsFailed');
  start('new');
  assert.equal(fs.stageEnvironment('old', 'Append', [piece(5, 'Last')]).kind, 'FsFailed');
  assert.equal(fs.stageEnvironment('old', 'Discard', []).kind, 'Patched');
  assert.equal(fs.stageEnvironment('new', 'Append', [piece(5, 'Last')]).kind, 'Patched');
  assert.equal(apply('old').kind, 'FsFailed');
  assert.equal(fs.stageEnvironment('new', 'Append', [piece(10, 'Last')]).kind, 'FsFailed');
  assert.equal(apply('new').kind, 'FsFailed');
  assert.equal(scalar(store, 'SELECT count(*) FROM chunks'), 0);
  start('interrupted');
  assert.ok(Number(scalar(store, 'SELECT count(*) FROM chunks')) > 0);
  const reopened = openNodeBlockStore(file);
  const next = WorkspaceFs.open(options(reopened));
  assert.equal(next.applyEnvironment(root, path('/'), [], [write], [], 'interrupted').kind, 'FsFailed');
  assert.equal(scalar(reopened, 'SELECT count(*) FROM chunks'), 0);
  assert.equal(scalar(reopened, 'SELECT count(*) FROM file_chunks'), 0);
});

test('native publication shares unchanged chunks across a COW snapshot with a small page cache', () => {
  const store = openNodeBlockStore(freshDatabase());
  const { fs, root } = WorkspaceFs.create(options(store));
  const target = path('/big');
  const cwd = path('/');
  const size = 262144;
  const count = 24;
  const depth = 1;
  assert.ok(Count.is(depth));
  const upload = (key: string, layer: LayerId, last: number) => {
    const before = fs.handle({ kind: 'List', layer, path: cwd, depth });
    assert.equal(before.kind, 'Listed');
    for (let i = 0; i < count; i++) {
      const bytes = new Uint8Array(size).fill(i + 1);
      if (i === count - 1) bytes[size - 1] = last;
      const reply = fs.stageEnvironment(key, i ? 'Append' : 'Begin', [{
        path: target, offset: i * size, bytes, end: i === count - 1 ? 'Last' : 'More',
      }]);
      assert.equal(reply.kind, 'Patched');
    }
    const result = fs.applyEnvironment(layer, cwd, before.entries, [{
      kind: 'Write', layer, path: target, mode: 'CreateOrOverwrite', protected: [], guard: { kind: 'Unguarded' }, content: textPayload(''),
    }], [], key);
    assert.equal(result.kind, 'Patched');
  };
  upload('first', root, 21);
  const initial = Number(scalar(store, 'SELECT sum(length(data)) FROM chunks'));
  const snapshot = fs.handle({ kind: 'Snapshot', layer: root, key: 'before', label: 'before' });
  assert.equal(snapshot.kind, 'Snapshotted');
  upload('second', snapshot.opened, 42);
  const extra = Number(scalar(store, 'SELECT sum(length(data)) FROM chunks')) - initial;
  assert.ok(extra > 0 && extra <= size, String(extra));
  for (const layer of [snapshot.sealed, snapshot.opened]) {
    const before = fs.cacheStats();
    const reply = fs.handle({ kind: 'Read', layer, path: target, range: { kind: 'Slice', offset: size * count - 1, length: 1 } });
    const after = fs.cacheStats();
    assert.equal(after.hits + after.misses - before.hits - before.misses, 1, 'a one-byte slice loads just the covering chunk');
    assert.equal(reply.kind, 'ReadDone');
    assert.equal(reply.content.bytes[0], layer === snapshot.sealed ? 21 : 42);
  }
  assert.equal(scalar(store, 'SELECT count(*) FROM file_chunks WHERE layer_id < 0'), 0);
  assert.equal(scalar(store, 'SELECT count(*) FROM chunks c WHERE refcount != (SELECT count(*) FROM file_chunks WHERE hash = c.hash)'), 0);
  assert.ok(fs.cacheStats().highWaterBytes <= 1048576);
  console.log('COW workspace', { bytes: size * count, extra, cache: fs.cacheStats().highWaterBytes });
});

test('native mode-only edits preserve inherited bytes and reject stale or protected references', () => {
  const store = openNodeBlockStore(freshDatabase());
  const { fs, root } = WorkspaceFs.create(options(store));
  const cwd = path('/');
  const target = path('/run');
  const write = { kind: 'Write', layer: root, path: target, mode: 'Create', protected: [], guard: { kind: 'Unguarded' }, content: textPayload('original') } as const;
  assert.equal(fs.handle(write).kind, 'Written');
  const snapshot = fs.handle({ kind: 'Snapshot', layer: root, key: 'mode', label: 'mode' });
  assert.equal(snapshot.kind, 'Snapshotted');
  const layer = snapshot.opened;
  const stat = (id: LayerId) => {
    const result = fs.handle({ kind: 'Stat', layer: id, path: target });
    assert.equal(result.kind, 'Statted');
    return result.info;
  };
  const initial = stat(layer);
  assert.equal(initial.content.kind, 'FileContent');
  const edit = { ...write, layer, mode: 'Overwrite', guard: { kind: 'ReadAs', hash: initial.content.hash }, content: textPayload('') } as const;
  const protectedEdit = { ...edit, protected: [{ kind: 'Project', root: cwd, readOnly: ['run'] }] } as const;
  for (const [plan, references] of [
    [[edit, edit], [target]], [[edit], [target, target]], [[], [target]],
  ] as const) {
    const refused = fs.applyEnvironment(layer, cwd, [initial], plan, [target], 'mode', references);
    assert.ok(refused.kind === 'FsFailed' && refused.error.kind === 'InvalidRange');
  }
  const denied = fs.applyEnvironment(layer, cwd, [initial], [protectedEdit], [target], 'mode', [target]);
  assert.ok(denied.kind === 'FsFailed' && denied.error.kind === 'ProtectedPath');
  assert.equal(fs.applyEnvironment(layer, cwd, [initial], [{ ...edit, guard: { kind: 'Unguarded' } }], [target], 'mode', [target]).kind, 'FsFailed');
  assert.equal(fs.applyEnvironment(layer, cwd, [initial], [edit], [target], 'mode', [target]).kind, 'Patched');
  assert.equal(stat(snapshot.sealed).mode, 0o644);
  assert.equal(stat(layer).mode, 0o755);
  assert.deepEqual(stat(layer).content, initial.content);
  assert.equal(scalar(store, 'SELECT count(*) FROM chunks'), 1);
  assert.equal(scalar(store, 'SELECT refcount FROM chunks'), 2);
  const old = stat(layer);
  assert.equal(fs.applyEnvironment(layer, cwd, [old], [edit], [], 'undo', [target]).kind, 'Patched');
  assert.equal(stat(layer).mode, 0o644);
  assert.equal(scalar(store, 'SELECT refcount FROM chunks'), 2);
  assert.equal(fs.handle({ ...write, layer, mode: 'Overwrite', content: textPayload('peer') }).kind, 'Written');
  const stale = fs.applyEnvironment(layer, cwd, [old], [edit], [target], 'mode', [target]);
  assert.ok(stale.kind === 'FsFailed' && stale.error.kind === 'MergeConflict');
  const changed = fs.applyEnvironment(layer, cwd, [stat(layer)], [edit], [target], 'mode', [target]);
  assert.ok(changed.kind === 'FsFailed' && changed.error.kind === 'ChangedSinceRead');
  assert.equal(stat(layer).mode, 0o644);
  const read = fs.handle({ kind: 'Read', layer, path: target, range: { kind: 'Whole' } });
  assert.equal(read.kind, 'ReadDone');
  assert.deepEqual(read.content, textPayload('peer'));
});

test('packed native writes update only the named blocks and preserve the sealed file across restart', () => {
  const file = freshDatabase();
  const store = openNodeBlockStore(file);
  const { fs, root } = WorkspaceFs.create(options(store));
  const target = path('/large');
  const cwd = path('/');
  const block = 262144;
  // Irregular content produces storage chunks that cross transfer blocks.
  const original = new Uint8Array(block * 5 + 13);
  for (let i = 0; i < original.length; i++) original[i] = (i * 19 + (i >>> 7) + (i >>> 11)) % 251;
  const seed = { kind: 'Write', layer: root, path: target, mode: 'Create', protected: [], guard: { kind: 'Unguarded' }, content: octetPayload(original) } as const;
  assert.equal(fs.handle(seed).kind, 'Written');
  const snap = fs.handle({ kind: 'Snapshot', layer: root, key: 'start', label: 'start' });
  assert.equal(snap.kind, 'Snapshotted');
  const layer = snap.opened;
  const stat = fs.handle({ kind: 'Stat', layer, path: target });
  assert.ok(stat.kind === 'Statted' && stat.info.content.kind === 'FileContent');
  const write = { ...seed, layer, mode: 'Overwrite', guard: { kind: 'ReadAs', hash: stat.info.content.hash }, content: textPayload('') } as const;
  const patch = new Uint8Array(block).fill(49);
  const tail = new Uint8Array(23).fill(51);
  const size = 5 * block + tail.length;
  const ranges = { path: target, size, offsets: [block, 5 * block] };
  assert.equal(fs.stageEnvironment('edit', 'Begin', [
    { path: target, bytes: patch, offset: 0, end: 'More' },
    { path: target, bytes: tail, offset: block, end: 'Last' },
  ]).kind, 'Patched');
  for (const offsets of [[block], [block, block], [5 * block, block], [-block, 5 * block], [block + 1, 5 * block], [block, 6 * block]]) {
    assert.equal(fs.applyEnvironment(layer, cwd, [stat.info], [write], [], 'edit', [], [{ ...ranges, offsets }]).kind, 'FsFailed');
  }
  const attempt = (items: typeof ranges[], reuse: WorkspacePath[] = []) =>
    fs.applyEnvironment(layer, cwd, [stat.info], [write], [target], 'edit', reuse, items);
  assert.equal(attempt([ranges, ranges]).kind, 'FsFailed');
  assert.equal(attempt([ranges], [target]).kind, 'FsFailed');
  assert.equal(attempt([{ ...ranges, path: path('/other') }]).kind, 'FsFailed');
  assert.equal(attempt([{ ...ranges, size: size + block, offsets: [block, 6 * block] }]).kind, 'FsFailed');
  const denied = { ...write, protected: [{ kind: 'Project', root: cwd, readOnly: ['large'] }] } as const;
  assert.equal(fs.applyEnvironment(layer, cwd, [stat.info], [denied], [], 'edit', [], [ranges]).kind, 'FsFailed');
  const remove = { kind: 'Remove', layer, path: path('/absent'), recursive: false, protected: [] } as const;
  assert.equal(fs.applyEnvironment(layer, cwd, [stat.info], [write, remove], [], 'edit', [], [ranges]).kind, 'FsFailed');
  assert.deepEqual(fs.handle({ kind: 'Stat', layer, path: target }), stat);
  assert.equal(attempt([ranges]).kind, 'Patched');
  assert.equal(attempt([ranges]).kind, 'FsFailed');
  assert.ok(fs.cacheStats().highWaterBytes <= 1048576);
  store.close();

  const reopened = openNodeBlockStore(file);
  const next = WorkspaceFs.open(options(reopened));
  const expected = new Uint8Array(size);
  expected.set(original);
  expected.set(patch, block);
  expected.set(tail, 5 * block);
  for (const id of [snap.sealed, layer]) {
    const read = next.handle({ kind: 'Read', layer: id, path: target, range: { kind: 'Whole' } });
    assert.equal(read.kind, 'ReadDone');
    assert.equal(read.info.mode, id === layer ? 0o755 : 0o644);
    assert.equal(hashBytes(read.content.bytes), hashBytes(id === layer ? expected : original));
  }
  // An exact block-boundary truncation has no new bytes.
  const after = next.handle({ kind: 'Stat', layer, path: target });
  assert.ok(after.kind === 'Statted' && after.info.content.kind === 'FileContent');
  assert.equal(next.stageEnvironment('cut', 'Begin', [{ path: target, offset: 0, end: 'Last', bytes: new Uint8Array() }]).kind, 'Patched');
  assert.equal(next.applyEnvironment(layer, cwd, [after.info], [{ ...write, guard: { kind: 'ReadAs', hash: after.info.content.hash } }],
    [], 'cut', [], [{ path: target, size: block, offsets: [] }]).kind, 'Patched');
  const read = next.handle({ kind: 'Read', layer, path: target, range: { kind: 'Whole' } });
  assert.equal(read.kind, 'ReadDone');
  assert.equal(hashBytes(read.content.bytes), hashBytes(original.subarray(0, block)));
  assert.equal(scalar(reopened, 'SELECT count(*) FROM file_chunks WHERE layer_id < 0'), 0);
  assert.equal(scalar(reopened, 'SELECT count(*) FROM chunks c WHERE refcount != (SELECT count(*) FROM file_chunks WHERE hash = c.hash)'), 0);
  reopened.close();
});

test('native swaps pin both originals and roll back all references on a rejected write', () => {
  const file = freshDatabase();
  const store = openNodeBlockStore(file);
  const { fs, root } = WorkspaceFs.create(options(store));
  const a = path('/a');
  const b = path('/b');
  const seed = { kind: 'Write', layer: root, path: a, mode: 'Create', protected: [], guard: { kind: 'Unguarded' }, content: textPayload('one') } as const;
  assert.equal(fs.handle(seed).kind, 'Written');
  const snap = fs.handle({ kind: 'Snapshot', layer: root, key: 'start', label: 'start' });
  assert.equal(snap.kind, 'Snapshotted');
  const layer = snap.opened;
  assert.equal(fs.handle({ ...seed, layer, path: b, content: textPayload('two') }).kind, 'Written');
  const source = (target: WorkspacePath) => {
    const stat = fs.handle({ kind: 'Stat', layer, path: target });
    assert.ok(stat.kind === 'Statted' && stat.info.content.kind === 'FileContent');
    const hash = stat.info.content.hash;
    const write = { ...seed, layer, path: target, mode: 'Overwrite', guard: { kind: 'ReadAs', hash }, content: textPayload('') } as const;
    return { info: stat.info, hash, write };
  };
  const first = source(a);
  const last = source(b);
  const before = [first.info, last.info];
  const left = { path: a, from: b, hash: last.hash };
  const right = { path: b, from: a, hash: first.hash };
  const swap = (copies = [left, right], writes = [first.write, last.write]) =>
    fs.applyEnvironment(layer, path('/'), before, writes, [a], 'swap', [], [], copies);
  assert.equal(swap().kind, 'FsFailed');
  assert.equal(fs.stageEnvironment('swap', 'Begin', [{ path: b, offset: 0, bytes: textPayload('x').bytes, end: 'Last' }]).kind, 'Patched');
  assert.equal(swap().kind, 'FsFailed');
  assert.equal(fs.stageEnvironment('swap', 'Begin', []).kind, 'Patched');
  assert.equal(swap([left, left]).kind, 'FsFailed');
  assert.equal(swap([left, { ...right, hash: last.hash }]).kind, 'FsFailed');
  assert.equal(swap([left, { ...right, from: b, hash: last.hash }]).kind, 'FsFailed');
  const stale = swap([left, right], [first.write, { ...last.write, guard: first.write.guard }]);
  assert.ok(stale.kind === 'FsFailed' && stale.error.kind === 'ChangedSinceRead');
  assert.deepEqual([source(a).info, source(b).info], before);
  assert.equal(scalar(store, 'SELECT count(*) FROM file_chunks WHERE layer_id < 0'), 0);
  assert.equal(scalar(store, 'SELECT sum(refcount) FROM chunks'), 2);
  assert.equal(swap().kind, 'Patched');
  store.close();

  const reopened = openNodeBlockStore(file);
  const next = WorkspaceFs.open(options(reopened));
  for (const [id, target, value, mode] of [[snap.sealed, a, 'one', 0o644], [layer, a, 'two', 0o755], [layer, b, 'one', 0o644]] as const) {
    const read = next.handle({ kind: 'Read', layer: id, path: target, range: { kind: 'Whole' } });
    assert.equal(read.kind, 'ReadDone');
    assert.equal(read.info.mode, mode);
    assert.deepEqual(read.content, textPayload(value));
  }
  assert.equal(scalar(reopened, 'SELECT count(*) FROM file_chunks WHERE layer_id < 0'), 0);
  assert.equal(scalar(reopened, 'SELECT count(*) FROM chunks'), 2);
  assert.equal(scalar(reopened, 'SELECT count(*) FROM chunks c WHERE refcount != (SELECT count(*) FROM file_chunks WHERE hash = c.hash)'), 0);
  reopened.close();
});

test('incremental file hashes agree with Node across partial blocks and padding boundaries', () => {
  for (const size of [0, 1, 55, 56, 63, 64, 65, 119, 120, 127, 128, 129, 262143, 262144, 262145]) {
    const data = Uint8Array.from({ length: size }, (_, i) => (i * 13 + (i >>> 8)) % 251);
    const expected = createHash('sha256').update(data).digest('hex');
    assert.equal(hashBytes(data), expected);
    const stream = sha256Stream();
    for (let i = 0; i < size;) {
      const n = Math.min(size - i, (i * 31 + 1) % 147 + 1);
      const piece = data.slice(i, i + n);
      stream.update(piece);
      piece.fill(0);
      stream.update(new Uint8Array());
      i += n;
    }
    assert.equal(toHex(stream.digest()), expected);
    assert.throws(() => stream.update(data), /finalized/);
    assert.throws(() => stream.digest(), /finalized/);
  }
});

test('an unfinished file belongs to its import draft and blocks sealing across restarts', () => {
  const file = freshDatabase();
  const store = openNodeBlockStore(file);
  const settings = options(store);
  const { fs, root } = WorkspaceFs.create(settings);
  const key = 'import-1:seal';
  const base = fs.handle({ kind: 'Snapshot', layer: root, key, label: 'before' });
  assert.equal(base.kind, 'Snapshotted');
  const layer = base.opened;
  const target = path('/large');
  const data = Uint8Array.from({ length: 460123 }, (_, i) => (i * 37 + (i >>> 8)) % 251);
  const first = { kind: 'ImportPiece', key, layer, path: target, size: data.length, hash: hashBytes(data),
    executable: true, offset: 0, content: octetPayload(data.subarray(0, 220000)) } as const;
  const second = { ...first, offset: 220000, content: octetPayload(data.subarray(220000)) };
  assert.equal(fs.handle({ ...first, key: 'import-2:seal' }).kind, 'FsFailed');
  assert.equal(fs.handle({ ...first, layer: root }).kind, 'FsFailed');
  assert.equal(fs.handle({ ...first, content: octetPayload(data) }).kind, 'FsFailed');
  assert.equal(fs.handle(second).kind, 'FsFailed');
  assert.deepEqual(fs.handle(first), { kind: 'ImportProgress', received: second.offset });
  store.close();

  const reopened = openNodeBlockStore(file);
  const next = WorkspaceFs.open({ ...settings, store: reopened });
  const close = { kind: 'Snapshot', key: 'import-1:close', layer, label: 'after' } as const;
  assert.equal(next.handle(close).kind, 'FsFailed');
  assert.equal(next.handle({ kind: 'Seal', layer }).kind, 'FsFailed');
  assert.equal(next.handle(first).kind, 'FsFailed');
  assert.equal(next.handle({ ...second, path: path('/other') }).kind, 'FsFailed');
  assert.equal(next.handle({ ...second, offset: second.offset - 1 }).kind, 'FsFailed');
  assert.equal(next.handle({ ...second, executable: false }).kind, 'FsFailed');
  const damaged = data.slice(second.offset);
  damaged[0] = damaged[0]! ^ 1;
  assert.equal(next.handle({ ...second, content: octetPayload(damaged) }).kind, 'FsFailed');
  assert.equal(next.handle(close).kind, 'FsFailed');
  assert.deepEqual(next.handle(second), { kind: 'ImportProgress', received: data.length });
  assert.equal(next.handle(second).kind, 'FsFailed');
  assert.equal(next.handle(close).kind, 'Snapshotted');
  const read = next.handle({ kind: 'Read', layer, path: target, range: { kind: 'Whole' } });
  assert.equal(read.kind, 'ReadDone');
  assert.equal(read.info.mode, 0o755);
  assert.deepEqual(read.content.bytes, data);
  assert.equal(scalar(reopened, "SELECT count(*) FROM meta WHERE key LIKE 'import_piece:%'"), 0);
  assert.equal(scalar(reopened, 'SELECT count(*) FROM chunks c WHERE refcount != (SELECT count(*) FROM file_chunks WHERE hash = c.hash)'), 0);
  reopened.close();
});
