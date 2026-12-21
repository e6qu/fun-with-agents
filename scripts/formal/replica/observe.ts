// An open replica owns an exclusive SQLite lock. Observe each prefix by
// killing a fresh process there, then reading its recovered rows directly.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as tick } from 'node:timers/promises';
import { remoteStarter } from '../../../packages/hosts/host-node/src/sandbox/fleet/client.ts';
import { BLOCK, Replica, block, commit, hash } from '../../../packages/hosts/host-node/src/sandbox/fleet/replica.ts';

const old = [Buffer.alloc(BLOCK, 1), Buffer.from('old')];
const next = [Buffer.alloc(BLOCK, 2), Buffer.from('replacement')];
const seal = (parts: Buffer[]) => commit(parts.reduce((n, b) => n + b.length, 0), parts.map(hash));

function ready(database: string, root: string) {
  return 'R' + JSON.stringify({ id: 0, body: { kind: 'Ready', database, root } });
}

async function crash(file: string, schedule: string) {
  const prior = new Replica(file, false);
  old.forEach((data, i) => prior.receive(block(i, data)));
  prior.receive(seal(old));
  prior.acceptReady('Created', 'L1');
  prior.close();
  let deliver: (line: string) => void = () => assert.fail();
  let drop: () => void = () => assert.fail();
  const start = remoteStarter({
    connect(receive, end) {
      deliver = receive;
      drop = end;
      return { send: async () => {}, close() {} };
    },
  }, file, {
    workingDirectory: '/workspace', pageCacheBytes: 65536, maxFileBytes: 65536, maxLayerDepth: 4,
    chunking: { minBytes: 1024, averageBytes: 4096, maxBytes: 16384 }, processKillGraceMs: 1000,
  }, true);
  let consumed = '';
  function cut(outcome: string) {
    // At delivery cut *inside* the callback. A commit after notifying
    // the client would be lost and the independent SQLite read sees it.
    writeSync(1, consumed + ':' + outcome);
    process.kill(process.pid, 'SIGKILL');
  }
  let opened: string | undefined;
  const link = start({
    line: line => {
      if (consumed === 'C' && !opened) {
        opened = line;
      } else cut('accepted');
    },
    ended: () => cut('rejected'),
  });
  deliver('A');
  await tick();
  const answer = (id: number, body: object) => 'R' + JSON.stringify({ id, body });
  const inputs: Record<string, string> = {
    L: block(0, next[0]!), R: block(1, next[1]!), S: seal(next), X: seal(old),
    '1': ready('Opened', 'L1'), '2': ready('Created', 'L1'), '3': ready('Opened', 'L2'),
    '4': 'R{}', '5': 'R{"id":0,"body":{"kind":"Fault","detail":"refused"}}',
    '7': answer(9, { kind: 'Done' }), '8': answer(9, { kind: 'Fault', detail: 'write failed' }),
    '9': answer(10, { kind: 'Done' }),
  };
  for (const tag of schedule) {
    consumed += tag;
    if (tag === 'C') {
      deliver(seal(old));
      deliver(ready('Opened', 'L1'));
      assert.equal(opened, ready('Opened', 'L1').slice(1));
      link.send(JSON.stringify({ id: 9, body: { kind: 'CommitMounts' }, trace: { kind: 'None' } }));
      await tick();
    } else if (tag === '6') drop();
    else deliver(inputs[tag]!);
  }
  cut('pending');
}

function snapshot(work: string, schedule: string) {
  const file = join(work, 'replica-' + schedule + '.sqlite');
  const child = spawnSync(process.execPath, [import.meta.filename, file, schedule], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const [cut, result] = child.stdout.split(':');
  assert.equal(cut, schedule);
  assert.ok(result && ['accepted', 'rejected', 'pending'].includes(result));
  // Opening read-write lets SQLite roll back a hot journal.
  const db = new DatabaseSync(file);
  try {
    const rows = db.prepare('SELECT i, data FROM blocks ORDER BY i').all();
    assert.deepEqual(rows.map(row => row['i']), [0, 1]);
    const versions = rows.map((row, i) => {
      const data = row['data'];
      assert.ok(data instanceof Uint8Array);
      if (next[i]!.equals(data)) return 1;
      assert.ok(old[i]!.equals(data));
      return 0;
    });
    const manifest = db.prepare('SELECT seal FROM image WHERE id=1').get()?.['seal'];
    assert.ok(manifest === seal(old) || manifest === seal(next));
    assert.equal(db.prepare('SELECT root FROM identity WHERE id=1').get()?.['root'], 'L1');
    return {
      command: Number(schedule.startsWith('C')),
      blocks: schedule.match(/[LR]/g)?.length ?? 0,
      seal: schedule.includes('X') ? 2 : Number(schedule.includes('S')),
      reply: Number(schedule.match(/[1-9]/)?.[0] ?? 0),
      accepted: Number(result === 'accepted'), rejected: Number(result === 'rejected'),
      left: versions[0]!, right: versions[1]!, manifest: Number(manifest === seal(next)),
    };
  } finally {
    db.close();
  }
}

export function observeReplicas(work: string, verbose: boolean) {
  const cuts = new Map<string, ReturnType<typeof snapshot>>();
  const schedules = ['LRX', 'LRS2', 'LRS3', 'LRS4', 'LRS5'];
  for (const prefix of ['', 'L', 'LR', 'LRS']) schedules.push(prefix + '1', prefix + '6');
  schedules.push('CLRX');
  for (const prefix of ['C', 'CL', 'CLR', 'CLRS']) {
    for (const reply of ['6', '7', '8', '9']) schedules.push(prefix + reply);
  }
  return schedules.map(schedule => {
    const trace = [];
    for (let i = 0; i <= schedule.length; i++) {
      const prefix = schedule.slice(0, i);
      const state = cuts.get(prefix) ?? snapshot(work, prefix);
      cuts.set(prefix, state);
      trace.push(state);
    }
    if (verbose) {
      console.log('replica', schedule);
      console.table(trace);
    }
    return trace;
  });
}

if (import.meta.main) await crash(process.argv[2]!, process.argv[3]!);
