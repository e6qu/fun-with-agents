// A small reader for zip archives, which is what a wheel is. It reads the
// central directory and hands out each entry's content in pieces, so that an
// entry is never held uncompressed as a whole.
//
// Supported: stored and deflated entries, as wheels use. Not supported, and
// reported as such: zip64, encryption, multi-disk archives and other methods.
// Inflation uses the platform's `DecompressionStream`, which every host this
// project targets provides.

import { err, ok } from '@fwa/core';
import type { Result } from '@fwa/core';

export type ZipCompression = 'Stored' | 'Deflated';

export interface ZipEntry {
  /** The name as stored: `/`-separated, a trailing `/` for a directory. */
  readonly name: string;
  readonly kind: 'File' | 'Directory';
  readonly compression: ZipCompression;
  readonly compressedSize: number;
  readonly size: number;
  readonly crc32: number;
  /** Unix permission bits, when the archive records them. */
  readonly permissions: { readonly kind: 'Recorded'; readonly mode: number } | { readonly kind: 'NotRecorded' };
  /** Where the entry's data starts in the archive. */
  readonly dataOffset: number;
}

export type ZipError =
  | { readonly kind: 'NotAZip'; readonly detail: string }
  | { readonly kind: 'Unsupported'; readonly name: string; readonly detail: string }
  | { readonly kind: 'Corrupt'; readonly name: string; readonly detail: string };

const END_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const END_SIZE = 22;
const MAX_COMMENT = 0xffff;
const HOST_UNIX = 3;

function u16(bytes: Uint8Array, at: number): number {
  return (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8);
}

function u32(bytes: Uint8Array, at: number): number {
  return (u16(bytes, at) | (u16(bytes, at + 2) << 16)) >>> 0;
}

function decodeName(bytes: Uint8Array): string {
  // Wheels name their files in UTF-8. `fatal` makes a wrong guess an error.
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function findEnd(bytes: Uint8Array): number {
  const lowest = Math.max(0, bytes.length - END_SIZE - MAX_COMMENT);
  for (let at = bytes.length - END_SIZE; at >= lowest; at--) {
    if (u32(bytes, at) === END_SIGNATURE && at + END_SIZE + u16(bytes, at + 20) === bytes.length) return at;
  }
  return -1;
}

/** Reads the archive's directory. Entries come back in the order the archive lists them. */
export function readZipDirectory(bytes: Uint8Array): Result<readonly ZipEntry[], ZipError> {
  const end = findEnd(bytes);
  if (end < 0) return err({ kind: 'NotAZip', detail: 'no end-of-central-directory record' });
  const disk = u16(bytes, end + 4);
  const count = u16(bytes, end + 10);
  const directorySize = u32(bytes, end + 12);
  const directoryOffset = u32(bytes, end + 16);
  if (disk !== 0 || u16(bytes, end + 6) !== 0 || u16(bytes, end + 8) !== count) {
    return err({ kind: 'Unsupported', name: '', detail: 'a multi-disk archive' });
  }
  if (count === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    return err({ kind: 'Unsupported', name: '', detail: 'a zip64 archive' });
  }
  if (directoryOffset + directorySize > end) return err({ kind: 'NotAZip', detail: 'the directory overlaps its end record' });

  const entries: ZipEntry[] = [];
  let at = directoryOffset;
  for (let index = 0; index < count; index++) {
    if (at + 46 > end || u32(bytes, at) !== CENTRAL_SIGNATURE) {
      return err({ kind: 'NotAZip', detail: `directory entry ${index} is malformed` });
    }
    const madeBy = u16(bytes, at + 4);
    const flags = u16(bytes, at + 8);
    const method = u16(bytes, at + 10);
    const crc32 = u32(bytes, at + 16);
    const compressedSize = u32(bytes, at + 20);
    const size = u32(bytes, at + 24);
    const nameLength = u16(bytes, at + 28);
    const extraLength = u16(bytes, at + 30);
    const commentLength = u16(bytes, at + 32);
    const externalAttributes = u32(bytes, at + 38);
    const localOffset = u32(bytes, at + 42);
    if (at + 46 + nameLength > end) return err({ kind: 'NotAZip', detail: `directory entry ${index} is cut short` });
    let name: string;
    try {
      name = decodeName(bytes.subarray(at + 46, at + 46 + nameLength));
    } catch {
      return err({ kind: 'Unsupported', name: '', detail: `directory entry ${index} has a name that is not UTF-8` });
    }
    at += 46 + nameLength + extraLength + commentLength;

    if ((flags & 0x1) !== 0) return err({ kind: 'Unsupported', name, detail: 'an encrypted entry' });
    if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) {
      return err({ kind: 'Unsupported', name, detail: 'a zip64 entry' });
    }
    if (method !== 0 && method !== 8) return err({ kind: 'Unsupported', name, detail: `compression method ${method}` });
    if (localOffset + 30 > bytes.length || u32(bytes, localOffset) !== LOCAL_SIGNATURE) {
      return err({ kind: 'Corrupt', name, detail: 'the local header is missing' });
    }
    const dataOffset = localOffset + 30 + u16(bytes, localOffset + 26) + u16(bytes, localOffset + 28);
    if (dataOffset + compressedSize > bytes.length) return err({ kind: 'Corrupt', name, detail: 'the data runs past the archive' });
    if (method === 0 && compressedSize !== size) return err({ kind: 'Corrupt', name, detail: 'a stored entry with two sizes' });

    // A Unix archiver that kept no permission bits leaves them zero: that is no record, not a mode of 0.
    const mode = (externalAttributes >>> 16) & 0o7777;
    entries.push({
      name,
      kind: name.endsWith('/') ? 'Directory' : 'File',
      compression: method === 0 ? 'Stored' : 'Deflated',
      compressedSize,
      size,
      crc32,
      permissions: madeBy >> 8 === HOST_UNIX && (mode & 0o777) !== 0 ? { kind: 'Recorded', mode } : { kind: 'NotRecorded' },
      dataOffset,
    });
  }
  return ok(entries);
}

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32Update(crc: number, bytes: Uint8Array): number {
  let c = crc;
  for (let i = 0; i < bytes.length; i++) c = (CRC_TABLE[(c ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  return c >>> 0;
}

/** The size of the pieces a stored entry is handed out in. */
const STORED_PIECE_BYTES = 256 * 1024;

/**
 * Hands the content of `entry` to `sink` in order, piece by piece. The sizes
 * and the checksum the archive records are checked once the last piece is out;
 * a `Corrupt` result means the pieces already handed out must be discarded.
 * `sink` stops the extraction by returning an error, which is passed back.
 */
export async function extractZipEntry<E>(
  archive: Uint8Array,
  entry: ZipEntry,
  sink: (piece: Uint8Array) => Result<true, E>,
): Promise<Result<true, ZipError | E>> {
  const data = archive.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize);
  let crc = 0xffffffff;
  let size = 0;
  // An entry that inflates past the size its directory records is refused there, not once it has all been
  // handed out: a few megabytes of deflated zeros inflate to gigabytes.
  const overrun = (): Result<true, ZipError> => err({ kind: 'Corrupt', name: entry.name, detail: `more than the ${entry.size} bytes the directory says` });
  const take = (piece: Uint8Array): Result<true, E | ZipError> => {
    if (size + piece.length > entry.size) return overrun();
    crc = crc32Update(crc, piece);
    size += piece.length;
    return sink(piece);
  };

  if (entry.compression === 'Stored') {
    for (let at = 0; at < data.length; at += STORED_PIECE_BYTES) {
      const taken = take(data.subarray(at, at + STORED_PIECE_BYTES));
      if (!taken.ok) return taken;
    }
  } else {
    // The copy is of the compressed entry only, and gives the stream bytes it owns.
    const source = new Blob([new Uint8Array(data)]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    const reader = source.getReader();
    for (;;) {
      let step: { readonly done: boolean; readonly value?: unknown };
      try {
        step = await reader.read();
      } catch (cause) {
        return err({ kind: 'Corrupt', name: entry.name, detail: cause instanceof Error ? cause.message : 'inflation failed' });
      }
      if (step.done) break;
      if (!(step.value instanceof Uint8Array)) throw new Error('the decompression stream produced something other than bytes');
      const taken = take(step.value);
      if (!taken.ok) {
        await reader.cancel();
        return taken;
      }
    }
  }

  if (size !== entry.size) {
    return err({ kind: 'Corrupt', name: entry.name, detail: `${size} bytes where the directory says ${entry.size}` });
  }
  if ((crc ^ 0xffffffff) >>> 0 !== entry.crc32) return err({ kind: 'Corrupt', name: entry.name, detail: 'checksum mismatch' });
  return ok(true);
}
