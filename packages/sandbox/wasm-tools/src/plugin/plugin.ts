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
//   fails inside the plugin, as `memory.grow` defines. It is the only memory:
//   a module that defines one of its own is refused.
// - `size(path_ptr, path_len) -> i32` (optional): the size in bytes of the
//   file at the absolute workspace path given as UTF-8, -1 when the plugin
//   may not read it or it is not a file, -2 when the path is not valid (as for
//   `read`), or -3 when the size is 2 GiB or more and does not fit in an i32.
// - `read(path_ptr, path_len, offset, dst_ptr, dst_len) -> i32` (optional):
//   copies up to `dst_len` bytes of that file, starting at byte `offset`, to
//   `dst_ptr`. Returns the number of bytes copied (0 at the end of the file),
//   -1 when the plugin may not read the file, -2 when an argument is not valid
//   (the path is not UTF-8 or not a workspace path, or a range lies outside
//   the memory).
//
// A function imported with any other type refuses the module.
//
// A plugin sees only the paths its manifest declares, and only if the agent
// that loads it may read them itself.
//
// Everything a plugin can allocate is bounded: its tables must declare a
// maximum, and their maxima together are capped (`TABLE_ENTRIES_LIMIT`); its
// types must be plain function types, so it cannot allocate garbage-collected
// structs or arrays.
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
import { hasWasmHeader, Reader, readTypes, unboundedTables, WASM_HEADER_LENGTH } from '../wasm-api/reader.ts';
import { wasm } from '../wasm-api/wasm-api.ts';
import type { WasmModule } from '../wasm-api/wasm-api.ts';

export const PLUGIN_ABI = 'fwa-plugin-1';
const IMPORT_MODULE = 'fwa';
const PAGE = 65536;
const I32_MAX = 0x7fffffff;
/** What `size` answers for a file whose size does not fit in an i32. */
const TOO_LARGE = -3;

/** Why a binary is not a plugin this interface can run. */
export type PluginRefusal =
  | { readonly kind: 'NotWasm'; readonly detail: string }
  | { readonly kind: 'ForeignImport'; readonly module: string; readonly name: string }
  | { readonly kind: 'WrongImportType'; readonly name: string; readonly expected: string; readonly found: string }
  | { readonly kind: 'NoMemoryImport' }
  | { readonly kind: 'OwnMemory' }
  | { readonly kind: 'UnboundedTable'; readonly detail: string }
  | { readonly kind: 'MissingExport'; readonly name: string }
  | { readonly kind: 'MemoryOverLimit'; readonly declaredBytes: number; readonly limitBytes: number };

/** The type of each function the interface provides, as `readTypes` writes it. */
const FUNCTION_TYPES: ReadonlyMap<string, string> = new Map([
  ['size', 'ii>i'],
  ['read', 'iiiii>i'],
]);

export function describePluginRefusal(refusal: PluginRefusal): string {
  switch (refusal.kind) {
    case 'NotWasm':
      return `the module is not a WebAssembly binary this host can run: ${refusal.detail}`;
    case 'ForeignImport':
      return `the module imports ${refusal.module}.${refusal.name}, which the plugin interface ${PLUGIN_ABI} does not provide`;
    case 'WrongImportType':
      return `the module imports ${IMPORT_MODULE}.${refusal.name} with the type ${refusal.found}; ${PLUGIN_ABI} defines it as ${refusal.expected}`;
    case 'NoMemoryImport':
      return `the module does not import its memory as ${IMPORT_MODULE}.memory`;
    case 'OwnMemory':
      return `the module defines a memory of its own, which the host cannot hold to the limit; its only memory must be ${IMPORT_MODULE}.memory`;
    case 'UnboundedTable':
      return `the module's tables cannot be held to a ceiling: ${refusal.detail}`;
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

/**
 * Reads what a module imports, from its binary. The JavaScript API does not
 * say how large an imported memory must be, and the host has to offer one that
 * fits and is capped, so the import section is read here.
 */
export function readPluginImports(bytes: Uint8Array): Result<PluginImports, PluginRefusal> {
  if (!hasWasmHeader(bytes)) return err({ kind: 'NotWasm', detail: 'it does not start with the WebAssembly header' });
  let memory: Option<MemoryLimits> = none;
  let ownMemory = false;
  const types: string[] = [];
  const functions: string[] = [];
  try {
    const reader = new Reader(bytes, WASM_HEADER_LENGTH, bytes.length);
    while (!reader.done) {
      const id = reader.byte();
      const section = reader.section(reader.u32());
      if (id === 1) {
        types.push(...readTypes(section));
        continue;
      }
      if (id === 4) {
        const problem = unboundedTables(section);
        if (problem.kind === 'Some') return err({ kind: 'UnboundedTable', detail: problem.value });
        continue;
      }
      // A memory the module defines would not be held to the limit, which applies to the imported one only.
      if (id === 5) ownMemory = true;
      if (id !== 2) continue;
      const count = section.u32();
      for (let index = 0; index < count; index++) {
        const module = section.name();
        const name = section.name();
        const kind = section.byte();
        if (module !== IMPORT_MODULE) return err({ kind: 'ForeignImport', module, name });
        if (kind === 0x00) {
          const found = types[section.u32()];
          if (found === undefined) throw new RangeError('an import names a type that is not there');
          const expected = FUNCTION_TYPES.get(name);
          if (expected === undefined) return err({ kind: 'ForeignImport', module, name });
          // The host's answers read their arguments as i32: any other type would make them throw.
          if (found !== expected) return err({ kind: 'WrongImportType', name, expected, found });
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
  if (ownMemory) return err({ kind: 'OwnMemory' });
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

type Export = (...args: number[]) => unknown;

/** What an import throws once the host has failed, so that a plugin which catches the first throw cannot go on. */
const STOPPED = { stopped: true };

function isExport(value: unknown): value is Export {
  return typeof value === 'function';
}

/**
 * Runs one tool of a plugin once, in a fresh instance. Never throws for
 * anything the plugin does; a failure of the host while it answers the
 * plugin (`files` throwing) is thrown to the caller once the plugin has stopped.
 */
export async function runPlugin(bytes: Uint8Array, tool: string, input: string, limits: PluginLimits, files: PluginFiles): Promise<PluginRun> {
  const imports = readPluginImports(bytes);
  if (!imports.ok) return { kind: 'Refused', refusal: imports.error };
  const limitPages = Math.floor(limits.memoryBytes / PAGE);
  const declared = imports.value.memory;
  if (declared.initial > limitPages) {
    return { kind: 'Refused', refusal: { kind: 'MemoryOverLimit', declaredBytes: declared.initial * PAGE, limitBytes: limits.memoryBytes } };
  }
  const maximum = declared.maximum.kind === 'Some' ? Math.min(declared.maximum.value, limitPages) : limitPages;

  let module: WasmModule;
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
  let fault: Option<unknown> = none;
  // A throw from the host is not the plugin's doing: it is kept for the caller, and the plugin is stopped.
  const hosted =
    <A extends number[]>(answer: (...args: A) => number) =>
    (...args: A): number => {
      if (fault.kind === 'Some') throw STOPPED;
      try {
        return answer(...args);
      } catch (cause) {
        fault = some(cause);
        throw STOPPED;
      }
    };

  const outcome = ((): PluginRun => {
    try {
      const instance = new wasm.Instance(module, {
        [IMPORT_MODULE]: {
          memory,
          size: hosted((pathPtr = 0, pathLen = 0) => {
            const path = pathAt(pathPtr >>> 0, pathLen >>> 0);
            if (path.kind === 'None') return -2;
            const size = files.size(path.value);
            if (!size.ok) return failure(size.error);
            // An i32 cannot carry it; returned as it is, it would wrap to a negative number that means something else.
            return size.value > I32_MAX ? TOO_LARGE : size.value;
          }),
          read: hosted((pathPtr = 0, pathLen = 0, offset = 0, dstPtr = 0, dstLen = 0) => {
            const path = pathAt(pathPtr >>> 0, pathLen >>> 0);
            const destination = dstPtr >>> 0;
            const length = dstLen >>> 0;
            if (path.kind === 'None' || !inMemory(destination, length)) return -2;
            const data = files.read(path.value, offset >>> 0, length);
            if (!data.ok) return failure(data.error);
            view().set(data.value.subarray(0, length), destination);
            return Math.min(data.value.length, length);
          }),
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
  })();
  const ended: Option<unknown> = fault;
  if (ended.kind === 'Some') throw ended.value;
  return outcome;
}
