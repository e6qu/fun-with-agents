// Drive the actual workspace with a new process for each operation.
// The parent reads durable rows directly, without calling the filesystem.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { hashText, textPayload } from '../../../packages/agent/core/src/index.ts';
import { layer, millis, path } from '../../../packages/agent/core/test/support.ts';
import { WorkspaceFs } from '../../../packages/sandbox/workspace-host/src/index.ts';
import { openNodeBlockStore } from '../../../packages/sandbox/workspace-host/src/fs/node-store.ts';

const layerId = layer('L1');
const block = 262144;
const target = path('/large');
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
  if (action === '0') {
    const { fs } = WorkspaceFs.create(options);
    const original = [1, 2, 3].map(n => String(n).repeat(block)).join('');
    assert.equal(fs.handle({ kind: 'Write', layer: layerId, path: target, mode: 'Create', content: textPayload(original),
      protected: [], guard: { kind: 'Unguarded' } }).kind, 'Written');
  } else {
    const fs = WorkspaceFs.open(options);
    const write = (name: string, mode: 'Create' | 'Overwrite' = 'Create') => ({
      kind: 'Write', layer: layerId, path: path('/' + name), mode, content: textPayload(name),
      protected: [], guard: { kind: 'Unguarded' },
    } as const);
    if (action === 'E') assert.equal(fs.handle(write('peer')).kind, 'Written');
    else if (action === 'R') cut('after');
    else {
      const stat = fs.handle({ kind: 'Stat', layer: layerId, path: target });
      assert.ok(stat.kind === 'Statted' && stat.info.content.kind === 'FileContent');
      const incomplete = action === 'U' || action === 'I';
      assert.equal(fs.stageEnvironment('command', 'Begin', [
        { path: path('/a'), offset: 0, bytes: textPayload('a').bytes, end: 'Last' },
        { path: path('/b'), offset: 0, bytes: textPayload('b').bytes, end: 'Last' },
        { path: target, offset: 0, bytes: new Uint8Array(block).fill(52), end: incomplete ? 'More' : 'Last' },
      ]).kind, 'Patched');
      if (action === 'U') cut('after');
      armed = action === 'K';
      const reply = fs.applyEnvironment(layerId, path('/'), [stat.info], [
        { ...write('large', 'Overwrite'), guard: { kind: 'ReadAs', hash: stat.info.content.hash }, content: textPayload('') },
        { ...write('a'), content: textPayload('') },
        { ...write('b', action === 'B' ? 'Overwrite' : 'Create'), content: textPayload('') },
        { ...write('saved'), guard: { kind: 'Unread' }, content: textPayload('') },
      ], [path('/a')], 'command', [], [{ path: target, size: 3 * block, offsets: action === 'D' ? [block, block] : [block] }],
      [{ path: path('/saved'), from: target, hash: action === 'H' ? hashText('wrong') : stat.info.content.hash }]);
      cut(reply.kind);
    }
  }
  cut('after');
}

export function observeEnvironment(work: string, verbose: boolean) {
  return ['0KRP', '0URP', '0P', '0B', '0EP', '0D', '0I', '0H'].map(schedule => {
    const file = join(work, 'environment-' + schedule + '.sqlite');
    let peer = 0;
    const trace = [...schedule].map(action => {
      const child = spawnSync(process.execPath, [import.meta.filename, file, action], { encoding: 'utf8', timeout: 10000 });
      if (child.error) throw child.error;
      assert.equal(child.signal, 'SIGKILL', child.stderr);
      const op = action === 'P' ? 1 : action === 'B' ? 2 : action === 'U' ? 3 : action === 'K' ? 4 : action === 'R' ? 5 : action === 'D' ? 6 : action === 'I' ? 7 : action === 'H' ? 8 : 0;
      if ([1, 2, 6, 7, 8].includes(op)) assert.ok(child.stdout === 'FsFailed' || child.stdout === 'Patched', child.stdout);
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
        // Read every durable byte independently of WorkspaceFs and the reply.
        const blocksOf = (name: string) => {
          const pieces = db.prepare(`SELECT f.start, c.data FROM file_chunks f JOIN chunks c ON c.hash = f.hash
            WHERE f.layer_id > 0 AND f.path = ? ORDER BY f.start`).all(name);
          const values = [0, 0, 0];
          let offset = 0;
          for (const piece of pieces) {
            assert.equal(piece['start'], offset);
            const bytes = piece['data'];
            assert.ok(bytes instanceof Uint8Array);
            for (const byte of bytes) {
              const index = Math.floor(offset / block);
              if (offset % block === 0) values[index] = byte - 48;
              else if (values[index] !== byte - 48) assert.fail('mixed block after publication');
              offset++;
            }
          }
          assert.equal(offset, block * 3);
          return values;
        };
        const values = blocksOf('/large');
        const copy = exists('saved') ? blocksOf('/saved') : undefined;
        if (copy) {
          assert.equal(copy[0], 1);
          assert.equal(copy[2], 3);
        }
        return { saved: copy?.[1] ?? 0, left: values[0]!, middle: values[1]!, right: values[2]!, staged, peer, op, runnable, other: exists('peer'), first: exists('a'), last: exists('b'), accepted: Number(child.stdout === 'Patched') };
      } finally { db.close(); }
    });
    if (verbose) console.table(trace);
    return trace;
  });
}

if (import.meta.main) step(process.argv[2]!, process.argv[3]!);
