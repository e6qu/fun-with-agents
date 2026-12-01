// The WASI host (D5, section 7): runs one WASI 0.1 ("preview 1") command, a
// module that exports `_start` and its memory, against the realm's synchronous
// filesystem view. The module is untrusted. It gets what a command-line tool
// needs and nothing else: arguments, environment, the three standard streams,
// one directory tree, a clock and random numbers.
//
// What it is given.
//
// - One preopened directory, `/`, which is the filesystem view the caller
//   passes. The caller narrows that view to what the program may read and
//   write; this file adds no path rule of its own beyond keeping every path
//   inside the directory it is resolved against.
// - File data is read and written in pieces of at most 64 KiB through the
//   view, whatever length the module asks for. An open file is its path: a
//   file removed or renamed while open is gone for the descriptor too.
// - `/dev/null` is the one device.
// - The clock and the random numbers come from the caller, who takes them from
//   the run's seed so that a run can be replayed.
// - There are no sockets, no processes, no signals, no links and no way to
//   wait: those calls answer `ENOTSUP` or `ENOSYS`. Nothing answers success
//   without having done the work, except the calls that have no work to do
//   here (`sched_yield`, `fd_advise`, `fd_sync`, `fd_datasync`: the view is
//   committed by the caller when the run ends).
//
// How it is bounded.
//
// - Memory: the module's own memory section is rewritten so that its maximum
//   is the ceiling of the run. Growing past it fails inside the module, as
//   `memory.grow` defines. A module that starts above the ceiling, or whose
//   memory cannot be bounded this way (imported, shared, 64-bit, more than
//   one), is refused.
// - Every pointer and length the module passes is checked against its memory
//   before use. One that lies outside ends the run as `BadPointer`.
// - Output: the caller's stream functions answer `Stop` when they will take no
//   more, which ends the run.
// - Time: nothing here can interrupt running wasm. The host's hard kill of
//   the realm is the only time limit (7.1).

import { WorkspacePath, err, none, ok, some, utf8Decode, utf8Encode } from '@fwa/core';
import type { EntryInfo, FsError, Option, Result, SyncFs } from '@fwa/core';
import type { WasmModule } from '../wasm-api.ts';

export const WASI_ABI = 'wasi_snapshot_preview1';
const PAGE = 65536;
/** The most file data, or output, moved by one filesystem or stream call. */
const PIECE = 65536;
const MAX_PATH = 4096;
const MAX_DESCRIPTORS = 1024;
const NULL_DEVICE = '/dev/null';

/** Why a binary is not a command this host can run. */
export type WasiRefusal =
  | { readonly kind: 'NotWasm'; readonly detail: string }
  | { readonly kind: 'UnknownImport'; readonly module: string; readonly name: string }
  | { readonly kind: 'WrongImportType'; readonly name: string; readonly expected: string; readonly found: string }
  | { readonly kind: 'MissingExport'; readonly name: string }
  | { readonly kind: 'UnboundedMemory'; readonly detail: string }
  | { readonly kind: 'MemoryOverLimit'; readonly declaredBytes: number; readonly limitBytes: number };

export function describeWasiRefusal(refusal: WasiRefusal): string {
  switch (refusal.kind) {
    case 'NotWasm':
      return `the module is not a WebAssembly binary this host can run: ${refusal.detail}`;
    case 'UnknownImport':
      return `the module imports ${refusal.module}.${refusal.name}, which is not part of ${WASI_ABI}`;
    case 'WrongImportType':
      return `the module imports ${refusal.name} with the type ${refusal.found}; ${WASI_ABI} defines it as ${refusal.expected}`;
    case 'MissingExport':
      return `the module does not export ${refusal.name}`;
    case 'UnboundedMemory':
      return `the module's memory cannot be held to a ceiling: ${refusal.detail}`;
    case 'MemoryOverLimit':
      return `the module asks for ${refusal.declaredBytes} bytes of memory to start, over the limit of ${refusal.limitBytes}`;
  }
}

/** How a run ended. */
export type WasiEnd =
  | { readonly kind: 'Exited'; readonly code: number }
  /** A wasm trap, an exhausted stack, an exception nothing caught, or a module that could not be linked. */
  | { readonly kind: 'Trapped'; readonly detail: string }
  /** The module passed the named call an address or length outside its memory. */
  | { readonly kind: 'BadPointer'; readonly call: string }
  /** A standard stream answered `Stop`. */
  | { readonly kind: 'OutputStopped' };

export function describeWasiEnd(end: WasiEnd): string {
  switch (end.kind) {
    case 'Exited':
      return `exited with status ${end.code}`;
    case 'Trapped':
      return `trapped: ${end.detail}`;
    case 'BadPointer':
      return `passed ${end.call} an address outside its memory`;
    case 'OutputStopped':
      return 'was stopped because its output passed the limit';
  }
}

export type StreamAnswer = 'More' | 'Stop';

export interface WasiRun {
  /** The whole argument vector: the first entry is the program's name. */
  readonly args: readonly string[];
  readonly env: readonly (readonly [string, string])[];
  readonly stdin: Uint8Array;
  /** Given a copy of the bytes, never a view of the module's memory. */
  readonly stdout: (bytes: Uint8Array) => StreamAnswer;
  readonly stderr: (bytes: Uint8Array) => StreamAnswer;
  /** What the program sees as `/`. */
  readonly fs: SyncFs;
  /** Whether a file at this path may be opened for writing. Asked when a file is opened, so that the open fails and not a later write. */
  readonly writable: (path: WorkspacePath) => boolean;
  /** The clock, in milliseconds. */
  readonly now: () => number;
  /** A number in [0, 1), from the run's seed. */
  readonly random: () => number;
}

/** A module that passed the checks and is compiled, with its memory capped. */
export interface WasiProgram {
  readonly module: WasmModule;
  readonly memoryPages: { readonly initial: number; readonly maximum: number };
}

// --- the WebAssembly API as this file needs it (see wasm-api.ts for why it is hand-written) ---

type ImportValue = number | bigint;
type ImportFunction = (...args: ImportValue[]) => number | undefined;

interface Api {
  readonly Module: (new (bytes: Uint8Array) => WasmModule) & {
    readonly exports: (module: WasmModule) => readonly { readonly name: string; readonly kind: string }[];
  };
  readonly Instance: new (module: WasmModule, imports: { readonly [module: string]: { readonly [name: string]: ImportFunction } }) => { readonly exports: { readonly [name: string]: unknown } };
  readonly Memory: abstract new (...parameters: never[]) => { readonly buffer: ArrayBuffer };
  readonly RuntimeError: abstract new (...parameters: never[]) => Error;
}

function isApi(value: unknown): value is Api {
  if (typeof value !== 'object' || value === null) return false;
  if (!['Module', 'Instance', 'Memory', 'RuntimeError'].every((name) => typeof Reflect.get(value, name) === 'function')) return false;
  const module: unknown = Reflect.get(value, 'Module');
  return typeof module === 'function' && typeof Reflect.get(module, 'exports') === 'function';
}

function api(): Api {
  const candidate: unknown = Reflect.get(globalThis, 'WebAssembly');
  if (isApi(candidate)) return candidate;
  throw new Error('this host has no WebAssembly');
}

// --- reading and rewriting the binary ---

/** The calls of WASI 0.1 and their types: `i` is i32, `I` is i64, parameters before `>`, results after. */
const CALLS: ReadonlyMap<string, string> = new Map([
  ['args_get', 'ii>i'],
  ['args_sizes_get', 'ii>i'],
  ['environ_get', 'ii>i'],
  ['environ_sizes_get', 'ii>i'],
  ['clock_res_get', 'ii>i'],
  ['clock_time_get', 'iIi>i'],
  ['fd_advise', 'iIIi>i'],
  ['fd_allocate', 'iII>i'],
  ['fd_close', 'i>i'],
  ['fd_datasync', 'i>i'],
  ['fd_fdstat_get', 'ii>i'],
  ['fd_fdstat_set_flags', 'ii>i'],
  ['fd_fdstat_set_rights', 'iII>i'],
  ['fd_filestat_get', 'ii>i'],
  ['fd_filestat_set_size', 'iI>i'],
  ['fd_filestat_set_times', 'iIIi>i'],
  ['fd_pread', 'iiiIi>i'],
  ['fd_prestat_get', 'ii>i'],
  ['fd_prestat_dir_name', 'iii>i'],
  ['fd_pwrite', 'iiiIi>i'],
  ['fd_read', 'iiii>i'],
  ['fd_readdir', 'iiiIi>i'],
  ['fd_renumber', 'ii>i'],
  ['fd_seek', 'iIii>i'],
  ['fd_sync', 'i>i'],
  ['fd_tell', 'ii>i'],
  ['fd_write', 'iiii>i'],
  ['path_create_directory', 'iii>i'],
  ['path_filestat_get', 'iiiii>i'],
  ['path_filestat_set_times', 'iiiiIIi>i'],
  ['path_link', 'iiiiiii>i'],
  ['path_open', 'iiiiiIIii>i'],
  ['path_readlink', 'iiiiii>i'],
  ['path_remove_directory', 'iii>i'],
  ['path_rename', 'iiiiii>i'],
  ['path_symlink', 'iiiii>i'],
  ['path_unlink_file', 'iii>i'],
  ['poll_oneoff', 'iiii>i'],
  ['proc_exit', 'i>'],
  ['proc_raise', 'i>i'],
  ['sched_yield', '>i'],
  ['random_get', 'ii>i'],
  ['sock_accept', 'iii>i'],
  ['sock_recv', 'iiiiii>i'],
  ['sock_send', 'iiiii>i'],
  ['sock_shutdown', 'ii>i'],
]);

class Reader {
  private readonly bytes: Uint8Array;
  at: number;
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

function leb(value: number): number[] {
  const out: number[] = [];
  let rest = value;
  do {
    const low = rest % 128;
    rest = Math.floor(rest / 128);
    out.push(rest > 0 ? low + 128 : low);
  } while (rest > 0);
  return out;
}

const VALUE_TYPES: ReadonlyMap<number, string> = new Map([
  [0x7f, 'i'],
  [0x7e, 'I'],
  [0x7d, 'f'],
  [0x7c, 'F'],
  [0x7b, 'v'],
  [0x70, 'r'],
  [0x6f, 'r'],
]);

function valueTypes(reader: Reader): string {
  let out = '';
  const count = reader.u32();
  for (let index = 0; index < count; index++) {
    const type = VALUE_TYPES.get(reader.byte());
    if (type === undefined) throw new RangeError('a value type this host does not read');
    out += type;
  }
  return out;
}

class Refuse {
  readonly refusal: WasiRefusal;
  constructor(refusal: WasiRefusal) {
    this.refusal = refusal;
  }
}

interface Inspected {
  /** The binary with its memory limits replaced. */
  readonly bytes: Uint8Array;
  readonly initial: number;
  readonly maximum: number;
}

/**
 * Checks what the module imports and rewrites its memory limits, working on
 * the binary: the JavaScript API can neither report an import's type nor cap
 * a memory the module defines itself.
 */
function inspect(bytes: Uint8Array, limitPages: number, limitBytes: number): Inspected {
  const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  if (bytes.length < header.length || header.some((value, index) => bytes[index] !== value)) {
    throw new Refuse({ kind: 'NotWasm', detail: 'it does not start with the WebAssembly header' });
  }
  const types: string[] = [];
  let memory: Option<{ readonly from: number; readonly to: number; readonly initial: number; readonly maximum: number }> = none;
  const reader = new Reader(bytes, header.length, bytes.length);
  while (!reader.done) {
    const sectionStart = reader.at;
    const id = reader.byte();
    const section = reader.section(reader.u32());
    if (id === 1) {
      const count = section.u32();
      for (let index = 0; index < count; index++) {
        if (section.byte() !== 0x60) throw new RangeError('a type that is not a plain function type');
        const parameters = valueTypes(section);
        types.push(`${parameters}>${valueTypes(section)}`);
      }
    } else if (id === 2) {
      const count = section.u32();
      for (let index = 0; index < count; index++) {
        const module = section.name();
        const name = section.name();
        const kind = section.byte();
        if (kind === 0x02) throw new Refuse({ kind: 'UnboundedMemory', detail: `it imports its memory (${module}.${name}); a command defines and exports it` });
        const expected = module === WASI_ABI ? CALLS.get(name) : undefined;
        // Tables, globals and tags are not part of WASI either.
        if (kind !== 0x00 || expected === undefined) throw new Refuse({ kind: 'UnknownImport', module, name });
        const found = types[section.u32()];
        if (found === undefined) throw new RangeError('an import names a type that is not there');
        if (found !== expected) throw new Refuse({ kind: 'WrongImportType', name, expected, found });
      }
    } else if (id === 5) {
      if (section.u32() !== 1) throw new Refuse({ kind: 'UnboundedMemory', detail: 'it defines more than one memory, or none' });
      const flags = section.byte();
      if (flags > 1) throw new Refuse({ kind: 'UnboundedMemory', detail: 'its memory is shared, 64-bit or has a page size of its own' });
      const initial = section.u32();
      const declared = flags === 1 ? section.u32() : limitPages;
      if (!section.done) throw new RangeError('the memory section has more in it than one memory');
      if (initial > limitPages) throw new Refuse({ kind: 'MemoryOverLimit', declaredBytes: initial * PAGE, limitBytes });
      memory = some({ from: sectionStart, to: reader.at, initial, maximum: Math.min(declared, limitPages) });
    }
  }
  if (memory.kind === 'None') throw new Refuse({ kind: 'UnboundedMemory', detail: 'it defines no memory' });
  const { from, to, initial, maximum } = memory.value;
  const body = [0x01, 0x01, ...leb(initial), ...leb(maximum)];
  const replaced = [0x05, ...leb(body.length), ...body];
  const out = new Uint8Array(from + replaced.length + (bytes.length - to));
  out.set(bytes.subarray(0, from), 0);
  out.set(replaced, from);
  out.set(bytes.subarray(to), from + replaced.length);
  return { bytes: out, initial, maximum };
}

/** Checks a binary and compiles it with its memory held to `memoryBytes`. Compiles on the calling thread. */
export function prepareWasi(bytes: Uint8Array, memoryBytes: number): Result<WasiProgram, WasiRefusal> {
  const wasm = api();
  let inspected: Inspected;
  try {
    inspected = inspect(bytes, Math.floor(memoryBytes / PAGE), memoryBytes);
  } catch (cause) {
    if (cause instanceof Refuse) return err(cause.refusal);
    if (cause instanceof RangeError) return err({ kind: 'NotWasm', detail: cause.message });
    throw cause;
  }
  let module: WasmModule;
  try {
    module = new wasm.Module(inspected.bytes);
  } catch (cause) {
    return err({ kind: 'NotWasm', detail: cause instanceof Error ? cause.message : 'it does not compile' });
  }
  const exported = wasm.Module.exports(module);
  if (!exported.some((entry) => entry.name === '_start' && entry.kind === 'function')) return err({ kind: 'MissingExport', name: 'the function _start' });
  if (!exported.some((entry) => entry.name === 'memory' && entry.kind === 'memory')) return err({ kind: 'MissingExport', name: 'its memory as "memory"' });
  return ok({ module, memoryPages: { initial: inspected.initial, maximum: inspected.maximum } });
}

// --- the calls ---

const E = {
  SUCCESS: 0,
  BADF: 8,
  EXIST: 20,
  FBIG: 22,
  ILSEQ: 25,
  INVAL: 28,
  IO: 29,
  ISDIR: 31,
  MFILE: 33,
  NAMETOOLONG: 37,
  NOENT: 44,
  NOSYS: 52,
  NOTDIR: 54,
  NOTEMPTY: 55,
  NOTSUP: 58,
  ROFS: 69,
  SPIPE: 70,
  NOTCAPABLE: 76,
} as const;

const FILETYPE = { UNKNOWN: 0, CHARACTER_DEVICE: 2, DIRECTORY: 3, REGULAR_FILE: 4 } as const;
const OFLAG = { CREAT: 1, DIRECTORY: 2, EXCL: 4, TRUNC: 8 } as const;
const FDFLAG_APPEND = 1;
const FDFLAG_NONBLOCK = 4;
const RIGHT_FD_READ = 1n << 1n;
const RIGHT_FD_WRITE = 1n << 6n;
const ALL_RIGHTS = (1n << 30n) - 1n;

function errnoOf(error: FsError): number {
  switch (error.kind) {
    case 'NotFound':
      return E.NOENT;
    case 'NotAFile':
      return E.ISDIR;
    case 'NotADirectory':
      return E.NOTDIR;
    case 'AlreadyExists':
      return E.EXIST;
    case 'DirectoryNotEmpty':
      return E.NOTEMPTY;
    case 'TooLarge':
      return E.FBIG;
    case 'ReadOnlyMount':
    case 'LayerSealed':
      return E.ROFS;
    default:
      return E.IO;
  }
}

type Descriptor =
  | { readonly kind: 'Stdin'; position: number }
  | { readonly kind: 'Stdout' }
  | { readonly kind: 'Stderr' }
  | { readonly kind: 'Null' }
  | { readonly kind: 'Directory'; readonly path: WorkspacePath; readonly preopened: boolean; listing: Option<readonly EntryInfo[]> }
  | { readonly kind: 'File'; readonly path: WorkspacePath; position: number; append: boolean; readonly readable: boolean; readonly writable: boolean };

/** Thrown inside a call to end the run. */
class Ending {
  readonly end: WasiEnd;
  constructor(end: WasiEnd) {
    this.end = end;
  }
}

/** What a call throws once the run is ending, so that a module which catches the first throw cannot go on. */
const STOPPED = { stopped: true };

type Pending = { readonly kind: 'Running' } | { readonly kind: 'Ended'; readonly end: WasiEnd } | { readonly kind: 'Thrown'; readonly cause: unknown };

/** A stable number for a path, since the store has no inode numbers. FNV-1a over the UTF-16 units, in 64 bits. */
function inodeOf(path: string): bigint {
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < path.length; index++) {
    hash ^= BigInt(path.charCodeAt(index));
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash;
}

function describeThrown(cause: unknown, wasm: Api): string {
  if (cause instanceof wasm.RuntimeError) return cause.message;
  if (cause instanceof RangeError) return `the stack was exhausted (${cause.message})`;
  if (cause instanceof Error) return `${cause.name}: ${cause.message}`;
  return 'an exception left the module';
}

function isStart(value: unknown): value is () => void {
  return typeof value === 'function';
}

/** Runs a prepared command once, in a fresh instance, to its end. Never throws for anything the module does. */
export function runWasi(program: WasiProgram, run: WasiRun): WasiEnd {
  const wasm = api();
  const { fs } = run;
  let memory: Option<{ readonly buffer: ArrayBuffer }> = none;
  let pending: Pending = { kind: 'Running' };

  const buffer = (call: string): ArrayBuffer => {
    // Only a start function could call the host before the memory is known; a command has none.
    if (memory.kind === 'None') throw new Ending({ kind: 'Trapped', detail: `${call} was called before the module was instantiated` });
    return memory.value.buffer;
  };
  /** A view of `length` bytes at `address`, valid until the module next runs: the buffer is replaced when the memory grows. */
  const bytesAt = (call: string, address: number, length: number): Uint8Array => {
    const whole = buffer(call);
    if (address + length > whole.byteLength) throw new Ending({ kind: 'BadPointer', call });
    return new Uint8Array(whole, address, length);
  };
  const dataAt = (call: string, address: number, length: number): DataView => {
    const whole = buffer(call);
    if (address + length > whole.byteLength) throw new Ending({ kind: 'BadPointer', call });
    return new DataView(whole, address, length);
  };

  // The signature of every import was checked against CALLS, so an i32 arrives as a number and an i64 as a bigint.
  const u32 = (args: readonly ImportValue[], index: number): number => {
    const value = args[index];
    if (typeof value !== 'number') throw new Error(`wasi: argument ${index} is not an i32`);
    return value >>> 0;
  };
  const u64 = (args: readonly ImportValue[], index: number): bigint => {
    const value = args[index];
    if (typeof value !== 'bigint') throw new Error(`wasi: argument ${index} is not an i64`);
    return BigInt.asUintN(64, value);
  };
  const s64 = (args: readonly ImportValue[], index: number): bigint => {
    const value = args[index];
    if (typeof value !== 'bigint') throw new Error(`wasi: argument ${index} is not an i64`);
    return BigInt.asIntN(64, value);
  };

  const argumentBytes = run.args.map((text) => utf8Encode(text));
  const environmentBytes = run.env.map(([name, value]) => utf8Encode(`${name}=${value}`));

  const descriptors = new Map<number, Descriptor>([
    [0, { kind: 'Stdin', position: 0 }],
    [1, { kind: 'Stdout' }],
    [2, { kind: 'Stderr' }],
    [3, { kind: 'Directory', path: WorkspacePath.root, preopened: true, listing: none }],
  ]);
  const allocate = (descriptor: Descriptor): Option<number> => {
    for (let fd = 0; fd < MAX_DESCRIPTORS; fd++) {
      if (!descriptors.has(fd)) {
        descriptors.set(fd, descriptor);
        return some(fd);
      }
    }
    return none;
  };

  const strings = (call: string, list: readonly Uint8Array[], pointers: number, data: number): number => {
    const total = list.reduce((sum, entry) => sum + entry.length + 1, 0);
    const table = dataAt(call, pointers, list.length * 4);
    const target = bytesAt(call, data, total);
    let offset = 0;
    list.forEach((entry, index) => {
      table.setUint32(index * 4, data + offset, true);
      target.set(entry, offset);
      target[offset + entry.length] = 0;
      offset += entry.length + 1;
    });
    return E.SUCCESS;
  };
  const sizes = (call: string, list: readonly Uint8Array[], count: number, size: number): number => {
    dataAt(call, count, 4).setUint32(0, list.length, true);
    dataAt(call, size, 4).setUint32(0, list.reduce((sum, entry) => sum + entry.length + 1, 0), true);
    return E.SUCCESS;
  };

  /** The path a call names, resolved against the directory it names. Never leaves that directory. */
  const locate = (call: string, fd: number, pointer: number, length: number): Result<WorkspacePath, number> => {
    const raw = bytesAt(call, pointer, length);
    const directory = descriptors.get(fd);
    if (directory === undefined) return err(E.BADF);
    if (directory.kind !== 'Directory') return err(E.NOTDIR);
    if (length > MAX_PATH) return err(E.NAMETOOLONG);
    const decoded = utf8Decode(raw.slice());
    if (decoded.kind !== 'Text') return err(E.ILSEQ);
    const text = decoded.text;
    if (text === '') return err(E.NOENT);
    if (text.includes('\0')) return err(E.INVAL);
    if (text.startsWith('/')) return err(E.NOTCAPABLE);
    if (text.split('/').some((segment) => segment.length > 255)) return err(E.NAMETOOLONG);
    const resolved = WorkspacePath.resolve(directory.path, text);
    if (!resolved.ok || !WorkspacePath.within(resolved.value, directory.path)) return err(E.NOTCAPABLE);
    return ok(resolved.value);
  };

  const filestat = (call: string, at: number, filetype: number, inode: bigint, size: number, mtimeMs: number): number => {
    const view = dataAt(call, at, 64);
    const time = BigInt(Math.floor(mtimeMs)) * 1_000_000n;
    view.setBigUint64(0, 1n, true);
    view.setBigUint64(8, inode, true);
    view.setUint8(16, filetype);
    view.setBigUint64(24, 1n, true);
    view.setBigUint64(32, BigInt(size), true);
    view.setBigUint64(40, time, true);
    view.setBigUint64(48, time, true);
    view.setBigUint64(56, time, true);
    return E.SUCCESS;
  };
  const entryStat = (call: string, at: number, info: EntryInfo): number =>
    filestat(call, at, info.kind === 'Directory' ? FILETYPE.DIRECTORY : FILETYPE.REGULAR_FILE, inodeOf(info.path), info.size, info.mtime);

  interface Vector {
    readonly address: number;
    readonly length: number;
  }
  /** Reads an array of (address, length) pairs and checks every range it names. */
  const vectors = (call: string, at: number, count: number): readonly Vector[] => {
    if (count > 1024) throw new Ending({ kind: 'BadPointer', call });
    const view = dataAt(call, at, count * 8);
    const out: Vector[] = [];
    for (let index = 0; index < count; index++) {
      const address = view.getUint32(index * 8, true);
      const length = view.getUint32(index * 8 + 4, true);
      bytesAt(call, address, length);
      out.push({ address, length });
    }
    return out;
  };

  const emit = (call: string, stream: (bytes: Uint8Array) => StreamAnswer, list: readonly Vector[]): number => {
    let total = 0;
    for (const { address, length } of list) {
      for (let done = 0; done < length; done += PIECE) {
        const piece = bytesAt(call, address + done, Math.min(PIECE, length - done)).slice();
        if (stream(piece) === 'Stop') throw new Ending({ kind: 'OutputStopped' });
        total += piece.length;
      }
    }
    return total;
  };

  /** Reads into the module's buffers from a file, a piece at a time, stopping at the end of the file. */
  const readFile = (call: string, path: WorkspacePath, start: number, list: readonly Vector[]): Result<number, number> => {
    let position = start;
    for (const { address, length } of list) {
      for (let done = 0; done < length; ) {
        const piece = fs.read(path, position, Math.min(PIECE, length - done));
        if (!piece.ok) return err(errnoOf(piece.error));
        if (piece.value.length === 0) return ok(position - start);
        const taken = piece.value.subarray(0, length - done);
        bytesAt(call, address + done, taken.length).set(taken);
        done += taken.length;
        position += taken.length;
      }
    }
    return ok(position - start);
  };

  const writeFile = (call: string, path: WorkspacePath, start: number, list: readonly Vector[]): Result<number, number> => {
    let position = start;
    for (const { address, length } of list) {
      for (let done = 0; done < length; ) {
        const piece = bytesAt(call, address + done, Math.min(PIECE, length - done)).slice();
        const written = fs.write(path, position, piece);
        if (!written.ok) return err(errnoOf(written.error));
        done += piece.length;
        position += piece.length;
      }
    }
    return ok(position - start);
  };

  const sizeOf = (path: WorkspacePath): Result<number, number> => {
    const info = fs.stat(path);
    if (!info.ok) return err(errnoOf(info.error));
    return info.value.kind === 'File' ? ok(info.value.size) : err(E.ISDIR);
  };

  /** An offset the module gave as 64 bits, if it is one a file can have here. */
  const offsetOf = (value: bigint): Option<number> => (value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? some(Number(value)) : none);

  const put32 = (call: string, at: number, value: number): void => dataAt(call, at, 4).setUint32(0, value, true);
  const put64 = (call: string, at: number, value: bigint): void => dataAt(call, at, 8).setBigUint64(0, BigInt.asUintN(64, value), true);

  const read = (call: string, fd: number, list: readonly Vector[], at: Option<number>, result: number): number => {
    const descriptor = descriptors.get(fd);
    if (descriptor === undefined) return E.BADF;
    switch (descriptor.kind) {
      case 'Stdin': {
        if (at.kind === 'Some') return E.SPIPE;
        let total = 0;
        for (const { address, length } of list) {
          const taken = run.stdin.subarray(descriptor.position, descriptor.position + length);
          bytesAt(call, address, taken.length).set(taken);
          descriptor.position += taken.length;
          total += taken.length;
          if (taken.length < length) break;
        }
        put32(call, result, total);
        return E.SUCCESS;
      }
      case 'Null':
        put32(call, result, 0);
        return E.SUCCESS;
      case 'File': {
        if (!descriptor.readable) return E.BADF;
        const done = readFile(call, descriptor.path, at.kind === 'Some' ? at.value : descriptor.position, list);
        if (!done.ok) return done.error;
        if (at.kind === 'None') descriptor.position += done.value;
        put32(call, result, done.value);
        return E.SUCCESS;
      }
      case 'Directory':
        return E.ISDIR;
      case 'Stdout':
      case 'Stderr':
        return E.BADF;
    }
  };

  const write = (call: string, fd: number, list: readonly Vector[], at: Option<number>, result: number): number => {
    const descriptor = descriptors.get(fd);
    if (descriptor === undefined) return E.BADF;
    switch (descriptor.kind) {
      case 'Stdout':
      case 'Stderr':
        if (at.kind === 'Some') return E.SPIPE;
        put32(call, result, emit(call, descriptor.kind === 'Stdout' ? run.stdout : run.stderr, list));
        return E.SUCCESS;
      case 'Null':
        put32(call, result, list.reduce((sum, entry) => sum + entry.length, 0));
        return E.SUCCESS;
      case 'File': {
        if (!descriptor.writable) return E.BADF;
        let start = at.kind === 'Some' ? at.value : descriptor.position;
        if (descriptor.append && at.kind === 'None') {
          const size = sizeOf(descriptor.path);
          if (!size.ok) return size.error;
          start = size.value;
        }
        const done = writeFile(call, descriptor.path, start, list);
        if (!done.ok) return done.error;
        if (at.kind === 'None') descriptor.position = start + done.value;
        put32(call, result, done.value);
        return E.SUCCESS;
      }
      case 'Directory':
        return E.ISDIR;
      case 'Stdin':
        return E.BADF;
    }
  };

  const clock = (): bigint => BigInt(Math.floor(run.now())) * 1_000_000n;

  const calls: { readonly [name: string]: (args: readonly ImportValue[]) => number } = {
    args_get: (a) => strings('args_get', argumentBytes, u32(a, 0), u32(a, 1)),
    args_sizes_get: (a) => sizes('args_sizes_get', argumentBytes, u32(a, 0), u32(a, 1)),
    environ_get: (a) => strings('environ_get', environmentBytes, u32(a, 0), u32(a, 1)),
    environ_sizes_get: (a) => sizes('environ_sizes_get', environmentBytes, u32(a, 0), u32(a, 1)),

    // All four clocks are the caller's one clock: the run has no other notion of time.
    clock_res_get: (a) => {
      if (u32(a, 0) > 3) return E.INVAL;
      put64('clock_res_get', u32(a, 1), 1_000_000n);
      return E.SUCCESS;
    },
    clock_time_get: (a) => {
      if (u32(a, 0) > 3) return E.INVAL;
      put64('clock_time_get', u32(a, 2), clock());
      return E.SUCCESS;
    },
    random_get: (a) => {
      const target = bytesAt('random_get', u32(a, 0), u32(a, 1));
      for (let index = 0; index < target.length; index++) target[index] = Math.floor(run.random() * 256);
      return E.SUCCESS;
    },
    sched_yield: () => E.SUCCESS,
    proc_exit: (a) => {
      throw new Ending({ kind: 'Exited', code: u32(a, 0) });
    },
    proc_raise: () => E.NOSYS,
    poll_oneoff: () => E.NOTSUP,
    sock_accept: () => E.NOTSUP,
    sock_recv: () => E.NOTSUP,
    sock_send: () => E.NOTSUP,
    sock_shutdown: () => E.NOTSUP,

    fd_advise: (a) => (descriptors.has(u32(a, 0)) ? E.SUCCESS : E.BADF),
    fd_allocate: (a) => (descriptors.has(u32(a, 0)) ? E.NOTSUP : E.BADF),
    fd_close: (a) => (descriptors.delete(u32(a, 0)) ? E.SUCCESS : E.BADF),
    // Nothing to do: what the run wrote is made durable by the caller when it ends, as for every executor.
    fd_datasync: (a) => (descriptors.has(u32(a, 0)) ? E.SUCCESS : E.BADF),
    fd_sync: (a) => (descriptors.has(u32(a, 0)) ? E.SUCCESS : E.BADF),
    fd_fdstat_get: (a) => {
      const descriptor = descriptors.get(u32(a, 0));
      if (descriptor === undefined) return E.BADF;
      const view = dataAt('fd_fdstat_get', u32(a, 1), 24);
      // The streams are reported as neither a terminal nor a file, which is what they are.
      const filetype =
        descriptor.kind === 'File' ? FILETYPE.REGULAR_FILE : descriptor.kind === 'Directory' ? FILETYPE.DIRECTORY : descriptor.kind === 'Null' ? FILETYPE.CHARACTER_DEVICE : FILETYPE.UNKNOWN;
      const rights = descriptor.kind === 'Stdin' ? RIGHT_FD_READ : descriptor.kind === 'Stdout' || descriptor.kind === 'Stderr' ? RIGHT_FD_WRITE : ALL_RIGHTS;
      view.setUint8(0, filetype);
      view.setUint16(2, descriptor.kind === 'File' && descriptor.append ? FDFLAG_APPEND : 0, true);
      view.setBigUint64(8, rights, true);
      view.setBigUint64(16, descriptor.kind === 'Directory' ? ALL_RIGHTS : 0n, true);
      return E.SUCCESS;
    },
    fd_fdstat_set_flags: (a) => {
      const descriptor = descriptors.get(u32(a, 0));
      if (descriptor === undefined) return E.BADF;
      const flags = u32(a, 1);
      // Appending is the one flag that means something here.
      if ((flags & ~FDFLAG_APPEND) !== 0) return E.NOTSUP;
      if (descriptor.kind === 'File') descriptor.append = flags === FDFLAG_APPEND;
      else if (flags !== 0) return E.NOTSUP;
      return E.SUCCESS;
    },
    fd_fdstat_set_rights: (a) => (descriptors.has(u32(a, 0)) ? E.NOTSUP : E.BADF),
    fd_filestat_get: (a) => {
      const descriptor = descriptors.get(u32(a, 0));
      if (descriptor === undefined) return E.BADF;
      const at = u32(a, 1);
      if (descriptor.kind === 'File' || descriptor.kind === 'Directory') {
        const info = fs.stat(descriptor.path);
        return info.ok ? entryStat('fd_filestat_get', at, info.value) : errnoOf(info.error);
      }
      return filestat('fd_filestat_get', at, descriptor.kind === 'Null' ? FILETYPE.CHARACTER_DEVICE : FILETYPE.UNKNOWN, BigInt(u32(a, 0)), 0, 0);
    },
    fd_filestat_set_size: (a) => {
      const descriptor = descriptors.get(u32(a, 0));
      if (descriptor === undefined) return E.BADF;
      if (descriptor.kind !== 'File' || !descriptor.writable) return E.INVAL;
      const size = offsetOf(u64(a, 1));
      if (size.kind === 'None') return E.FBIG;
      const cut = fs.truncate(descriptor.path, size.value);
      return cut.ok ? E.SUCCESS : errnoOf(cut.error);
    },
    // The store keeps one modification time, which it sets itself.
    fd_filestat_set_times: (a) => (descriptors.has(u32(a, 0)) ? E.NOTSUP : E.BADF),
    fd_pread: (a) => {
      const at = offsetOf(u64(a, 3));
      if (at.kind === 'None') return E.INVAL;
      return read('fd_pread', u32(a, 0), vectors('fd_pread', u32(a, 1), u32(a, 2)), at, u32(a, 4));
    },
    fd_pwrite: (a) => {
      const at = offsetOf(u64(a, 3));
      if (at.kind === 'None') return E.INVAL;
      return write('fd_pwrite', u32(a, 0), vectors('fd_pwrite', u32(a, 1), u32(a, 2)), at, u32(a, 4));
    },
    fd_read: (a) => read('fd_read', u32(a, 0), vectors('fd_read', u32(a, 1), u32(a, 2)), none, u32(a, 3)),
    fd_write: (a) => write('fd_write', u32(a, 0), vectors('fd_write', u32(a, 1), u32(a, 2)), none, u32(a, 3)),
    fd_prestat_get: (a) => {
      const descriptor = descriptors.get(u32(a, 0));
      if (descriptor === undefined || descriptor.kind !== 'Directory' || !descriptor.preopened) return E.BADF;
      const view = dataAt('fd_prestat_get', u32(a, 1), 8);
      view.setUint8(0, 0);
      view.setUint32(4, descriptor.path.length, true);
      return E.SUCCESS;
    },
    fd_prestat_dir_name: (a) => {
      const descriptor = descriptors.get(u32(a, 0));
      if (descriptor === undefined || descriptor.kind !== 'Directory' || !descriptor.preopened) return E.BADF;
      const name = utf8Encode(descriptor.path);
      if (u32(a, 2) < name.length) return E.NAMETOOLONG;
      bytesAt('fd_prestat_dir_name', u32(a, 1), name.length).set(name);
      return E.SUCCESS;
    },
    fd_readdir: (a) => {
      const call = 'fd_readdir';
      const descriptor = descriptors.get(u32(a, 0));
      if (descriptor === undefined) return E.BADF;
      if (descriptor.kind !== 'Directory') return E.NOTDIR;
      const target = bytesAt(call, u32(a, 1), u32(a, 2));
      const cookie = offsetOf(u64(a, 3));
      if (cookie.kind === 'None') return E.INVAL;
      // The listing is taken when reading starts and kept until the directory is read from its start again.
      if (cookie.value === 0 || descriptor.listing.kind === 'None') {
        const listed = fs.list(descriptor.path);
        if (!listed.ok) return errnoOf(listed.error);
        descriptor.listing = some(listed.value);
      }
      const entries = descriptor.listing.kind === 'Some' ? descriptor.listing.value : [];
      let used = 0;
      for (let index = cookie.value; index < entries.length && used < target.length; index++) {
        const entry = entries[index];
        if (entry === undefined) break;
        const name = utf8Encode(WorkspacePath.base(entry.path));
        const record = new Uint8Array(24 + name.length);
        const view = new DataView(record.buffer);
        view.setBigUint64(0, BigInt(index + 1), true);
        view.setBigUint64(8, inodeOf(entry.path), true);
        view.setUint32(16, name.length, true);
        view.setUint8(20, entry.kind === 'Directory' ? FILETYPE.DIRECTORY : FILETYPE.REGULAR_FILE);
        record.set(name, 24);
        // An entry that does not fit is cut short: a full buffer tells the module there is more.
        const taken = record.subarray(0, target.length - used);
        target.set(taken, used);
        used += taken.length;
      }
      put32(call, u32(a, 4), used);
      return E.SUCCESS;
    },
    fd_renumber: (a) => {
      const from = u32(a, 0);
      const to = u32(a, 1);
      const descriptor = descriptors.get(from);
      if (descriptor === undefined || !descriptors.has(to)) return E.BADF;
      if (from === to) return E.SUCCESS;
      descriptors.set(to, descriptor);
      descriptors.delete(from);
      return E.SUCCESS;
    },
    fd_seek: (a) => {
      const descriptor = descriptors.get(u32(a, 0));
      if (descriptor === undefined) return E.BADF;
      if (descriptor.kind !== 'File') return descriptor.kind === 'Directory' ? E.BADF : E.SPIPE;
      const whence = u32(a, 2);
      let base: bigint;
      if (whence === 0) base = 0n;
      else if (whence === 1) base = BigInt(descriptor.position);
      else if (whence === 2) {
        const size = sizeOf(descriptor.path);
        if (!size.ok) return size.error;
        base = BigInt(size.value);
      } else return E.INVAL;
      const target = offsetOf(base + s64(a, 1));
      if (target.kind === 'None') return E.INVAL;
      // The result address is checked before the position moves, so a bad pointer changes nothing.
      put64('fd_seek', u32(a, 3), BigInt(target.value));
      descriptor.position = target.value;
      return E.SUCCESS;
    },
    fd_tell: (a) => {
      const descriptor = descriptors.get(u32(a, 0));
      if (descriptor === undefined) return E.BADF;
      if (descriptor.kind !== 'File') return descriptor.kind === 'Directory' ? E.BADF : E.SPIPE;
      put64('fd_tell', u32(a, 1), BigInt(descriptor.position));
      return E.SUCCESS;
    },

    path_create_directory: (a) => {
      const path = locate('path_create_directory', u32(a, 0), u32(a, 1), u32(a, 2));
      if (!path.ok) return path.error;
      const made = fs.makeDirectory(path.value, 0o755);
      return made.ok ? E.SUCCESS : errnoOf(made.error);
    },
    path_filestat_get: (a) => {
      const call = 'path_filestat_get';
      const path = locate(call, u32(a, 0), u32(a, 2), u32(a, 3));
      const at = u32(a, 4);
      dataAt(call, at, 64);
      if (!path.ok) return path.error;
      if (path.value === NULL_DEVICE) return filestat(call, at, FILETYPE.CHARACTER_DEVICE, inodeOf(NULL_DEVICE), 0, 0);
      const info = fs.stat(path.value);
      return info.ok ? entryStat(call, at, info.value) : errnoOf(info.error);
    },
    path_filestat_set_times: (a) => {
      const path = locate('path_filestat_set_times', u32(a, 0), u32(a, 2), u32(a, 3));
      return path.ok ? E.NOTSUP : path.error;
    },
    // There are no links of either kind in the store.
    path_link: () => E.NOTSUP,
    path_symlink: () => E.NOTSUP,
    path_readlink: (a) => {
      const path = locate('path_readlink', u32(a, 0), u32(a, 1), u32(a, 2));
      if (!path.ok) return path.error;
      const info = fs.stat(path.value);
      // Nothing is a link, and reading a link that is not one is `EINVAL`.
      return info.ok ? E.INVAL : errnoOf(info.error);
    },
    path_open: (a) => {
      const call = 'path_open';
      const path = locate(call, u32(a, 0), u32(a, 2), u32(a, 3));
      const oflags = u32(a, 4);
      const rights = u64(a, 5);
      const flags = u32(a, 7);
      const result = u32(a, 8);
      dataAt(call, result, 4);
      if (!path.ok) return path.error;
      // Non-blocking asks for nothing here, where no call waits (libc's opendir sets it). The synchronous
      // flags would promise a durable write at each call, which is not what happens, so they are refused.
      if ((flags & ~(FDFLAG_APPEND | FDFLAG_NONBLOCK)) !== 0) return E.NOTSUP;
      const readable = (rights & RIGHT_FD_READ) !== 0n;
      const writing = (rights & RIGHT_FD_WRITE) !== 0n || (oflags & OFLAG.TRUNC) !== 0;
      const opened = (descriptor: Descriptor): number => {
        const fd = allocate(descriptor);
        if (fd.kind === 'None') return E.MFILE;
        put32(call, result, fd.value);
        return E.SUCCESS;
      };
      if (path.value === NULL_DEVICE) return (oflags & OFLAG.DIRECTORY) !== 0 ? E.NOTDIR : opened({ kind: 'Null' });
      const existing = fs.stat(path.value);
      if (existing.ok) {
        if ((oflags & OFLAG.CREAT) !== 0 && (oflags & OFLAG.EXCL) !== 0) return E.EXIST;
        if (existing.value.kind === 'Directory') {
          if (writing) return E.ISDIR;
          return opened({ kind: 'Directory', path: path.value, preopened: false, listing: none });
        }
        if ((oflags & OFLAG.DIRECTORY) !== 0) return E.NOTDIR;
        if (writing && !run.writable(path.value)) return E.ROFS;
        if ((oflags & OFLAG.TRUNC) !== 0) {
          const cut = fs.truncate(path.value, 0);
          if (!cut.ok) return errnoOf(cut.error);
        }
      } else {
        if (existing.error.kind !== 'NotFound') return errnoOf(existing.error);
        if ((oflags & OFLAG.CREAT) === 0) return E.NOENT;
        if ((oflags & OFLAG.DIRECTORY) !== 0) return E.INVAL;
        const made = fs.create(path.value, 0o644);
        if (!made.ok) return errnoOf(made.error);
      }
      return opened({ kind: 'File', path: path.value, position: 0, append: (flags & FDFLAG_APPEND) !== 0, readable, writable: writing });
    },
    path_remove_directory: (a) => {
      const path = locate('path_remove_directory', u32(a, 0), u32(a, 1), u32(a, 2));
      if (!path.ok) return path.error;
      const info = fs.stat(path.value);
      if (!info.ok) return errnoOf(info.error);
      if (info.value.kind !== 'Directory') return E.NOTDIR;
      const removed = fs.remove(path.value);
      return removed.ok ? E.SUCCESS : errnoOf(removed.error);
    },
    path_unlink_file: (a) => {
      const path = locate('path_unlink_file', u32(a, 0), u32(a, 1), u32(a, 2));
      if (!path.ok) return path.error;
      const info = fs.stat(path.value);
      if (!info.ok) return errnoOf(info.error);
      if (info.value.kind !== 'File') return E.ISDIR;
      const removed = fs.remove(path.value);
      return removed.ok ? E.SUCCESS : errnoOf(removed.error);
    },
    path_rename: (a) => {
      const call = 'path_rename';
      const from = locate(call, u32(a, 0), u32(a, 1), u32(a, 2));
      const to = locate(call, u32(a, 3), u32(a, 4), u32(a, 5));
      if (!from.ok) return from.error;
      if (!to.ok) return to.error;
      const source = fs.stat(from.value);
      if (!source.ok) return errnoOf(source.error);
      if (from.value === to.value) return E.SUCCESS;
      // As POSIX has it, renaming onto an existing file replaces it, and onto an empty directory likewise.
      const target = fs.stat(to.value);
      if (target.ok) {
        if (source.value.kind === 'File' && target.value.kind === 'Directory') return E.ISDIR;
        if (source.value.kind === 'Directory' && target.value.kind === 'File') return E.NOTDIR;
        const removed = fs.remove(to.value);
        if (!removed.ok) return errnoOf(removed.error);
      }
      const renamed = fs.rename(from.value, to.value);
      return renamed.ok ? E.SUCCESS : errnoOf(renamed.error);
    },
  };

  const imports: { [name: string]: ImportFunction } = {};
  for (const name of CALLS.keys()) {
    const call = calls[name];
    if (call === undefined) throw new Error(`wasi: the call ${name} has no implementation`);
    imports[name] = (...args) => {
      // Once the run is ending every call throws again: a module that catches the first throw must not go on working.
      if (pending.kind !== 'Running') throw STOPPED;
      try {
        return call(args);
      } catch (cause) {
        pending = cause instanceof Ending ? { kind: 'Ended', end: cause.end } : { kind: 'Thrown', cause };
        throw STOPPED;
      }
    };
  }

  const settle = (): Option<WasiEnd> => {
    const state: Pending = pending;
    if (state.kind === 'Ended') return some(state.end);
    // Not the module's doing: a failure of the host or of the store, which the caller must see.
    if (state.kind === 'Thrown') throw state.cause;
    return none;
  };

  try {
    const instance = new wasm.Instance(program.module, { [WASI_ABI]: imports });
    const exported = instance.exports['memory'];
    const start = instance.exports['_start'];
    if (!(exported instanceof wasm.Memory) || !isStart(start)) return { kind: 'Trapped', detail: 'the module does not export its memory and _start' };
    memory = some(exported);
    start();
  } catch (cause) {
    const ended = settle();
    return ended.kind === 'Some' ? ended.value : { kind: 'Trapped', detail: describeThrown(cause, wasm) };
  }
  const ended = settle();
  return ended.kind === 'Some' ? ended.value : { kind: 'Exited', code: 0 };
}
