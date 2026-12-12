// The agent-side half of package installation (S10): resolve what was asked
// for, with what it depends on, against the interpreter's lock file and, for
// what that does not have, a package index; download each wheel through the
// egress proxy, check its hash, and hand it to the workspace to unpack. A
// checkout in the workspace can be installed as editable. Nothing here is
// decided by a model beyond the requirements and the directories.
//
// Resolution is greedy: each package gets the first version that satisfies
// the first requirement that names it, a lock file package when one does, and
// a later requirement that version does not satisfy is an error, not a reason
// to look again. Nothing is unpacked until everything has been resolved and
// downloaded.

// The work itself is in wheel-installer.ts, loaded on the first install.

import type { WorkspacePath } from '@fwa/core';
import type { PyodideLock } from '@fwa/python/install';
import type { PackageInstaller, Workspace } from '@fwa/ports';
import type { PackageIndex } from '../config/config.ts';

/** A compiled package built into a deployment, as the lock file names its wheel (7.2). */
export interface BundledWheel {
  readonly name: string;
  readonly version: string;
  readonly fileName: string;
}

/**
 * Where a host gets compiled Python packages from (7.2): installed at run
 * time like any other, or, where the platform compiles nothing at run time
 * (Cloudflare), only the ones built into the deployment.
 */
export type CompiledPackages = { readonly kind: 'AtRunTime' } | { readonly kind: 'Bundled'; readonly wheels: readonly BundledWheel[] };

/** Whether a wheel holds compiled code: its platform tag is not `any`. */
export function isCompiledWheel(fileName: string): boolean {
  return !fileName.endsWith('-any.whl');
}

export interface WheelInstallerOptions {
  /** Reads the interpreter's lock file for each installation; it throws if the file no longer parses. */
  readonly lock: () => Promise<PyodideLock>;
  readonly compiled: CompiledPackages;
  /** Where the lock file's wheels are served from, ending with "/"; a wheel's address is this followed by its file name. */
  readonly baseUrl: string;
  /** Where pure-Python wheels of packages the lock file does not have come from, if anywhere. */
  readonly index: PackageIndex;
  readonly workspace: Workspace;
  /** Where installed packages live, inside every layer. */
  readonly sitePackages: WorkspacePath;
  /** The directory a Python program sees as `/workspace` (workingDirectory); an editable checkout must be inside it. */
  readonly workspaceMount: WorkspacePath;
}
export function createWheelInstaller(options: WheelInstallerOptions): PackageInstaller {
  // The configuration is checked for this (pythonWheels); an address without it is a caller's mistake.
  if (!options.baseUrl.endsWith('/')) throw new Error(`the wheels' base address must end with "/": ${options.baseUrl}`);
  const index = options.index;
  if (index.kind === 'Simple' && (!index.url.endsWith('/') || !index.filesUrl.endsWith('/'))) throw new Error(`the package index's addresses must end with "/": ${index.url}, ${index.filesUrl}`);
  let opened: Promise<PackageInstaller> | undefined;
  return {
    install: async (request) => {
      opened ??= import('./wheel-installer.ts').then(({ openWheelInstaller }) => openWheelInstaller(options));
      return (await opened).install(request);
    },
  };
}
