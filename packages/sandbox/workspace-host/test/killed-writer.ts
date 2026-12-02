// Helper for node.test.ts: writes to a workspace, commits part of it, and is
// then killed without warning. Run as a child process.

import { LayerId, Millis, textPayload, WorkspacePath } from '@fwa/core';

import { WorkspaceFs } from '../src/index.ts';
import { openNodeBlockStore } from '../src/fs/node-store.ts';

const file = process.argv[2];
if (file === undefined) throw new Error('usage: killed-writer.ts <database file>');

function path(text: string): WorkspacePath {
  if (WorkspacePath.is(text)) return text;
  throw new Error(`not a path: ${text}`);
}

let clock = 1_800_000_000_000;
const { fs, root } = WorkspaceFs.create({
  store: openNodeBlockStore(file),
  now: () => {
    clock += 1;
    if (Millis.is(clock)) return clock;
    throw new Error('clock out of range');
  },
  newLayerId: () => {
    const id: string = 'K1';
    if (LayerId.is(id)) return id;
    throw new Error('bad layer id');
  },
  pageCacheBytes: 1024 * 1024,
  maxFileBytes: 64 * 1024 * 1024,
  maxLayerDepth: 8,
  chunking: { minBytes: 16_384, averageBytes: 65_536, maxBytes: 262_144 },
});

fs.handle({ kind: 'Write', layer: root, path: path('/committed.txt'), content: textPayload('kept'), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } });

const view = fs.view(root);
const large = new Uint8Array(3 * 1024 * 1024);
for (let index = 0; index < large.length; index++) large[index] = (index * 7 + (index >>> 9)) % 256;
view.create(path('/large.bin'), 0o644);
for (let offset = 0; offset < large.length; offset += 100_000) {
  view.write(path('/large.bin'), offset, large.subarray(offset, offset + 100_000));
}
view.commit();

// Not committed: these must not survive.
view.create(path('/uncommitted.txt'), 0o644);
view.write(path('/uncommitted.txt'), 0, new Uint8Array(700_000).fill(65));
view.write(path('/large.bin'), 1000, new Uint8Array(500_000).fill(66));

process.stdout.write(`${root}\n`, () => {
  process.kill(process.pid, 'SIGKILL');
});
