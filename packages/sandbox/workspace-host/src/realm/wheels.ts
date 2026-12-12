// Unpacking a wheel into a layer, on the workspace thread (S10). The wheel's
// bytes were downloaded by the agent side through the egress proxy; here they
// are checked against their hash and written through the same synchronous
// filesystem API as everything else.

import { WorkspacePath, describeFsError, hashBytes, utf8Encode } from '@fwa/core';
import type { LayerId, Sha256, SyncFs } from '@fwa/core';
import { SHARED_LIBRARY_DIRECTORY, WHEEL_MARKER_DIRECTORY, installWheel, isWheelFileName, wheelLeftovers, wheelPaths } from '@fwa/python/install';
import type { WheelInstallError, WheelTarget, WheelUnpackReply } from '@fwa/python/install';
import { subtreeFs } from '@fwa/workspace-core';
import type { WorkspaceFs } from '../fs/workspace-fs.ts';

export interface WheelUnpack {
  readonly layer: LayerId;
  readonly fileName: string;
  readonly sha256: Sha256;
  readonly target: WheelTarget;
  readonly wheel: Uint8Array;
  /** What the wheel's record says once it is installed: what it is and where it came from. */
  readonly record: string;
}

function describe(error: WheelInstallError): string {
  switch (error.kind) {
    case 'HashMismatch':
      return `the wheel's hash is ${error.found}, and it should be ${error.expected}`;
    case 'Archive':
      return `the wheel is not a readable archive (${error.error.kind})`;
    case 'UnsafeEntryName':
      return `the wheel holds an entry with an unsafe name: ${error.name}`;
    case 'Filesystem':
      return describeFsError(error.error);
  }
}

/**
 * A view that remembers what was created through it, newest last, so a failed
 * install can be taken out again. It commits nothing: the caller commits once,
 * when the wheel's record is written.
 *
 * A file in `leftovers` that is already there is emptied and written again: it
 * is what an interrupted install of this same wheel left. Any other file that
 * is already there is another package's, and creating it fails.
 */
function remembering(fs: SyncFs, leftovers: ReadonlySet<WorkspacePath>): { readonly fs: SyncFs; readonly created: WorkspacePath[] } {
  const created: WorkspacePath[] = [];
  return {
    created,
    fs: {
      ...fs,
      commit: () => undefined,
      create: (path, mode) => {
        const made = fs.create(path, mode);
        if (made.ok) {
          created.push(path);
          return made;
        }
        if (made.error.kind !== 'AlreadyExists' || !leftovers.has(path)) return made;
        const emptied = fs.truncate(path, 0);
        if (!emptied.ok) return made;
        created.push(path);
        return fs.stat(path);
      },
      makeDirectory: (path, mode) => {
        const made = fs.makeDirectory(path, mode);
        if (made.ok) created.push(path);
        return made;
      },
    },
  };
}

function sharedLibraries(): WorkspacePath {
  const text = `/${SHARED_LIBRARY_DIRECTORY}`;
  if (WorkspacePath.is(text)) return text;
  throw new Error(`the directory of shared libraries is not a path: ${text}`);
}

/** Inside `site-packages`: the directory shared libraries are unpacked into. */
export const SHARED_LIBRARIES: WorkspacePath = sharedLibraries();

/** A path inside the directory of shared libraries, as `site-packages` names it. */
function siteLibraryPath(path: WorkspacePath): WorkspacePath {
  const text = `${SHARED_LIBRARIES}${path}`;
  if (WorkspacePath.is(text)) return text;
  throw new Error(`a shared library's path is not a path: ${text}`);
}

/**
 * Takes out what a failed install wrote, and says what it could not. `created`
 * is what this attempt made. After an interrupted attempt the layer may also
 * hold what that one made (`earlier`): the files found to be its leftovers,
 * and directories, which only the wheel's own paths name. Of those, a
 * directory that still holds something is not this wheel's alone, and stays.
 */
function clear(site: SyncFs, created: readonly WorkspacePath[], earlier: { readonly into: SyncFs; readonly wheel: Uint8Array; readonly own: readonly WorkspacePath[] } | undefined): string[] {
  const problems: string[] = [];
  const take = (fs: SyncFs, path: WorkspacePath, shared: boolean): void => {
    const removed = fs.remove(path);
    if (removed.ok || removed.error.kind === 'NotFound' || (shared && removed.error.kind === 'DirectoryNotEmpty')) return;
    problems.push(describeFsError(removed.error));
  };
  for (const path of [...created].reverse()) take(site, path, false);
  if (earlier !== undefined) {
    const paths = wheelPaths(earlier.wheel);
    if (!paths.ok) return [...problems, `the wheel's list of files cannot be read (${paths.error.kind})`];
    for (const path of earlier.own) take(earlier.into, path, false);
    for (const path of paths.value.directories) take(earlier.into, path, true);
  }
  return problems;
}

function recordPath(name: string): WorkspacePath | undefined {
  const text = `/${WHEEL_MARKER_DIRECTORY}/${name}`;
  return WorkspacePath.is(text) ? text : undefined;
}

/**
 * Unpacks a wheel into `sitePackages` of one layer, or into the directory of
 * shared libraries inside it, and commits. A failure removes what was written,
 * an interrupted earlier attempt's included, so the layer holds no part of a
 * package. Should a removal fail, the record of an interrupted install stays
 * with what is left, and the failure says so.
 *
 * Both targets keep their records in the same place, so a wheel is installed
 * or not whatever its target.
 *
 * Two records make this safe to interrupt. `<wheel>.partial` is written before
 * the wheel's first file and `<wheel>` replaces it after the last. A crash in
 * between leaves the first one, and the next install of the same wheel then
 * writes over the files it finds that hold the start of its own content. Any
 * other file already at one of its paths, and without that record any file at
 * all, belongs to something else: the install fails rather than write over it,
 * and leaves it as it is.
 */
export async function unpackWheel(fs: WorkspaceFs, sitePackages: WorkspacePath, request: WheelUnpack): Promise<WheelUnpackReply> {
  const named = isWheelFileName(request.fileName);
  const marker = named ? recordPath(request.fileName) : undefined;
  const pending = named ? recordPath(`${request.fileName}.partial`) : undefined;
  if (marker === undefined || pending === undefined) return { kind: 'InstallFailed', detail: `not a wheel file name: ${request.fileName}` };
  const site = subtreeFs(fs.view(request.layer), sitePackages);
  if (!site.stat(WorkspacePath.root).ok) return { kind: 'InstallFailed', detail: `${sitePackages} does not exist in this layer` };
  if (site.stat(marker).ok) return { kind: 'AlreadyInstalled' };
  // Checked before the first write, so a wrong wheel leaves no trace at all.
  const found = hashBytes(request.wheel);
  if (found !== request.sha256) return { kind: 'InstallFailed', detail: `the wheel's hash is ${found}, and it should be ${request.sha256}` };

  const interrupted = site.stat(pending).ok;
  const shared = request.target === 'DynamicLibraries';
  const into = shared ? subtreeFs(site, SHARED_LIBRARIES) : site;
  // What an interrupted install of this wheel left is told apart from another package's files before anything is written.
  let own: readonly WorkspacePath[] = [];
  let foreign: readonly WorkspacePath[] = [];
  if (interrupted) {
    const leftovers = await wheelLeftovers(request.wheel, into);
    if (!leftovers.ok) return { kind: 'InstallFailed', detail: describe(leftovers.error) };
    own = leftovers.value.own;
    foreign = leftovers.value.foreign;
  }
  const target = remembering(site, new Set(own.map((path) => (shared ? siteLibraryPath(path) : path))));
  const fail = (detail: string): WheelUnpackReply => {
    const problems = clear(site, target.created, interrupted ? { into, wheel: request.wheel, own } : undefined);
    if (interrupted && shared) {
      const emptied = site.remove(SHARED_LIBRARIES);
      if (!emptied.ok && emptied.error.kind !== 'NotFound' && emptied.error.kind !== 'DirectoryNotEmpty') problems.push(describeFsError(emptied.error));
    }
    // With part of the wheel still there, its record of an interrupted install stays, so the next install of it writes over the rest.
    if (problems.length === 0) {
      const unmarked = site.remove(pending);
      if (!unmarked.ok && unmarked.error.kind !== 'NotFound') problems.push(describeFsError(unmarked.error));
    }
    fs.commit();
    if (problems.length === 0) return { kind: 'InstallFailed', detail };
    return { kind: 'InstallFailed', detail: `${detail}; and what it wrote could not all be taken out: ${problems.join('; ')}` };
  };
  const [clash] = foreign;
  if (clash !== undefined) {
    const where = shared ? siteLibraryPath(clash) : clash;
    return fail(`${sitePackages}${where} is already there and is not part of this wheel; it belongs to another package`);
  }
  if (!interrupted) {
    const directory = site.makeDirectory(WorkspacePath.parent(pending), 0o755);
    if (!directory.ok && directory.error.kind !== 'AlreadyExists') return fail(describeFsError(directory.error));
    const begun = site.create(pending, 0o644);
    if (!begun.ok) return fail(describeFsError(begun.error));
  }
  let unpackInto = target.fs;
  if (shared) {
    // Made through the remembering view, so a failed first library takes the directory away again.
    const made = target.fs.makeDirectory(SHARED_LIBRARIES, 0o755);
    if (!made.ok && made.error.kind !== 'AlreadyExists') return fail(describeFsError(made.error));
    unpackInto = subtreeFs(target.fs, SHARED_LIBRARIES);
  }
  const installed = await installWheel({ wheel: request.wheel, sha256: request.sha256, target: unpackInto });
  if (!installed.ok) return fail(describe(installed.error));
  // The record says what was installed and where from; it is written last, so a record with text is a whole install.
  const emptied = site.truncate(pending, 0);
  if (!emptied.ok) return fail(describeFsError(emptied.error));
  const wrote = site.write(pending, 0, utf8Encode(request.record));
  if (!wrote.ok) return fail(describeFsError(wrote.error));
  const recorded = site.rename(pending, marker);
  if (!recorded.ok) return fail(describeFsError(recorded.error));
  fs.commit();
  return { kind: 'Installed', files: installed.value.files, bytes: installed.value.bytes };
}
