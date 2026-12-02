// Read before write (PJ5, 30.3): an agent may change an existing file only as
// it last saw it. What it saw is folded from its own log: the content each
// read showed it and each of its own writes left. A change it did not see (a
// command it ran, a merge, another agent, a hook) leaves the record stale, so
// the workspace refuses the next write until the agent reads the file again.
// The decision is made here, from the log; the workspace only compares the
// hash it is given with the file, in the same transaction as the write.

import type { EventSeq, WorkspacePath } from '../base/brand.ts';
import type { FileRecord } from '../agent/state.ts';
import type { FileChange, FileSeen, PathGuard, WriteGuard } from '../domain/workspace.ts';

/** The guard a write of `path` carries: what this agent last saw of it, or that it saw nothing. */
export function guardFor(files: readonly FileRecord[], path: WorkspacePath): WriteGuard {
  const record = files.find((file) => file.path === path);
  return record === undefined ? { kind: 'Unread' } : { kind: 'ReadAs', hash: record.hash };
}

export function guardsFor(files: readonly FileRecord[], paths: readonly WorkspacePath[]): readonly PathGuard[] {
  return paths.map((path) => ({ path, guard: guardFor(files, path) }));
}

/**
 * The records after a call: what it showed the agent (`seen`) is now what the
 * agent knows; any other change it made to a file the agent knew is noted
 * against the call, so a refusal can say what changed the file.
 */
export function recordFiles(
  files: readonly FileRecord[],
  seen: readonly FileSeen[],
  changes: readonly FileChange[],
  tool: string,
  seq: EventSeq,
): readonly FileRecord[] {
  const seenPaths = new Set<string>(seen.map((file) => file.path));
  let next: FileRecord[] = files.filter((file) => !seenPaths.has(file.path));
  for (const change of changes) {
    if (seenPaths.has(change.path)) continue;
    if (change.kind === 'Removed' || change.kind === 'DirectoryRemoved') {
      next = next.filter((file) => file.path !== change.path && !file.path.startsWith(`${change.path}/`));
      continue;
    }
    if (change.kind !== 'Modified' && change.kind !== 'Added') continue;
    const after = change.kind === 'Modified' ? change.after : change.hash;
    next = next.map((file) =>
      file.path === change.path && file.hash !== after ? { ...file, changed: { kind: 'ChangedBy', tool, seq } } : file,
    );
  }
  for (const file of seen) next.push({ path: file.path, hash: file.hash, changed: { kind: 'NotChanged' } });
  return next;
}

/** What the agent's own record says changed a file, for the refusal the model reads. */
export function describeStaleRecord(files: readonly FileRecord[], path: WorkspacePath): string {
  const record = files.find((file) => file.path === path);
  if (record !== undefined && record.changed.kind === 'ChangedBy') {
    return `your own \`${record.changed.tool}\` call (event ${record.changed.seq}) changed it after you read it`;
  }
  return 'it was changed outside this agent (another agent in the same workspace, a merge, or a hook) after you read it';
}
