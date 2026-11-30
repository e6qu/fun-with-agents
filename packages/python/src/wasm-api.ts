// The parts of the WebAssembly JavaScript API this package uses, as small
// hand-written types. The repository compiles without the DOM library, which
// is where TypeScript keeps the `WebAssembly` declarations, so the global is
// read once here and checked instead of being declared for every package.

export interface WasmModule {
  readonly [Symbol.toStringTag]: string;
}

export interface WasmMemory {
  readonly buffer: ArrayBuffer;
  /** Grows by `pages` pages of 64 KiB and returns the previous size in pages. */
  grow: (pages: number) => number;
}

export interface WasmInstance {
  readonly exports: { readonly [name: string]: unknown };
}

export interface WasmImports {
  readonly [module: string]: unknown;
}

export interface WasmApi {
  readonly compile: (bytes: Uint8Array) => Promise<WasmModule>;
  readonly instantiate: (module: WasmModule, imports: WasmImports) => Promise<WasmInstance>;
  readonly Memory: abstract new (...parameters: never[]) => WasmMemory;
}

const FUNCTIONS = ['compile', 'instantiate', 'Memory'] as const;

function isWasmApi(value: unknown): value is WasmApi {
  return (
    typeof value === 'object' && value !== null && FUNCTIONS.every((name) => typeof Reflect.get(value, name) === 'function')
  );
}

function readGlobal(): WasmApi {
  const candidate: unknown = Reflect.get(globalThis, 'WebAssembly');
  if (isWasmApi(candidate)) return candidate;
  throw new Error('this host has no WebAssembly');
}

export const wasm: WasmApi = readGlobal();
