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

const layerId = layer('L1');
function step(file: string, action: string) {
  const store = openNodeBlockStore(file);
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
    now: () => millis(1), newLayerId: () => layerId,
    pageCacheBytes: 1048576, maxFileBytes: 1048576, maxLayerDepth: 2,
    chunking: { minBytes: 16384, averageBytes: 65536, maxBytes: 262144 },
  };
  if (action === '0') WorkspaceFs.create(options);
  else {
    const fs = WorkspaceFs.open(options);
    const write = (name: string, mode: 'Create' | 'Overwrite' = 'Create') => ({
      kind: 'Write', layer: layerId, path: path('/' + name), mode, content: textPayload(name),
      protected: [], guard: { kind: 'Unguarded' },
    } as const);
    if (action === 'E') assert.equal(fs.handle(write('peer')).kind, 'Written');
    else {
      armed = action === 'K';
      const reply = fs.applyEnvironment(layerId, path('/'), [], [write('a'), write('b', action === 'B' ? 'Overwrite' : 'Create')], [path('/a')]);
      cut(reply.kind);
    }
  }
  cut('after');
}

export function observeEnvironment(work: string, verbose: boolean) {
  return ['0KP', '0B', '0EP'].map(schedule => {
    const file = join(work, 'environment-' + schedule + '.sqlite');
    let peer = 0;
    const trace = [...schedule].map(action => {
      const child = spawnSync(process.execPath, [import.meta.filename, file, action], { encoding: 'utf8', timeout: 10000 });
      if (child.error) throw child.error;
      assert.equal(child.signal, 'SIGKILL', child.stderr);
      const op = action === 'P' ? 1 : action === 'B' ? 2 : 0;
      if (op) assert.ok(child.stdout === 'FsFailed' || child.stdout === 'Patched', child.stdout);
      else assert.equal(child.stdout, action === 'K' ? 'before commit' : 'after');
      if (action === 'E') peer = 1;
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        const exists = (name: string) => Number(db.prepare('SELECT COUNT(*) AS n FROM entries WHERE path = ? AND deleted = 0').get('/' + name)?.['n']);
        const runnable = Number(db.prepare('SELECT COUNT(*) AS n FROM entries WHERE path = ? AND deleted = 0 AND (mode & 73) = 73').get('/a')?.['n']);
        return { peer, op, runnable, other: exists('peer'), first: exists('a'), last: exists('b'), accepted: Number(child.stdout === 'Patched') };
      } finally { db.close(); }
    });
    if (verbose) console.table(trace);
    return trace;
  });
}

if (import.meta.main) step(process.argv[2]!, process.argv[3]!);
