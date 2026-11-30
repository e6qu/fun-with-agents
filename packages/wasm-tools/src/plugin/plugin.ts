// Wasm tool plugins (A5, D21): the binary interface and the code that runs one
// call of one. A plugin is third-party code. It runs in the workspace realm,
// which has no network and no secrets (section 11), and it is given nothing but
// a memory with a ceiling and two functions that read files.
//
// The interface, version 1. It is the whole contract between a plugin and the
// agent; there is no WASI and no other host function.
//
// Imports, all from the module `fwa`. Anything else refuses the module.
//
// - `memory` (required): the plugin's linear memory, supplied by the host. Its
//   initial size is what the module declares; its maximum is the memory limit
//   of the run, or the module's own maximum if that is lower. Growing past it
//   fails inside the plugin, as `memory.grow` defines.
// - `size(path_ptr, path_len) -> i32` (optional): the size in bytes of the
//   file at the absolute workspace path given as UTF-8, or -1 when the plugin
//   may not read it or it is not a file.
// - `read(path_ptr, path_len, offset, dst_ptr, dst_len) -> i32` (optional):
//   copies up to `dst_len` bytes of that file, starting at byte `offset`, to
//   `dst_ptr`. Returns the number of bytes copied (0 at the end of the file),
//   -1 when the plugin may not read the file, -2 when an argument is not valid
//   (the path is not UTF-8 or not a workspace path, or a range lies outside
//   the memory).
//
// A plugin sees only the paths its manifest declares, and only if the agent
// that loads it may read them itself.
//
// Exports.
//
// - `fwa_alloc(len) -> i32`: the address of `len` bytes the host may write to,
//   or 0 when there is no room.
// - `fwa_call(tool_ptr, tool_len, input_ptr, input_len) -> i32`: runs the tool
//   named by the UTF-8 text at `tool_ptr` on the JSON text at `input_ptr`, both
//   in buffers obtained from `fwa_alloc`. Returns the address of eight bytes:
//   the address and the length of the output, each an unsigned 32-bit integer
//   in little-endian order. The output is JSON text in UTF-8. Returning 0
//   means the call failed with nothing to say.
//
// Every call gets a fresh instance: a plugin keeps no state between calls. A
// trap fails the call. Output longer than the output limit fails the call.
// There is no way to interrupt a running plugin from inside the realm, so its
// time limit is the host's hard kill of the realm (7.1).

import { err, none, ok, some, utf8Decode, utf8Encode } from '@fwa/core';
import type { Option, Result } from '@fwa/core';

export const PLUGIN_ABI = 'fwa-plugin-1';
const IMPORT_MODULE = 'fwa';
const PAGE = 65536;

/** Why a binary is not a plugin this interface can run. */
export type PluginRefusal =
  | { readonly kind: 'NotWasm'; readonly detail: string }
  | { readonly kind: 'ForeignImport'; readonly module: string; readonly name: string }
  | { readonly kind: 'NoMemoryImport' }
  | { readonly kind: 'MissingExport'; readonly name: string }
  | { readonly kind: 'MemoryOverLimit'; readonly declaredBytes: number; readonly limitBytes: number };

export function describePluginRefusal(refusal: PluginRefusal): string {
  switch (refusal.kind) {
    case 'NotWasm':
      return `the module is not a WebAssembly binary this host can run: ${refusal.detail}`;
    case 'ForeignImport':
      return `the module imports ${refusal.module}.${refusal.name}, which the plugin interface ${PLUGIN_ABI} does not provide`;
    case 'NoMemoryImport':
      return `the module does not import its memory as ${IMPORT_MODULE}.memory`;
    case 'MissingExport':
      return `the module does not export the function ${refusal.name}`;
    case 'MemoryOverLimit':
      return `the module asks for ${refusal.declaredBytes} bytes of memory to start, over the limit of ${refusal.limitBytes}`;
  }
}

export interface MemoryLimits {
  /** In pages of 64 KiB. */
  readonly initial: number;
  readonly maximum: Option<number>;
}

export interface PluginImports {
  readonly memory: MemoryLimits;
  /** The names of the functions it imports from `fwa`. */
  readonly functions: readonly string[];
}

class Reader {
  private readonly bytes: Uint8Array;
  private at: number;
  private readonly end: number;

  constructor(bytes: Uint8Array, at: number, end: number) {
    this.bytes = bytes;
    this.at = at;
    this.end = end;
  }

  get done(): boolean {
    return this.at >= this.end;
  }

  byte(): number {
    const value = this.bytes[this.at];
    if (value === undefined || this.at >= this.end) throw new RangeError('the binary ends early');
    this.at += 1;
    return value;
  }

  /** An unsigned LEB128 integer of at most 32 bits. */
  u32(): number {
    let result = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const byte = this.byte();
      result += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) {
        if (result > 0xffffffff) throw new RangeError('a number is out of range');
        return result;
      }
    }
    throw new RangeError('a number is too long');
  }

  name(): string {
    const length = this.u32();
    if (this.at + length > this.end) throw new RangeError('the binary ends early');
    const decoded = utf8Decode(this.bytes.subarray(this.at, this.at + length));
    this.at += length;
    if (decoded.kind !== 'Text') throw new RangeError('a name is not UTF-8');
    return decoded.text;
  }

  section(length: number): Reader {
    if (this.at + length > this.end) throw new RangeError('a section runs past the end');
    const inner = new Reader(this.bytes, this.at, this.at + length);
    this.at += length;
    return inner;
  }
}

/**
 * Reads what a module imports, from its binary. The JavaScript API does not
 * say how large an imported memory must be, and the host has to offer one that
 * fits and is capped, so the import section is read here.
 */
export function readPluginImports(bytes: Uint8Array): Result<PluginImports, PluginRefusal> {
  const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  if (bytes.length < header.length || header.some((value, index) => bytes[index] !== value)) {
    return err({ kind: 'NotWasm', detail: 'it does not start with the WebAssembly header' });
  }
  let memory: Option<MemoryLimits> = none;
  const functions: string[] = [];
  try {
    const reader = new Reader(bytes, header.length, bytes.length);
    while (!reader.done) {
      const id = reader.byte();
      const section = reader.section(reader.u32());
      if (id !== 2) continue;
      const count = section.u32();
      for (let index = 0; index < count; index++) {
        const module = section.name();
        const name = section.name();
        const kind = section.byte();
        if (module !== IMPORT_MODULE) return err({ kind: 'ForeignImport', module, name });
        if (kind === 0x00) {
          section.u32();
          if (name !== 'read' && name !== 'size') return err({ kind: 'ForeignImport', module, name });
          functions.push(name);
        } else if (kind === 0x02) {
          const flags = section.byte();
          // Shared and 64-bit memories are not part of the interface.
          if (name !== 'memory' || flags > 1) return err({ kind: 'ForeignImport', module, name });
          const initial = section.u32();
          memory = some({ initial, maximum: flags === 1 ? some(section.u32()) : none });
        } else {
          // Tables, globals and tags.
          return err({ kind: 'ForeignImport', module, name });
        }
      }
    }
  } catch (cause) {
    if (cause instanceof RangeError) return err({ kind: 'NotWasm', detail: cause.message });
    throw cause;
  }
  if (memory.kind === 'None') return err({ kind: 'NoMemoryImport' });
  return ok({ memory: memory.value, functions });
}

/** What a plugin may read. The realm answers from the layer the call runs in, through the plugin's declared paths. */
export interface PluginFiles {
  readonly size: (path: string) => Result<number, 'Unreadable' | 'BadPath'>;
  readonly read: (path: string, offset: number, length: number) => Result<Uint8Array, 'Unreadable' | 'BadPath'>;
}

export interface PluginLimits {
  readonly memoryBytes: number;
  readonly outputBytes: number;
}

export type PluginRun =
  | { readonly kind: 'Returned'; readonly output: string }
  | { readonly kind: 'Refused'; readonly refusal: PluginRefusal }
  /** The plugin trapped, returned 0, or pointed outside its memory. */
  | { readonly kind: 'Failed'; readonly detail: string }
  | { readonly kind: 'OutputOverLimit' };

// The WebAssembly API as this file needs it. The repository compiles without the DOM library (see wasm-api.ts).
interface Memory {
  readonly buffer: ArrayBuffer;
}
interface Api {
  readonly compile: (bytes: Uint8Array) => Promise<object>;
  readonly Memory: new (limits: { readonly initial: number; readonly maximum: number }) => Memory;
  readonly Instance: new (module: object, imports: { readonly [module: string]: { readonly [name: string]: Memory | ((...args: number[]) => number) } }) => { readonly exports: { readonly [name: string]: unknown } };
  readonly Module: { readonly exports: (module: object) => readonly { readonly name: string; readonly kind: string }[] };
}

function isApi(value: unknown): value is Api {
  if (typeof value !== 'object' || value === null) return false;
  return ['compile', 'Memory', 'Instance', 'Module'].every((name) => typeof Reflect.get(value, name) === 'function');
}

function api(): Api {
  const candidate: unknown = Reflect.get(globalThis, 'WebAssembly');
  if (isApi(candidate)) return candidate;
  throw new Error('this host has no WebAssembly');
}

type Export = (...args: number[]) => unknown;

function isExport(value: unknown): value is Export {
  return typeof value === 'function';
}

/** Runs one tool of a plugin once, in a fresh instance. Never throws for anything the plugin does. */
export async function runPlugin(bytes: Uint8Array, tool: string, input: string, limits: PluginLimits, files: PluginFiles): Promise<PluginRun> {
  const imports = readPluginImports(bytes);
  if (!imports.ok) return { kind: 'Refused', refusal: imports.error };
  const limitPages = Math.floor(limits.memoryBytes / PAGE);
  const declared = imports.value.memory;
  if (declared.initial > limitPages) {
    return { kind: 'Refused', refusal: { kind: 'MemoryOverLimit', declaredBytes: declared.initial * PAGE, limitBytes: limits.memoryBytes } };
  }
  const maximum = declared.maximum.kind === 'Some' ? Math.min(declared.maximum.value, limitPages) : limitPages;

  const wasm = api();
  let module: object;
  try {
    module = await wasm.compile(bytes);
  } catch (cause) {
    return { kind: 'Refused', refusal: { kind: 'NotWasm', detail: cause instanceof Error ? cause.message : 'it does not compile' } };
  }
  const exported = wasm.Module.exports(module);
  for (const name of ['fwa_alloc', 'fwa_call']) {
    if (!exported.some((entry) => entry.name === name && entry.kind === 'function')) return { kind: 'Refused', refusal: { kind: 'MissingExport', name } };
  }

  const memory = new wasm.Memory({ initial: declared.initial, maximum });
  // The buffer is replaced whenever the memory grows: never keep a view.
  const view = (): Uint8Array => new Uint8Array(memory.buffer);
  const inMemory = (address: number, length: number): boolean => address >= 0 && length >= 0 && address + length <= memory.buffer.byteLength;
  const pathAt = (address: number, length: number): Option<string> => {
    if (!inMemory(address, length)) return none;
    const decoded = utf8Decode(view().slice(address, address + length));
    return decoded.kind === 'Text' ? some(decoded.text) : none;
  };
  const failure = (error: 'Unreadable' | 'BadPath'): number => (error === 'Unreadable' ? -1 : -2);

  try {
    const instance = new wasm.Instance(module, {
      [IMPORT_MODULE]: {
        memory,
        size: (pathPtr = 0, pathLen = 0) => {
          const path = pathAt(pathPtr >>> 0, pathLen >>> 0);
          if (path.kind === 'None') return -2;
          const size = files.size(path.value);
          return size.ok ? size.value : failure(size.error);
        },
        read: (pathPtr = 0, pathLen = 0, offset = 0, dstPtr = 0, dstLen = 0) => {
          const path = pathAt(pathPtr >>> 0, pathLen >>> 0);
          const destination = dstPtr >>> 0;
          const length = dstLen >>> 0;
          if (path.kind === 'None' || !inMemory(destination, length)) return -2;
          const data = files.read(path.value, offset >>> 0, length);
          if (!data.ok) return failure(data.error);
          view().set(data.value.subarray(0, length), destination);
          return Math.min(data.value.length, length);
        },
      },
    });
    const alloc = instance.exports['fwa_alloc'];
    const call = instance.exports['fwa_call'];
    if (!isExport(alloc) || !isExport(call)) return { kind: 'Failed', detail: 'the module does not export its functions' };

    const place = (data: Uint8Array): Option<number> => {
      const address = Number(alloc(data.length)) >>> 0;
      if (address === 0 || !inMemory(address, data.length)) return none;
      view().set(data, address);
      return some(address);
    };
    const toolBytes = utf8Encode(tool);
    const inputBytes = utf8Encode(input);
    const toolAt = place(toolBytes);
    const inputAt = place(inputBytes);
    if (toolAt.kind === 'None' || inputAt.kind === 'None') return { kind: 'Failed', detail: 'the plugin had no room for the call' };

    const result = Number(call(toolAt.value, toolBytes.length, inputAt.value, inputBytes.length)) >>> 0;
    if (result === 0) return { kind: 'Failed', detail: 'the plugin reported a failure and gave no output' };
    if (!inMemory(result, 8)) return { kind: 'Failed', detail: 'the plugin returned an address outside its memory' };
    const header = new DataView(memory.buffer, result, 8);
    const address = header.getUint32(0, true);
    const length = header.getUint32(4, true);
    if (length > limits.outputBytes) return { kind: 'OutputOverLimit' };
    if (!inMemory(address, length)) return { kind: 'Failed', detail: 'the plugin returned output outside its memory' };
    const decoded = utf8Decode(view().slice(address, address + length));
    if (decoded.kind !== 'Text') return { kind: 'Failed', detail: 'the plugin returned output that is not UTF-8' };
    return { kind: 'Returned', output: decoded.text };
  } catch (cause) {
    // A trap, a stack overflow, or a module the host could not link.
    return { kind: 'Failed', detail: cause instanceof Error ? `${cause.name}: ${cause.message}` : 'the plugin trapped' };
  }
}
