// Helper for mounts.test.ts: replaces the mounts of an existing workspace and
// is killed without warning: once everything is staged, or just before the
// replacement is made durable, or just after. Run as a child process.

import { LayerId, Millis } from '@fwa/core';

import { WorkspaceFs } from '../src/index.ts';
import type { BlockStore } from '../src/index.ts';
import { openNodeBlockStore } from '../src/fs/node-store.ts';
import { NEW_TREES, stage } from './staging.ts';

const [file, dieAt] = process.argv.slice(2);
if (file === undefined || (dieAt !== 'staged' && dieAt !== 'before-commit' && dieAt !== 'after-commit')) {
  throw new Error('usage: killed-mounts.ts <database file> staged|before-commit|after-commit');
}

function die(): never {
  process.kill(process.pid, 'SIGKILL');
  // Nothing more may run, however long the signal takes to arrive.
  for (;;);
}

const store = openNodeBlockStore(file);
let armed = false;
const killing: BlockStore = {
  ...store,
  commit: () => {
    if (armed && dieAt === 'before-commit') die();
    store.commit();
    if (armed) die();
  },
};

let clock = 1_900_000_000_000;
const fs = WorkspaceFs.open({
  store: killing,
  now: () => {
    clock += 1;
    if (Millis.is(clock)) return clock;
    throw new Error('clock out of range');
  },
  newLayerId: () => {
    const id: string = 'M1';
    if (LayerId.is(id)) return id;
    throw new Error('bad layer id');
  },
  pageCacheBytes: 1024 * 1024,
  maxFileBytes: 64 * 1024 * 1024,
  maxLayerDepth: 8,
  chunking: { minBytes: 16_384, averageBytes: 65_536, maxBytes: 262_144 },
});

// Every piece is staged and durable where no layer shows it.
stage(fs, NEW_TREES);
if (dieAt === 'staged') die();
armed = true;
fs.commitMounts();
throw new Error('the replacement returned: the process should have been killed');
