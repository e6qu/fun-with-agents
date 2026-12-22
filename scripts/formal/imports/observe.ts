// Drive the actual workspace with a new process for each operation.
// The parent reads durable rows directly, without calling the filesystem.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { textPayload } from '../../../packages/agent/core/src/index.ts';
import { layer, millis, path } from '../../../packages/agent/core/test/support.ts';
import { WorkspaceFs } from '../../../packages/sandbox/workspace-host/src/index.ts';
import { openNodeBlockStore } from '../../../packages/sandbox/workspace-host/src/fs/node-store.ts';

const id = 's1-import-1';
const tree = layer('L1');
const staged = layer('L3');

function step(file: string, action: string) {
  const store = openNodeBlockStore(file);
  let next = action === '0' ? 1 : 4;
  let armed = false;
  const cut = (at: string) => {
    writeSync(1, at);
    process.kill(process.pid, 'SIGKILL');
  };
  const options = {
    store: { ...store, commit: () => {
      if (armed) cut('before commit');
      store.commit();
    } },
    now: () => millis(1), newLayerId: () => layer('L' + next++),
    pageCacheBytes: 1048576, maxFileBytes: 1048576, maxLayerDepth: 8,
    chunking: { minBytes: 16384, averageBytes: 65536, maxBytes: 262144 },
  };
  if (action === '0') {
    const { fs } = WorkspaceFs.create(options);
    const before = fs.handleShared({ kind: 'Snapshot', layer: tree, key: id + ':seal', label: 'before' }).reply;
    assert.ok(before.kind === 'Snapshotted');
    const fork = fs.handle({ kind: 'Fork', base: before.sealed, key: id + ':stage', label: 'staging shared import' });
    assert.deepEqual(fork, { kind: 'Forked', opened: staged });
  } else {
    const fs = WorkspaceFs.open(options);
    if ('12E'.includes(action)) {
      const reply = fs.handle({ kind: 'Write', layer: action === 'E' ? tree : staged, path: path('/' + action),
        content: textPayload(action), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } });
      assert.equal(reply.kind, 'Written');
    } else {
      armed = action === 'K';
      fs.finishSharedImport(tree, id, action === 'D' ? 'Discard' : 'Publish');
    }
  }
  cut('after');
}

function inspect(file: string, writes: number, peer: number, request: number) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const count = (sql: string, ...args: string[]) => Number(db.prepare('SELECT COUNT(*) AS n FROM ' + sql).get(...args)?.['n']);
    // Inspect the ancestry of the live tree. The fixture has three distinct
    // file names, no overwrites and no tombstones.
    const visible = (name: string) => count(`entries WHERE path = ? AND deleted = 0 AND layer_id IN (
      WITH RECURSIVE chain(id, parent_id) AS (
        SELECT id, parent_id FROM layers WHERE public_id = ?
        UNION ALL SELECT l.id, l.parent_id FROM layers l JOIN chain c ON l.id = c.parent_id
      ) SELECT id FROM chain)`, name, tree);
    assert.equal(count('layers WHERE public_id = ? AND sealed = 0', tree), 1);
    return {
      writes, peer, request,
      draft: count('layers WHERE public_id = ? AND sealed = 0', staged),
      first: visible('/1'), last: visible('/2'), other: visible('/E'),
      receipt: count("replies WHERE key = ? AND kind = 'Snapshotted' AND opened = ? AND sealed = ?", id + ':published', tree, staged),
      pins: count("layers WHERE public_id <> ? AND parent_id = (SELECT id FROM layers WHERE public_id = ? AND sealed = 1)", tree, staged),
    };
  } finally { db.close(); }
}

export function observeImports(work: string, verbose: boolean) {
  return ['01DD', '012DD', '012KPP', '012EPP'].map(schedule => {
    const file = join(work, 'import-' + schedule);
    let writes = 0;
    let peer = 0;
    let request = 0;
    const trace = [...schedule].map(action => {
      const child = spawnSync(process.execPath, [import.meta.filename, file, action], { encoding: 'utf8', timeout: 10000 });
      if (child.error) throw child.error;
      assert.equal(child.signal, 'SIGKILL', child.stderr);
      assert.equal(child.stdout, action === 'K' ? 'before commit' : 'after');
      if (action === '1' || action === '2') writes++;
      if (action === 'E') peer++;
      if (action === 'P') request = 2;
      if (action === 'D') request = 1;
      return inspect(file, writes, peer, request);
    });
    if (verbose) console.table(trace);
    return trace;
  });
}

if (import.meta.main) step(process.argv[2]!, process.argv[3]!);
