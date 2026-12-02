// Bytes written through `SyncFs` and not yet chunked (6.2). An executor
// writes in small pieces at offsets; chunking each piece as it came would
// re-chunk the same stretch of a file over and over. So the pieces wait here,
// as runs of bytes per file, until the budget fills, a commit, or an
// operation that needs the stored chunk list; then each file is chunked again
// around what changed (`rechunk` in workspace-core).
//
// What waits is counted against the page cache's limit (S1).

import type { LayerKey, Span } from '@fwa/workspace-core';
import type { WorkspacePath } from '@fwa/core';

/** Bytes `[start, start + length)` of a file. `buffer` may be longer than `length`, to take appends. */
export interface Run {
  readonly start: number;
  length: number;
  buffer: Uint8Array;
}

export interface PendingFile {
  readonly layer: LayerKey;
  readonly path: WorkspacePath;
  /** In order of `start`, apart: no two overlap. Two may touch. */
  readonly runs: Run[];
}

function fileKey(layer: LayerKey, path: WorkspacePath): string {
  return `${layer}:${path}`;
}

/** Copies the parts of `runs` that fall in `[offset, offset + out.length)` into `out`. */
export function overlay(runs: readonly Run[], offset: number, out: Uint8Array): void {
  const end = offset + out.length;
  for (const run of runs) {
    const from = Math.max(offset, run.start);
    const to = Math.min(end, run.start + run.length);
    if (from >= to) continue;
    out.set(run.buffer.subarray(from - run.start, to - run.start), from - offset);
  }
}

export function runSpans(runs: readonly Run[]): readonly Span[] {
  return runs.map((run) => ({ start: run.start, end: run.start + run.length }));
}

export class PendingWrites {
  private readonly files = new Map<string, PendingFile>();
  /** Bytes the runs' buffers take. */
  private held = 0;

  get bytes(): number {
    return this.held;
  }

  get size(): number {
    return this.files.size;
  }

  get(layer: LayerKey, path: WorkspacePath): PendingFile | undefined {
    return this.files.get(fileKey(layer, path));
  }

  /** Marks a file as needing to be chunked again even with no bytes written: it grew. */
  touch(layer: LayerKey, path: WorkspacePath): PendingFile {
    const key = fileKey(layer, path);
    const found = this.files.get(key);
    if (found !== undefined) return found;
    const file: PendingFile = { layer, path, runs: [] };
    this.files.set(key, file);
    return file;
  }

  /**
   * Adds bytes written at `offset`, over whatever waited there. Returns how
   * many more bytes are now held, for the caller to count against its budget.
   */
  add(layer: LayerKey, path: WorkspacePath, offset: number, data: Uint8Array): number {
    const before = this.held;
    const runs = this.touch(layer, path).runs;
    const end = offset + data.length;
    // The runs that overlap or touch the new bytes: they become one.
    let first = 0;
    while (first < runs.length && (runs[first]?.start ?? 0) + (runs[first]?.length ?? 0) < offset) first++;
    let last = first;
    while (last < runs.length && (runs[last]?.start ?? 0) <= end) last++;
    const touched = runs.slice(first, last);
    const only = touched[0];
    if (touched.length === 1 && only !== undefined && only.start <= offset && end <= only.start + only.buffer.length) {
      // Within one run, or an append it has room for: written in place.
      only.buffer.set(data, offset - only.start);
      only.length = Math.max(only.length, end - only.start);
      return 0;
    }
    const start = Math.min(offset, only?.start ?? offset);
    const stop = Math.max(end, ...touched.map((run) => run.start + run.length));
    // Room to grow: a file written by appends takes amortized copies, not one per write.
    const capacity = touched.length === 1 && offset >= start ? Math.max(stop - start, 2 * (only?.buffer.length ?? 0)) : stop - start;
    const buffer = new Uint8Array(capacity);
    for (const run of touched) {
      buffer.set(run.buffer.subarray(0, run.length), run.start - start);
      this.held -= run.buffer.length;
    }
    buffer.set(data, offset - start);
    runs.splice(first, touched.length, { start, length: stop - start, buffer });
    this.held += buffer.length;
    return this.held - before;
  }

  /** Takes a file's runs away: it is being chunked. Returns how many bytes that frees. */
  take(layer: LayerKey, path: WorkspacePath): { readonly file: PendingFile | undefined; readonly freed: number } {
    const key = fileKey(layer, path);
    const file = this.files.get(key);
    if (file === undefined) return { file: undefined, freed: 0 };
    this.files.delete(key);
    const freed = file.runs.reduce((sum, run) => sum + run.buffer.length, 0);
    this.held -= freed;
    return { file, freed };
  }

  /** Every file waiting, oldest first. */
  all(): readonly PendingFile[] {
    return [...this.files.values()];
  }
}
