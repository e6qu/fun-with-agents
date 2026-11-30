// Helper for mounts.test.ts: replaces a mount of an existing workspace and is
// killed without warning, either just before the replacement is made durable
// or just after. Run as a child process.

import { LayerId, Millis, WorkspacePath } from '@fwa/core';

import { WorkspaceFs } from '../src/index.ts';
import type { BlockStore } from '../src/index.ts';
import { openNodeBlockStore } from '../src/node-store.ts';

const [file, dieAt] = process.argv.slice(2);
if (file === undefined || (dieAt !== 'before-commit' && dieAt !== 'after-commit')) throw new Error('usage: killed-mounts.ts <database file> before-commit|after-commit');

function path(text: string): WorkspacePath {
  if (WorkspacePath.is(text)) return text;
  throw new Error(`not a path: ${text}`);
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
});

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
armed = true;
fs.replaceMounts([
  {
    path: path('/self'),
    directories: [path('/self/runtime')],
    files: [
      { path: path('/self/manifest.json'), bytes: text('new manifest') },
      { path: path('/self/src/a.ts'), bytes: text('new a') },
      { path: path('/self/src/added/b.ts'), bytes: new Uint8Array(700_000).fill(66) },
    ],
  },
  { path: path('/tools'), directories: [], files: [{ path: path('/tools/new.d.ts'), bytes: text('new stub') }] },
]);
throw new Error('the replacement returned: the process should have been killed');
