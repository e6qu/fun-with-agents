// Unpacking a wheel into a layer, on the workspace thread (S10). The wheel's
// bytes were downloaded by the agent side through the egress proxy; here they
// are checked against their hash and written through the same synchronous
// filesystem API as everything else.

import { WorkspacePath, describeFsError, hashBytes } from '@fwa/core';
import type { LayerId, Sha256, SyncFs } from '@fwa/core';
import { SHARED_LIBRARY_DIRECTORY, WHEEL_MARKER_DIRECTORY, installWheel, isWheelFileName } from '@fwa/python/install';
import type { WheelInstallError, WheelTarget, WheelUnpackReply } from '@fwa/python/install';
import { subtreeFs } from '@fwa/workspace-core';
import type { WorkspaceFs } from '../fs/workspace-fs.ts';

export interface WheelUnpack {
  readonly layer: LayerId;
  readonly fileName: string;
  readonly sha256: Sha256;
  readonly target: WheelTarget;
  readonly wheel: Uint8Array;
}

function describe(error: WheelInstallError): string {
  switch (error.kind) {
    case 'HashMismatch':
      return `the wheel's hash is ${error.found}, and the lock file says ${error.expected}`;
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
 * With `overwrite`, a file that is already there is emptied and written again:
 * it is what an interrupted install of this same wheel left.
 */
function remembering(fs: SyncFs, overwrite: boolean): { readonly fs: SyncFs; readonly created: WorkspacePath[] } {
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
        if (!overwrite || made.error.kind !== 'AlreadyExists') return made;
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

function recordPath(name: string): WorkspacePath | undefined {
  const text = `/${WHEEL_MARKER_DIRECTORY}/${name}`;
  return WorkspacePath.is(text) ? text : undefined;
}

/**
 * Unpacks a wheel into `sitePackages` of one layer, or into the directory of
 * shared libraries inside it, and commits. A failure removes what was written,
 * so the layer never holds part of a package.
 *
 * Both targets keep their records in the same place, so a wheel is installed
 * or not whatever its target.
 *
 * Two records make this safe to interrupt. `<wheel>.partial` is written before
 * the wheel's first file and `<wheel>` replaces it after the last. A crash in
 * between leaves the first one, and the next install of the same wheel then
 * writes over what it finds. Without it, a file that is already there belongs
 * to something else, and the install fails rather than write over it.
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
  if (found !== request.sha256) return { kind: 'InstallFailed', detail: `the wheel's hash is ${found}, and the lock file says ${request.sha256}` };

  const interrupted = site.stat(pending).ok;
  const target = remembering(site, interrupted);
  const fail = (detail: string): WheelUnpackReply => {
    for (const path of target.created.reverse()) site.remove(path);
    site.remove(pending);
    fs.commit();
    return { kind: 'InstallFailed', detail };
  };
  if (!interrupted) {
    const directory = site.makeDirectory(WorkspacePath.parent(pending), 0o755);
    if (!directory.ok && directory.error.kind !== 'AlreadyExists') return fail(describeFsError(directory.error));
    const begun = site.create(pending, 0o644);
    if (!begun.ok) return fail(describeFsError(begun.error));
  }
  let into = target.fs;
  if (request.target === 'DynamicLibraries') {
    // Made through the remembering view, so a failed first library takes the directory away again.
    const made = target.fs.makeDirectory(SHARED_LIBRARIES, 0o755);
    if (!made.ok && made.error.kind !== 'AlreadyExists') return fail(describeFsError(made.error));
    into = subtreeFs(target.fs, SHARED_LIBRARIES);
  }
  const installed = await installWheel({ wheel: request.wheel, sha256: request.sha256, target: into });
  if (!installed.ok) return fail(describe(installed.error));
  const recorded = site.rename(pending, marker);
  if (!recorded.ok) return fail(describeFsError(recorded.error));
  fs.commit();
  return { kind: 'Installed', files: installed.value.files, bytes: installed.value.bytes };
}
