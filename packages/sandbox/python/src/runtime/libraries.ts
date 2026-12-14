// Shared libraries loaded during a run (design 7.2), and the memory they hold.
//
// Pyodide's dynamic linker (Emscripten's) loads a library in one of two ways,
// and both end with the whole file in one JavaScript array:
//
// - A library a program opens itself (an extension module Python imports, or
//   `ctypes.CDLL`): C's `dlopen` reads the file into the interpreter's own
//   memory, through the mounts in bounded pieces, and the import `_dlopen_js`
//   copies it out of that memory and compiles it.
// - A library that another one names as needed (scipy's modules name
//   `libopenblas.so`): the linker finds it by name and reads it with
//   `FS.readFile`, again through the mounts in bounded pieces, into one array.
//
// The array is dropped once the library is compiled and instantiated, inside
// the call that loads it. The compiled module keeps its own copy of the bytes
// (the engine compiles functions lazily, from those bytes) for as long as the
// interpreter lives, which is to the end of the run. So from the moment a
// library is read until the run ends, its size counts against the run's
// memory ceiling together with the interpreter's WebAssembly memory. The copy
// that C made is inside that memory, under the ceiling already.

import { utf8Decode } from '@fwa/core';
import type { EmscriptenFs } from './syncfs-backend.ts';

export interface Libraries {
  /** How many libraries were loaded in this run. */
  readonly count: () => number;
  /** Their sizes, added up. */
  readonly bytes: () => number;
  /** Counts a library of `size` bytes if the ceiling has room for it, and says whether it had. */
  readonly admit: (size: number) => boolean;
  /** Size of the first library that did not fit, including a dependency of the library being opened. */
  readonly refusedSize: () => number | undefined;
}

/**
 * `room` is how many more bytes the ceiling allows now, given the libraries
 * already counted; `refused` is told when a library does not fit.
 */
export function createLibraries(room: (counted: number) => number, refused: () => void): Libraries {
  let count = 0;
  let bytes = 0;
  let refusedSize: number | undefined;
  return {
    count: () => count,
    bytes: () => bytes,
    refusedSize: () => refusedSize,
    admit: (size) => {
      if (size > room(bytes)) {
        refusedSize ??= size;
        refused();
        return false;
      }
      count += 1;
      bytes += size;
      return true;
    },
  };
}

/**
 * Where, in the record C's `dlopen` hands to `_dlopen_js` (Emscripten's
 * `struct dso`), the address and size of the file it read are kept. These are
 * the offsets the pinned release's own JavaScript reads them at
 * (`HEAPU32[handle+28>>>2]`); the glue is pinned by hash (S8), and the tests
 * compare what is counted with the sizes of the files loaded.
 */
const DSO_FILE_DATA = 28;
const DSO_FILE_DATA_SIZE = 32;
// The pinned dlopenInternal reads the null-terminated filename at handle+36.
const DSO_FILENAME = 36;

function refusal(size: number): string {
  return `not loaded: the memory limit has no room for its ${size} bytes`;
}

type Import = (...args: number[]) => unknown;

function isImport(value: unknown): value is Import {
  return typeof value === 'function';
}

/**
 * Counts each library a program opens itself, before its bytes are copied out.
 * Both imports that load a library are wrapped: `_dlopen_js` and the
 * asynchronous `_emscripten_dlopen_js`, which only Pyodide's own JavaScript
 * calls. A library the ceiling has no room for is not refused here: its
 * record is changed to say that C read nothing, so the linker reads the file
 * with `FS.readFile` instead, which `gateWholeFileReads` refuses. That way
 * the refusal comes back through the linker's own error path, as a failed
 * `dlopen` with a reason.
 */
export function gateLibraryOpens(environment: { [name: string]: unknown }, heap: () => Uint8Array, libraries: Libraries, diagnostic: (message: string) => void): void {
  let reported = false;
  for (const name of ['_dlopen_js', '_emscripten_dlopen_js']) {
    const original = environment[name];
    if (!isImport(original)) throw new Error(`the interpreter does not import ${name}`);
    environment[name] = (handle: number, ...rest: number[]): unknown => {
      const bytes = heap();
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const data = view.getUint32(handle + DSO_FILE_DATA, true);
      const size = view.getUint32(handle + DSO_FILE_DATA_SIZE, true);
      if (data !== 0 && size !== 0 && !libraries.admit(size)) {
        view.setUint32(handle + DSO_FILE_DATA, 0, true);
        view.setUint32(handle + DSO_FILE_DATA_SIZE, 0, true);
      }
      try {
        return original(handle, ...rest);
      } finally {
        // A memory interrupt can stop Python before it formats dlerror. Take
        // the name from the still-live handle, using the heap after any growth.
        const refused = libraries.refusedSize();
        if (refused !== undefined && !reported) {
          reported = true;
          const field = heap().subarray(handle + DSO_FILENAME, handle + DSO_FILENAME + 4096);
          const end = field.indexOf(0);
          if (end >= 0) {
            const filename = utf8Decode(field.subarray(0, end));
            if (filename.kind === 'Text') diagnostic(`could not load dynamic lib: ${filename.text}\nError: ${refusal(refused)}\n`);
          }
        }
      }
    };
  }
}

type ReadFile = (path: string, options?: unknown) => unknown;

function isReadFile(value: unknown): value is ReadFile {
  return typeof value === 'function';
}

/**
 * Counts each file read whole with `FS.readFile`, before it is read. While a
 * program runs only the linker calls it (Python reads files through system
 * calls). A file the ceiling has no room for is not read: the error is thrown
 * into the linker, which reports it to Python as a failed `dlopen`.
 */
export function gateWholeFileReads(fs: EmscriptenFs, rawFs: object, libraries: Libraries): void {
  const readFile: unknown = Reflect.get(rawFs, 'readFile');
  if (!isReadFile(readFile)) throw new Error('the interpreter filesystem has no readFile');
  const gated: ReadFile = (path, options) => {
    const size = fs.stat(path).size;
    if (!libraries.admit(size)) throw new Error(refusal(size));
    return Reflect.apply(readFile, rawFs, [path, options]);
  };
  Reflect.set(rawFs, 'readFile', gated);
}
