// Shared set-up for the tests: the pinned assets read from the installed
// `pyodide` package, temporary directories for the on-disk `SyncFs` double,
// and the cache of downloaded wheels.

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Count, hashBytes, WorkspacePath } from '@fwa/core';
import type { SyncFs } from '@fwa/core';
import { loadPythonAssets, PYODIDE_PINS, runPython } from '../../src/index.ts';
import type { PythonAssetBytes, PythonAssets, PythonRun, WheelPin } from '../../src/index.ts';
import { createDiskSyncFs } from './disk-syncfs.ts';

/** A file of the installed `pyodide` package. */
export function pyodideFile(name: string): string {
  return fileURLToPath(import.meta.resolve(`pyodide/${name}`));
}

export function readPinnedBytes(): PythonAssetBytes {
  return {
    wasm: readFileSync(pyodideFile('pyodide.asm.wasm')),
    stdlib: readFileSync(pyodideFile('python_stdlib.zip')),
    lock: readFileSync(pyodideFile('pyodide-lock.json')),
  };
}

let loaded: Promise<PythonAssets> | undefined;

/** The pinned assets, checked and compiled once per test process. */
export function pinnedAssets(): Promise<PythonAssets> {
  loaded ??= loadPythonAssets(readPinnedBytes()).then((result) => {
    if (!result.ok) throw new Error(`the installed pyodide does not match the pins: ${JSON.stringify(result.error)}`);
    return result.value;
  });
  return loaded;
}

interface Cleanup {
  readonly after: (action: () => void) => void;
}

/** A fresh directory on disk, removed when the test ends. */
export function temporaryDirectory(test: Cleanup, label: string): string {
  const directory = mkdtempSync(join(tmpdir(), `fwa-python-${label}-`));
  test.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/**
 * Where the tests expect the release's wheels. They are not in the npm package
 * and the tests do not download: a missing wheel is a failure that says how to
 * fetch it. `FWA_PYODIDE_WHEEL_CACHE` names another directory.
 */
export const WHEEL_CACHE = process.env['FWA_PYODIDE_WHEEL_CACHE'] ?? `/opt/toolchains/pyodide-cache/v${PYODIDE_PINS.version}`;

export function cachedWheel(pin: WheelPin): Uint8Array {
  const file = join(WHEEL_CACHE, pin.fileName);
  if (!existsSync(file)) {
    throw new Error(
      `The wheel cache is missing ${pin.fileName}. This test needs the official Pyodide wheel and does not download it.\n` +
        `Fetch it with:\n  mkdir -p ${WHEEL_CACHE} && curl -fL -o ${file} ${PYODIDE_PINS.wheelBaseUrl}${pin.fileName}\n` +
        `Its sha256 must be ${pin.sha256}.`,
    );
  }
  const bytes = readFileSync(file);
  const found = hashBytes(bytes);
  if (found !== pin.sha256) {
    throw new Error(`The cached wheel ${file} has sha256 ${found}; pyodide-lock.json says ${pin.sha256}. Delete it and fetch it again.`);
  }
  return bytes;
}

export function count(value: number): Count {
  const parsed = Count.parse(value);
  if (!parsed.ok) throw new Error(`not a count: ${value}`);
  return parsed.value;
}

export function workspacePath(text: string): WorkspacePath {
  const parsed = WorkspacePath.parse(text);
  if (!parsed.ok) throw new Error(`not a workspace path: ${text}`);
  return parsed.value;
}

const MIB = 1024 * 1024;

/** Limits generous enough that a test which is not about limits never meets them. */
export const ROOMY = { wallMs: 120_000, memoryBytes: 512 * MIB, outputBytes: 4 * MIB } as const;

export interface RunRequest {
  readonly code: string;
  readonly workspace: SyncFs;
  readonly sitePackages: SyncFs;
  readonly sharedLibraries?: SyncFs;
  readonly cwd?: string;
  readonly wallMs?: number;
  readonly memoryBytes?: number;
  readonly outputBytes?: number;
  readonly hostCall?: (message: string) => string;
  /** Whether the run is to be stopped, as a kill asks; never, when absent. */
  readonly stopRequested?: () => boolean;
}

export async function run(request: RunRequest): Promise<PythonRun> {
  return runPython({
    assets: await pinnedAssets(),
    workspace: request.workspace,
    sitePackages: request.sitePackages,
    sharedLibraries: request.sharedLibraries === undefined ? { kind: 'None' } : { kind: 'Some', value: request.sharedLibraries },
    code: request.code,
    cwd: workspacePath(request.cwd ?? '/'),
    limits: {
      wallMs: count(request.wallMs ?? ROOMY.wallMs),
      memoryBytes: count(request.memoryBytes ?? ROOMY.memoryBytes),
      outputBytes: count(request.outputBytes ?? ROOMY.outputBytes),
    },
    nowMs: () => performance.now(),
    hostCall: request.hostCall === undefined ? { kind: 'None' } : { kind: 'Some', value: request.hostCall },
    stopRequested: request.stopRequested ?? (() => false),
  });
}

/** Two empty trees on disk: a workspace and a site-packages. */
export function emptyTrees(test: Cleanup): {
  readonly workspace: SyncFs;
  readonly workspaceDirectory: string;
  readonly sitePackages: SyncFs;
  readonly sitePackagesDirectory: string;
} {
  const workspaceDirectory = temporaryDirectory(test, 'workspace');
  const sitePackagesDirectory = temporaryDirectory(test, 'site-packages');
  return {
    workspace: createDiskSyncFs(workspaceDirectory).fs,
    workspaceDirectory,
    sitePackages: createDiskSyncFs(sitePackagesDirectory).fs,
    sitePackagesDirectory,
  };
}

const decoder = new TextDecoder('utf-8', { fatal: true });

export function text(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

export { MIB };
