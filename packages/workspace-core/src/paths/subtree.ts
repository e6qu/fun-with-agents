// A view of one directory of a filesystem as if it were the root. Used to
// mount a workspace directory inside an executor (7.2).

import { none, some, WorkspacePath } from '@fwa/core';
import type { EntryInfo, FsError, Option, SyncFs, SyncFsResult } from '@fwa/core';

function inside(prefix: WorkspacePath, path: WorkspacePath): SyncFsResult<WorkspacePath> {
  if (prefix === '/') return { ok: true, value: path };
  const joined = WorkspacePath.parse(path === '/' ? prefix : `${prefix}${path}`);
  return joined.ok ? { ok: true, value: joined.value } : { ok: false, error: { kind: 'InvalidRange', detail: `path too long beneath ${prefix}` } };
}

/** `path` as a view from `prefix` downwards sees it; none when it is not beneath `prefix`. */
export function beneath(prefix: WorkspacePath, path: WorkspacePath): Option<WorkspacePath> {
  if (!WorkspacePath.within(path, prefix)) return none;
  if (prefix === '/') return some(path);
  if (path === prefix) return some(WorkspacePath.root);
  const cut = WorkspacePath.parse(path.slice(prefix.length));
  if (!cut.ok) throw new Error(`unreachable: ${path} is beneath ${prefix}, yet its rest is not a path`);
  return some(cut.value);
}

function outside(prefix: WorkspacePath, path: WorkspacePath): WorkspacePath {
  const seen = beneath(prefix, path);
  if (seen.kind === 'Some') return seen.value;
  // A filesystem names the parent of a path whose parent is missing. Above
  // the view's root, the view can only name its root.
  if (WorkspacePath.within(prefix, path)) return WorkspacePath.root;
  // Every path the view hands down is beneath its prefix; naming another is a
  // bug in the filesystem below, and passing it on would show what the view hides.
  throw new Error(`a filesystem viewed from ${prefix} named ${path}, which is outside the view`);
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
