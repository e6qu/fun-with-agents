// Compare physical chunk ownership in a second connection with the
// requested operations. Never derive the expected state from a reply.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { textPayload } from '../../../packages/agent/core/src/index.ts';
import { layer, millis, path } from '../../../packages/agent/core/test/support.ts';
import { WorkspaceFs } from '../../../packages/sandbox/workspace-host/src/index.ts';
import { openNodeBlockStore } from '../../../packages/sandbox/workspace-host/src/fs/node-store.ts';

function inspect(db: DatabaseSync) {
  const rows = db.prepare(`SELECT l.sealed, e.mode, CAST(c.data AS TEXT) AS bytes, c.refcount
    FROM entries e JOIN layers l ON e.layer_id = l.id
    LEFT JOIN file_chunks f ON f.layer_id = l.id AND e.path = f.path
    LEFT JOIN chunks c ON c.hash = f.hash
    WHERE e.path = '/a' AND e.deleted = 0 ORDER BY l.sealed DESC`).all();
  const [base, top] = rows;
  assert.ok(base && base['sealed'] === 1 && rows.length <= 2);
  if (top) assert.equal(top['sealed'], 0);
  assert.equal(db.prepare('SELECT 1 FROM chunks c WHERE refcount != (SELECT COUNT(*) FROM file_chunks WHERE hash = c.hash)').get(), undefined);
  const bytes = (row: typeof base) => ['invalid', 'original', 'peer', 'later'].indexOf(String(row['bytes']));
  const executable = (row: typeof base) => Number((Number(row['mode']) & 0o111) === 0o111);
  return { base: bytes(base), baseMode: executable(base), live: bytes(top ?? base), mode: executable(top ?? base), refs: Number(base['refcount']) };
}

export function observeReuse(work: string, verbose: boolean) {
  return ['MU', 'MD', 'EM', 'X', 'B'].map(schedule => {
    const file = join(work, 'reuse-' + schedule + '.sqlite');
    let next = 0;
    const { fs, root } = WorkspaceFs.create({
      store: openNodeBlockStore(file), now: () => millis(1), newLayerId: () => layer('L' + ++next),
      pageCacheBytes: 1048576, maxFileBytes: 1048576, maxLayerDepth: 3,
      chunking: { minBytes: 16384, averageBytes: 65536, maxBytes: 262144 },
    });
    const target = path('/a');
    const cwd = path('/');
    const write = { kind: 'Write', layer: root, path: target, mode: 'CreateOrOverwrite', protected: [],
      content: textPayload('original'), guard: { kind: 'Unguarded' } } as const;
    assert.equal(fs.handle(write).kind, 'Written');
    const snap = fs.handle({ kind: 'Snapshot', layer: root, label: 'sealed', key: 'initial' });
    assert.equal(snap.kind, 'Snapshotted');
    const stat = () => {
      const result = fs.handle({ kind: 'Stat', layer: snap.opened, path: target });
      assert.equal(result.kind, 'Statted');
      return result.info;
    };
    const original = stat();
    assert.equal(original.content.kind, 'FileContent');
    const edit = { ...write, layer: snap.opened, mode: 'Overwrite', content: textPayload(''),
      guard: { kind: 'ReadAs', hash: original.content.hash } } as const;
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      let peer = 0;
      const trace = [{ ...inspect(db), peer, op: 0, accepted: 0 }];
      for (const action of schedule) {
        const op = action === 'E' ? 0 : action === 'M' ? 1 : action === 'X' ? 2 : action === 'B' ? 3 : action === 'U' ? 4 : 5;
        let accepted = 0;
        if (action === 'E' || action === 'D') {
          const result = fs.handle({ ...write, layer: snap.opened, content: textPayload(action === 'E' ? 'peer' : 'later') });
          if (action === 'E') peer = 1;
          else accepted = Number(result.kind === 'Written');
        } else {
          const remove = { kind: 'Remove', layer: snap.opened, path: path('/missing'), recursive: false, protected: [] } as const;
          const denied = { ...edit, protected: [{ kind: 'Project', root: cwd, readOnly: ['a'] }] } as const;
          const edits = action === 'B' ? [edit, remove] : [action === 'X' ? denied : edit];
          const reply = fs.applyEnvironment(snap.opened, cwd, [action === 'U' ? stat() : original],
            edits, action === 'U' ? [] : [target], 'command', [target]);
          accepted = Number(reply.kind === 'Patched');
        }
        trace.push({ ...inspect(db), peer, op, accepted });
      }
      if (verbose) console.table(trace);
      return trace;
    } finally { db.close(); }
  });
}
