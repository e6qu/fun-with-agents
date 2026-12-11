// The pinned Pyodide release (requirement S8): version and hashes of the files
// the interpreter is built from. Pyodide is taken from its official release,
// the `pyodide` package on npm; nothing here is built in this repository.
//
// The npm package numbers its releases after the Python it embeds: 314.0.8 is
// the eighth patch release for Python 3.14. Before Python 3.14 the scheme was
// 0.x (0.29 was the last of those).

import { Sha256 } from '@fwa/core';
import type { MarkerEnvironment } from '../install/pure/pep508.ts';

function pin(hex: string): Sha256 {
  if (Sha256.is(hex)) return hex;
  throw new Error(`not a sha256 digest: ${hex}`);
}

export interface PyodidePins {
  /** The version of the `pyodide` npm package and of the release it carries. */
  readonly version: string;
  /** The Python the release embeds. */
  readonly python: string;
  /** `pyodide.asm.wasm`: the interpreter. Checked every time assets are loaded. */
  readonly wasm: Sha256;
  /** `python_stdlib.zip`: the standard library. Checked every time assets are loaded. */
  readonly stdlib: Sha256;
  /** `pyodide-lock.json`: names and hashes of the release's wheels. Checked every time assets are loaded. */
  readonly lock: Sha256;
  /**
   * `pyodide.asm.mjs` and `pyodide.mjs`: the JavaScript half of the release.
   * These are imported as modules, so they cannot be hashed when loaded; the
   * package manager's lockfile pins them and a test compares them to these.
   */
  readonly glue: Sha256;
  readonly loader: Sha256;
  /** Where the interpreter looks for installed packages. */
  readonly sitePackages: string;
  /**
   * Where the release puts the wheels its lock file marks as shared libraries
   * (`install_dir: "dynlib"`), and the first directory of the `LD_LIBRARY_PATH`
   * it sets, so the dynamic linker finds a library there by its bare name.
   */
  readonly sharedLibraries: string;
  /**
   * Where the official release publishes its wheels. They are not in the npm
   * package. The file names and hashes come from `pyodide-lock.json`.
   */
  readonly wheelBaseUrl: string;
}

export const PYODIDE_PINS: PyodidePins = {
  version: '314.0.8',
  python: '3.14.2',
  wasm: pin('e14d49ceca9b4a0e274ea918f3a898de2d3880b6e5573a6cfe1a2267ecc70329'),
  stdlib: pin('2bd3394a145bfbbe5bbc9d9d6ab9136abbb986c6fef6c142b3a2962227aa5c28'),
  lock: pin('5dc2fc119108bc148c7457dc86e7675b5c87e1cafd420b9c34c1eaef7b36c010'),
  glue: pin('22514b8be6980e28a02c8b1d6387ce8dfe666fc4edf8d547cff5dce29ff4d972'),
  loader: pin('1bb8cc14f9405aaa7cd4e00c12edd0a8539de9cc026618d6ee5a9663f367dc70'),
  sitePackages: '/lib/python3.14/site-packages',
  sharedLibraries: '/usr/lib',
  wheelBaseUrl: 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/',
};

/**
 * The values of the environment markers (PEP 508) in this release's
 * interpreter, as `packaging.markers.default_environment()` gives them there.
 * `install` evaluates a wheel's `Requires-Dist` markers against these, since
 * it resolves dependencies on the host, outside the interpreter. A test
 * compares them to the interpreter's own.
 */
export const PYODIDE_MARKERS: MarkerEnvironment = {
  python_version: '3.14',
  python_full_version: '3.14.2',
  os_name: 'posix',
  sys_platform: 'emscripten',
  platform_release: '5.0.3',
  platform_system: 'Emscripten',
  platform_version: '#1',
  platform_machine: 'wasm32',
  platform_python_implementation: 'CPython',
  implementation_name: 'cpython',
  implementation_version: '3.14.2',
};

/** Where the workspace appears inside the interpreter. An editable install puts paths under it on `sys.path`. */
export const WORKSPACE_MOUNT = '/workspace';
