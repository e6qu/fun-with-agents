// The only workspace data held in memory (S1): an LRU of chunks, bounded in
// bytes. Chunks are content-addressed, so a cached chunk is never stale.
// Pages being written are pinned: they count against the same limit and are
// not evicted here; their owner writes them out to make room.

import { none, some } from '@fwa/core';
import type { Option, Sha256 } from '@fwa/core';

export interface PageCacheStats {
  readonly limitBytes: number;
  /** Cached and pinned bytes now. */
  readonly bytes: number;
  /** The most `bytes` has been. */
  readonly highWaterBytes: number;
  readonly hits: number;
  readonly misses: number;
}

export class PageCache {
  private readonly limit: number;
  private readonly pages = new Map<Sha256, Uint8Array>();
  private cached = 0;
  private pinned = 0;
  private highWater = 0;
  private hits = 0;
  private misses = 0;

  constructor(limitBytes: number) {
    this.limit = limitBytes;
  }

  get(hash: Sha256): Option<Uint8Array> {
    const page = this.pages.get(hash);
    if (page === undefined) {
      this.misses++;
      return none;
    }
    this.hits++;
    // Re-inserting moves the page to the young end of the map's order.
    this.pages.delete(hash);
    this.pages.set(hash, page);
    return some(page);
  }

  put(hash: Sha256, data: Uint8Array): void {
    this.delete(hash);
    this.evictUntil(this.limit - this.pinned - data.length);
    if (this.cached + this.pinned + data.length > this.limit) {
      throw new Error('page cache limit is too small for one chunk beside the pinned pages');
    }
    this.pages.set(hash, data);
    this.cached += data.length;
    this.mark();
  }

  delete(hash: Sha256): void {
    const page = this.pages.get(hash);
    if (page === undefined) return;
    this.pages.delete(hash);
    this.cached -= page.length;
  }

  /** Counts `bytes` held outside the cache against its limit. */
  pin(bytes: number): void {
    if (this.pinned + bytes > this.limit) throw new Error('pinned pages exceed the page cache limit');
    this.evictUntil(this.limit - this.pinned - bytes);
    this.pinned += bytes;
    this.mark();
  }

  unpin(bytes: number): void {
    this.pinned -= bytes;
  }

  stats(): PageCacheStats {
    return {
      limitBytes: this.limit,
      bytes: this.cached + this.pinned,
      highWaterBytes: this.highWater,
      hits: this.hits,
      misses: this.misses,
    };
  }

  private evictUntil(target: number): void {
    for (const [hash, page] of this.pages) {
      if (this.cached <= target) return;
      this.pages.delete(hash);
      this.cached -= page.length;
    }
  }

  private mark(): void {
    const bytes = this.cached + this.pinned;
    if (bytes > this.highWater) this.highWater = bytes;
  }
}
