import type { WorkspacePath } from '@fwa/core';
import type { CachedFile, Visible } from './tree.ts';

export const MIN_FILE = 4 * 1024 * 1024;

// Limit matching to files authorized in the new checkout. Match unchanged
// paths first, then assign each remaining slot to at most one equal version.
// Keep survivors in physical order so compaction never overwrites a source.
export function planSlots(previous: ReadonlyMap<WorkspacePath, CachedFile>, visible: ReadonlyMap<WorkspacePath, Visible>) {
  const pending = new Map<WorkspacePath, Visible>();
  for (const [path, info] of visible) {
    if (info.kind !== 'File' || info.size < MIN_FILE) continue;
    if (info.content.kind !== 'FileContent') throw new Error('invalid checkout file');
    pending.set(path, info);
  }
  const slots = [...previous].map(([path, file], index) => {
    if (file.slot !== index) throw new Error('invalid Docker cache slot order');
    const info = pending.get(path);
    let target: WorkspacePath | undefined;
    if (info?.content.kind === 'FileContent' && info.size === file.size && info.content.hash === file.hash) {
      target = path;
      pending.delete(path);
    }
    return { path, file, target };
  });
  // At most 64 large files fit in the 256 MiB checkout.
  for (const entry of slots) {
    if (entry.target !== undefined) continue;
    for (const [path, info] of pending) {
      if (info.content.kind !== 'FileContent' || info.content.hash !== entry.file.hash || info.size !== entry.file.size) continue;
      entry.target = path;
      pending.delete(path);
      break;
    }
  }
  return { slots, pending };
}
