// The file tree of an agent's workspace (design 5.1 `ui-web`, 21.4), as pure
// functions: the name an entry is shown by, which pieces of a file to read to
// show it, and how its bytes are shown. Nothing here writes, and nothing in
// the client does.

import { utf8Decode } from '@fwa/core';
import type { ActorId, DirectoryState } from '@fwa/core';

/**
 * Whether the Files tab reads a workspace for `conversation`: the session
 * directory and a workflow have none of their own. A conversation the page's
 * graph does not hold yet, such as a child spawned a moment ago, is read: the
 * server knows it, and says so if it has no workspace.
 */
export function workspaceOf(graph: DirectoryState, directory: ActorId, conversation: ActorId): 'Read' | 'Directory' | 'Workflow' {
  if (conversation === directory) return 'Directory';
  const entry = graph.conversations.find((candidate) => candidate.id === conversation);
  return entry !== undefined && entry.conversation === 'Workflow' ? 'Workflow' : 'Read';
}

/** The most bytes of one file a client reads to show it. A larger file is shown in part, and says so. */
export const SHOWN_FILE_BYTES = 1024 * 1024;

/** The last segment of a workspace path; the root is `/`. */
export function entryName(path: string): string {
  if (path === '/') return '/';
  const cut = path.lastIndexOf('/');
  return path.slice(cut + 1);
}

/** The offset of the next piece to read of a file of `size` bytes, after `held` bytes; none when enough is held. */
export function nextPiece(held: number, size: number): { readonly kind: 'None' } | { readonly kind: 'Some'; readonly offset: number; readonly length: number } {
  const wanted = Math.min(size, SHOWN_FILE_BYTES);
  if (held >= wanted) return { kind: 'None' };
  return { kind: 'Some', offset: held, length: wanted - held };
}

export type ShownFile =
  | { readonly kind: 'Text'; readonly text: string; readonly size: number; readonly partial: boolean }
  | { readonly kind: 'Binary'; readonly size: number };

/**
 * How a file's first bytes are shown: as text when they are UTF-8, as a
 * statement of its size when they are not. A file cut at the limit may end in
 * the middle of a character; that character is left out.
 */
export function showFile(bytes: Uint8Array, size: number): ShownFile {
  const partial = bytes.length < size;
  for (let cut = 0; cut <= (partial ? 3 : 0) && cut <= bytes.length; cut += 1) {
    const decoded = utf8Decode(bytes.subarray(0, bytes.length - cut));
    if (decoded.kind === 'Text' && !decoded.text.includes('\u0000')) return { kind: 'Text', text: decoded.text, size, partial };
  }
  return { kind: 'Binary', size };
}

/** A size as a person reads it. */
export function describeSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}
