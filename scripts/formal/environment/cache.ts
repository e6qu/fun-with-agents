// Drive the actual whole-volume guard. Assign model version numbers from
// the fixture operations independently of the guard and its return value.
import { hashText } from '../../../packages/agent/core/src/index.ts';
import { millis, path } from '../../../packages/agent/core/test/support.ts';
import { compatible } from '../../../packages/hosts/host-node/src/sandbox/environment/checkout-cache.ts';
import type { CachedFile, Visible } from '../../../packages/hosts/host-node/src/sandbox/environment/tree.ts';

const variants = ['same', 'chmod', 'hidden', 'moved', 'directory', 'resized', 'replaced'] as const;

export function observeMounts() {
  const cases = [];
  for (const first of variants) for (const second of variants) {
    const files = new Map<Visible['path'], CachedFile>();
    const visible = new Map<Visible['path'], Visible>();
    const rows = [first, second].map((change, slot) => {
      const key = path('/workspace/' + slot);
      const size = 4 * 1024 * 1024;
      const hash = hashText('original' + slot);
      files.set(key, { slot, hash, size, digest: hashText(key), blocks: [] });
      const file: Visible = { kind: 'File', path: key, content: { kind: 'FileContent', hash }, size, mtime: millis(0), mode: 0o644 };
      const stored = slot + 1;
      switch (change) {
        case 'same':
          visible.set(key, file);
          return stored + ':' + stored;
        case 'chmod':
          visible.set(key, { ...file, mode: 0o755 });
          return stored + ':' + stored;
        case 'hidden':
          return stored + ':-';
        case 'moved': {
          const moved = path('/workspace/new' + slot);
          visible.set(moved, { ...file, path: moved });
          return stored + ':-';
        }
        case 'directory':
          visible.set(key, { ...file, kind: 'Directory', size: 0, content: { kind: 'NoContent' } });
          return stored + ':-';
        case 'resized':
          visible.set(key, { ...file, size: size + 1 });
          return stored + ':' + (stored + 2);
        case 'replaced':
          visible.set(key, { ...file, content: { kind: 'FileContent', hash: hashText('new' + slot) } });
          return stored + ':' + (stored + 4);
      }
    });
    cases.push({ rows: rows.join(','), accepted: compatible(files, visible) });
  }
  return cases;
}
