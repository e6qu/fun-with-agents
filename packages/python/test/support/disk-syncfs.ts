// A test double for `SyncFs` over a directory on disk, using only synchronous
// `node:fs` calls. Nothing is kept in memory: every call goes to the disk, so a
// test that passes here cannot be relying on a hidden in-memory copy.
//
// It is deliberately strict where the `SyncFs` contract is silent: `rename`
// onto an existing path fails with `AlreadyExists`, and `write` to a missing
// file fails with `NotFound`.

import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmdirSync,
  truncateSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import type { Stats } from 'node:fs';
import { Millis, Sha256, WorkspacePath } from '@fwa/core';
import type { EntryInfo, FsError, SyncFs, SyncFsResult } from '@fwa/core';

const HASH_PIECE = 256 * 1024;

function hostPath(root: string, path: WorkspacePath): string {
  return path === '/' ? root : `${root}${path}`;
}

function child(parent: WorkspacePath, name: string): WorkspacePath {
  const resolved = WorkspacePath.resolve(parent, name);
  if (!resolved.ok) throw new Error(`the disk holds a name the workspace cannot address: ${name}`);
  return resolved.value;
}

function millis(value: number): Millis {
  const whole = Math.max(0, Math.floor(value));
  if (Millis.is(whole)) return whole;
  throw new Error(`not a timestamp: ${value}`);
}

/** Hashes a file through a fixed-size buffer, so even hashing holds no whole file. */
function hashFile(file: string): Sha256 {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(HASH_PIECE);
  const fd = openSync(file, 'r');
  try {
    for (;;) {
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (count === 0) break;
      hash.update(buffer.subarray(0, count));
    }
  } finally {
    closeSync(fd);
  }
  const hex = hash.digest('hex');
  if (Sha256.is(hex)) return hex;
  throw new Error('sha256 produced a malformed digest');
}

function entryInfo(file: string, path: WorkspacePath, stats: Stats): EntryInfo {
  if (stats.isDirectory()) {
    return {
      path,
      kind: 'Directory',
      size: 0,
      mode: stats.mode & 0o7777,
      mtime: millis(stats.mtimeMs),
      content: { kind: 'NoContent' },
    };
  }
  if (!stats.isFile()) throw new Error(`the disk holds something that is neither a file nor a directory: ${file}`);
  return {
    path,
    kind: 'File',
    size: stats.size,
    mode: stats.mode & 0o7777,
    mtime: millis(stats.mtimeMs),
    // Computed when read, so that `stat` does not read the file.
    get content(): EntryInfo['content'] {
      return { kind: 'FileContent', hash: hashFile(file) };
    },
  };
}

function errorCode(cause: unknown): string {
  if (cause instanceof Error && 'code' in cause && typeof cause.code === 'string') return cause.code;
  throw cause;
}

/** Maps a host error to the workspace's error; anything unexpected is rethrown. */
function failure(cause: unknown, path: WorkspacePath): { readonly ok: false; readonly error: FsError } {
  const code = errorCode(cause);
  switch (code) {
    case 'ENOENT':
      return { ok: false, error: { kind: 'NotFound', path } };
    case 'ENOTDIR':
      return { ok: false, error: { kind: 'NotADirectory', path } };
    case 'EISDIR':
      return { ok: false, error: { kind: 'NotAFile', path } };
    case 'EEXIST':
      return { ok: false, error: { kind: 'AlreadyExists', path } };
    case 'ENOTEMPTY':
      return { ok: false, error: { kind: 'DirectoryNotEmpty', path } };
    default:
      throw cause;
  }
}

function attempt<T>(path: WorkspacePath, action: () => T): SyncFsResult<T> {
  try {
    return { ok: true, value: action() };
  } catch (cause) {
    return failure(cause, path);
  }
}

export interface DiskSyncFs {
  readonly fs: SyncFs;
  /** How many times `commit` has been called. */
  readonly commits: () => number;
}

export function createDiskSyncFs(root: string): DiskSyncFs {
  let commits = 0;
  const fs: SyncFs = {
    stat: (path) => attempt(path, () => entryInfo(hostPath(root, path), path, lstatSync(hostPath(root, path)))),
    list: (path) =>
      attempt(path, () => {
        const names = readdirSync(hostPath(root, path));
        names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        return names.map((name) => {
          const at = child(path, name);
          return entryInfo(hostPath(root, at), at, lstatSync(hostPath(root, at)));
        });
      }),
    read: (path, offset, length) =>
      attempt(path, () => {
        const fd = openSync(hostPath(root, path), 'r');
        try {
          if (!fstatSync(fd).isFile()) throw Object.assign(new Error('is a directory'), { code: 'EISDIR' });
          const buffer = new Uint8Array(length);
          let filled = 0;
          while (filled < length) {
            const count = readSync(fd, buffer, filled, length - filled, offset + filled);
            if (count === 0) break;
            filled += count;
          }
          return buffer.subarray(0, filled);
        } finally {
          closeSync(fd);
        }
      }),
    create: (path, mode) =>
      attempt(path, () => {
        const file = hostPath(root, path);
        closeSync(openSync(file, 'wx', mode));
        return entryInfo(file, path, lstatSync(file));
      }),
    write: (path, offset, data) =>
      attempt(path, () => {
        const fd = openSync(hostPath(root, path), 'r+');
        try {
          let written = 0;
          while (written < data.length) {
            written += writeSync(fd, data, written, data.length - written, offset + written);
          }
          return fstatSync(fd).size;
        } finally {
          closeSync(fd);
        }
      }),
    truncate: (path, size) =>
      attempt(path, () => {
        truncateSync(hostPath(root, path), size);
        return size;
      }),
    makeDirectory: (path, mode) =>
      attempt(path, () => {
        const file = hostPath(root, path);
        mkdirSync(file, { mode });
        return entryInfo(file, path, lstatSync(file));
      }),
    remove: (path) =>
      attempt(path, (): true => {
        const file = hostPath(root, path);
        if (lstatSync(file).isDirectory()) rmdirSync(file);
        else unlinkSync(file);
        return true;
      }),
    rename: (from, to) => {
      const target = attempt(to, () => lstatSync(hostPath(root, to)));
      if (target.ok) return { ok: false, error: { kind: 'AlreadyExists', path: to } };
      if (target.error.kind !== 'NotFound') return target;
      return attempt(from, (): true => {
        renameSync(hostPath(root, from), hostPath(root, to));
        return true;
      });
    },
    setMode: (path, mode) =>
      attempt(path, (): true => {
        chmodSync(hostPath(root, path), mode);
        return true;
      }),
    commit: () => {
      commits += 1;
    },
  };
  return { fs, commits: () => commits };
}

/** What a run asked of a `SyncFs`, for the measurements. */
export interface SyncFsTally {
  readonly calls: { readonly [operation in keyof SyncFs]: number };
  readonly readBytes: number;
  readonly largestRead: number;
  readonly writeBytes: number;
}

export interface CountingSyncFs {
  readonly fs: SyncFs;
  readonly tally: () => SyncFsTally;
}

/** Wraps a `SyncFs` and counts the calls made through it. */
export function countingSyncFs(inner: SyncFs): CountingSyncFs {
  const calls = {
    stat: 0,
    list: 0,
    read: 0,
    create: 0,
    write: 0,
    truncate: 0,
    makeDirectory: 0,
    remove: 0,
    rename: 0,
    setMode: 0,
    commit: 0,
  };
  let readBytes = 0;
  let largestRead = 0;
  let writeBytes = 0;
  const fs: SyncFs = {
    stat: (path) => {
      calls.stat += 1;
      return inner.stat(path);
    },
    list: (path) => {
      calls.list += 1;
      return inner.list(path);
    },
    read: (path, offset, length) => {
      calls.read += 1;
      const result = inner.read(path, offset, length);
      if (result.ok) {
        readBytes += result.value.length;
        largestRead = Math.max(largestRead, result.value.length);
      }
      return result;
    },
    create: (path, mode) => {
      calls.create += 1;
      return inner.create(path, mode);
    },
    write: (path, offset, data) => {
      calls.write += 1;
      writeBytes += data.length;
      return inner.write(path, offset, data);
    },
    truncate: (path, size) => {
      calls.truncate += 1;
      return inner.truncate(path, size);
    },
    makeDirectory: (path, mode) => {
      calls.makeDirectory += 1;
      return inner.makeDirectory(path, mode);
    },
    remove: (path) => {
      calls.remove += 1;
      return inner.remove(path);
    },
    rename: (from, to) => {
      calls.rename += 1;
      return inner.rename(from, to);
    },
    setMode: (path, mode) => {
      calls.setMode += 1;
      return inner.setMode(path, mode);
    },
    commit: () => {
      calls.commit += 1;
      inner.commit();
    },
  };
  return { fs, tally: () => ({ calls: { ...calls }, readBytes, largestRead, writeBytes }) };
}
