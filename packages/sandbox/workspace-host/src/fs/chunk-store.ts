// The `chunks` table: content-addressed blocks, each counted by the rows
// that refer to it, and deleted when the last one goes (6.1). Loading goes
// through the page cache, the only workspace data held in memory (S1).

import type { Sha256 } from '@fwa/core';

import type { Statement } from './block-store.ts';
import type { PageCache } from './page-cache.ts';
import { blobAt } from './rows.ts';

function corrupt(what: string): Error {
  return new Error(`workspace database is corrupt: ${what}`);
}

export class ChunkStore {
  private readonly sql: (text: string) => Statement;
  private readonly cache: PageCache;

  constructor(sql: (text: string) => Statement, cache: PageCache) {
    this.sql = sql;
    this.cache = cache;
  }

  /** Adds a reference to the chunk, storing its data if nothing refers to it yet. */
  put(hash: Sha256, data: Uint8Array): void {
    if (this.sql('UPDATE chunks SET refcount = refcount + 1 WHERE hash = ?').run([hash]) === 1) return;
    this.sql('INSERT INTO chunks (hash, data, refcount) VALUES (?, ?, 1)').run([hash, data]);
  }

  retain(hash: Sha256): void {
    if (this.sql('UPDATE chunks SET refcount = refcount + 1 WHERE hash = ?').run([hash]) !== 1) {
      throw corrupt(`chunk ${hash} is referenced but missing`);
    }
  }

  /** Drops one reference. A chunk nothing refers to is deleted, which is how space is freed. */
  release(hash: Sha256): void {
    if (this.sql('DELETE FROM chunks WHERE hash = ? AND refcount = 1').run([hash]) === 1) {
      this.cache.delete(hash);
      return;
    }
    if (this.sql('UPDATE chunks SET refcount = refcount - 1 WHERE hash = ? AND refcount > 1').run([hash]) !== 1) {
      throw corrupt(`chunk ${hash} is referenced but missing`);
    }
  }

  load(hash: Sha256): Uint8Array {
    const cached = this.cache.get(hash);
    if (cached.kind === 'Some') return cached.value;
    const row = this.sql('SELECT data FROM chunks WHERE hash = ?').get([hash]);
    if (row.kind === 'None') throw corrupt(`chunk ${hash} is referenced but missing`);
    const data = blobAt(row.value, 0);
    this.cache.put(hash, data);
    return data;
  }
}
