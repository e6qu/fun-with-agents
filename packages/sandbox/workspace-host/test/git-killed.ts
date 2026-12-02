// Helper for git.test.ts: does one git request against a workspace database
// and is killed without warning at a chosen point. Run as a child process.
//
// usage: git-killed.ts <database file> <request file> <die-at>
// `die-at` is `write:<n>`, to die at the n-th write of file data; `committed`,
// to die when the request has committed and before it answers; or `answered`,
// to die after the answer is printed.

import { existsSync, readFileSync } from 'node:fs';
import process from 'node:process';
import { LayerId, Millis } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import { gitReplyCodec, gitRequestCodec } from '@fwa/git';
import { WorkspaceFs } from '../src/index.ts';
import { handleGit } from '../src/realm/git.ts';
import { openNodeBlockStore } from '../src/fs/node-store.ts';

const [file, requestFile, dieAt] = process.argv.slice(2);
if (file === undefined || requestFile === undefined || dieAt === undefined) throw new Error('usage: git-killed.ts <database file> <request file> <die-at>');

function die(): never {
  process.kill(process.pid, 'SIGKILL');
  // The signal cannot be caught; nothing after it runs.
  for (;;);
}

// Asked before the store is opened, which makes the file.
const existed = existsSync(file) && readFileSync(file).length > 0;
let clock = 1_800_000_000_000;
const options = {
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
};
const fs = existed ? WorkspaceFs.open(options) : WorkspaceFs.create(options).fs;

const root = fs.layers()[0];
if (root === undefined) throw new Error('the workspace has no layers');

const parsed = parseJson(gitRequestCodec, readFileSync(requestFile, 'utf8'));
if (!parsed.ok) throw new Error(`the request does not parse at ${parsed.error.path}`);
// The request is made against this workspace's root layer, whatever layer the file names.
const request = { ...parsed.value, layer: root.id };

let writes = 0;
const reply = handleGit(
  {
    view: (layer) => {
      const view = fs.view(layer);
      return {
        ...view,
        write: (path, offset, data) => {
          writes += 1;
          if (dieAt === `write:${writes}`) die();
          return view.write(path, offset, data);
        },
      };
    },
    commit: () => {
      fs.commit();
      if (dieAt === 'committed') die();
    },
  },
  request,
);

process.stdout.write(`${gitReplyCodec.encode(reply)}\n`, () => {
  if (dieAt === 'answered') die();
});
