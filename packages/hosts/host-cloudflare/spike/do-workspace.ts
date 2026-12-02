// Opens the workspace filesystem on a Durable Object's storage, creating it
// the first time. Worker-side code, shared by the V2 and V10 spikes.

import { LayerId, Millis } from '@fwa/core';
import { WorkspaceFs } from '../../../sandbox/workspace-host/src/fs/workspace-fs.ts';
import { durableObjectBlockStore } from './do-store.ts';
import type { DurableStorage } from './do-store.ts';

/** The budgets of section 3.8 and the example configuration's file limits. */
export const PAGE_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_LAYER_DEPTH = 16;

export function openWorkspace(storage: DurableStorage): { readonly fs: WorkspaceFs; readonly root: LayerId } {
  let counter = 0;
  const options = {
    store: durableObjectBlockStore(storage),
    now: (): Millis => {
      const now = Millis.parse(Date.now());
      if (!now.ok) throw new Error('the clock gave no time');
      return now.value;
    },
    newLayerId: (): LayerId => {
      const text = `L${Date.now().toString(36)}-${(counter++).toString(36)}`;
      if (LayerId.is(text)) return text;
      throw new Error('could not form a layer id');
    },
    pageCacheBytes: PAGE_CACHE_BYTES,
    maxFileBytes: MAX_FILE_BYTES,
    maxLayerDepth: MAX_LAYER_DEPTH,
  };
  const existing = storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'layers'").toArray();
  if (existing.length === 0) return WorkspaceFs.create(options);
  const fs = WorkspaceFs.open(options);
  const first = fs.layers()[0];
  if (first === undefined) throw new Error('the workspace database has no layers');
  return { fs, root: first.id };
}
