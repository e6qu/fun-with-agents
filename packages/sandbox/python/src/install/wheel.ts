// Unpacks a wheel into a `SyncFs` (requirement S10: packages are installed by
// the host, never by code in the sandbox). The wheel's bytes are checked
// against the hash from `pyodide-lock.json` before anything is written, and
// each file is written piece by piece as it is inflated.

import { bytesEqual, err, hashBytes, ok, WorkspacePath } from '@fwa/core';
import type { FsError, Result, Sha256, SyncFs } from '@fwa/core';
import { extractZipEntry, readZipDirectory } from './zip.ts';
import type { ZipEntry, ZipError } from './zip.ts';

export type WheelInstallError =
  | { readonly kind: 'HashMismatch'; readonly expected: Sha256; readonly found: Sha256 }
  | { readonly kind: 'Archive'; readonly error: ZipError }
  /** An entry whose name is absolute, climbs out of the target, or cannot be a workspace path. */
  | { readonly kind: 'UnsafeEntryName'; readonly name: string }
  | { readonly kind: 'Filesystem'; readonly error: FsError };

export interface WheelInstallation {
  readonly files: number;
  readonly directories: number;
  readonly bytes: number;
}

export interface WheelInstallOptions {
  readonly wheel: Uint8Array;
  /** The hash the lock file gives for this wheel. */
  readonly sha256: Sha256;
  /** The tree to unpack into; its root is the install directory, such as `site-packages`. */
  readonly target: SyncFs;
}

// A file whose wheel records no permissions is an ordinary one: readable, not executable.
const DEFAULT_FILE_MODE = 0o644;
const DIRECTORY_MODE = 0o755;

function entryPath(entry: ZipEntry): Result<WorkspacePath, WheelInstallError> {
  const name = entry.kind === 'Directory' ? entry.name.slice(0, -1) : entry.name;
  const unsafe: Result<WorkspacePath, WheelInstallError> = err({ kind: 'UnsafeEntryName', name: entry.name });
  if (name === '' || name.startsWith('/') || name.includes('\\')) return unsafe;
  const segments = name.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return unsafe;
  const resolved = WorkspacePath.resolve(WorkspacePath.root, name);
  return resolved.ok ? ok(resolved.value) : unsafe;
}

/** Every path an unpacking of a wheel may have made, relative to its target: what to clear after a failed one. */
export interface WheelPaths {
  readonly files: readonly WorkspacePath[];
  /** Deepest first, so that each is emptied before its parent is tried. */
  readonly directories: readonly WorkspacePath[];
}

/**
 * The paths `installWheel` makes for `wheel`. An entry with an unsafe name is
 * left out: the install stops there, before writing it.
 */
export function wheelPaths(wheel: Uint8Array): Result<WheelPaths, ZipError> {
  const directory = readZipDirectory(wheel);
  if (!directory.ok) return directory;
  const files: WorkspacePath[] = [];
  const directories = new Set<WorkspacePath>();
  const addAncestors = (path: WorkspacePath): void => {
    for (let at = path; at !== WorkspacePath.root; at = WorkspacePath.parent(at)) directories.add(at);
  };
  for (const entry of directory.value) {
    const path = entryPath(entry);
    if (!path.ok) continue;
    if (entry.kind === 'Directory') {
      addAncestors(path.value);
    } else {
      files.push(path.value);
      addAncestors(WorkspacePath.parent(path.value));
    }
  }
  const depth = (path: WorkspacePath): number => path.split('/').length;
  return ok({ files, directories: [...directories].sort((a, b) => depth(b) - depth(a)) });
}

/** The files at a wheel's own paths that are already in its target, before an unpacking resumes. */
export interface WheelLeftovers {
  /** Files that hold the start of this wheel's own content: what an unpacking of it that was cut off left. */
  readonly own: readonly WorkspacePath[];
  /** Files that hold anything else, or a directory where the wheel has a file: another package's. */
  readonly foreign: readonly WorkspacePath[];
}

type Comparison = { readonly kind: 'Differs' } | { readonly kind: 'Matched' } | WheelInstallError;

/**
 * Sorts the files already at `wheel`'s paths in `target` into its own and
 * another package's. `installWheel` writes each file piece by piece, in order,
 * and a commit can come between any two pieces, so what an interrupted one
 * left in a file is the start of that file's content. Anything else there is
 * not this wheel's, and resuming must not write over it.
 */
export async function wheelLeftovers(wheel: Uint8Array, target: SyncFs): Promise<Result<WheelLeftovers, WheelInstallError>> {
  const directory = readZipDirectory(wheel);
  if (!directory.ok) return err({ kind: 'Archive', error: directory.error });
  const own: WorkspacePath[] = [];
  const foreign: WorkspacePath[] = [];
  for (const entry of directory.value) {
    if (entry.kind === 'Directory') continue;
    const path = entryPath(entry);
    // `installWheel` stops before an entry with an unsafe name: nothing of it was written.
    if (!path.ok) continue;
    const info = target.stat(path.value);
    if (!info.ok) {
      if (info.error.kind === 'NotFound') continue;
      return err({ kind: 'Filesystem', error: info.error });
    }
    const size = info.value.size;
    if (info.value.kind !== 'File' || size > entry.size) {
      foreign.push(path.value);
      continue;
    }
    let offset = 0;
    const compared = await extractZipEntry<Comparison>(wheel, entry, (piece) => {
      const length = Math.min(piece.length, size - offset);
      if (length > 0) {
        const read = target.read(path.value, offset, length);
        if (!read.ok) return err({ kind: 'Filesystem', error: read.error });
        if (!bytesEqual(read.value, piece.subarray(0, length))) return err({ kind: 'Differs' });
      }
      offset += piece.length;
      // Past the end of what is there, the rest of the entry need not be inflated.
      return offset >= size ? err({ kind: 'Matched' }) : ok(true);
    });
    if (compared.ok) {
      own.push(path.value);
      continue;
    }
    const error = compared.error;
    switch (error.kind) {
      case 'Matched':
        own.push(path.value);
        break;
      case 'Differs':
        foreign.push(path.value);
        break;
      case 'NotAZip':
      case 'Unsupported':
      case 'Corrupt':
        return err({ kind: 'Archive', error });
      default:
        return err(error);
    }
  }
  return ok({ own, foreign });
}

/**
 * Unpacks `wheel` into `target` and commits. A file that already exists is an
 * error: installing over an installed package is not something this does.
 * Nothing is rolled back on failure; the caller decides what to do with a
 * target that holds part of a wheel, and it has not been committed.
 */
export async function installWheel(options: WheelInstallOptions): Promise<Result<WheelInstallation, WheelInstallError>> {
  const { wheel, sha256, target } = options;
  const found = hashBytes(wheel);
  if (found !== sha256) return err({ kind: 'HashMismatch', expected: sha256, found });

  const directory = readZipDirectory(wheel);
  if (!directory.ok) return err({ kind: 'Archive', error: directory.error });

  const made = new Set<WorkspacePath>([WorkspacePath.root]);
  let directories = 0;
  const ensureDirectory = (path: WorkspacePath): Result<true, WheelInstallError> => {
    if (made.has(path)) return ok(true);
    const parent = ensureDirectory(WorkspacePath.parent(path));
    if (!parent.ok) return parent;
    const created = target.makeDirectory(path, DIRECTORY_MODE);
    if (created.ok) directories += 1;
    else if (created.error.kind !== 'AlreadyExists') return err({ kind: 'Filesystem', error: created.error });
    made.add(path);
    return ok(true);
  };

  let files = 0;
  let bytes = 0;
  for (const entry of directory.value) {
    const path = entryPath(entry);
    if (!path.ok) return path;
    if (entry.kind === 'Directory') {
      const ensured = ensureDirectory(path.value);
      if (!ensured.ok) return ensured;
      continue;
    }
    const ensured = ensureDirectory(WorkspacePath.parent(path.value));
    if (!ensured.ok) return ensured;
    const mode = entry.permissions.kind === 'Recorded' ? entry.permissions.mode & 0o777 : DEFAULT_FILE_MODE;
    const created = target.create(path.value, mode);
    if (!created.ok) return err({ kind: 'Filesystem', error: created.error });

    let offset = 0;
    const extracted = await extractZipEntry<WheelInstallError>(wheel, entry, (piece) => {
      const written = target.write(path.value, offset, piece);
      if (!written.ok) return err({ kind: 'Filesystem', error: written.error });
      offset += piece.length;
      return ok(true);
    });
    if (!extracted.ok) {
      const error = extracted.error;
      return err(error.kind === 'NotAZip' || error.kind === 'Unsupported' || error.kind === 'Corrupt' ? { kind: 'Archive', error } : error);
    }
    files += 1;
    bytes += offset;
  }

  target.commit();
  return ok({ files, directories, bytes });
}
