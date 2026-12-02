// The agent-side half of package installation (S10): resolve the wheels from
// the interpreter's lock file, download each through the egress proxy, check
// its hash, and hand it to the workspace to unpack. Nothing here is decided by
// a model beyond the package names.

import { WorkspacePath, describeFsError, err, hashBytes, ok } from '@fwa/core';
import type { LayerId, Result } from '@fwa/core';
import { EgressDeniedError, EgressTransportError } from '@fwa/egress';
import { WHEEL_MARKER_DIRECTORY, resolveWheels } from '@fwa/python/install';
import type { PyodideLock, WheelPin } from '@fwa/python/install';
import type { InstalledPackage, PackageInstaller, Workspace } from '@fwa/ports';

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
  readonly workspace: Workspace;
  /** Where installed packages live, inside every layer. */
  readonly sitePackages: WorkspacePath;
}

async function download(pin: WheelPin, url: string, fetch: typeof globalThis.fetch): Promise<Result<Uint8Array, string>> {
  let response: Response;
  let bytes: Uint8Array;
  try {
    response = await fetch(url, { method: 'GET' });
    if (!response.ok) {
      await response.body?.cancel();
      return err(`${pin.name}: ${url} answered ${response.status}`);
    }
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch (cause) {
    if (cause instanceof EgressDeniedError || cause instanceof EgressTransportError) return err(`${pin.name}: ${cause.message}`);
    throw cause;
  }
  const found = hashBytes(bytes);
  // Checked here as well as where it is unpacked: a wrong wheel never crosses into the sandbox process.
  if (found !== pin.sha256) return err(`${pin.name}: the downloaded wheel's hash is ${found}, and the lock file says ${pin.sha256}`);
  return ok(bytes);
}

export function createWheelInstaller(options: WheelInstallerOptions): PackageInstaller {
  const { lock, workspace, sitePackages } = options;

  /** A wheel is installed when its record is in the layer (written by the realm after the wheel's last file). */
  const installed = async (layer: LayerId, pin: WheelPin): Promise<Result<boolean, string>> => {
    const marker = WorkspacePath.resolve(sitePackages, `${WHEEL_MARKER_DIRECTORY}/${pin.fileName}`);
    if (!marker.ok) return err(`${pin.name}: its wheel's file name cannot be a path`);
    const reply = await workspace.fs({ kind: 'Stat', layer, path: marker.value });
    if (reply.kind === 'Statted') return ok(true);
    if (reply.kind === 'FsFailed' && reply.error.kind === 'NotFound') return ok(false);
    return err(`${pin.name}: ${reply.kind === 'FsFailed' ? describeFsError(reply.error) : `unexpected reply ${reply.kind}`}`);
  };
  // The configuration is checked for this (pythonWheels.baseUrl); an address without it is a caller's mistake.
  if (!options.baseUrl.endsWith('/')) throw new Error(`the wheels' base address must end with "/": ${options.baseUrl}`);
  const baseUrl = options.baseUrl;

  const install = async (names: readonly string[], layer: LayerId, fetch: typeof globalThis.fetch): Promise<Result<readonly InstalledPackage[], string>> => {
    const wheels = resolveWheels(await lock(), names);
    if (!wheels.ok) {
      const { name, requiredBy } = wheels.error;
      return err(requiredBy.kind === 'Some' ? `${requiredBy.value} needs ${name}, which this interpreter's package list does not have` : `${name} is not a package built for this interpreter`);
    }
    // Refused before anything is downloaded: a package is installed whole or not at all.
    const compiled = options.compiled;
    if (compiled.kind === 'Bundled') {
      // Such a host compiles no WebAssembly at run time, so a shared library cannot be loaded from a wheel (7.2, V10).
      const library = wheels.value.find((pin) => pin.target === 'DynamicLibraries');
      if (library !== undefined) return err(`package_not_bundled: ${library.name} is a shared library, and on this host a library must be built into the deployment; packages that need it cannot be installed`);
      const missing = wheels.value.find((pin) => isCompiledWheel(pin.fileName) && !compiled.wheels.some((wheel) => wheel.fileName === pin.fileName));
      if (missing !== undefined) {
        const built = compiled.wheels.length === 0 ? 'none' : compiled.wheels.map((wheel) => `${wheel.name} ${wheel.version}`).join(', ');
        return err(`package_not_bundled: ${missing.name} is a compiled package, and on this host a compiled package must be built into the deployment, which it was not (it has: ${built})`);
      }
    }

    const reports: InstalledPackage[] = [];
    for (const pin of wheels.value) {
      // Asked first with no bytes, so a wheel that is already there is not downloaded again.
      const state = await installed(layer, pin);
      if (!state.ok) return state;
      if (state.value) {
        reports.push({ name: pin.name, version: pin.version, state: 'AlreadyInstalled' });
        continue;
      }
      const wheel = await download(pin, `${baseUrl}${pin.fileName}`, fetch);
      if (!wheel.ok) return wheel;
      const reply = await workspace.installWheel({ layer, fileName: pin.fileName, sha256: pin.sha256, target: pin.target, wheel: wheel.value });
      if (reply.kind === 'InstallFailed') return err(`${pin.name}: ${reply.detail}`);
      reports.push({ name: pin.name, version: pin.version, state: reply.kind });
    }
    return ok(reports);
  };
  return { install };
}

/** The installer of a host that has no Python executor (P7). */
export const noPackageInstaller: PackageInstaller = {
  install: async () => err('this host has no Python executor, so there is nothing to install packages for'),
};
