// The second half of V10: a compiled package loaded from modules the platform
// compiled when the Worker was loaded. Worker-side code.
//
// This repository's runner has no way to hand such modules to the interpreter,
// so this file starts the interpreter itself, the same way the runner does but
// without its limits, and then does the one extra step: before the program
// runs, each of the package's compiled libraries is instantiated from its
// compiled module and registered under the path Python will ask the dynamic
// loader for. When Python imports the package, the glue finds the library
// already loaded and does not open its file. Both entry points used
// (`loadWebAssemblyModule` and `preloadedWasm`) are part of the released glue.
//
// Whether that avoids run-time compilation depends on how the library is
// linked; `v10-pyodide.ts` runs both ways and records what happened.

import { loadPyodide } from 'pyodide';
import createPyodideModule from 'pyodide/pyodide.asm.mjs';
import type { SyncFs } from '@fwa/core';
import { PYODIDE_PINS, mountSyncFs, parseEmscriptenFs } from '@fwa/python';

export interface CompiledLibrary {
  /** Where the library's file is, inside `site-packages`. */
  readonly path: string;
  readonly module: unknown;
}

export interface CompiledRun {
  readonly stdout: string;
  readonly stderr: string;
  readonly error: string;
  readonly startMs: number;
  readonly librariesMs: number;
  readonly totalMs: number;
  readonly memoryBytes: number;
}

interface Glue {
  readonly HEAPU8: Uint8Array;
  readonly HEAPU32: Uint32Array;
  readonly _Py_Version: number;
  readonly API: { pyVersionTuple: number[]; sitePackages: string };
  readonly FS: { readonly mkdirTree: (path: string) => void; readonly writeFile: (path: string, bytes: Uint8Array) => void };
  readonly mmapAlloc: (size: number) => number;
  readonly loadWebAssemblyModule: (module: unknown, flags: { loadAsync: boolean; nodelete: boolean; allowUndefined: boolean }, name: string, scope: object) => unknown;
  readonly preloadedWasm: { [path: string]: unknown };
}

interface WebAssemblyApi {
  readonly instantiate: (module: unknown, imports: unknown) => Promise<{ readonly exports: { readonly memory?: { readonly buffer: ArrayBuffer } } }>;
}

export async function runWithCompiledLibraries(options: {
  readonly interpreter: unknown;
  readonly stdlib: Uint8Array;
  readonly lockText: string;
  readonly sitePackages: SyncFs;
  readonly libraries: readonly CompiledLibrary[];
  /**
   * What the glue does after it has linked a library. `All` is what it does when Python itself opens a library:
   * it resolves every symbol still open anywhere, the interpreter's own included. `LibraryOnly` is the glue's
   * `allowUndefined` flag: the library is linked against the interpreter and nothing else is touched.
   */
  readonly resolve: 'All' | 'LibraryOnly';
  readonly code: string;
}): Promise<CompiledRun> {
  const started = Date.now();
  const webAssembly = Reflect.get(globalThis, 'WebAssembly') as WebAssemblyApi;
  const out: string[] = [];
  const err: string[] = [];
  let glue: Glue | undefined;
  let memory: { readonly buffer: ArrayBuffer } | undefined;

  const python = await loadPyodide({
    createPyodideModule: (settings) => {
      const [, ...afterStandardLibrary] = settings.preRun;
      return createPyodideModule({
        ...settings,
        instantiateWasm: (imports, receive) => {
          const environment = imports['env'] as { [name: string]: unknown };
          // As in the runner: the loader's substitute for a helper module it would otherwise compile.
          const errorMarker = Symbol('error marker');
          environment['Jsv_GetError_import'] = () => errorMarker;
          environment['JsvError_Check'] = (value: unknown) => value === errorMarker;
          void webAssembly.instantiate(options.interpreter, imports).then((instance) => {
            memory = instance.exports.memory;
            (receive as (instance: unknown, module: unknown) => void)(instance, options.interpreter);
          });
          return {};
        },
        preRun: [
          (module) => {
            const made = module as unknown as Glue;
            glue = made;
            const packed = made.HEAPU32[made._Py_Version >>> 2] ?? 0;
            const major = (packed >>> 24) & 0xff;
            const minor = (packed >>> 16) & 0xff;
            made.API.pyVersionTuple = [major, minor, (packed >>> 8) & 0xff];
            made.API.sitePackages = PYODIDE_PINS.sitePackages;
            made.FS.mkdirTree(PYODIDE_PINS.sitePackages);
            made.FS.mkdirTree(`/lib/python${major}.${minor}/lib-dynload`);
            made.FS.writeFile(`/lib/python${major}${minor}.zip`, options.stdlib);
          },
          ...afterStandardLibrary,
        ],
      });
    },
    lockFileContents: options.lockText,
    jsglobals: {},
    env: { HOME: '/' },
    args: [],
    packages: [],
    stdin: () => null,
    stdout: (line: string) => {
      out.push(line);
    },
    stderr: (line: string) => {
      err.push(line);
    },
    enableRunUntilComplete: false,
    checkAPIVersion: true,
    fsInit: async (fs) => {
      const emscripten = parseEmscriptenFs(fs);
      if (emscripten.kind === 'None' || glue === undefined) throw new Error('the interpreter filesystem is not ready');
      const made = glue;
      mountSyncFs(emscripten.value, PYODIDE_PINS.sitePackages, options.sitePackages, { allocate: made.mmapAlloc, bytes: () => made.HEAPU8 });
    },
  });
  const startMs = Date.now() - started;
  if (glue === undefined) throw new Error('the interpreter started without its glue');

  let error = '';
  const beforeLibraries = Date.now();
  let registering = '';
  // For the report only: the glue first tries to put a function into the interpreter's table as it is, and
  // compiles a wrapper when the table refuses it. This notes which function was refused.
  const table = (Reflect.get(webAssembly, 'Table') as { prototype: { set: (index: number, value: unknown) => void } }).prototype;
  const set = table.set;
  let refusedByTable = '';
  table.set = function (this: unknown, index: number, value: unknown): void {
    try {
      set.call(this, index, value);
    } catch (cause) {
      if (typeof value === 'function') refusedByTable = `${value.name === '' ? '(no name)' : value.name}: ${String(value).slice(0, 160)}`;
      throw cause;
    }
  };
  try {
    for (const library of options.libraries) {
      registering = library.path;
      const path = `${PYODIDE_PINS.sitePackages}/${library.path}`;
      glue.preloadedWasm[path] = glue.loadWebAssemblyModule(library.module, { loadAsync: false, nodelete: true, allowUndefined: options.resolve === 'LibraryOnly' }, path, {});
    }
  } catch (cause) {
    // The stack says which step of the glue asked for run-time compilation.
    error = `registering ${registering} failed; the table refused [${refusedByTable}]; ${cause instanceof Error ? `${cause.name}: ${cause.message}\n${(cause.stack ?? '').slice(0, 700)}` : String(cause)}`;
  }
  table.set = set;
  const librariesMs = Date.now() - beforeLibraries;
  if (error === '') {
    try {
      python.runPython(options.code);
    } catch (cause) {
      error = cause instanceof Error ? `${cause.name}: ${cause.message}`.slice(-1500) : String(cause);
    }
  }
  return { stdout: out.join('\n'), stderr: err.join('\n'), error, startMs, librariesMs, totalMs: Date.now() - started, memoryBytes: memory?.buffer.byteLength ?? 0 };
}
