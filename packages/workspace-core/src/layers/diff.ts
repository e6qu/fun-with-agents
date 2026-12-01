// Diff between a layer and an ancestor, and merge planning. The shell resolves
// each candidate path against both chains and hands the two states over.

import { isNonEmpty } from '@fwa/core';
import type { FileChange, Millis, NonEmptyArray, Sha256, WorkspacePath } from '@fwa/core';

import type { LayerKey, Resolved } from './layers.ts';
import { ancestorsOf, comparePaths } from '../paths/paths.ts';

/** A path's state with its content hash known. */
export type PathState = Resolved<Sha256>;

export interface PathChange {
  readonly path: WorkspacePath;
  readonly before: PathState;
  readonly after: PathState;
}

/** True when two states show the same thing. Modification time is not content. */
export function sameState(a: PathState, b: PathState): boolean {
  if (a.kind === 'Absent' || b.kind === 'Absent') return a.kind === b.kind;
  if (a.node.kind === 'Directory') return b.node.kind === 'Directory' && a.node.mode === b.node.mode;
  return b.node.kind === 'File' && a.node.hash === b.node.hash && a.node.mode === b.node.mode;
}

/** The changes among `candidates`, in path order. Paths whose state is the same on both sides are dropped. */
export function computeDiff(candidates: readonly PathChange[]): readonly PathChange[] {
  return candidates
    .filter((candidate) => !sameState(candidate.before, candidate.after))
    .sort((a, b) => comparePaths(a.path, b.path));
}

/** A change as reported to the agent. A directory whose mode alone changed has no report. */
export function fileChanges(change: PathChange): readonly FileChange[] {
  const { path, before, after } = change;
  const out: FileChange[] = [];
  if (before.kind === 'Present' && after.kind === 'Present') {
    if (before.node.kind === 'File' && after.node.kind === 'File') {
      return [{ kind: 'Modified', path, before: before.node.hash, after: after.node.hash }];
    }
    if (before.node.kind === 'Directory' && after.node.kind === 'Directory') return [];
  }
  if (before.kind === 'Present') {
    out.push(
      before.node.kind === 'File'
        ? { kind: 'Removed', path, before: before.node.hash }
        : { kind: 'DirectoryRemoved', path },
    );
  }
  if (after.kind === 'Present') {
    out.push(
      after.node.kind === 'File' ? { kind: 'Added', path, hash: after.node.hash } : { kind: 'DirectoryAdded', path },
    );
  }
  return out;
}

export type MergeStep =
  /** Give `path` the file that layer `from` holds for it: its row and its chunk list. */
  | { readonly kind: 'PutFile'; readonly path: WorkspacePath; readonly from: LayerKey }
  | { readonly kind: 'PutDirectory'; readonly path: WorkspacePath; readonly mode: number; readonly mtime: Millis }
  | { readonly kind: 'Remove'; readonly path: WorkspacePath };

export type MergePlan =
  | { readonly kind: 'Conflict'; readonly paths: NonEmptyArray<WorkspacePath> }
  | { readonly kind: 'Apply'; readonly steps: readonly MergeStep[]; readonly changes: readonly FileChange[] };

function isDirectory(state: PathState): boolean {
  return state.kind === 'Present' && state.node.kind === 'Directory';
}

function byPath(changes: readonly PathChange[]): ReadonlyMap<WorkspacePath, PathChange> {
  const map = new Map<WorkspacePath, PathChange>();
  for (const change of changes) map.set(change.path, change);
  return map;
}

/** Paths in `mine` that end up present although `theirs` took away a directory above them. */
function orphaned(mine: readonly PathChange[], theirs: ReadonlyMap<WorkspacePath, PathChange>): WorkspacePath[] {
  const out: WorkspacePath[] = [];
  for (const change of mine) {
    if (change.after.kind === 'Absent') continue;
    for (const ancestor of ancestorsOf(change.path)) {
      const other = theirs.get(ancestor);
      if (other !== undefined && !isDirectory(other.after)) {
        out.push(change.path);
        break;
      }
    }
  }
  return out;
}

/**
 * Plans applying the child's changes to the layer it merges into. Both lists
 * are diffs against the fork point. A path conflicts when both sides changed
 * it and ended up different, or when one side left something beneath a
 * directory the other side removed or replaced. Any conflict fails the whole
 * merge (6.2): the plan is then the conflicting paths and nothing else.
 */
export function planMerge(child: readonly PathChange[], into: readonly PathChange[]): MergePlan {
  const childByPath = byPath(child);
  const intoByPath = byPath(into);
  const conflicts = new Set<WorkspacePath>();
  for (const change of child) {
    const other = intoByPath.get(change.path);
    if (other !== undefined && !sameState(change.after, other.after)) conflicts.add(change.path);
  }
  for (const path of orphaned(child, intoByPath)) conflicts.add(path);
  for (const path of orphaned(into, childByPath)) conflicts.add(path);

  const conflictPaths = [...conflicts].sort(comparePaths);
  if (isNonEmpty(conflictPaths)) return { kind: 'Conflict', paths: conflictPaths };

  const steps: MergeStep[] = [];
  const changes: FileChange[] = [];
  const ordered = [...child].sort((a, b) => comparePaths(a.path, b.path));
  for (const change of ordered) {
    // Both sides made the same change: the target already has it.
    if (intoByPath.has(change.path)) continue;
    const { path, after } = change;
    if (after.kind === 'Absent') steps.push({ kind: 'Remove', path });
    else if (after.node.kind === 'Directory') {
      steps.push({ kind: 'PutDirectory', path, mode: after.node.mode, mtime: after.node.mtime });
    } else steps.push({ kind: 'PutFile', path, from: after.layer });
    changes.push(...fileChanges(change));
  }
  return { kind: 'Apply', steps, changes };
}
