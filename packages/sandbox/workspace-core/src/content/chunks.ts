// Chunk planning. A file is a list of content-addressed chunks whose
// boundaries are found in the content itself (design 6.2): a rolling hash
// over the bytes (a gear hash, as FastCDC uses) cuts where it matches a mask,
// within the configured minimum and maximum lengths. An edit then changes the
// chunks around it and leaves the rest as they were, so they stay shared with
// older layers.
//
// Every file's chunks are exactly what `chunkLengths` makes of its content:
// the content hash is computed from the chunk digests, so two files with the
// same bytes must have the same chunks. These functions decide where chunks
// go; the imperative shell loads, stores and releases them.

import { err, hashBytes, none, ok, some } from '@fwa/core';
import type { Option, Result, Sha256 } from '@fwa/core';

/** The configured chunk lengths, in bytes (`filesystem.chunking`). */
export interface Chunking {
  readonly minBytes: number;
  /** A power of two: the cut masks are made of its bit count. */
  readonly averageBytes: number;
  readonly maxBytes: number;
}

/** The smallest minimum: below the gear hash's 32-byte reach a cut would depend on too few bytes. */
export const LEAST_CHUNK_BYTES = 64;
/** The largest maximum: a chunk is one SQL value and one piece of the page cache. */
export const MOST_CHUNK_BYTES = 16 * 1024 * 1024;

/**
 * The most content one request may bring for a mount that is being replaced
 * (design 16): what crosses to the realm at once is bounded, whatever the
 * mounts hold in all.
 */
export const MOUNT_PIECE_BYTES = 1024 * 1024;

function isPowerOfTwo(value: number): boolean {
  return value > 0 && (value & (value - 1)) === 0;
}

/** Checks the three lengths against each other; a workspace is never made with chunking this refuses. */
export function parseChunking(minBytes: number, averageBytes: number, maxBytes: number): Result<Chunking, string> {
  const named: readonly (readonly [string, number])[] = [['minBytes', minBytes], ['averageBytes', averageBytes], ['maxBytes', maxBytes]];
  for (const [name, value] of named) {
    if (!Number.isSafeInteger(value)) return err(`chunking.${name} must be an integer, got ${value}`);
  }
  if (minBytes < LEAST_CHUNK_BYTES) return err(`chunking.minBytes must be at least ${LEAST_CHUNK_BYTES}, got ${minBytes}`);
  if (maxBytes > MOST_CHUNK_BYTES) return err(`chunking.maxBytes must be at most ${MOST_CHUNK_BYTES}, got ${maxBytes}`);
  if (!isPowerOfTwo(averageBytes)) return err(`chunking.averageBytes must be a power of two, got ${averageBytes}`);
  if (!(minBytes < averageBytes && averageBytes < maxBytes)) {
    return err(`chunking needs minBytes < averageBytes < maxBytes, got ${minBytes}, ${averageBytes}, ${maxBytes}`);
  }
  return ok({ minBytes, averageBytes, maxBytes });
}

export function sameChunking(a: Chunking, b: Chunking): boolean {
  return a.minBytes === b.minBytes && a.averageBytes === b.averageBytes && a.maxBytes === b.maxBytes;
}

/**
 * The gear table: 256 fixed 32-bit values, one for each byte. They are made
 * by a seeded generator (mulberry32) so that the table is the same in every
 * build; changing the seed changes every cut, which is a new layout version.
 */
const GEAR: readonly number[] = (() => {
  const table: number[] = [];
  let state = 0x2f6b_5d1a;
  for (let i = 0; i < 256; i++) {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    table.push((t ^ (t >>> 14)) >>> 0);
  }
  return table;
})();

function topBits(count: number): number {
  return count <= 0 ? 0 : (0xffffffff << (32 - count)) >>> 0;
}

function log2(value: number): number {
  let bits = 0;
  while (2 ** (bits + 1) <= value) bits++;
  return bits;
}

/**
 * Where the chunk that starts at `window[0]` ends: the length of that chunk.
 * `window` holds the bytes from the chunk's start to the end of the file or
 * at least `maxBytes` of them; bytes past `maxBytes` are not looked at.
 *
 * FastCDC's normalized cutting: no cut in the first `minBytes`; a stricter
 * mask (one bit more than the average's) up to `averageBytes`, and a looser
 * one (one bit fewer) after, so lengths gather near the average; a cut at
 * `maxBytes` when the hash never matches. The mask takes the hash's high
 * bits, which depend on the last 32 bytes rather than the last few.
 */
export function cutPoint(chunking: Chunking, window: Uint8Array): number {
  const n = Math.min(window.length, chunking.maxBytes);
  if (n <= chunking.minBytes) return n;
  const bits = log2(chunking.averageBytes);
  const strict = topBits(bits + 1);
  const loose = topBits(bits - 1);
  const normal = Math.min(chunking.averageBytes, n);
  let hash = 0;
  let i = chunking.minBytes;
  for (; i < normal; i++) {
    hash = ((hash << 1) + (GEAR[window[i] ?? 0] ?? 0)) >>> 0;
    if ((hash & strict) === 0) return i + 1;
  }
  for (; i < n; i++) {
    hash = ((hash << 1) + (GEAR[window[i] ?? 0] ?? 0)) >>> 0;
    if ((hash & loose) === 0) return i + 1;
  }
  return n;
}

/** The lengths of the chunks of `content`, in order. Empty content has none. */
export function chunkLengths(chunking: Chunking, content: Uint8Array): readonly number[] {
  const lengths: number[] = [];
  for (let start = 0; start < content.length; ) {
    const length = cutPoint(chunking, content.subarray(start, Math.min(content.length, start + chunking.maxBytes)));
    lengths.push(length);
    start += length;
  }
  return lengths;
}

function hexDigit(code: number): number {
  return code <= 57 ? code - 48 : code - 87;
}

/** The raw digest of a hash. `Sha256` is 64 lower-case hex digits by construction. */
export function digestBytes(hash: Sha256): Uint8Array {
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = (hexDigit(hash.charCodeAt(i * 2)) << 4) | hexDigit(hash.charCodeAt(i * 2 + 1));
  }
  return out;
}

/**
 * The hash of a file's content: SHA-256 over its chunk digests, concatenated
 * in order. An empty file hashes the empty input.
 */
export function contentHash(chunkHashes: readonly Sha256[]): Sha256 {
  const joined = new Uint8Array(chunkHashes.length * 32);
  chunkHashes.forEach((hash, index) => {
    joined.set(digestBytes(hash), index * 32);
  });
  return hashBytes(joined);
}

/** The content hash a file has when it holds exactly `content`. */
export function hashContent(chunking: Chunking, content: Uint8Array): Sha256 {
  const hashes: Sha256[] = [];
  let start = 0;
  for (const length of chunkLengths(chunking, content)) {
    hashes.push(hashBytes(content.subarray(start, start + length)));
    start += length;
  }
  return contentHash(hashes);
}

/**
 * The content hash of a file of `length` bytes whose single chunk hashes to
 * `chunk`, when that is known without reading it: content no longer than the
 * minimum is always one chunk.
 */
export function singleChunkHash(chunking: Chunking, length: number, chunk: Sha256): Option<Sha256> {
  if (length === 0) return some(contentHash([]));
  return length <= chunking.minBytes ? some(contentHash([chunk])) : none;
}

/** One chunk of a file: its bytes are `[start, start + length)` of the file. */
export interface ChunkRow {
  readonly start: number;
  readonly length: number;
  readonly hash: Sha256;
}

// Reading a byte range.

export interface ReadSegment {
  /** The chunk the bytes come from. */
  readonly row: ChunkRow;
  /** Where in the chunk the wanted bytes start. */
  readonly chunkOffset: number;
  /** Where in the output they go. */
  readonly outOffset: number;
  readonly length: number;
}

/**
 * Which parts of `rows` (the chunks that overlap the range, in order) hold
 * bytes `[offset, offset + length)`. Bytes no row covers are left out: the
 * shell fills them from what is being written, or with zeros.
 */
export function planRead(rows: readonly ChunkRow[], offset: number, length: number): readonly ReadSegment[] {
  const end = offset + length;
  const segments: ReadSegment[] = [];
  for (const row of rows) {
    const from = Math.max(offset, row.start);
    const to = Math.min(end, row.start + row.length);
    if (from >= to) continue;
    segments.push({ row, chunkOffset: from - row.start, outOffset: from - offset, length: to - from });
  }
  return segments;
}

// Replacing a whole file.

export interface ReplacePlan {
  readonly size: number;
  readonly hash: Sha256;
  /** Chunks to store and give a row: those the file did not already have at that place. */
  readonly put: readonly { readonly row: ChunkRow; readonly data: Uint8Array }[];
  /** Rows the new content does not keep, to release. */
  readonly drop: readonly ChunkRow[];
}

function sameRow(a: ChunkRow, b: ChunkRow): boolean {
  return a.start === b.start && a.length === b.length && a.hash === b.hash;
}

/** Plans replacing a file whose chunks are `existing` with `content`. A chunk kept in place is not written. */
export function planReplace(chunking: Chunking, existing: readonly ChunkRow[], content: Uint8Array): ReplacePlan {
  const kept = new Map<number, ChunkRow>();
  for (const row of existing) kept.set(row.start, row);
  const put: { readonly row: ChunkRow; readonly data: Uint8Array }[] = [];
  const hashes: Sha256[] = [];
  const unchanged = new Set<number>();
  let start = 0;
  for (const length of chunkLengths(chunking, content)) {
    const data = content.subarray(start, start + length);
    const row: ChunkRow = { start, length, hash: hashBytes(data) };
    hashes.push(row.hash);
    const before = kept.get(start);
    if (before !== undefined && sameRow(before, row)) unchanged.add(start);
    else put.push({ row, data });
    start += length;
  }
  const drop = existing.filter((row) => !unchanged.has(row.start));
  return { size: content.length, hash: contentHash(hashes), put, drop };
}

// Re-chunking after writes in place.

/** A run of bytes, `[start, end)`. */
export interface Span {
  readonly start: number;
  readonly end: number;
}

/** What `rechunk` needs of the file. Rows are as they were before the writes; nothing is changed until it returns. */
export interface RechunkSource {
  /**
   * The start of the stored chunk that holds byte `position`; for a position
   * at or past the end of the stored chunks, the start of the last one, or 0
   * when there is none.
   */
  readonly chunkStart: (position: number) => number;
  /** Whether a stored chunk starts at `position`. */
  readonly isChunkStart: (position: number) => boolean;
  /** Bytes `[position, position + length)` of the file as written, with zeros where nothing was. */
  readonly bytes: (position: number, length: number) => Uint8Array;
  /** Receives each new chunk, in order. */
  readonly emit: (start: number, data: Uint8Array) => void;
}

/**
 * Re-chunks a file of `size` bytes after writes that did not move any byte:
 * `dirty` (in order, apart) holds the bytes that changed, including any the
 * file grew by. Each run starts again at the stored chunk it falls in, and
 * goes on until a new cut lands, past the run, on a stored chunk's start:
 * from there on the bytes and so the cuts are as they were. Returns the runs
 * of stored chunks that the emitted ones replace.
 */
export function rechunk(chunking: Chunking, size: number, dirty: readonly Span[], source: RechunkSource): readonly Span[] {
  const replaced: Span[] = [];
  let index = 0;
  while (index < dirty.length) {
    const first = dirty[index];
    if (first === undefined || first.start >= size) break;
    let position = source.chunkStart(first.start);
    const from = position;
    let limit = first.end;
    index++;
    for (;;) {
      const want = Math.min(chunking.maxBytes, size - position);
      const window = source.bytes(position, want);
      const length = cutPoint(chunking, window);
      source.emit(position, window.subarray(0, length));
      position += length;
      for (let next = dirty[index]; next !== undefined && next.start < position; next = dirty[index]) {
        limit = Math.max(limit, next.end);
        index++;
      }
      if (position >= size) break;
      if (position >= limit && source.isChunkStart(position)) break;
    }
    replaced.push({ start: from, end: position });
  }
  return replaced;
}

/** Puts runs in order and joins those that overlap or touch. */
export function joinSpans(spans: readonly Span[]): readonly Span[] {
  const sorted = [...spans].filter((span) => span.end > span.start).sort((a, b) => a.start - b.start);
  const out: Span[] = [];
  for (const span of sorted) {
    const last = out[out.length - 1];
    if (last !== undefined && span.start <= last.end) out[out.length - 1] = { start: last.start, end: Math.max(last.end, span.end) };
    else out.push(span);
  }
  return out;
}
