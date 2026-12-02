// Builds small zip archives for the tests, so that the reader is checked
// against archives whose every byte is known, including broken ones.

import { crc32, deflateRawSync } from 'node:zlib';

export interface ZipInput {
  readonly name: string;
  readonly content: Uint8Array;
  readonly method: 'Stored' | 'Deflated';
  /** Unix permission bits, or none to write the entry as a non-Unix archiver would. */
  readonly mode?: number;
}

function u16(value: number): number[] {
  return [value & 0xff, (value >>> 8) & 0xff];
}

function u32(value: number): number[] {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
}

export function buildZip(inputs: readonly ZipInput[]): Uint8Array {
  const encoder = new TextEncoder();
  const body: Uint8Array[] = [];
  const directory: Uint8Array[] = [];
  let offset = 0;
  for (const input of inputs) {
    const name = encoder.encode(input.name);
    const data = input.method === 'Deflated' ? deflateRawSync(input.content) : input.content;
    const method = input.method === 'Deflated' ? 8 : 0;
    const sizes = [...u32(crc32(input.content)), ...u32(data.length), ...u32(input.content.length)];
    const common = [...u16(20), ...u16(0x0800), ...u16(method), ...u16(0), ...u16(0x21), ...sizes, ...u16(name.length)];
    const local = Uint8Array.from([...u32(0x04034b50), ...common, ...u16(0)]);
    body.push(local, name, data);

    const madeBy = input.mode === undefined ? 20 : (3 << 8) | 20;
    const external = input.mode === undefined ? 0 : ((0o100000 | input.mode) << 16) >>> 0;
    const tail = [...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(external), ...u32(offset)];
    directory.push(Uint8Array.from([...u32(0x02014b50), ...u16(madeBy), ...common, ...tail]), name);
    offset += local.length + name.length + data.length;
  }
  const directorySize = directory.reduce((total, part) => total + part.length, 0);
  const end = Uint8Array.from([
    ...u32(0x06054b50),
    ...u16(0),
    ...u16(0),
    ...u16(inputs.length),
    ...u16(inputs.length),
    ...u32(directorySize),
    ...u32(offset),
    ...u16(0),
  ]);
  // A plain Uint8Array, not a Buffer, so that `slice` and friends behave as the reader expects.
  return new Uint8Array(Buffer.concat([...body, ...directory, end]));
}
