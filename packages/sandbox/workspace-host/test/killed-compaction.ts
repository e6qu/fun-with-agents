// Helper for node.test.ts: builds a chain of snapshots, then takes a retained
// snapshot whose compaction (6.3) is killed without warning at the step named
// on the command line. Run as a child process.

import { writeSync } from 'node:fs';

import { LayerId, Millis, textPayload, WorkspacePath } from '@fwa/core';
import type { FsReply } from '@fwa/core';

import { WorkspaceFs } from '../src/index.ts';
import type { BlockStore, SqlValue, Statement } from '../src/index.ts';
import { openNodeBlockStore } from '../src/fs/node-store.ts';

const [file, step] = process.argv.slice(2);
if (file === undefined || (step !== 'taken' && step !== 'merging' && step !== 'recorded' && step !== 'committed')) {
  throw new Error('usage: killed-compaction.ts <database file> taken|merging|recorded|committed');
}

function path(text: string): WorkspacePath {
  if (WorkspacePath.is(text)) return text;
  throw new Error(`not a path: ${text}`);
}

function die(): never {
  process.kill(process.pid, 'SIGKILL');
  for (;;) {
    // SIGKILL ends the process before anything after it runs.
  }
}

let armed = false;
let merges = 0;

/** Kills the process at a statement of the compaction: before the first, before the second merge, or after its record. */
function watched(sql: string, statement: Statement): Statement {
  const before = (): void => {
    if (!armed) return;
    if (step === 'taken' && sql.includes('FROM compactions WHERE key')) die();
    if (step === 'merging' && sql.includes('INTO merged_layers')) {
      merges++;
      if (merges === 2) die();
    }
  };
  const after = (): void => {
    if (armed && step === 'recorded' && sql.includes('INSERT INTO compactions')) die();
  };
  const around =
    <T>(run: (params: readonly SqlValue[]) => T) =>
    (params: readonly SqlValue[]): T => {
      before();
      const value = run(params);
      after();
      return value;
    };
  return { run: around(statement.run), all: around(statement.all), get: around(statement.get) };
}

const inner = openNodeBlockStore(file);
const store: BlockStore = { ...inner, prepare: (sql) => watched(sql, inner.prepare(sql)) };

let clock = 1_800_000_000_000;
let layers = 0;
const { fs, root } = WorkspaceFs.create({
  store,
  now: () => {
    clock += 1;
    if (Millis.is(clock)) return clock;
    throw new Error('clock out of range');
  },
  newLayerId: () => {
    layers++;
    const id: string = `K${layers}`;
    if (LayerId.is(id)) return id;
    throw new Error('bad layer id');
  },
  pageCacheBytes: 1024 * 1024,
  maxFileBytes: 64 * 1024 * 1024,
  maxLayerDepth: 16,
  chunking: { minBytes: 16_384, averageBytes: 65_536, maxBytes: 262_144 },
});

function snapshotted(reply: FsReply): { readonly sealed: LayerId; readonly opened: LayerId } {
  if (reply.kind !== 'Snapshotted') throw new Error(`a snapshot answered ${reply.kind}`);
  return reply;
}

let layer = root;
const sealed: LayerId[] = [];
for (let turn = 0; turn < 6; turn++) {
  fs.handle({ kind: 'Write', layer, path: path(`/f${turn}`), content: textPayload(`v${turn}`), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } });
  const reply = snapshotted(fs.handle({ kind: 'Snapshot', layer, label: `turn ${turn}`, key: `turn-${turn}` }));
  sealed.push(reply.sealed);
  layer = reply.opened;
}
fs.handle({ kind: 'Write', layer, path: path('/f6'), content: textPayload('v6'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } });
writeSync(1, `${JSON.stringify({ layer, sealed })}\n`);

armed = true;
const reply = snapshotted(fs.handle({ kind: 'SnapshotRetained', layer, label: 'turn 6', key: 'turn-6', retention: { keepRecent: 1, olderEveryMs: 1_000_000_000, maxBytes: 1_000_000_000 } }));
writeSync(1, `${JSON.stringify(reply)}\n`);
die();
