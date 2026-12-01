// Shared by mounts.test.ts and its helper process: what a mount is to hold,
// and the calls a host makes to bring it to a workspace a bounded piece at a
// time.

import { WorkspacePath } from '@fwa/core';
import { MOUNT_PIECE_BYTES } from '@fwa/workspace-core';
import type { MountPiece, WorkspaceFs } from '../src/index.ts';

export function path(text: string): WorkspacePath {
  if (WorkspacePath.is(text)) return text;
  throw new Error(`not a path: ${text}`);
}

export const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

export interface Tree {
  readonly path: WorkspacePath;
  readonly directories: readonly WorkspacePath[];
  readonly files: readonly { readonly path: WorkspacePath; readonly bytes: Uint8Array }[];
}

export function tree(root: string, files: { readonly [path: string]: string | Uint8Array }, directories: readonly string[] = []): Tree {
  return {
    path: path(root),
    directories: directories.map(path),
    files: Object.entries(files).map(([name, content]) => ({ path: path(name), bytes: typeof content === 'string' ? bytes(content) : content })),
  };
}

/** One file as the pieces a host sends it in: none larger than a request may bring. */
export function pieces(file: Tree['files'][number]): MountPiece[] {
  const out: MountPiece[] = [];
  let offset = 0;
  for (; file.bytes.length - offset > MOUNT_PIECE_BYTES; offset += MOUNT_PIECE_BYTES) {
    out.push({ path: file.path, offset, bytes: file.bytes.subarray(offset, offset + MOUNT_PIECE_BYTES), end: 'More' });
  }
  out.push({ path: file.path, offset, bytes: file.bytes.subarray(offset), end: 'Last' });
  return out;
}

/** Stages the trees, each piece in a request of its own. Returns how many requests brought content. */
export function stage(fs: WorkspaceFs, trees: readonly Tree[]): number {
  fs.stageMounts(trees.map((mount) => ({ path: mount.path, directories: mount.directories })));
  let requests = 0;
  for (const mount of trees) {
    for (const file of mount.files) {
      for (const piece of pieces(file)) {
        fs.stageFiles([piece]);
        requests += 1;
      }
    }
  }
  return requests;
}

export function replace(fs: WorkspaceFs, trees: readonly Tree[]): void {
  stage(fs, trees);
  fs.commitMounts();
}

/** Larger than one request may bring, and not a whole number of chunks. */
export const LARGE = new Uint8Array(MOUNT_PIECE_BYTES + 700_000).fill(66);

export const NEW_TREES: readonly Tree[] = [
  tree('/self', { '/self/manifest.json': 'new manifest', '/self/src/a.ts': 'new a', '/self/src/added/b.ts': LARGE }, ['/self/runtime']),
  tree('/tools', { '/tools/new.d.ts': 'new stub' }),
];
