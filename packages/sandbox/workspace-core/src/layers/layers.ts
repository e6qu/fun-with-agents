// Layer-chain resolution. The imperative shell fetches the rows a path has in
// the layers of a chain; these functions decide what is visible, what a
// removal must write, and how an over-long chain is squashed.

import { none, some } from '@fwa/core';
import type { Brand, Millis, Option, WorkspacePath } from '@fwa/core';

/** The storage key of a layer: where its rows live. Distinct from the public `LayerId`. */
export type LayerKey = Brand<number, 'LayerKey'>;

export const LayerKey = {
  is: (value: number): value is LayerKey => Number.isSafeInteger(value) && value > 0,
};

/**
 * What a layer records for a path. `H` is how much is known about a file's
 * content hash: the shell stores it lazily, diffs need it present.
 */
export type StoredState<H> =
  | { readonly kind: 'Tombstone' }
  | { readonly kind: 'Directory'; readonly mode: number; readonly mtime: Millis }
  | { readonly kind: 'File'; readonly mode: number; readonly size: number; readonly mtime: Millis; readonly hash: H };

export type Node<H> = Exclude<StoredState<H>, { readonly kind: 'Tombstone' }>;

export interface StoredEntry<H> {
  readonly layer: LayerKey;
  readonly path: WorkspacePath;
  readonly state: StoredState<H>;
}

/** What a chain shows at a path, and which layer's row says so. */
export type Resolved<H> =
  | { readonly kind: 'Absent' }
  | { readonly kind: 'Present'; readonly layer: LayerKey; readonly node: Node<H> };

const absent: Resolved<never> = { kind: 'Absent' };

/**
 * Lookup walks the chain from the top (6.2). `chain` lists layers top first;
 * `rows` are the rows of one path, in any order. Rows of layers outside the
 * chain are ignored, so the same rows resolve against an ancestor's chain too.
 */
export function resolveEntry<H>(chain: readonly LayerKey[], rows: readonly StoredEntry<H>[]): Resolved<H> {
  for (const layer of chain) {
    for (const row of rows) {
      if (row.layer !== layer) continue;
      if (row.state.kind === 'Tombstone') return absent;
      return { kind: 'Present', layer, node: row.state };
    }
  }
  return absent;
}

/** The topmost layer of `chain` that records anything for the path, a tombstone included. */
export function owningLayer<H>(chain: readonly LayerKey[], rows: readonly StoredEntry<H>[]): Option<LayerKey> {
  for (const layer of chain) if (rows.some((row) => row.layer === layer)) return some(layer);
  return none;
}

export type RemovalStep =
  /** Nothing below shows the path: the top layer's row is simply deleted. */
  | { readonly kind: 'DeleteRow' }
  /** A layer below still shows the path: the top layer hides it. */
  | { readonly kind: 'WriteTombstone' };

/** How to make a path absent in the top layer of `chain`. */
export function planRemoval<H>(chain: readonly LayerKey[], rows: readonly StoredEntry<H>[]): RemovalStep {
  const below = resolveEntry(chain.slice(1), rows);
  return below.kind === 'Present' ? { kind: 'WriteTombstone' } : { kind: 'DeleteRow' };
}

export interface VisibleEntry<H> {
  readonly path: WorkspacePath;
  readonly layer: LayerKey;
  readonly node: Node<H>;
}

export interface ListingPage<H> {
  readonly visible: readonly VisibleEntry<H>[];
  readonly next: { readonly kind: 'Done' } | { readonly kind: 'More'; readonly after: WorkspacePath };
}

/**
 * Folds one page of a directory listing. `rows` hold the rows of the chain's
 * layers in path order, at most `limit` of them. A full page may have cut the
 * last path's rows short, so that path is left for the next page.
 */
export function foldListing<H>(
  chain: readonly LayerKey[],
  rows: readonly StoredEntry<H>[],
  limit: number,
): ListingPage<H> {
  const groups: StoredEntry<H>[][] = [];
  let current: StoredEntry<H>[] = [];
  for (const row of rows) {
    const first = current[0];
    if (first !== undefined && first.path !== row.path) {
      groups.push(current);
      current = [];
    }
    current.push(row);
  }
  if (current.length > 0) groups.push(current);

  const full = rows.length >= limit;
  const complete = full ? groups.slice(0, -1) : groups;
  const visible: VisibleEntry<H>[] = [];
  for (const group of complete) {
    const first = group[0];
    if (first === undefined) continue;
    const resolved = resolveEntry(chain, group);
    if (resolved.kind === 'Present') visible.push({ path: first.path, layer: resolved.layer, node: resolved.node });
  }
  if (!full) return { visible, next: { kind: 'Done' } };
  const last = complete[complete.length - 1]?.[0];
  if (last === undefined) throw new Error('listing page limit is not larger than the layer chain');
  return { visible, next: { kind: 'More', after: last.path } };
}

/** One layer of a chain, as far as layer operations need to know it. */
export interface LayerShape {
  readonly key: LayerKey;
  readonly sealed: boolean;
  /** How many layers have this one as their parent. */
  readonly children: number;
}

/** The nearest layer two chains share. Both are listed top first. */
export function commonAncestor(a: readonly LayerKey[], b: readonly LayerKey[]): Option<LayerKey> {
  for (const key of a) if (b.includes(key)) return some(key);
  return none;
}

export interface SquashMerge {
  /** The layer whose rows move down. Its identity survives; its storage does not. */
  readonly upper: LayerKey;
  /** The parent that receives them. Its storage survives; its identity does not. */
  readonly lower: LayerKey;
}

export type SquashPlan =
  | { readonly kind: 'Fits' }
  | { readonly kind: 'Squash'; readonly merges: readonly SquashMerge[] }
  /** Too deep, and every candidate is a layer other layers fork from. */
  | { readonly kind: 'Blocked'; readonly by: LayerKey; readonly depth: number };

/**
 * A chain longer than `maxDepth` is squashed (6.2). `chain` is top first. A
 * sealed layer is merged into its sealed parent only when the parent has no
 * other child, so no layer's view changes. The oldest layers go first, which
 * keeps the most recent snapshots distinct.
 */
export function planSquash(chain: readonly LayerShape[], maxDepth: number): SquashPlan {
  if (chain.length <= maxDepth) return { kind: 'Fits' };
  let nodes: readonly LayerShape[] = [...chain].reverse();
  const merges: SquashMerge[] = [];
  while (nodes.length > maxDepth) {
    let found = -1;
    for (let i = 0; i + 1 < nodes.length; i++) {
      const lower = nodes[i];
      const upper = nodes[i + 1];
      if (lower === undefined || upper === undefined) continue;
      if (lower.sealed && upper.sealed && lower.children === 1) {
        found = i;
        break;
      }
    }
    const lower = nodes[found];
    const upper = nodes[found + 1];
    if (found < 0 || lower === undefined || upper === undefined) {
      const fork = nodes.find((node) => node.sealed && node.children > 1) ?? nodes[0];
      if (fork === undefined) throw new Error('cannot squash an empty chain');
      return { kind: 'Blocked', by: fork.key, depth: chain.length };
    }
    merges.push({ upper: upper.key, lower: lower.key });
    const merged: LayerShape = { key: lower.key, sealed: true, children: upper.children };
    nodes = [...nodes.slice(0, found), merged, ...nodes.slice(found + 2)];
  }
  return { kind: 'Squash', merges };
}

export type RewindPlan =
  /** Layers to drop, top first. */
  | { readonly kind: 'Drop'; readonly layers: readonly LayerKey[] }
  | { readonly kind: 'NotAnAncestor' }
  /** Dropping would take away a layer that something else is built on. */
  | { readonly kind: 'HasChildren'; readonly layer: LayerKey };

/** Rewind drops the top of `chain` and every layer above `to`. `chain` is top first. */
export function planRewind(chain: readonly LayerShape[], to: LayerKey): RewindPlan {
  const index = chain.findIndex((layer) => layer.key === to);
  if (index < 1) return { kind: 'NotAnAncestor' };
  const dropped = chain.slice(0, index);
  for (const [position, layer] of dropped.entries()) {
    const allowed = position === 0 ? 0 : 1;
    if (layer.children > allowed) return { kind: 'HasChildren', layer: layer.key };
  }
  return { kind: 'Drop', layers: dropped.map((layer) => layer.key) };
}

export type SharedRewindPlan =
  /**
   * `dropped`, top first, go; `kept` stay in the database, off the tree's
   * chain, because something else is built on them. Neither includes `to`.
   */
  | { readonly kind: 'Restore'; readonly dropped: readonly LayerKey[]; readonly kept: readonly LayerKey[] }
  | { readonly kind: 'NotAnAncestor' };

/**
 * The rewind of a sandbox's shared working tree (section 28): it is never
 * refused because another session's subagent forked from a layer above `to`.
 * The tree moves back to `to` all the same; from the top down, each layer
 * above `to` that nothing else is built on is dropped, and from the first one
 * that has another child, it and the layers below it stay where they are for
 * what was forked from them. `chain` is top first.
 */
export function planSharedRewind(chain: readonly LayerShape[], to: LayerKey): SharedRewindPlan {
  const index = chain.findIndex((layer) => layer.key === to);
  if (index < 1) return { kind: 'NotAnAncestor' };
  const above = chain.slice(0, index);
  const firstKept = above.findIndex((layer, position) => layer.children > (position === 0 ? 0 : 1));
  const cut = firstKept < 0 ? above.length : firstKept;
  return { kind: 'Restore', dropped: above.slice(0, cut).map((layer) => layer.key), kept: above.slice(cut).map((layer) => layer.key) };
}
