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

const id = 's1-import-1';
const tree = layer('L1');
const staged = layer('L3');

function step(file: string, action: string) {
  const store = openNodeBlockStore(file);
  let next = action === '0' ? 1 : action === 'B' ? 9 : 4;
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
    pageCacheBytes: 1048576, maxFileBytes: 1048576, maxLayerDepth: 2,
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
    if (action === 'B') {
      const fork = fs.handle({ kind: 'Fork', base: layer('L2'), key: 'independent', label: 'other work' });
      assert.equal(fork.kind, 'Forked');
    } else if ('2HT'.includes(action)) {
      const reply = fs.handle({ kind: 'ImportPiece', key: id + ':stage', layer: staged, path: path('/2'),
        offset: action === 'T' ? 1 : 0, size: 3, hash: hashText('two'), executable: true,
        content: textPayload(action === 'H' ? 't' : action === 'T' ? 'wo' : 'two') });
      assert.deepEqual(reply, { kind: 'ImportProgress', received: action === 'H' ? 1 : 3 });
    } else if ('1E'.includes(action)) {
      const reply = fs.handle({ kind: 'Write', layer: action === 'E' ? tree : staged, path: path('/' + action),
        content: textPayload(action), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } });
      assert.equal(reply.kind, 'Written');
    } else {
      armed = action === 'K';
      const reply = fs.finishSharedImport(tree, id, action === 'D' ? 'Discard' : 'Publish');
      if (reply.kind === 'Some') assert.equal(reply.value, staged);
      cut(reply.kind);
    }
  }
  cut('after');
}

function inspect(file: string, inputs: { partial: number; writes: number; peer: number; request: number; attempts: number; returned: number; blocked: number }) {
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
    assert.equal(count("layers WHERE public_id = 'L9'"), inputs.blocked);
    const data = db.prepare(`SELECT c.data FROM file_chunks f JOIN chunks c ON c.hash = f.hash
      JOIN layers l ON l.id = f.layer_id WHERE l.public_id = ? AND f.path = '/2' ORDER BY f.start`).all(staged);
    const bytes = data.map(row => {
      const piece = row['data'];
      assert.ok(piece instanceof Uint8Array);
      return new TextDecoder().decode(piece);
    }).join('');
    assert.equal(bytes, inputs.attempts && !inputs.returned ? '' : inputs.partial ? 't' : inputs.writes === 2 ? 'two' : '');
    assert.equal(db.prepare('SELECT 1 FROM chunks c WHERE refcount != (SELECT COUNT(*) FROM file_chunks WHERE hash = c.hash)').get(), undefined);
    return {
      ...inputs,
      pending: count("meta WHERE key LIKE 'import_piece:%'"),
      copied: count('entries WHERE layer_id IN (SELECT id FROM layers WHERE public_id = ? AND sealed = 0)', staged),
      draft: count('layers WHERE public_id = ? AND sealed = 0', staged),
      first: visible('/1'), last: visible('/2'), other: visible('/E'),
      receipt: count("replies WHERE key = ? AND kind = 'Snapshotted' AND opened = ? AND sealed = ?", id + ':published', tree, staged),
      pins: count("layers WHERE public_id <> ? AND parent_id = (SELECT id FROM layers WHERE public_id = ? AND sealed = 1)", tree, staged),
    };
  } finally { db.close(); }
}

export function observeImports(work: string, verbose: boolean) {
  return ['0DD', '01DD', '01EDD', '012DD', '012KPP', '012PEP', '012EPP', '012BPP', '01HPP', '01HDD', '01HTPP'].map(schedule => {
    const file = join(work, 'import-' + schedule);
    let partial = 0;
    let writes = 0;
    let peer = 0;
    let request = 0;
    let attempts = 0;
    let returned = 0;
    let blocked = 0;
    const trace = [...schedule].map(action => {
      const child = spawnSync(process.execPath, [import.meta.filename, file, action], { encoding: 'utf8', timeout: 10000 });
      if (child.error) throw child.error;
      assert.equal(child.signal, 'SIGKILL', child.stderr);
      if (action === 'P' || action === 'D') {
        attempts++;
        assert.ok(child.stdout === 'Some' || child.stdout === 'None', child.stdout);
        returned = Number(child.stdout === 'Some');
      } else assert.equal(child.stdout, action === 'K' ? 'before commit' : 'after');
      if (action === 'H') partial = 1;
      if (action === 'T') partial = 0;
      if ('12T'.includes(action)) writes++;
      if (action === 'E') peer = 1 + attempts;
      if (action === 'B') blocked = 1;
      if (action === 'P') request = 2;
      if (action === 'D') request = 1;
      return inspect(file, { partial, writes, peer, request, attempts, returned, blocked });
    });
    if (verbose) console.table(trace);
    return trace;
  });
}

if (import.meta.main) step(process.argv[2]!, process.argv[3]!);

export interface PinCheck {
  readonly history: string;
  readonly base: string;
}

/** Dispatch a known series of completed copies and replays. Recover the
 * comparison bases from actual fork ancestry, without using pin metadata.
 */
export function observePins(work: string): PinCheck[] {
  const checks: PinCheck[] = [];
  for (const shared of [false, true]) {
    const file = join(work, shared ? 'member-bases' : 'private-bases');
    let next = 1;
    const options = {
      store: openNodeBlockStore(file), now: () => millis(1), newLayerId: () => layer('L' + next++),
      pageCacheBytes: 1048576, maxFileBytes: 1048576, maxLayerDepth: 4,
      chunking: { minBytes: 16384, averageBytes: 65536, maxBytes: 262144 },
    };
    const { fs, root } = WorkspaceFs.create(options);
    const db = new DatabaseSync(file, { readOnly: true });
    const history: string[] = [];
    let live = root;
    const schedule = shared ? ['1:1', '2:1', '1:3', '1:1', '2:2', '1:2', '2:1', '2:2'] : ['1:1', '1:3', '1:1', '1:2', '1:3'];
    const bases = new Map<string, typeof live>();
    try {
      for (const pair of schedule) {
        const [owner, key] = pair.split(':');
        const name = (shared ? `s${owner}-` : '') + `import-${key}`;
        const old = bases.get(pair);
        if (!old) {
          const start = { kind: 'Snapshot' as const, layer: live, label: 'before', key: name + ':seal' };
          const before = shared ? fs.handleShared(start).reply : fs.handle(start);
          assert.ok(before.kind === 'Snapshotted');
          if (shared) {
            const fork = fs.handle({ kind: 'Fork', base: before.sealed, key: name + ':stage', label: 'staging shared import' });
            assert.ok(fork.kind === 'Forked');
            bases.set(pair, fork.opened);
          } else {
            const end = fs.handle({ kind: 'Snapshot', layer: before.opened, key: name + ':close', label: 'import' });
            assert.ok(end.kind === 'Snapshotted');
            bases.set(pair, end.sealed);
            live = end.opened;
          }
        }
        const base = bases.get(pair);
        assert.ok(base);
        if (shared) assert.deepEqual(fs.finishSharedImport(live, name, 'Publish'), { kind: 'Some', value: base });
        else {
          const pin = fs.handle({ kind: 'Fork', base, key: name + ':keep', label: 'kept as the base of fwa diff' });
          assert.equal(pin.kind, 'Forked');
        }
        history.push(pair);
        const pins = db.prepare(`SELECT b.public_id AS base FROM layers p LEFT JOIN layers b ON p.parent_id = b.id
          WHERE p.sealed = 0 AND p.public_id <> ?`).all(live);
        const actual = pins.map(row => {
          const matched = [...bases].find(([, id]) => id === row['base']);
          assert.ok(matched, 'unexpected writable fork');
          return matched[0].split(':');
        });
        for (const member of shared ? ['1', '2'] : ['1']) {
          const found = actual.filter(([who]) => who === member);
          assert.ok(found.length <= 1, 'extra comparison fork');
          checks.push({ history: [member, ...history].join(','), base: found[0]?.[1] ?? '-' });
        }
      }
    } finally { db.close(); }
  }
  return checks;
}
