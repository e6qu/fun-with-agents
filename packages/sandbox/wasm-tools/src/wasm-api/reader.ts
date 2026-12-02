// Reads the WebAssembly binary format: the few parts the plugin and WASI hosts
// need to check a module before the JavaScript API compiles it. Every read is
// bounded by the section it is in and throws a RangeError past its end.

import { none, some, utf8Decode } from '@fwa/core';
import type { Option } from '@fwa/core';

const WASM_HEADER: readonly number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

/** The length of the header of a WebAssembly binary: the magic number and version 1. */
export const WASM_HEADER_LENGTH = WASM_HEADER.length;

/** Whether `bytes` start with the header of a WebAssembly binary, version 1. */
export function hasWasmHeader(bytes: Uint8Array): boolean {
  return bytes.length >= WASM_HEADER.length && WASM_HEADER.every((value, index) => bytes[index] === value);
}

export class Reader {
  readonly #bytes: Uint8Array;
  #at: number;
  readonly #end: number;

  constructor(bytes: Uint8Array, at: number, end: number) {
    this.#bytes = bytes;
    this.#at = at;
    this.#end = end;
  }

  /** The offset of the next byte in the whole binary. */
  get at(): number {
    return this.#at;
  }

  get done(): boolean {
    return this.#at >= this.#end;
  }

  byte(): number {
    const value = this.#bytes[this.#at];
    if (value === undefined || this.#at >= this.#end) throw new RangeError('the binary ends early');
    this.#at += 1;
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
    if (this.#at + length > this.#end) throw new RangeError('the binary ends early');
    const decoded = utf8Decode(this.#bytes.subarray(this.#at, this.#at + length));
    this.#at += length;
    if (decoded.kind !== 'Text') throw new RangeError('a name is not UTF-8');
    return decoded.text;
  }

  /** A reader over the next `length` bytes, which this reader then skips. */
  section(length: number): Reader {
    if (this.#at + length > this.#end) throw new RangeError('a section runs past the end');
    const inner = new Reader(this.#bytes, this.#at, this.#at + length);
    this.#at += length;
    return inner;
  }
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

/**
 * Reads the type section: each function type as its parameters and results,
 * one letter per value type (`ii>i` takes two i32 and returns one). Any other
 * type throws: struct and array types would let a module allocate on the
 * garbage-collected heap, outside the memory the host caps.
 */
export function readTypes(section: Reader): string[] {
  const types: string[] = [];
  const count = section.u32();
  for (let index = 0; index < count; index++) {
    if (section.byte() !== 0x60) throw new RangeError('a type that is not a plain function type');
    const parameters = valueTypes(section);
    types.push(`${parameters}>${valueTypes(section)}`);
  }
  return types;
}

/**
 * The most entries a module may declare across all its tables. Tables live
 * outside the linear memory and `table.grow` is not counted against its
 * ceiling, so they are held to a maximum of their own. A linker gives a table
 * the entries it needs and a maximum equal to that (sqlite3 has 709).
 */
export const TABLE_ENTRIES_LIMIT = 65536;

/**
 * Reads the table section and says what is wrong with it, if anything: a table
 * with no maximum, a 64-bit or shared table, a table written in a form this
 * host does not read, or maxima that add up to more than `TABLE_ENTRIES_LIMIT`.
 */
export function unboundedTables(section: Reader): Option<string> {
  const count = section.u32();
  let entries = 0;
  for (let index = 0; index < count; index++) {
    // funcref or externref in the short form; a table with an initialiser or a typed reference is not read.
    const type = section.byte();
    if (type !== 0x70 && type !== 0x6f) return some('it defines a table in a form this host does not read');
    const flags = section.byte();
    if (flags !== 0x01) return some(flags === 0x00 ? 'it defines a table with no maximum size' : 'it defines a 64-bit or shared table');
    section.u32();
    entries += section.u32();
    if (entries > TABLE_ENTRIES_LIMIT) return some(`its tables may grow past ${TABLE_ENTRIES_LIMIT} entries`);
  }
  return none;
}
