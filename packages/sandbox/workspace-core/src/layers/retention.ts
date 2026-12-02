// Which snapshot to merge away next (design 6.3). The snapshots of a chain
// are its sealed layers below the writable top, the base excepted. Merging
// one into the layer above it keeps what every later layer shows and loses
// that point as a place to go back to; the chunks only it held are freed.

import { none, some } from '@fwa/core';
import type { Millis, Option, Retention } from '@fwa/core';

import type { LayerKey } from './layers.ts';

/** One snapshot of a chain, oldest first. */
export interface SnapshotPoint {
  readonly key: LayerKey;
  /** When it was taken: when the layer above it was opened. */
  readonly takenAt: Millis;
  /** Whether it can be merged into the layer above it: that layer is sealed and is its only child. */
  readonly mergeable: boolean;
}

export type MergeReason = 'Thinning' | 'Size';

export interface RetentionMerge {
  readonly key: LayerKey;
  readonly reason: MergeReason;
}

/** The older snapshots: all but the newest `keepRecent`. */
function older<P extends SnapshotPoint>(points: readonly P[], retention: Retention): readonly P[] {
  return points.slice(0, Math.max(0, points.length - retention.keepRecent));
}

/**
 * The next snapshot that thinning merges, if any: going from the oldest, a
 * snapshot taken within `olderEveryMs` of the last one kept goes. One that
 * cannot be merged is kept, and the stretch starts again from it.
 */
export function nextThinning(points: readonly SnapshotPoint[], retention: Retention): Option<RetentionMerge> {
  let kept: Millis | undefined;
  for (const point of older(points, retention)) {
    if (kept !== undefined && point.takenAt - kept < retention.olderEveryMs && point.mergeable) return some({ key: point.key, reason: 'Thinning' });
    kept = point.takenAt;
  }
  return none;
}

/**
 * The next snapshot that the size bound merges, if any: while `heldBytes`,
 * what all of them hold together, is over `maxBytes`, the oldest older one
 * that can be merged goes.
 */
export function nextBySize(points: readonly SnapshotPoint[], heldBytes: number, retention: Retention): Option<RetentionMerge> {
  if (heldBytes <= retention.maxBytes) return none;
  const oldest = older(points, retention).find((point) => point.mergeable);
  return oldest === undefined ? none : some({ key: oldest.key, reason: 'Size' });
}
