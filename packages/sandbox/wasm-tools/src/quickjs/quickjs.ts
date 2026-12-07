/**
 * Host-neutral binding for the QuickJS engine built by `build/quickjs/build.sh`.
 *
 * It runs unchanged on Node, Deno, browsers and Cloudflare Workers: it uses
 * only `WebAssembly`, `TextEncoder` and `TextDecoder`, compiles nothing by
 * itself and never waits. One `QuickJs` object is one wasm instance holding
 * one fresh runtime and one context. Nothing is shared between instances.
 *
 * Everything that crosses the wasm boundary is UTF-8 text. The engine has no
 * file, network, process or clock access: what the guest can reach outside
 * its own heap is exactly the `QuickJsHost` passed to `instantiate`.
 *
 * Expected failures of guest code are typed outcomes. A thrown `Error` from
 * this module always means a bug: wrong use of the API, a host callback that
 * threw, or an engine fault.
 */

import { wasm } from '../wasm-api/wasm-api.ts';
import type { WasmExportDescriptor, WasmImportDescriptor, WasmInstance, WasmMemory, WasmModule } from '../wasm-api/wasm-api.ts';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Both limits are required. There are no defaults. */
export interface QuickJsLimits {
  /**
   * Engine heap limit in bytes (`JS_SetMemoryLimit`). The wasm linear memory
   * is bounded by the same number: it can grow by at most `memoryBytes`
   * (rounded up to 64 KiB pages) beyond its size at instantiation.
   */
  readonly memoryBytes: number;
  /**
   * Engine stack limit in bytes (`JS_SetMaxStackSize`), measured on the wasm
   * shadow stack. At most `quickJsMaxStackBytes`.
   *
   * Guest recursion also uses the host's own call stack, which the engine
   * cannot measure. When that runs out first the outcome is `StackOverflow`
   * with `detectedBy: 'Host'`. On Node 24 with its default stack size, plain
   * guest recursion reaches the host's limit at roughly 400 KiB of shadow
   * stack, and the engine's recursive parsers (deeply nested source or JSON)
   * reach it below 64 KiB.
   */
  readonly stackBytes: number;
}

export type HostCallReply =
  | { readonly kind: 'Returned'; readonly json: string }
  | { readonly kind: 'Threw'; readonly message: string };

export type LogLevel = 'log' | 'info' | 'warn' | 'error';

/**
 * The guest's whole view of the outside world. The callbacks must not throw
 * and must not call back into the same `QuickJs`: either ends the instance
 * and surfaces as a thrown `Error` from the method that was running.
 */
export interface QuickJsHost {
  /**
   * Called by the engine's interrupt handler periodically, and before every
   * promise job. `'Interrupt'` aborts the running script and ends the
   * instance (cooperative time limit).
   */
  readonly shouldInterrupt: () => 'Continue' | 'Interrupt';
  /** Synchronous host call from guest code: name and JSON text in, JSON text out or an error. */
  readonly callSync: (name: string, argsJson: string) => HostCallReply;
  /**
   * Asynchronous host call requested by guest code. The guest promise exists
   * already; the host answers later with `QuickJs.settle(callId, ...)`.
   */
  readonly callAsync: (callId: number, name: string, argsJson: string) => void;
  /** Text written by console.log / info / warn / error in the guest. */
  readonly log: (level: LogLevel, text: string) => void;
  /** Milliseconds since the epoch for `Date.now()` and `new Date()`. Must be finite. */
  readonly nowMs: () => number;
  /** Value for `Math.random()`. Must be in [0, 1). */
  readonly random: () => number;
}

/**
 * A value thrown by guest code. For a thrown `Error` these are its `name`,
 * `message` and `stack` (the engine's stack text, one `    at ...` line per
 * frame). For any other thrown value `name` is `'ThrownValue'`, `message` is
 * the value converted to a string and `stack` is empty.
 */
export interface GuestError {
  readonly name: string;
  readonly message: string;
  readonly stack: string;
}

/**
 * A guest value after `JSON.stringify`. `NoJson` means the value has no JSON
 * form: `undefined`, a function or a symbol.
 */
export type GuestValue =
  | { readonly kind: 'Json'; readonly json: string }
  | { readonly kind: 'NoJson' };

export type Threw = { readonly kind: 'Threw'; readonly error: GuestError };

/**
 * Ways the engine or the host ends guest code.
 *
 * - `Interrupted`: the host answered `'Interrupt'`. The instance is finished:
 *   every later call except `dispose` throws.
 * - `OutOfMemory`: an uncaught engine out-of-memory error. The instance stays usable.
 * - `StackOverflow`, `detectedBy: 'Engine'`: an uncaught engine stack-overflow
 *   error (`stackBytes` reached). The instance stays usable.
 * - `StackOverflow`, `detectedBy: 'Host'`: the host's own call stack ran out
 *   before `stackBytes` was reached. The instance is finished.
 */
export type Aborted =
  | { readonly kind: 'Interrupted' }
  | { readonly kind: 'OutOfMemory' }
  | { readonly kind: 'StackOverflow'; readonly detectedBy: 'Engine' | 'Host' };

export type EvalOutcome = { readonly kind: 'Returned'; readonly value: GuestValue } | Threw | Aborted;

/** `Threw` here is a syntax error; errors while running are seen through `mainState`. */
export type StartOutcome = { readonly kind: 'Started' } | Threw | Aborted;

export type MainState =
  | { readonly kind: 'Pending' }
  | { readonly kind: 'Fulfilled'; readonly value: GuestValue }
  | { readonly kind: 'Rejected'; readonly error: GuestError }
  | Aborted;

/** `Threw`: a job failed outside any promise (for example a FinalizationRegistry callback). */
export type JobsOutcome = { readonly kind: 'Idle' } | Threw | Aborted;

export type HostCallSettlement =
  /** `text` is the string the guest's promise resolves with; what it means is between the host and the guest's code. */
  | { readonly kind: 'Resolve'; readonly text: string }
  | { readonly kind: 'Reject'; readonly message: string };

/** `OutOfMemory`: the guest promise could not be settled within the memory limit. */
export type SettleOutcome = { readonly kind: 'Settled' } | { readonly kind: 'OutOfMemory' };

// ---------------------------------------------------------------------------
// Facts about the wasm module, mirrored from build/quickjs/shim.c
// ---------------------------------------------------------------------------

/** Every import of `quickjs.wasm`. `instantiate` refuses a module with any other list. */
export const quickJsImports: readonly { readonly module: string; readonly name: string }[] = [
  { module: 'host', name: 'call_async' },
  { module: 'host', name: 'call_sync' },
  { module: 'host', name: 'log' },
  { module: 'host', name: 'now_ms' },
  { module: 'host', name: 'panic' },
  { module: 'host', name: 'random' },
  { module: 'host', name: 'should_interrupt' },
];

/** Every export of `quickjs.wasm`. */
export const quickJsExports: readonly string[] = [
  '_initialize',
  'memory',
  'qjs_alloc',
  'qjs_eval',
  'qjs_free',
  'qjs_init',
  'qjs_main_state',
  'qjs_max_stack_limit',
  'qjs_memory_used',
  'qjs_reply_alloc',
  'qjs_result_len',
  'qjs_result_ptr',
  'qjs_run_jobs',
  'qjs_settle',
];

/**
 * Largest `stackBytes`: the 1 MiB shadow stack the module is linked with,
 * less the 64 KiB the engine may use after its last stack check.
 */
export const quickJsMaxStackBytes = 1024 * 1024 - 64 * 1024;

const STATUS_JSON = 0;
const STATUS_NO_JSON = 1;
const STATUS_THREW = 2;
const STATUS_INTERRUPTED = 3;
const STATUS_OUT_OF_MEMORY = 4;
const STATUS_STACK_OVERFLOW = 5;
const STATUS_PENDING = 6;
const STATUS_UNKNOWN_CALL = 7;
const STATUS_NOT_A_PROMISE = 8;
const STATUS_BAD_STACK_LIMIT = 10;

const LOG_LEVELS: readonly LogLevel[] = ['log', 'info', 'warn', 'error'];

const ASYNC_MAIN_PREFIX = '(async function () {';
const ASYNC_MAIN_SUFFIX = '\n})()';

// ---------------------------------------------------------------------------
// The wasm instance, parsed once
// ---------------------------------------------------------------------------

interface Engine {
  readonly memory: WasmMemory;
  readonly initialize: () => void;
  readonly alloc: (size: number) => number;
  readonly free: (ptr: number) => void;
  readonly replyAlloc: (size: number) => number;
  readonly maxStackLimit: () => number;
  readonly init: (memoryLimit: number, stackLimit: number) => number;
  readonly evaluate: (code: number, codeLength: number, fileName: number, mode: number) => number;
  readonly mainState: () => number;
  readonly settle: (callId: number, kind: number, text: number, length: number) => number;
  readonly runJobs: () => number;
  readonly resultPtr: () => number;
  readonly resultLen: () => number;
  readonly memoryUsed: () => number;
}

type WasmFunction = (...args: number[]) => unknown;

function parseEngine(instance: WasmInstance): Engine {
  const exports = instance.exports;
  const memory = exports['memory'];
  if (!(memory instanceof wasm.Memory)) {
    throw new Error('quickjs.wasm: export "memory" is missing or is not a memory');
  }
  const fn = (name: string): WasmFunction => {
    const value = exports[name];
    if (typeof value !== 'function') {
      throw new Error(`quickjs.wasm: export "${name}" is missing or is not a function`);
    }
    return (...args) => {
      const result: unknown = Reflect.apply(value, undefined, args);
      return result;
    };
  };
  const returningNumber = (name: string): ((...args: number[]) => number) => {
    const call = fn(name);
    return (...args) => {
      const result = call(...args);
      if (typeof result !== 'number') {
        throw new Error(`quickjs.wasm: export "${name}" did not return a number`);
      }
      // i32 results arrive signed; pointers and sizes are unsigned.
      return result >>> 0;
    };
  };
  const returningNothing = (name: string): ((...args: number[]) => void) => {
    const call = fn(name);
    return (...args) => {
      call(...args);
    };
  };
  return {
    memory,
    initialize: returningNothing('_initialize'),
    alloc: returningNumber('qjs_alloc'),
    free: returningNothing('qjs_free'),
    replyAlloc: returningNumber('qjs_reply_alloc'),
    maxStackLimit: returningNumber('qjs_max_stack_limit'),
    init: returningNumber('qjs_init'),
    evaluate: returningNumber('qjs_eval'),
    mainState: returningNumber('qjs_main_state'),
    settle: returningNumber('qjs_settle'),
    runJobs: returningNumber('qjs_run_jobs'),
    resultPtr: returningNumber('qjs_result_ptr'),
    resultLen: returningNumber('qjs_result_len'),
    memoryUsed: returningNumber('qjs_memory_used'),
  };
}

/** The imports and exports a compiled module declares, sorted by name. */
export function describeWasmModule(module: WasmModule): {
  readonly imports: readonly WasmImportDescriptor[];
  readonly exports: readonly WasmExportDescriptor[];
} {
  const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  return {
    imports: wasm.Module.imports(module)
      .map(({ module: from, name, kind }) => ({ module: from, name, kind }))
      .sort((a, b) => byName(`${a.module}.${a.name}`, `${b.module}.${b.name}`)),
    exports: wasm.Module.exports(module)
      .map(({ name, kind }) => ({ name, kind }))
      .sort((a, b) => byName(a.name, b.name)),
  };
}

function checkImports(module: WasmModule): void {
  const actual = describeWasmModule(module).imports.map((entry) => `${entry.module}.${entry.name}:${entry.kind}`);
  const expected = quickJsImports.map((entry) => `${entry.module}.${entry.name}:function`).sort();
  if (actual.length !== expected.length || actual.some((entry, index) => entry !== expected[index])) {
    throw new Error(
      `not the pinned quickjs.wasm: its imports are [${actual.join(', ')}], expected [${expected.join(', ')}]`,
    );
  }
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

const encoder = new TextEncoder();
const decoders = {
  /** For text the shim guarantees to be valid UTF-8. A failure is a bug in the shim. */
  Strict: new TextDecoder('utf-8', { fatal: true }),
  /** For console text, which may contain whatever the engine's value printer emits. */
  Lenient: new TextDecoder('utf-8', { fatal: false }),
};

function parseGuestError(text: string): GuestError {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed === 'object' && parsed !== null && 'name' in parsed && 'message' in parsed && 'stack' in parsed) {
    const { name, message, stack } = parsed;
    if (typeof name === 'string' && typeof message === 'string' && typeof stack === 'string') {
      return { name, message, stack };
    }
  }
  throw new Error(`quickjs.wasm: malformed error description: ${text}`);
}

function isHostStackOverflow(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // V8 and JavaScriptCore: RangeError "Maximum call stack size exceeded".
  // SpiderMonkey: InternalError "too much recursion".
  return (
    (error instanceof RangeError && /call stack/i.test(error.message)) ||
    (error.name === 'InternalError' && /recursion/i.test(error.message))
  );
}

// ---------------------------------------------------------------------------
// QuickJs
// ---------------------------------------------------------------------------

type Lifecycle =
  | { readonly kind: 'Idle'; readonly engine: Engine }
  | { readonly kind: 'Running'; readonly engine: Engine }
  | { readonly kind: 'Finished'; readonly reason: string }
  | { readonly kind: 'Disposed' };

type MainPhase = 'NotStarted' | 'Started';

/** What an export answered, or how the call was cut short before it could answer. */
type Ran = { readonly kind: 'Status'; readonly engine: Engine; readonly code: number } | Aborted;

/** Text copied into wasm memory, or the fact that there was no room for it. */
type Transfer = { readonly kind: 'Written'; readonly ptr: number; readonly length: number } | { readonly kind: 'NoRoom' };

/** Compiles the bytes of `quickjs.wasm`. For hosts that may compile at run time (not Cloudflare). */
export function compileQuickJs(bytes: Uint8Array): Promise<WasmModule> {
  return wasm.compile(bytes);
}

/**
 * Compiles the bytes of `quickjs.wasm` on the calling thread, for a Worker
 * that must not wait on a promise the engine may never settle: WebKit's
 * `WebAssembly.compile` in a Worker has been seen not to resolve. The binary
 * is about 600 KB, compiled in milliseconds; a page's main thread may refuse
 * one this large, a Worker does not.
 */
export function compileQuickJsNow(bytes: Uint8Array): WasmModule {
  return new wasm.Module(bytes);
}

export class QuickJs {
  readonly #host: QuickJsHost;
  #lifecycle: Lifecycle;
  #mainPhase: MainPhase = 'NotStarted';
  /** Set by an import when it cannot return normally; consumed by `#guard`. */
  #fault: { readonly error: unknown } | undefined = undefined;

  private constructor(host: QuickJsHost, engine: Engine) {
    this.#host = host;
    this.#lifecycle = { kind: 'Idle', engine };
  }

  /**
   * Creates a fresh runtime and context in a new wasm instance. Synchronous.
   * Throws when the module has other imports than the pinned one, when a limit is out of
   * range, or when `memoryBytes` is too small to create a context.
   */
  static instantiate(module: WasmModule, limits: QuickJsLimits, host: QuickJsHost): QuickJs {
    const { memoryBytes, stackBytes } = limits;
    if (!Number.isInteger(memoryBytes) || memoryBytes < 1 || memoryBytes > 0xffff_ffff) {
      throw new RangeError(`memoryBytes must be an integer between 1 and 4294967295, got ${memoryBytes}`);
    }
    if (!Number.isInteger(stackBytes) || stackBytes < 1 || stackBytes > quickJsMaxStackBytes) {
      throw new RangeError(`stackBytes must be an integer between 1 and ${quickJsMaxStackBytes}, got ${stackBytes}`);
    }
    checkImports(module);

    // The imports need the object and the object needs the instance.
    const link: { self: QuickJs | undefined } = { self: undefined };
    const self = (): QuickJs => {
      if (link.self === undefined) throw new Error('quickjs.wasm called an import while being instantiated');
      return link.self;
    };
    const instance = new wasm.Instance(module, {
      host: {
        should_interrupt: () => self().#importShouldInterrupt(),
        call_sync: (name: number, nameLength: number, args: number, argsLength: number) =>
          self().#importCallSync(name, nameLength, args, argsLength),
        call_async: (callId: number, name: number, nameLength: number, args: number, argsLength: number) =>
          self().#importCallAsync(callId, name, nameLength, args, argsLength),
        log: (level: number, text: number, length: number) => self().#importLog(level, text, length),
        now_ms: () => self().#importNowMs(),
        random: () => self().#importRandom(),
        panic: (text: number, length: number) => self().#importPanic(text, length),
      },
    });
    const engine = parseEngine(instance);
    const quickJs = new QuickJs(host, engine);
    link.self = quickJs;

    const status = quickJs.#guard(
      'instantiate',
      () => {
        engine.initialize();
        const linkedMaximum = engine.maxStackLimit();
        if (linkedMaximum !== quickJsMaxStackBytes) {
          throw new Error(
            `quickjs.wasm allows a stack of ${linkedMaximum} bytes, this binding expects ${quickJsMaxStackBytes}`,
          );
        }
        return engine.init(memoryBytes, stackBytes);
      },
      () => {
        throw new Error('the host call stack is too deep to create a QuickJS instance');
      },
    );
    if (status === STATUS_OUT_OF_MEMORY) {
      quickJs.dispose();
      throw new RangeError(`memoryBytes ${memoryBytes} is too small to create a QuickJS context`);
    }
    if (status === STATUS_BAD_STACK_LIMIT) {
      quickJs.dispose();
      throw new RangeError(`stackBytes ${stackBytes} does not fit the stack quickjs.wasm is linked with`);
    }
    if (status !== STATUS_NO_JSON) {
      quickJs.dispose();
      throw new Error(`quickjs.wasm: qjs_init returned unexpected status ${status}`);
    }
    return quickJs;
  }

  /**
   * Evaluates a script in the global scope and returns its completion value
   * as JSON text. Promise jobs are not run; call `runJobs` for that.
   */
  evalScript(code: string, fileName: string): EvalOutcome {
    const status = this.#evaluate('evalScript', code, fileName, 0);
    if (status.kind !== 'Status') return status;
    switch (status.code) {
      case STATUS_JSON:
        return { kind: 'Returned', value: { kind: 'Json', json: this.#result(status.engine) } };
      case STATUS_NO_JSON:
        return { kind: 'Returned', value: { kind: 'NoJson' } };
      default:
        return this.#failure(status.engine, status.code, 'qjs_eval');
    }
  }

  /**
   * Starts `code` as the body of an async function, so `await` and `return`
   * are allowed at the top level. It runs up to its first `await`; the rest
   * runs in `runJobs`, and the result is observed with `mainState`. May be
   * called once per instance. Line numbers in errors match `code`; columns on
   * the first line are shifted by the 19 characters of the wrapper.
   */
  startAsyncMain(code: string, fileName: string): StartOutcome {
    if (this.#mainPhase === 'Started') {
      throw new Error('startAsyncMain was already called on this QuickJs instance');
    }
    const status = this.#evaluate('startAsyncMain', ASYNC_MAIN_PREFIX + code + ASYNC_MAIN_SUFFIX, fileName, 1);
    if (status.kind !== 'Status') return status;
    switch (status.code) {
      case STATUS_NO_JSON:
        this.#mainPhase = 'Started';
        return { kind: 'Started' };
      case STATUS_NOT_A_PROMISE:
        // The code closed the wrapper function itself, e.g. with a stray "})".
        return {
          kind: 'Threw',
          error: { name: 'SyntaxError', message: 'the code is not the body of a single async function', stack: '' },
        };
      default:
        return this.#failure(status.engine, status.code, 'qjs_eval');
    }
  }

  /**
   * State of the promise created by `startAsyncMain`. A fulfilment value that
   * `JSON.stringify` rejects (a cycle, a BigInt) is reported as `Rejected`
   * with that TypeError.
   */
  mainState(): MainState {
    if (this.#mainPhase !== 'Started') {
      throw new Error('mainState called before startAsyncMain succeeded');
    }
    const status = this.#guard<Ran>(
      'mainState',
      (engine) => ({ kind: 'Status', engine, code: engine.mainState() }),
      () => ({ kind: 'StackOverflow', detectedBy: 'Host' }),
    );
    if (status.kind !== 'Status') return status;
    switch (status.code) {
      case STATUS_PENDING:
        return { kind: 'Pending' };
      case STATUS_JSON:
        return { kind: 'Fulfilled', value: { kind: 'Json', json: this.#result(status.engine) } };
      case STATUS_NO_JSON:
        return { kind: 'Fulfilled', value: { kind: 'NoJson' } };
      default: {
        const failure = this.#failure(status.engine, status.code, 'qjs_main_state');
        return failure.kind === 'Threw' ? { kind: 'Rejected', error: failure.error } : failure;
      }
    }
  }

  /**
   * Settles the guest promise of an async host call. Queues the guest's
   * reactions; `runJobs` runs them. Throws when `callId` is not pending.
   */
  settle(callId: number, settlement: HostCallSettlement): SettleOutcome {
    if (!Number.isInteger(callId)) throw new Error(`settle: callId must be an integer, got ${callId}`);
    const [kind, text] = settlement.kind === 'Resolve' ? [0, settlement.text] : [1, settlement.message];
    const status = this.#guard(
      'settle',
      (engine) => {
        const transfer = this.#write(engine, text, 'Plain');
        if (transfer.kind === 'NoRoom') return STATUS_OUT_OF_MEMORY;
        const code = engine.settle(callId, kind, transfer.ptr, transfer.length);
        engine.free(transfer.ptr);
        return code;
      },
      () => {
        throw new Error('the host call stack is too deep to settle a host call');
      },
    );
    switch (status) {
      case STATUS_NO_JSON:
        return { kind: 'Settled' };
      case STATUS_OUT_OF_MEMORY:
        return { kind: 'OutOfMemory' };
      case STATUS_UNKNOWN_CALL:
        throw new Error(`settle: no pending async host call has id ${callId}`);
      default:
        throw new Error(`quickjs.wasm: qjs_settle returned unexpected status ${status}`);
    }
  }

  /**
   * Runs pending promise jobs until none remain, the host interrupts, or a
   * job fails. After `Threw` the remaining jobs are still queued.
   */
  runJobs(): JobsOutcome {
    const status = this.#guard<Ran>(
      'runJobs',
      (engine) => ({ kind: 'Status', engine, code: engine.runJobs() }),
      () => ({ kind: 'StackOverflow', detectedBy: 'Host' }),
    );
    if (status.kind !== 'Status') return status;
    if (status.code === STATUS_NO_JSON) return { kind: 'Idle' };
    return this.#failure(status.engine, status.code, 'qjs_run_jobs');
  }

  /** Bytes the engine has allocated, as counted against `memoryBytes`. */
  memoryUsedBytes(): number {
    return this.#idleEngine('memoryUsedBytes').memoryUsed();
  }

  /** Current size of the instance's wasm linear memory. */
  wasmMemoryBytes(): number {
    return this.#idleEngine('wasmMemoryBytes').memory.buffer.byteLength;
  }

  /**
   * Drops the wasm instance. The host's garbage collector reclaims its
   * memory. Calling it again does nothing.
   */
  dispose(): void {
    if (this.#lifecycle.kind === 'Running') {
      throw new Error('dispose called from inside a host callback of the same QuickJs instance');
    }
    this.#lifecycle = { kind: 'Disposed' };
  }

  // -------------------------------------------------------------------------
  // Calls into wasm
  // -------------------------------------------------------------------------

  #idleEngine(method: string): Engine {
    const lifecycle = this.#lifecycle;
    switch (lifecycle.kind) {
      case 'Idle':
        return lifecycle.engine;
      case 'Running':
        throw new Error(`${method} called from inside a host callback of the same QuickJs instance`);
      case 'Finished':
        throw new Error(`${method} called on a finished QuickJs instance (${lifecycle.reason})`);
      case 'Disposed':
        throw new Error(`${method} called on a disposed QuickJs instance`);
    }
  }

  /**
   * Runs `body` with the engine and keeps the lifecycle right whatever
   * happens. An exception that unwinds wasm frames leaves the engine in an
   * unknown state, so it always finishes the instance.
   */
  #guard<T>(method: string, body: (engine: Engine) => T, onHostStackOverflow: () => T): T {
    const engine = this.#idleEngine(method);
    this.#lifecycle = { kind: 'Running', engine };
    let result: T;
    try {
      result = body(engine);
    } catch (error) {
      const fault = this.#fault;
      this.#fault = undefined;
      if (isHostStackOverflow(error)) {
        this.#lifecycle = { kind: 'Finished', reason: 'the host call stack overflowed' };
        return onHostStackOverflow();
      }
      if (fault !== undefined) {
        this.#lifecycle = { kind: 'Finished', reason: 'a host callback or the engine failed' };
        throw fault.error;
      }
      if (error instanceof wasm.RuntimeError) {
        this.#lifecycle = { kind: 'Finished', reason: `wasm trap: ${error.message}` };
        throw new Error(`quickjs.wasm trapped: ${error.message}`, { cause: error });
      }
      this.#lifecycle = { kind: 'Finished', reason: 'an unexpected error crossed the wasm boundary' };
      throw error;
    }
    this.#lifecycle = { kind: 'Idle', engine };
    return result;
  }

  #evaluate(method: string, code: string, fileName: string, mode: 0 | 1): Ran {
    if (fileName.includes('\0')) throw new Error('fileName must not contain a NUL character');
    return this.#guard<Ran>(
      method,
      (engine) => {
        const source = this.#write(engine, code, 'NulTerminated');
        if (source.kind === 'NoRoom') return { kind: 'OutOfMemory' };
        const name = this.#write(engine, fileName, 'NulTerminated');
        if (name.kind === 'NoRoom') {
          engine.free(source.ptr);
          return { kind: 'OutOfMemory' };
        }
        const status = engine.evaluate(source.ptr, source.length, name.ptr, mode);
        engine.free(source.ptr);
        engine.free(name.ptr);
        return { kind: 'Status', engine, code: status };
      },
      () => ({ kind: 'StackOverflow', detectedBy: 'Host' }),
    );
  }

  /** Maps the failure statuses shared by every export that runs guest code. */
  #failure(engine: Engine, status: number, exportName: string): Threw | Aborted {
    switch (status) {
      case STATUS_THREW:
        return { kind: 'Threw', error: parseGuestError(this.#result(engine)) };
      case STATUS_INTERRUPTED:
        this.#lifecycle = { kind: 'Finished', reason: 'the host interrupted it' };
        return { kind: 'Interrupted' };
      case STATUS_OUT_OF_MEMORY:
        return { kind: 'OutOfMemory' };
      case STATUS_STACK_OVERFLOW:
        return { kind: 'StackOverflow', detectedBy: 'Engine' };
      default:
        this.#lifecycle = { kind: 'Finished', reason: `${exportName} returned status ${status}` };
        throw new Error(`quickjs.wasm: ${exportName} returned unexpected status ${status}`);
    }
  }

  #result(engine: Engine): string {
    return this.#read(engine, engine.resultPtr(), engine.resultLen(), 'Strict');
  }

  #read(engine: Engine, ptr: number, length: number, decoding: 'Strict' | 'Lenient'): string {
    // The buffer is replaced whenever the memory grows: never keep a view.
    return decoders[decoding].decode(new Uint8Array(engine.memory.buffer, ptr, length));
  }

  #write(engine: Engine, text: string, termination: 'Plain' | 'NulTerminated'): Transfer {
    const bytes = encoder.encode(text);
    const size = termination === 'NulTerminated' ? bytes.length + 1 : bytes.length;
    const ptr = engine.alloc(size);
    if (ptr === 0) return { kind: 'NoRoom' };
    const target = new Uint8Array(engine.memory.buffer, ptr, size);
    target.set(bytes);
    if (termination === 'NulTerminated') target[bytes.length] = 0;
    return { kind: 'Written', ptr, length: bytes.length };
  }

  // -------------------------------------------------------------------------
  // Imports called by wasm
  // -------------------------------------------------------------------------

  /** The engine while wasm is running: imports are only ever called then. */
  #runningEngine(): Engine {
    const lifecycle = this.#lifecycle;
    if (lifecycle.kind !== 'Running') {
      throw new Error(`quickjs.wasm called an import while the instance was ${lifecycle.kind}`);
    }
    return lifecycle.engine;
  }

  /**
   * Runs an import body. Whatever it throws unwinds the wasm frames below it,
   * so it is recorded for `#guard`, which finishes the instance and rethrows.
   */
  #import<T>(body: (engine: Engine) => T): T {
    try {
      return body(this.#runningEngine());
    } catch (error) {
      if (this.#fault === undefined) this.#fault = { error };
      throw error;
    }
  }

  #importShouldInterrupt(): number {
    return this.#import(() => {
      const answer = this.#host.shouldInterrupt();
      if (answer === 'Continue') return 0;
      if (answer === 'Interrupt') return 1;
      throw new Error(`QuickJsHost.shouldInterrupt returned ${String(answer)}`);
    });
  }

  #importCallSync(name: number, nameLength: number, args: number, argsLength: number): number {
    return this.#import((engine) => {
      const reply = this.#host.callSync(
        this.#read(engine, name, nameLength, 'Strict'),
        this.#read(engine, args, argsLength, 'Strict'),
      );
      const bytes = encoder.encode(reply.kind === 'Returned' ? reply.json : reply.message);
      const ptr = engine.replyAlloc(bytes.length);
      if (ptr === 0) return 2;
      new Uint8Array(engine.memory.buffer, ptr, bytes.length).set(bytes);
      return reply.kind === 'Returned' ? 0 : 1;
    });
  }

  #importCallAsync(callId: number, name: number, nameLength: number, args: number, argsLength: number): void {
    this.#import((engine) => {
      this.#host.callAsync(
        callId,
        this.#read(engine, name, nameLength, 'Strict'),
        this.#read(engine, args, argsLength, 'Strict'),
      );
    });
  }

  #importLog(level: number, text: number, length: number): void {
    this.#import((engine) => {
      const name = LOG_LEVELS[level];
      if (name === undefined) throw new Error(`quickjs.wasm: unknown log level ${level}`);
      this.#host.log(name, this.#read(engine, text, length, 'Lenient'));
    });
  }

  #importNowMs(): number {
    return this.#import(() => {
      const now = this.#host.nowMs();
      if (!Number.isFinite(now)) throw new Error(`QuickJsHost.nowMs returned ${now}`);
      return now;
    });
  }

  #importRandom(): number {
    return this.#import(() => {
      const value = this.#host.random();
      if (!(value >= 0 && value < 1)) throw new Error(`QuickJsHost.random returned ${value}, expected [0, 1)`);
      return value;
    });
  }

  #importPanic(text: number, length: number): never {
    return this.#import((engine) => {
      throw new Error(`quickjs.wasm engine fault: ${this.#read(engine, text, length, 'Lenient')}`);
    });
  }
}
