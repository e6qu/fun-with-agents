// Reads the WebAssembly binary format: the few parts the plugin and WASI hosts
// need to check a module before the JavaScript API compiles it. Every read is
// bounded by the section it is in and throws a RangeError past its end.

import { utf8Decode } from '@fwa/core';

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
