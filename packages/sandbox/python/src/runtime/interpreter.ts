// Runs one Python program in a fresh Pyodide interpreter (design 7.2, D11), on
// the calling thread, with the three limits of design 7.1:
//
// - Time: Pyodide's interpreter polls an "interrupt buffer" between bytecodes.
//   It only reads element 0, so the buffer here is a proxy whose element 0 is
//   computed from the clock when read. Past the deadline it reads as SIGINT and
//   Python raises KeyboardInterrupt. No SharedArrayBuffer and no second thread.
//   A kill is read the same way: element 0 also asks the caller whether the run
//   is to stop, and reads as SIGINT once it is.
// - Memory: the interpreter's request to grow its WebAssembly memory is refused
//   beyond the ceiling, so `malloc` fails and Python raises MemoryError. The
//   shared libraries the program loads count against the same ceiling (see
//   `libraries.ts`).
// - Output: stdout and stderr are collected here and capped.
//
// Each limit is detected by its own mechanism; once one is hit the run is
// stopped through the interrupt check and reported as `LimitExceeded`. A run
// stopped at the caller's request is reported as `Stopped`.
//
// This file has no host-specific import. Pyodide's own loader does: see
// `startInterpreter` for what that means on Node.

import { loadPyodide, version as loaderVersion } from 'pyodide';
import type { PyodideConfig } from 'pyodide';
import createPyodideModule from 'pyodide/pyodide.asm.mjs';
import { WorkspacePath, concatBytes, utf8Encode } from '@fwa/core';
import type { Option, ProcessLimits, SyncFs } from '@fwa/core';
import { WHEEL_MARKER_DIRECTORY } from '../install/unpack-reply.ts';
import type { BundledLibrary, PythonAssets } from './assets.ts';
import { PYODIDE_PINS, WORKSPACE_MOUNT } from './pins.ts';
import { describeThrown } from './describe.ts';
import { createLibraries, gateLibraryOpens, gateWholeFileReads } from './libraries.ts';
import type { Libraries } from './libraries.ts';
import { mountSyncFs, parseEmscriptenFs, sealInMemoryTree } from './syncfs-backend.ts';
import type { HeapAccess } from './syncfs-backend.ts';
import { PROCESSES_MODULE } from './processes.ts';
import { THREADS_MODULE, createThreadSwitch, stackSwitching } from './threads.ts';
import type { ThreadSwitch } from './threads.ts';
import { wasm } from './wasm-api.ts';
import type { WasmMemory } from './wasm-api.ts';

export type PythonLimits = Pick<ProcessLimits, 'wallMs' | 'memoryBytes' | 'outputBytes'>;

export type PythonLimitName = 'Time' | 'Memory' | 'Output';

export interface PythonRunOptions {
  /** The pinned interpreter, from `loadPythonAssets`. */
  readonly assets: PythonAssets;
  /** The tree shown at `/workspace`. */
  readonly workspace: SyncFs;
  /** The tree shown at the interpreter's `site-packages`. */
  readonly sitePackages: SyncFs;
  /**
   * The tree shown at the directory where the dynamic linker finds shared
   * libraries by name (`PYODIDE_PINS.sharedLibraries`), or none when no
   * shared library is installed.
   */
  readonly sharedLibraries: Option<SyncFs>;
  readonly code: string;
  /** The working directory, as a path inside `workspace`. */
  readonly cwd: WorkspacePath;
  /**
   * `wallMs` runs from the call, so it includes starting the interpreter.
   * `memoryBytes` is the ceiling on the interpreter's WebAssembly memory and
   * the shared libraries it loads, together.
   * `outputBytes` caps stdout and stderr together.
   */
  readonly limits: PythonLimits;
  /** The clock the deadline is measured on, in milliseconds. */
  readonly nowMs: () => number;
  /**
   * A synchronous call out of the interpreter, for a program the host wrote
   * itself (22.7, D35): the program sees it as `__fwa_host__`, gives it text
   * and gets text back. A program from a model has none. It must not throw.
   */
  readonly hostCall: Option<(message: string) => string>;
  /**
   * Whether the caller wants the run stopped: a kill (7.1). Asked once the
   * interpreter has started, before the program runs, and then from the
   * interrupt check while it runs, so it must be cheap: the interpreter checks
   * every few dozen bytecodes. It must not throw.
   */
  readonly stopRequested: () => boolean;
}

export type PythonEnd =
  /** The program ran to its end: 0, or the status it exited with, or 1 after an uncaught exception. */
  | { readonly kind: 'Exited'; readonly code: number }
  | { readonly kind: 'LimitExceeded'; readonly limit: PythonLimitName }
  /** `stopRequested` said so: before the program ran, or while it ran. A limit hit first is reported as that limit, and the output cap however the run ended. */
  | { readonly kind: 'Stopped' }
  /** The interpreter itself failed: it could not start, or it aborted. Not something the program can cause by raising. */
  | { readonly kind: 'Crashed'; readonly detail: string };

export interface PythonUsage {
  /** The size the interpreter's WebAssembly memory reached. It never shrinks. */
  readonly memoryBytes: number;
  /** How many shared libraries the dynamic linker loaded, and their size in bytes. */
  readonly libraries: number;
  readonly libraryBytes: number;
  /** From the call until the interpreter was ready to run the program. */
  readonly startMs: number;
  /** From the call until the run ended. */
  readonly totalMs: number;
}

export interface PythonRun {
  readonly end: PythonEnd;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  readonly usage: PythonUsage;
}

export { WORKSPACE_MOUNT };

/** Emscripten's `/proc`, which is not made of ordinary files. */
const SPECIAL_FILES = '/proc';

interface Output {
  readonly stdout: (bytes: Uint8Array) => number;
  readonly stderr: (bytes: Uint8Array) => number;
  readonly diagnostic: (message: string) => void;
  readonly collected: () => { readonly stdout: Uint8Array; readonly stderr: Uint8Array };
}

/** Collects both streams up to `capBytes` in total. What does not fit is dropped and reported once. */
function createOutput(capBytes: number, overflowed: () => void): Output {
  const stdout: Uint8Array[] = [];
  const stderr: Uint8Array[] = [];
  let used = 0;
  const into =
    (pieces: Uint8Array[]) =>
    (bytes: Uint8Array): number => {
      const room = capBytes - used;
      // The bytes are a view of the interpreter's memory, so they are copied.
      const kept = new Uint8Array(bytes.subarray(0, Math.min(room, bytes.length)));
      if (kept.length > 0) pieces.push(kept);
      used += kept.length;
      if (bytes.length > room) overflowed();
      // Everything is reported as written, so that Python does not retry.
      return bytes.length;
    };
  return {
    stdout: into(stdout),
    stderr: into(stderr),
    // A diagnostic from the host must not turn a kill into an output violation.
    diagnostic: (message) => {
      const bytes = utf8Encode(message);
      if (bytes.length <= capBytes - used) into(stderr)(bytes);
    },
    collected: () => ({ stdout: concatBytes(stdout), stderr: concatBytes(stderr) }),
  };
}

const PROGRAM_NAME = '<python>';

/**
 * Evaluates to a function that runs the program the way `python file.py` would
 * and returns its exit status: with processes (`processes.ts`), and threads
 * when given their switch (`threads.ts`), whose non-daemon threads it joins
 * once the main thread is done, as Python does; a failure there is reported
 * only when the main thread did not fail. Reporting and flushing can call
 * program code too, so both stay under the interrupt check.
 */
const DRIVER = `
def __fwa_run(source, directory, interrupted, host, processes, threads, switch):
    import linecache, os, sys, traceback, types
    import pyodide.webloop
    def no_event_loop(callback, delay):
        callback.destroy()
        raise RuntimeError("the sandbox runs no event loop: asyncio's callbacks would run after the program has ended")
    pyodide.webloop.scheduleCallback = no_event_loop
    # Pyodide starts with its loop marked as running; under \`python file.py\` none is, and Django refuses database calls while one is.
    import asyncio
    asyncio._set_running_loop(None)
    def load(name, text):
        module = sys.modules[name] = types.ModuleType(name)
        exec(compile(text, f"<{name}>", "exec"), module.__dict__)
        return module
    scope = {"__name__": "__main__"}
    if host is not None:
        scope["__fwa_host__"] = host
    failure = None
    installed = None
    # The handlers make no calls, so no interrupt can come before they end.
    try:
        load("_fwa_processes", processes).install()
        if switch is not None:
            installed = load("_fwa_threads", threads)
            installed.install(switch)
        os.chdir(directory)
        linecache.cache[${JSON.stringify(PROGRAM_NAME)}] = (len(source), None, source.splitlines(True), ${JSON.stringify(PROGRAM_NAME)})
        exec(compile(source, ${JSON.stringify(PROGRAM_NAME)}, "exec"), scope)
    except BaseException as error:
        failure = error
    if installed is not None:
        try:
            import threading
            threading._shutdown()
        except BaseException as error:
            if failure is None:
                failure = error
        finally:
            installed.closed = True
    status = 0
    try:
        # A stopped run must not format its exception through user code again.
        if interrupted():
            status = 1
        elif isinstance(failure, SystemExit):
            if failure.code is None:
                status = 0
            elif isinstance(failure.code, int):
                status = failure.code & 0xFF
            else:
                print(failure.code, file=sys.stderr)
                status = 1
        elif failure is not None:
            traceback.print_exception(failure.with_traceback(failure.__traceback__.tb_next))
            status = 1
    except KeyboardInterrupt:
        status = 1
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.flush()
        except (Exception, KeyboardInterrupt):
            if status == 0:
                status = 120
    return status
__fwa_run
`;

/**
 * `host` is the program's host call, or `undefined`, which Python sees as
 * `None`. Not `null`: that arrives in Python as a value of its own which is
 * not `None`. So is `threadSwitch`.
 */
type DriverArguments = [
  source: string,
  directory: string,
  interrupted: () => boolean,
  host: ((message: string) => string) | undefined,
  processes: string,
  threads: string,
  threadSwitch: ThreadSwitch | undefined,
];
type Driver = ((...parameters: DriverArguments) => unknown) & { readonly callPromising: (...parameters: DriverArguments) => Promise<unknown> };

function isDriver(value: unknown): value is Driver {
  return typeof value === 'function' && typeof Reflect.get(value, 'callPromising') === 'function';
}

type ScheduleCallback = (callback: () => void, delayMs: number) => void;

function isScheduleCallback(value: unknown): value is ScheduleCallback {
  return typeof value === 'function';
}

/**
 * Pyodide starts a call on a stack of its own (`callPromising`) in a later
 * task of the host's event loop; for a thread that would give the host's
 * thread to other work mid-run (D4), so this starts it in a microtask.
 */
function startCallsInMicrotasks(interpreter: Interpreter): Option<string> {
  const api: unknown = Reflect.get(interpreter, '_api');
  if (typeof api !== 'object' || api === null) return { kind: 'Some', value: 'the interpreter has no internal API to schedule threads with' };
  const schedule: unknown = Reflect.get(api, 'scheduleCallback');
  if (!isScheduleCallback(schedule)) return { kind: 'Some', value: 'the interpreter has no scheduler to start threads with' };
  const immediate: ScheduleCallback = (callback, delayMs) => {
    if (delayMs <= 2) queueMicrotask(callback);
    else schedule(callback, delayMs);
  };
  Reflect.set(api, 'scheduleCallback', immediate);
  return { kind: 'None' };
}

const WASM_PAGE_BYTES = 65536;
const SIGINT = 2;

type CreateModule = NonNullable<PyodideConfig['createPyodideModule']>;
type EmscriptenSettings = Parameters<CreateModule>[0];
type PreRun = EmscriptenSettings['preRun'][number];
type InstantiateWasm = NonNullable<EmscriptenSettings['instantiateWasm']>;
type Interpreter = Awaited<ReturnType<typeof loadPyodide>>;

type HeapResize = (requestedBytes: number) => unknown;

function isHeapResize(value: unknown): value is HeapResize {
  return typeof value === 'function';
}

type Allocator = (size: number) => number;

function isAllocator(value: unknown): value is Allocator {
  return typeof value === 'function';
}

interface ImportEnvironment {
  [name: string]: unknown;
}

function isImportEnvironment(value: unknown): value is ImportEnvironment {
  return typeof value === 'object' && value !== null;
}

const describe = describeThrown;

/**
 * What the limits have observed so far. The first limit hit is the one
 * reported. A kill is kept apart: it stops the run as a limit does. A limit
 * hit before it is the outcome, and so is the output cap passed after it (7.1:
 * reported however the run ended); no other limit is counted after it.
 */
interface Watch {
  readonly stop: () => Option<PythonLimitName>;
  readonly hit: (limit: PythonLimitName) => void;
  readonly killed: () => boolean;
  readonly kill: () => void;
}

function createWatch(): Watch {
  let stopped: Option<PythonLimitName> = { kind: 'None' };
  let killed = false;
  return {
    stop: () => stopped,
    hit: (limit) => {
      if (stopped.kind === 'None' && (!killed || limit === 'Output')) stopped = { kind: 'Some', value: limit };
    },
    killed: () => killed,
    kill: () => {
      if (stopped.kind === 'None') killed = true;
    },
  };
}

/** A value that one of the loader's callbacks provides later. */
interface Slot<T> {
  readonly get: () => Option<T>;
  readonly set: (value: T) => void;
}

function createSlot<T>(): Slot<T> {
  let held: Option<T> = { kind: 'None' };
  return {
    get: () => held,
    set: (value) => {
      held = { kind: 'Some', value };
    },
  };
}

interface Started {
  readonly interpreter: Interpreter;
  readonly memory: WasmMemory;
  readonly libraries: Libraries;
}

type LoadLibrary = (module: unknown, flags: { readonly loadAsync: false; readonly nodelete: true; readonly allowUndefined: true }, name: string, scope: object) => unknown;

function isLoadLibrary(value: unknown): value is LoadLibrary {
  return typeof value === 'function';
}

/**
 * Loads, from their compiled modules, the libraries of the packages built
 * into the host whose wheels are installed in this layer (7.2, V10), and
 * registers each under the path Python's import asks the dynamic loader for.
 * Python then finds it loaded and never reads the file. Each is linked against
 * the interpreter alone (the glue's `allowUndefined`): linked as Python's own
 * loading links, the glue would also bind every symbol still open anywhere,
 * wrapping some for the function table by compiling a module at run time,
 * which such a host refuses. A library that takes the address of a function
 * written in JavaScript cannot be built in this way; the build checks for it.
 */
function registerBundledLibraries(glue: object, libraries: readonly BundledLibrary[], sitePackages: SyncFs): Option<string> {
  if (libraries.length === 0) return { kind: 'None' };
  const load: unknown = Reflect.get(glue, 'loadWebAssemblyModule');
  const preloaded: unknown = Reflect.get(glue, 'preloadedWasm');
  if (!isLoadLibrary(load) || typeof preloaded !== 'object' || preloaded === null) return { kind: 'Some', value: 'the interpreter has no way to register a compiled library' };
  for (const library of libraries) {
    const marker = WorkspacePath.parse(`/${WHEEL_MARKER_DIRECTORY}/${library.wheel}`);
    if (!marker.ok) return { kind: 'Some', value: `${library.wheel} cannot be a file name` };
    if (!sitePackages.stat(marker.value).ok) continue;
    const path = `${PYODIDE_PINS.sitePackages}/${library.path}`;
    try {
      Reflect.set(preloaded, path, load(library.module, { loadAsync: false, nodelete: true, allowUndefined: true }, path, {}));
    } catch (cause) {
      return { kind: 'Some', value: `the compiled library ${library.path} could not be loaded: ${describe(cause)}` };
    }
  }
  return { kind: 'None' };
}

type StartFailure =
  | { readonly kind: 'MemoryCeiling' }
  | { readonly kind: 'Failed'; readonly detail: string; readonly memory: Option<WasmMemory> };

type StartResult = { readonly ok: true; readonly value: Started } | { readonly ok: false; readonly error: StartFailure };

/**
 * Starts a fresh interpreter from `options.assets`.
 *
 * Pyodide's loader has no way to be handed the interpreter and the standard
 * library as bytes: it reads `pyodide.asm.wasm` and `python_stdlib.zip` itself
 * from the directory it was loaded from (with `node:fs` on Node). The checked
 * bytes are put in through the two Emscripten hooks the loader exposes
 * (`createPyodideModule`): `instantiateWasm`, and the first `preRun` step,
 * which writes the standard library. The loader's own copies are still read
 * and then dropped unused. On a host where the loader's directory does not
 * hold those two files, its reads fail; that needs a change in Pyodide.
 */
async function startInterpreter(options: PythonRunOptions, output: Output, watch: Watch): Promise<StartResult> {
  const { assets, limits } = options;
  const ceilingPages = Math.floor(limits.memoryBytes / WASM_PAGE_BYTES);
  const ceilingBytes = ceilingPages * WASM_PAGE_BYTES;

  const memory = createSlot<WasmMemory>();
  const mountFailure = createSlot<string>();
  const heap = createSlot<HeapAccess>();
  // The memory grows in whole pages, so its room is the whole pages left
  // under the ceiling once the loaded libraries are counted.
  const roomPages = (): number => Math.floor((ceilingBytes - libraries.bytes()) / WASM_PAGE_BYTES);
  const libraries = createLibraries(
    (counted) => {
      const current = memory.get();
      return ceilingBytes - counted - (current.kind === 'Some' ? current.value.buffer.byteLength : 0);
    },
    () => watch.hit('Memory'),
  );
  const glue = createSlot<object>();
  let rejectInstantiation: (cause: unknown) => void = () => undefined;
  const instantiationFailed = new Promise<never>((_resolve, reject) => {
    rejectInstantiation = reject;
  });
  // A failed instantiation is reported through the race below; this keeps the
  // host from also treating it as an unhandled rejection.
  instantiationFailed.catch(() => undefined);

  const instantiateWasm: InstantiateWasm = (imports, receive) => {
    const environment: unknown = imports['env'];
    if (!isImportEnvironment(environment)) throw new Error('the interpreter has no import environment');

    // The loader normally supplies these two imports from a helper module. This
    // is its own substitute for engines without that module's features: a
    // value no Python object can be, used to signal an error across the bridge.
    const errorMarker = Symbol('error marker');
    environment['Jsv_GetError_import'] = () => errorMarker;
    environment['JsvError_Check'] = (value: unknown) => value === errorMarker;

    // The memory ceiling, part one: a request beyond it is refused.
    const resize = environment['emscripten_resize_heap'];
    if (!isHeapResize(resize)) throw new Error('the interpreter does not import emscripten_resize_heap');
    environment['emscripten_resize_heap'] = (requested: number): unknown => {
      // Compared with whole pages: a request granted here that the clamp in
      // part two then cut short would be a heap Emscripten believes it has.
      if (requested >>> 0 > roomPages() * WASM_PAGE_BYTES) {
        watch.hit('Memory');
        return 0;
      }
      return resize(requested);
    };
    // Part three: the shared libraries a program loads count against the same ceiling.
    gateLibraryOpens(environment, () => {
      const access = heap.get();
      if (access.kind === 'None') throw new Error('a library was opened before the interpreter heap was available');
      return access.value.bytes();
    }, libraries, output.diagnostic);

    wasm.instantiate(assets.module, imports).then((instance) => {
      const exported = instance.exports['memory'];
      if (!(exported instanceof wasm.Memory)) {
        rejectInstantiation(new Error('the interpreter does not export its memory'));
        return;
      }
      memory.set(exported);
      if (exported.buffer.byteLength > ceilingBytes) {
        watch.hit('Memory');
        rejectInstantiation(new Error('the interpreter needs more memory to start than the ceiling allows'));
        return;
      }
      // Part two: Emscripten grows by more than was asked for. A request within
      // the ceiling is granted, but the memory never grows past the ceiling
      // less what the loaded libraries take.
      const grow = exported.grow.bind(exported);
      exported.grow = (pages: number): number =>
        grow(Math.min(pages, roomPages() - exported.buffer.byteLength / WASM_PAGE_BYTES));
      receive(instance, assets.module);
    }, rejectInstantiation);
    return {};
  };

  // Replaces the loader's step that fetches the standard library and writes it
  // to the interpreter's in-memory filesystem (S2). The rest of that step is
  // repeated here because other parts of Pyodide read what it sets.
  const installStandardLibrary: PreRun = (module) => {
    const packed = module.HEAPU32[module._Py_Version >>> 2] ?? 0;
    const major = (packed >>> 24) & 0xff;
    const minor = (packed >>> 16) & 0xff;
    const micro = (packed >>> 8) & 0xff;
    if (`${major}.${minor}.${micro}` !== PYODIDE_PINS.python) {
      throw new Error(`the interpreter is Python ${major}.${minor}.${micro}, not the pinned ${PYODIDE_PINS.python}`);
    }
    module.API.pyVersionTuple = [major, minor, micro];
    module.API.sitePackages = PYODIDE_PINS.sitePackages;
    module.FS.mkdirTree(PYODIDE_PINS.sitePackages);
    module.FS.mkdirTree(`/lib/python${major}.${minor}/lib-dynload`);
    module.FS.writeFile(`/lib/python${major}${minor}.zip`, assets.stdlib);

    const allocate: unknown = Reflect.get(module, 'mmapAlloc');
    if (!isAllocator(allocate)) throw new Error('the interpreter does not expose mmapAlloc');
    heap.set({ allocate, bytes: () => module.HEAPU8 });
    glue.set(module);
  };

  const createModule: CreateModule = (settings) => {
    const [, ...afterStandardLibrary] = settings.preRun;
    if (afterStandardLibrary.length + 1 !== settings.preRun.length) {
      throw new Error('the loader has no step for the standard library to replace');
    }
    return Promise.race([
      createPyodideModule({ ...settings, instantiateWasm, preRun: [installStandardLibrary, ...afterStandardLibrary] }),
      instantiationFailed,
    ]);
  };

  const line = (sink: (bytes: Uint8Array) => number) => (text: string) => {
    sink(utf8Encode(`${text}\n`));
  };

  if (loaderVersion !== PYODIDE_PINS.version) {
    return {
      ok: false,
      error: {
        kind: 'Failed',
        detail: `the installed Pyodide is ${loaderVersion}, not the pinned ${PYODIDE_PINS.version}`,
        memory: memory.get(),
      },
    };
  }

  let interpreter: Interpreter;
  try {
    interpreter = await loadPyodide({
      createPyodideModule: createModule,
      lockFileContents: assets.lockText,
      // Hygiene, not containment (design 7.2): `import js` sees an empty object.
      jsglobals: {},
      env: { HOME: WORKSPACE_MOUNT },
      args: [],
      packages: [],
      stdin: () => null,
      stdout: line(output.stdout),
      stderr: line(output.stderr),
      // asyncio's loop would wait on the host's event loop, which a program never gives back (D4).
      enableRunUntilComplete: false,
      checkAPIVersion: true,
      // Emscripten does not wait for this hook's result, so it must not reject.
      fsInit: async (fs, info) => {
        try {
          const emscripten = parseEmscriptenFs(fs);
          if (emscripten.kind === 'None') throw new Error('the interpreter filesystem is not the expected Emscripten FS');
          const access = heap.get();
          if (access.kind === 'None') throw new Error('the interpreter heap is not available yet');
          if (info.sitePackages !== PYODIDE_PINS.sitePackages) {
            throw new Error(`site-packages is ${info.sitePackages}, not the pinned ${PYODIDE_PINS.sitePackages}`);
          }
          mountSyncFs(emscripten.value, WORKSPACE_MOUNT, options.workspace, access.value);
          mountSyncFs(emscripten.value, PYODIDE_PINS.sitePackages, options.sitePackages, access.value);
          if (options.sharedLibraries.kind === 'Some') {
            mountSyncFs(emscripten.value, PYODIDE_PINS.sharedLibraries, options.sharedLibraries.value, access.value);
          }
        } catch (cause) {
          mountFailure.set(describe(cause));
        }
      },
    });
  } catch (cause) {
    if (watch.stop().kind === 'Some') return { ok: false, error: { kind: 'MemoryCeiling' } };
    return { ok: false, error: { kind: 'Failed', detail: describe(cause), memory: memory.get() } };
  }

  const mounted = mountFailure.get();
  const exported = memory.get();
  if (mounted.kind === 'Some') return { ok: false, error: { kind: 'Failed', detail: mounted.value, memory: exported } };
  if (exported.kind === 'None') {
    return { ok: false, error: { kind: 'Failed', detail: 'the interpreter started without a memory', memory: exported } };
  }
  const emscripten = parseEmscriptenFs(interpreter.FS);
  if (emscripten.kind === 'None') {
    return { ok: false, error: { kind: 'Failed', detail: 'the interpreter filesystem is not the expected Emscripten FS', memory: exported } };
  }
  gateWholeFileReads(emscripten.value, interpreter.FS, libraries);
  const module = glue.get();
  if (module.kind === 'None') return { ok: false, error: { kind: 'Failed', detail: 'the interpreter started without its glue', memory: exported } };
  const registered = registerBundledLibraries(module.value, assets.libraries, options.sitePackages);
  if (registered.kind === 'Some') {
    if (watch.stop().kind === 'Some') return { ok: false, error: { kind: 'MemoryCeiling' } };
    return { ok: false, error: { kind: 'Failed', detail: registered.value, memory: exported } };
  }
  return { ok: true, value: { interpreter, memory: exported.value, libraries } };
}

function pythonDirectory(cwd: WorkspacePath): string {
  return cwd === '/' ? WORKSPACE_MOUNT : `${WORKSPACE_MOUNT}${cwd}`;
}

/**
 * The status of a program that ended the interpreter itself, with `os._exit`.
 * Pyodide reports that by throwing an error named `Exit` that carries it.
 */
function exitStatusOf(thrown: unknown): Option<number> {
  if (thrown instanceof Error && thrown.name === 'Exit' && 'status' in thrown && typeof thrown.status === 'number') {
    return { kind: 'Some', value: thrown.status };
  }
  return { kind: 'None' };
}

/**
 * On Node, Emscripten writes the status of a program that calls `os._exit`
 * into `process.exitCode`, which is the host's, not the program's. This reads
 * the host's value before a run and returns the function that puts it back.
 * On hosts without `process` there is nothing to keep.
 */
function keepHostExitCode(): () => void {
  const host: unknown = Reflect.get(globalThis, 'process');
  if (typeof host !== 'object' || host === null || !('exitCode' in host)) return () => undefined;
  const before: unknown = host.exitCode;
  return () => {
    Reflect.set(host, 'exitCode', before);
  };
}

/** Runs the program in a started interpreter and says how it ended, limits aside. */
async function runProgram(options: PythonRunOptions, interpreter: Interpreter, output: Output, watch: Watch, deadline: number): Promise<PythonEnd> {
  // The time limit, and the way every limit stops the program: while the
  // program runs, element 0 of this "buffer" reads as SIGINT once a limit has
  // been hit or a kill asked for. The interpreter reads it once every 50
  // passes through its loop and call checkpoints, and also writes 0 to it,
  // which is ignored.
  let running = false;
  let handingOver = (): boolean => false;
  const poll = (): number => {
    if (!running || handingOver()) return 0;
    if (watch.stop().kind === 'None' && !watch.killed()) {
      if (options.stopRequested()) watch.kill();
      else if (options.nowMs() >= deadline) watch.hit('Time');
    }
    return watch.stop().kind === 'Some' || watch.killed() ? SIGINT : 0;
  };
  const signals = new Proxy(new Uint8Array(1), {
    get: (target, key) => (key === '0' ? poll() : Reflect.get(target, key)),
    set: () => true,
  });

  try {
    interpreter.setStdout({ write: output.stdout });
    interpreter.setStderr({ write: output.stderr });
    // After the streams are set, because setting them creates device files.
    const emscripten = parseEmscriptenFs(interpreter.FS);
    if (emscripten.kind === 'None') throw new Error('the interpreter filesystem is not the expected Emscripten FS');
    sealInMemoryTree(emscripten.value, [WORKSPACE_MOUNT, PYODIDE_PINS.sitePackages, PYODIDE_PINS.sharedLibraries, SPECIAL_FILES]);
    interpreter.setInterruptBuffer(signals);
    const driver: unknown = interpreter.runPython(DRIVER);
    if (!isDriver(driver)) throw new Error('the driver did not evaluate to a function');
    const threadFailures: unknown[] = [];
    const threads = stackSwitching()
      ? createThreadSwitch((cause) => {
          threadFailures.push(cause);
        })
      : undefined;
    handingOver = threads === undefined ? () => false : threads.handingOver;
    if (threads !== undefined) {
      const refused = startCallsInMicrotasks(interpreter);
      if (refused.kind === 'Some') return { kind: 'Crashed', detail: refused.value };
    }
    const parameters: DriverArguments = [
      options.code,
      pythonDirectory(options.cwd),
      () => watch.stop().kind === 'Some' || watch.killed(),
      options.hostCall.kind === 'Some' ? options.hostCall.value : undefined,
      PROCESSES_MODULE,
      THREADS_MODULE,
      threads?.threadSwitch,
    ];
    running = true;
    const status: unknown = threads === undefined ? driver(...parameters) : await driver.callPromising(...parameters);
    const [threadFailure] = threadFailures;
    if (threadFailure !== undefined) return { kind: 'Crashed', detail: `a thread failed: ${describe(threadFailure)}` };
    if (typeof status !== 'number') throw new Error('the driver did not return an exit status');
    return { kind: 'Exited', code: status };
  } catch (thrown) {
    const status = exitStatusOf(thrown);
    return status.kind === 'Some' ? { kind: 'Exited', code: status.value } : { kind: 'Crashed', detail: describe(thrown) };
  } finally {
    running = false;
    // The usual traceback may itself be what was interrupted. Report the
    // reason directly to the capped stream, without calling back into Python.
    const stop = watch.stop();
    if (stop.kind === 'Some' && stop.value === 'Memory') output.diagnostic('MemoryError\n');
    else if (watch.killed() || (stop.kind === 'Some' && stop.value === 'Time')) output.diagnostic('KeyboardInterrupt\n');
  }
}

/**
 * Runs `options.code` in a fresh interpreter and reports how it ended. Both
 * trees are committed when the run ends, however it ends.
 */
export async function runPython(options: PythonRunOptions): Promise<PythonRun> {
  const { limits, nowMs } = options;
  const startedAt = nowMs();
  const watch = createWatch();
  const output = createOutput(limits.outputBytes, () => watch.hit('Output'));
  const restoreHostExitCode = keepHostExitCode();

  const started = await startInterpreter(options, output, watch);
  const startMs = nowMs() - startedAt;

  let end: PythonEnd;
  let memoryBytes: number;
  // A kill that came while the interpreter started: the program does not run.
  if (started.ok && options.stopRequested()) watch.kill();
  if (started.ok && watch.killed()) {
    end = { kind: 'Stopped' };
    memoryBytes = started.value.memory.buffer.byteLength;
  } else if (started.ok) {
    end = await runProgram(options, started.value.interpreter, output, watch, startedAt + limits.wallMs);
    memoryBytes = started.value.memory.buffer.byteLength;
  } else {
    const failure = started.error;
    end = failure.kind === 'MemoryCeiling' ? { kind: 'LimitExceeded', limit: 'Memory' } : { kind: 'Crashed', detail: failure.detail };
    memoryBytes = failure.kind === 'Failed' && failure.memory.kind === 'Some' ? failure.memory.value.buffer.byteLength : 0;
  }

  // A limit that was hit is the outcome, whatever the program made of it; so is a kill.
  const stop = watch.stop();
  if (stop.kind === 'Some') end = { kind: 'LimitExceeded', limit: stop.value };
  else if (watch.killed()) end = { kind: 'Stopped' };

  restoreHostExitCode();
  // Process exit is a commit point (design 6.2).
  options.workspace.commit();
  options.sitePackages.commit();

  const collected = output.collected();
  return {
    end,
    stdout: collected.stdout,
    stderr: collected.stderr,
    usage: {
      memoryBytes,
      libraries: started.ok ? started.value.libraries.count() : 0,
      libraryBytes: started.ok ? started.value.libraries.bytes() : 0,
      startMs,
      totalMs: nowMs() - startedAt,
    },
  };
}
