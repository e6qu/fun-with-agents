// A view of one directory of a filesystem as if it were the root. Used to
// mount a workspace directory inside an executor (7.2).

import { WorkspacePath } from '@fwa/core';
import type { EntryInfo, FsError, SyncFs, SyncFsResult } from '@fwa/core';

function inside(prefix: WorkspacePath, path: WorkspacePath): SyncFsResult<WorkspacePath> {
  if (prefix === '/') return { ok: true, value: path };
  const joined = WorkspacePath.parse(path === '/' ? prefix : `${prefix}${path}`);
  return joined.ok ? { ok: true, value: joined.value } : { ok: false, error: { kind: 'InvalidRange', detail: `path too long beneath ${prefix}` } };
}

function outside(prefix: WorkspacePath, path: WorkspacePath): WorkspacePath {
  if (prefix === '/') return path;
  if (path === prefix) return WorkspacePath.root;
  const cut = WorkspacePath.parse(path.slice(prefix.length));
  return cut.ok ? cut.value : path;
}

function mapError(prefix: WorkspacePath, error: FsError): FsError {
  if ('path' in error) return { ...error, path: outside(prefix, error.path) };
  return error;
}

function mapInfo(prefix: WorkspacePath, info: EntryInfo): EntryInfo {
  return { ...info, path: outside(prefix, info.path) };
}

/** `fs`, seen from `prefix` downwards. Paths in results and errors are relative to the new root. */
export function subtreeFs(fs: SyncFs, prefix: WorkspacePath): SyncFs {
  const lift = <T>(result: SyncFsResult<T>): SyncFsResult<T> => (result.ok ? result : { ok: false, error: mapError(prefix, result.error) });
  const at = <T>(path: WorkspacePath, run: (real: WorkspacePath) => SyncFsResult<T>): SyncFsResult<T> => {
    const real = inside(prefix, path);
    return real.ok ? lift(run(real.value)) : real;
  };
  return {
    stat: (path) =>
      at(path, (real) => {
        const result = fs.stat(real);
        return result.ok ? { ok: true, value: mapInfo(prefix, result.value) } : result;
      }),
    list: (path) =>
      at(path, (real) => {
        const result = fs.list(real);
        return result.ok ? { ok: true, value: result.value.map((info) => mapInfo(prefix, info)) } : result;
      }),
    read: (path, offset, length) => at(path, (real) => fs.read(real, offset, length)),
    create: (path, mode) =>
      at(path, (real) => {
        const result = fs.create(real, mode);
        return result.ok ? { ok: true, value: mapInfo(prefix, result.value) } : result;
      }),
    write: (path, offset, data) => at(path, (real) => fs.write(real, offset, data)),
    truncate: (path, size) => at(path, (real) => fs.truncate(real, size)),
    makeDirectory: (path, mode) =>
      at(path, (real) => {
        const result = fs.makeDirectory(real, mode);
        return result.ok ? { ok: true, value: mapInfo(prefix, result.value) } : result;
      }),
    remove: (path) => at(path, (real) => fs.remove(real)),
    rename: (from, to) => {
      const realTo = inside(prefix, to);
      if (!realTo.ok) return realTo;
      return at(from, (real) => fs.rename(real, realTo.value));
    },
    setMode: (path, mode) => at(path, (real) => fs.setMode(real, mode)),
    commit: () => fs.commit(),
  };
}
