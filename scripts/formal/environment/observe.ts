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
    else if (action === 'R') cut('after');
    else {
      assert.equal(fs.stageEnvironment('command', 'Begin', ['a', 'b'].map(name => ({
        path: path('/' + name), offset: 0, bytes: textPayload(name).bytes, end: action === 'U' && name === 'b' ? 'More' : 'Last',
      }))).kind, 'Patched');
      if (action === 'U') cut('after');
      armed = action === 'K';
      const reply = fs.applyEnvironment(layerId, path('/'), [], [write('a'), write('b', action === 'B' ? 'Overwrite' : 'Create')].map(edit => ({
        ...edit, content: textPayload(''),
      })), [path('/a')], 'command');
      cut(reply.kind);
    }
  }
  cut('after');
}

export function observeEnvironment(work: string, verbose: boolean) {
  return ['0KRP', '0URP', '0P', '0B', '0EP'].map(schedule => {
    const file = join(work, 'environment-' + schedule + '.sqlite');
    let peer = 0;
    const trace = [...schedule].map(action => {
      const child = spawnSync(process.execPath, [import.meta.filename, file, action], { encoding: 'utf8', timeout: 10000 });
      if (child.error) throw child.error;
      assert.equal(child.signal, 'SIGKILL', child.stderr);
      const op = action === 'P' ? 1 : action === 'B' ? 2 : action === 'U' ? 3 : action === 'K' ? 4 : action === 'R' ? 5 : 0;
      if (op === 1 || op === 2) assert.ok(child.stdout === 'FsFailed' || child.stdout === 'Patched', child.stdout);
      else assert.equal(child.stdout, action === 'K' ? 'before commit' : 'after');
      if (action === 'E') peer = 1;
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        const exists = (name: string) => Number(db.prepare('SELECT COUNT(*) AS n FROM entries WHERE layer_id > 0 AND path = ? AND deleted = 0').get('/' + name)?.['n']);
        const runnable = Number(db.prepare('SELECT COUNT(*) AS n FROM entries WHERE layer_id > 0 AND path = ? AND deleted = 0 AND (mode & 73) = 73').get('/a')?.['n']);
        const staged = Number(db.prepare('SELECT COUNT(*) AS n FROM entries WHERE layer_id < 0').get()?.['n']);
        if (action === 'R' || child.stdout === 'Patched') {
          assert.equal(db.prepare('SELECT 1 FROM file_chunks WHERE layer_id < 0').get(), undefined);
          assert.equal(db.prepare('SELECT 1 FROM chunks c WHERE refcount != (SELECT COUNT(*) FROM file_chunks WHERE hash = c.hash)').get(), undefined);
        }
        return { staged, peer, op, runnable, other: exists('peer'), first: exists('a'), last: exists('b'), accepted: Number(child.stdout === 'Patched') };
      } finally { db.close(); }
    });
    if (verbose) console.table(trace);
    return trace;
  });
}

if (import.meta.main) step(process.argv[2]!, process.argv[3]!);
