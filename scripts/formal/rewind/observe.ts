// Run one durable step per child. A SIGKILL separates even two consecutive
// attempts at recovery. Inspect both databases from the surviving parent.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { textPayload } from '../../../packages/agent/core/src/index.ts';
import { effect, layer, millis, path } from '../../../packages/agent/core/test/support.ts';
import { createSandboxRecords, openSandboxRecords } from '../../../packages/hosts/host-node/src/sandbox/sandbox-records.ts';
import { TEST_OBSERVABILITY } from '../../../packages/hosts/host-node/src/testing/testing.ts';
import { WorkspaceFs } from '../../../packages/sandbox/workspace-host/src/index.ts';
import { openNodeBlockStore } from '../../../packages/sandbox/workspace-host/src/fs/node-store.ts';

const settings = {
  workingDirectory: '/workspace', pageCacheBytes: 1048576, maxFileBytes: 1048576, maxLayerDepth: 8,
  chunking: { minBytes: 16384, averageBytes: 65536, maxBytes: 262144 }, processKillGraceMs: 2000,
};
const key = effect('s1-rewind');
const tree = layer('L1');
const file = path('/later.txt');

function step(base: string, action: string) {
  const broker = base + '.records';
  let next = action === '0' ? 1 : 10;
  const options = {
    ...settings, store: openNodeBlockStore(base), now: () => millis(1), newLayerId: () => layer('L' + next++),
  };
  if (action === '0') {
    createSandboxRecords(broker, { id: 'one', name: 'one', settings, idleStopMs: 60000, observability: TEST_OBSERVABILITY });
    const records = openSandboxRecords(broker);
    for (const name of ['author', 'reader']) {
      const { member } = records.member('/' + name, name);
      records.ack(member.id, records.pending(member.id)[0]!.seq);
    }
    const { fs, root } = WorkspaceFs.create(options);
    assert.equal(root, tree);
    records.setTree(root);
    const snapshot = fs.handleShared({ kind: 'Snapshot', layer: root, key: 's1-before', label: 'before' }).reply;
    assert.equal(snapshot.kind, 'Snapshotted');
    assert.equal(fs.handle({ kind: 'Write', layer: root, path: file, mode: 'Create', content: textPayload('after'),
      protected: [], guard: { kind: 'Unguarded' } }).kind, 'Written');
  } else {
    const fs = WorkspaceFs.open(options);
    const records = openSandboxRecords(broker);
    const to = fs.layers().find(l => l.sealed)!.id;
    if (action === 'I' || action === 'D') assert.ok(records.beginRewind(key, 's1', to));
    if (action === 'W' || action === 'D') {
      const result = fs.handleShared({ kind: 'Rewind', layer: tree, key, to });
      assert.equal(result.reply.kind, 'Rewound');
      assert.deepEqual(result.undone.paths, [file]);
      if (action === 'D') records.finishRewind(key, { kind: 'Some', value: result.undone });
    }
    const recover = () => {
      for (const pending of records.unfinishedRewinds()) records.finishRewind(pending, fs.lookupSharedRewind(pending));
    };
    if (action === 'F') {
      const db = new DatabaseSync(broker);
      db.exec("CREATE TRIGGER fail BEFORE INSERT ON notices WHEN NEW.member = 's1' BEGIN SELECT RAISE(ROLLBACK, 'cut'); END");
      assert.throws(recover, /cut/);
      db.exec('DROP TRIGGER fail');
      db.close();
    }
    if (action === 'R') recover();
    if (action === 'A' || action === 'B') {
      const member = action === 'A' ? 's1' : 's2';
      const notice = records.pending(member)[0]!;
      assert.ok(notice.text.includes(file));
      records.ack(member, notice.seq);
    }
  }
  process.kill(process.pid, 'SIGKILL');
}

function inspect(base: string, ackA: number, ackB: number) {
  const db = new DatabaseSync(base + '.records', { readOnly: true });
  const workspace = new DatabaseSync(base, { readOnly: true });
  try {
    const count = (member: string) => Number(db.prepare('SELECT COUNT(*) AS n FROM notices WHERE member = ?').get(member)?.['n']);
    // The setup used two sequence numbers for first joins. AUTOINCREMENT
    // preserves the high water mark even after every notice was consumed.
    const issued = Number(db.prepare("SELECT seq FROM sqlite_sequence WHERE name='notices'").get()?.['seq']) - 2;
    const changed = Number(!workspace.prepare('SELECT 1 FROM entries WHERE path = ?').get(file));
    assert.equal(Number(!!workspace.prepare('SELECT 1 FROM shared_rewinds WHERE key = ?').get(key)), changed);
    return {
      journal: Number(db.prepare('SELECT notified + 1 AS state FROM rewinds WHERE key = ?').get(key)?.['state'] ?? 0),
      changed, issued, author: count('s1'), reader: count('s2'), ackA, ackB,
    };
  } finally { workspace.close(); db.close(); }
}

export function observeRewinds(work: string, verbose: boolean) {
  return ['0IR', '0IWFRDADBD', '0IWRBDAD'].map(schedule => {
    const base = join(work, 'rewind-' + schedule);
    let ackA = 0;
    let ackB = 0;
    const trace = [...schedule].map(action => {
      const child = spawnSync(process.execPath, [import.meta.filename, base, action], { encoding: 'utf8', timeout: 10000 });
      if (child.error) throw child.error;
      assert.equal(child.signal, 'SIGKILL', child.stderr);
      if (action === 'A') ackA++;
      if (action === 'B') ackB++;
      return inspect(base, ackA, ackB);
    });
    if (verbose) console.table(trace);
    return trace;
  });
}

if (import.meta.main) step(process.argv[2]!, process.argv[3]!);
