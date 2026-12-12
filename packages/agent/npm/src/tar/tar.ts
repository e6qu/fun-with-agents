// The tar archives npm packs a package into (POSIX ustar, with the pax and
// GNU extensions for long names), read as npm's own unpacker (pacote) reads
// them: the first part of every path is dropped (`package/` by convention),
// regular files and directories are kept, and links and special files are
// left out. Here a link is not followed and not written: it is counted, so
// the caller can say how many were skipped.
//
// The archive is already decompressed. Nothing in it is trusted: every size
// is checked against the bytes that are there, and a name that could reach
// outside the package's directory is a failure, not something to clean up.

import { err, ok, utf8Decode } from '@fwa/core';
import type { Result } from '@fwa/core';

export interface TarFile {
  /** Relative to the package's directory, with `/` between parts; never empty, never with `.` or `..` parts. */
  readonly path: string;
  readonly executable: boolean;
  readonly content: Uint8Array;
}

export interface TarContents {
  /** In the order the archive holds them; a later entry for the same path has replaced an earlier one. */
  readonly files: readonly TarFile[];
  /** Directories the archive names, beyond those its files are in. */
  readonly directories: readonly string[];
  /** Paths of symbolic and hard links, and of special files, that were left out. */
  readonly skipped: readonly string[];
}

export type TarError =
  | { readonly kind: 'Truncated' }
  | { readonly kind: 'BadHeader'; readonly offset: number; readonly detail: string }
  | { readonly kind: 'UnsafeName'; readonly name: string };

const BLOCK = 512;

function field(header: Uint8Array, start: number, length: number): Uint8Array {
  const slice = header.subarray(start, start + length);
  const end = slice.indexOf(0);
  return end < 0 ? slice : slice.subarray(0, end);
}

/** A name as UTF-8, or byte for byte when it is not (old archives used Latin-1). */
function text(bytes: Uint8Array): string {
  const decoded = utf8Decode(bytes);
  if (decoded.kind === 'Text') return decoded.text;
  let out = '';
  for (const byte of bytes) out += String.fromCharCode(byte);
  return out;
}

/** A number field: octal digits, or GNU's base-256 form when the first byte has its top bit set. */
function numberField(header: Uint8Array, start: number, length: number): number | undefined {
  const first = header[start] ?? 0;
  if ((first & 0x80) !== 0) {
    let value = first & 0x7f;
    for (let i = 1; i < length; i++) value = value * 256 + (header[start + i] ?? 0);
    return value <= Number.MAX_SAFE_INTEGER ? value : undefined;
  }
  const digits = text(field(header, start, length)).trim();
  if (digits === '') return 0;
  if (!/^[0-7]+$/.test(digits)) return undefined;
  return parseInt(digits, 8);
}

function checksumHolds(header: Uint8Array): boolean {
  const stored = numberField(header, 148, 8);
  if (stored === undefined) return false;
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : (header[i] ?? 0);
  return sum === stored;
}

/** The records of a pax header: `<length> <key>=<value>\n`, repeated. */
function paxRecords(data: Uint8Array): Map<string, string> {
  const out = new Map<string, string>();
  let at = 0;
  while (at < data.length) {
    let space = at;
    while (space < data.length && data[space] !== 0x20) space++;
    const length = parseInt(text(data.subarray(at, space)), 10);
    if (!Number.isFinite(length) || length <= 0 || at + length > data.length) break;
    const record = text(data.subarray(space + 1, at + length - 1));
    const equals = record.indexOf('=');
    if (equals > 0) out.set(record.slice(0, equals), record.slice(equals + 1));
    at += length;
  }
  return out;
}

/** The path inside the package, or why the name is refused; empty for the archive's top directory. */
function packagePath(name: string): Result<string, string> {
  if (name.includes('\\') || name.includes('\0')) return err(name);
  const parts = name.split('/').filter((part) => part !== '' && part !== '.');
  if (parts.some((part) => part === '..')) return err(name);
  // npm drops the first part, whatever it is called.
  return ok(parts.slice(1).join('/'));
}

/** Reads a whole archive. */
export function readTar(archive: Uint8Array): Result<TarContents, TarError> {
  const files = new Map<string, TarFile>();
  const directories = new Set<string>();
  const skipped: string[] = [];
  let longName: string | undefined;
  let paxPath: string | undefined;
  let paxSize: number | undefined;
  let at = 0;
  while (at + BLOCK <= archive.length) {
    const header = archive.subarray(at, at + BLOCK);
    // The archive ends with zero blocks; one is enough to stop at.
    if (header.every((byte) => byte === 0)) return ok({ files: [...files.values()], directories: [...directories], skipped });
    if (!checksumHolds(header)) return err({ kind: 'BadHeader', offset: at, detail: 'its checksum does not match' });
    const headerSize = numberField(header, 124, 12);
    if (headerSize === undefined) return err({ kind: 'BadHeader', offset: at, detail: 'its size is not a number' });
    const size = paxSize ?? headerSize;
    const mode = numberField(header, 100, 8) ?? 0;
    const type = String.fromCharCode(header[156] ?? 0);
    const dataStart = at + BLOCK;
    const dataEnd = dataStart + size;
    if (dataEnd > archive.length) return err({ kind: 'Truncated' });
    const data = archive.subarray(dataStart, dataEnd);
    at = dataStart + Math.ceil(size / BLOCK) * BLOCK;

    // Headers that describe the entry after them.
    if (type === 'x') {
      const records = paxRecords(data);
      paxPath = records.get('path');
      const sized = records.get('size');
      paxSize = sized !== undefined && /^\d+$/.test(sized) ? Number(sized) : undefined;
      continue;
    }
    if (type === 'g') continue;
    if (type === 'L') {
      longName = text(field(data, 0, data.length));
      continue;
    }
    if (type === 'K') continue;

    const prefix = text(field(header, 345, 155));
    const short = text(field(header, 0, 100));
    const ustar = text(header.subarray(257, 262)) === 'ustar';
    const name = paxPath ?? longName ?? (ustar && prefix !== '' ? `${prefix}/${short}` : short);
    longName = undefined;
    paxPath = undefined;
    paxSize = undefined;

    const path = packagePath(name);
    if (!path.ok) return err({ kind: 'UnsafeName', name: name.slice(0, 200) });
    if (path.value === '') continue;
    switch (type) {
      case '0':
      case '\0':
      case '7':
        files.delete(path.value);
        files.set(path.value, { path: path.value, executable: (mode & 0o111) !== 0, content: data });
        break;
      case '5':
        directories.add(path.value);
        break;
      default:
        skipped.push(path.value);
    }
  }
  if (at !== archive.length) return err({ kind: 'Truncated' });
  return ok({ files: [...files.values()], directories: [...directories], skipped });
}
