// A workspace view held in memory, for tests of what runs against one: files
// by path, directories made as files are put under them.

import { Millis, WorkspacePath } from '@fwa/core';
import type { EntryInfo, FsError, SyncFs, SyncFsResult } from '@fwa/core';

type Node = { readonly kind: 'File'; bytes: Uint8Array; mode: number } | { readonly kind: 'Directory'; mode: number };

const ok = <T>(value: T): SyncFsResult<T> => ({ ok: true, value });
const fail = <T>(error: FsError): SyncFsResult<T> => ({ ok: false, error });

function parent(path: string): string {
  const cut = path.lastIndexOf('/');
  return cut <= 0 ? '/' : path.slice(0, cut);
}

function workspacePath(text: string): WorkspacePath {
  const parsed = WorkspacePath.parse(text);
  if (!parsed.ok) throw new Error(`not a workspace path: ${text}`);
  return parsed.value;
}

const TIME: Millis = (() => {
  const time = 1_700_000_000_000;
  if (!Millis.is(time)) throw new Error('not a time');
  return time;
})();

/** A view with these files in it, text or bytes by absolute path. */
export function memoryFs(files: Readonly<Record<string, string | Uint8Array>>): SyncFs & { readonly text: (path: string) => string | undefined } {
  const nodes = new Map<string, Node>([['/', { kind: 'Directory', mode: 0o755 }]]);
  const ensureDirectory = (path: string): void => {
    if (nodes.has(path)) return;
    ensureDirectory(parent(path));
    nodes.set(path, { kind: 'Directory', mode: 0o755 });
  };
  for (const [path, content] of Object.entries(files)) {
    ensureDirectory(parent(path));
    nodes.set(path, { kind: 'File', bytes: typeof content === 'string' ? new TextEncoder().encode(content) : content, mode: 0o644 });
  }
  const info = (path: WorkspacePath, node: Node): EntryInfo => ({
    path,
    kind: node.kind,
    size: node.kind === 'File' ? node.bytes.length : 0,
    mode: node.mode,
    mtime: TIME,
    content: { kind: 'NoContent' },
  });
  const children = (path: string): string[] => [...nodes.keys()].filter((key) => key !== '/' && parent(key) === path).sort();
  const fs: SyncFs & { readonly text: (path: string) => string | undefined } = {
    stat: (path) => {
      const node = nodes.get(path);
      return node === undefined ? fail({ kind: 'NotFound', path }) : ok(info(path, node));
    },
    list: (path) => {
      const node = nodes.get(path);
      if (node === undefined) return fail({ kind: 'NotFound', path });
      if (node.kind !== 'Directory') return fail({ kind: 'NotADirectory', path });
      return ok(children(path).map((child) => info(workspacePath(child), nodes.get(child) as Node)));
    },
    read: (path, offset, length) => {
      const node = nodes.get(path);
      if (node === undefined) return fail({ kind: 'NotFound', path });
      if (node.kind !== 'File') return fail({ kind: 'NotAFile', path });
      return ok(node.bytes.slice(offset, offset + length));
    },
    create: (path, mode) => {
      if (nodes.has(path)) return fail({ kind: 'AlreadyExists', path });
      const above = nodes.get(parent(path));
      if (above === undefined) return fail({ kind: 'NotFound', path });
      if (above.kind !== 'Directory') return fail({ kind: 'NotADirectory', path });
      const node: Node = { kind: 'File', bytes: new Uint8Array(0), mode };
      nodes.set(path, node);
      return ok(info(path, node));
    },
    write: (path, offset, data) => {
      const node = nodes.get(path);
      if (node === undefined) return fail({ kind: 'NotFound', path });
      if (node.kind !== 'File') return fail({ kind: 'NotAFile', path });
      const size = Math.max(node.bytes.length, offset + data.length);
      const next = new Uint8Array(size);
      next.set(node.bytes);
      next.set(data, offset);
      node.bytes = next;
      return ok(size);
    },
    truncate: (path, size) => {
      const node = nodes.get(path);
      if (node === undefined) return fail({ kind: 'NotFound', path });
      if (node.kind !== 'File') return fail({ kind: 'NotAFile', path });
      const next = new Uint8Array(size);
      next.set(node.bytes.subarray(0, size));
      node.bytes = next;
      return ok(size);
    },
    makeDirectory: (path, mode) => {
      if (nodes.has(path)) return fail({ kind: 'AlreadyExists', path });
      const above = nodes.get(parent(path));
      if (above === undefined) return fail({ kind: 'NotFound', path });
      if (above.kind !== 'Directory') return fail({ kind: 'NotADirectory', path });
      const node: Node = { kind: 'Directory', mode };
      nodes.set(path, node);
      return ok(info(path, node));
    },
    remove: (path) => {
      const node = nodes.get(path);
      if (node === undefined) return fail({ kind: 'NotFound', path });
      if (node.kind === 'Directory' && children(path).length > 0) return fail({ kind: 'DirectoryNotEmpty', path });
      nodes.delete(path);
      return ok(true);
    },
    rename: (from, to) => {
      const node = nodes.get(from);
      if (node === undefined) return fail({ kind: 'NotFound', path: from });
      if (!nodes.has(parent(to))) return fail({ kind: 'NotFound', path: to });
      const moved = [...nodes.entries()].filter(([key]) => key === from || key.startsWith(`${from}/`));
      for (const [key] of moved) nodes.delete(key);
      for (const [key, value] of moved) nodes.set(to + key.slice(from.length), value);
      return ok(true);
    },
    setMode: (path, mode) => {
      const node = nodes.get(path);
      if (node === undefined) return fail({ kind: 'NotFound', path });
      node.mode = mode;
      return ok(true);
    },
    commit: () => undefined,
    text: (path) => {
      const node = nodes.get(path);
      return node === undefined || node.kind !== 'File' ? undefined : new TextDecoder().decode(node.bytes);
    },
  };
  return fs;
}
