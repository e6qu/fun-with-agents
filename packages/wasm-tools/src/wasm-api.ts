// The parts of the WebAssembly JavaScript API this package uses, as small
// hand-written types. The repository compiles without the DOM library, which
// is where TypeScript keeps the `WebAssembly` declarations, so the global is
// read once here and checked. The shapes match packages/python/src/runtime/wasm-api.ts
// so that a module value is interchangeable between the two packages.

/** A compiled WebAssembly module (`WebAssembly.Module`). */
export interface WasmModule {
  readonly [Symbol.toStringTag]: string;
}

export interface WasmMemory {
  readonly buffer: ArrayBuffer;
}

export interface WasmInstance {
  readonly exports: { readonly [name: string]: unknown };
}

export interface WasmImports {
  readonly [module: string]: { readonly [name: string]: (...args: number[]) => number | void };
}

export interface WasmImportDescriptor {
  readonly module: string;
  readonly name: string;
  readonly kind: string;
}

export interface WasmExportDescriptor {
  readonly name: string;
  readonly kind: string;
}

interface WasmModuleStatics {
  readonly imports: (module: WasmModule) => readonly WasmImportDescriptor[];
  readonly exports: (module: WasmModule) => readonly WasmExportDescriptor[];
}

export interface WasmApi {
  readonly compile: (bytes: Uint8Array) => Promise<WasmModule>;
  readonly Module: WasmModuleStatics & (abstract new (...parameters: never[]) => WasmModule);
  readonly Instance: new (module: WasmModule, imports: WasmImports) => WasmInstance;
  readonly Memory: abstract new (...parameters: never[]) => WasmMemory;
  readonly RuntimeError: abstract new (...parameters: never[]) => Error;
}

const FUNCTIONS = ['compile', 'Module', 'Instance', 'Memory', 'RuntimeError'] as const;

function isWasmApi(value: unknown): value is WasmApi {
  if (typeof value !== 'object' || value === null) return false;
  if (!FUNCTIONS.every((name) => typeof Reflect.get(value, name) === 'function')) return false;
  const module: unknown = Reflect.get(value, 'Module');
  return (
    typeof module === 'function' &&
    typeof Reflect.get(module, 'imports') === 'function' &&
    typeof Reflect.get(module, 'exports') === 'function'
  );
}

function readGlobal(): WasmApi {
  const candidate: unknown = Reflect.get(globalThis, 'WebAssembly');
  if (isWasmApi(candidate)) return candidate;
  throw new Error('this host has no WebAssembly');
}

let found: WasmApi | undefined;

/**
 * The global is read when a module is first compiled or run, not when this
 * file loads: a host without WebAssembly (a component under wasmtime) can load
 * code that names it, and fails loudly only if it tries to run a module.
 */
function api(): WasmApi {
  if (found === undefined) found = readGlobal();
  return found;
}

export const wasm: WasmApi = {
  compile: (bytes) => api().compile(bytes),
  get Module() {
    return api().Module;
  },
  get Instance() {
    return api().Instance;
  },
  get Memory() {
    return api().Memory;
  },
  get RuntimeError() {
    return api().RuntimeError;
  },
};

/**
 * Accepts a value obtained outside TypeScript's view (for example a `.wasm`
 * import on Cloudflare) as a compiled module, or throws.
 */
export function wasmModuleFrom(value: unknown): WasmModule {
  if (value instanceof wasm.Module) return value;
  throw new Error('expected a WebAssembly.Module');
}
