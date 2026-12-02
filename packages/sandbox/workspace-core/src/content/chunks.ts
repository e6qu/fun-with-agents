// Chunk planning. A file is a list of content-addressed chunks: every chunk
// holds exactly CHUNK_SIZE bytes except the last, which holds the remainder.
// These functions decide which chunks an operation touches; the imperative
// shell loads, stores and releases them.

import { hashBytes, Sha256 } from '@fwa/core';

export const CHUNK_SIZE = 262144;

/**
 * The most content one request may bring for a mount that is being replaced
 * (design 16): what crosses to the realm at once is bounded, whatever the
 * mounts hold in all.
 */
export const MOUNT_PIECE_BYTES = 4 * CHUNK_SIZE;

export function chunkCount(size: number): number {
  return Math.ceil(size / CHUNK_SIZE);
}

/** Bytes held by chunk `seq` of a file of `size` bytes; zero when the file has no such chunk. */
export function chunkLength(size: number, seq: number): number {
  const start = seq * CHUNK_SIZE;
  if (seq < 0 || start >= size) return 0;
  return Math.min(CHUNK_SIZE, size - start);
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
export function hashContent(content: Uint8Array): Sha256 {
  const hashes: Sha256[] = [];
  for (let start = 0; start < content.length; start += CHUNK_SIZE) {
    hashes.push(hashBytes(content.subarray(start, Math.min(content.length, start + CHUNK_SIZE))));
  }
  return contentHash(hashes);
}

// Reading a byte range.

export interface ReadSegment {
  readonly seq: number;
  /** Where in the chunk the wanted bytes start. */
  readonly chunkOffset: number;
  /** Where in the output they go. */
  readonly outOffset: number;
  readonly length: number;
}

export interface ReadPlan {
  /** Bytes the read yields: shorter than asked at the end of the file. */
  readonly length: number;
  readonly segments: readonly ReadSegment[];
}

export function planRead(size: number, offset: number, length: number): ReadPlan {
  const end = Math.min(size, offset + length);
  if (offset >= end) return { length: 0, segments: [] };
  const segments: ReadSegment[] = [];
  let position = offset;
  while (position < end) {
    const seq = Math.floor(position / CHUNK_SIZE);
    const chunkOffset = position - seq * CHUNK_SIZE;
    const take = Math.min(CHUNK_SIZE - chunkOffset, end - position);
    segments.push({ seq, chunkOffset, outOffset: position - offset, length: take });
    position += take;
  }
  return { length: end - offset, segments };
}

// Replacing a whole file.

export type ChunkOp =
  /** Store `data` under `hash` and make it chunk `seq`, releasing what was there. */
  | { readonly kind: 'Put'; readonly seq: number; readonly hash: Sha256; readonly data: Uint8Array }
  /** Release chunk `seq`; the new content does not reach it. */
  | { readonly kind: 'Drop'; readonly seq: number };

export interface ReplacePlan {
  readonly size: number;
  readonly hash: Sha256;
  /** Chunks whose hash is unchanged are not mentioned: nothing is written for them. */
  readonly ops: readonly ChunkOp[];
}

/** Plans replacing a file whose chunk hashes are `existing` with `content`. */
export function planReplace(existing: readonly Sha256[], content: Uint8Array): ReplacePlan {
  const ops: ChunkOp[] = [];
  const hashes: Sha256[] = [];
  const count = chunkCount(content.length);
  for (let seq = 0; seq < count; seq++) {
    const start = seq * CHUNK_SIZE;
    const data = content.subarray(start, Math.min(content.length, start + CHUNK_SIZE));
    const hash = hashBytes(data);
    hashes.push(hash);
    if (existing[seq] !== hash) ops.push({ kind: 'Put', seq, hash, data });
  }
  for (let seq = count; seq < existing.length; seq++) ops.push({ kind: 'Drop', seq });
  return { size: content.length, hash: contentHash(hashes), ops };
}

// Changing a file's length.

export type ResizeOp =
  /** Release every chunk from `seq` on. */
  | { readonly kind: 'DropFrom'; readonly seq: number }
  /** Chunk `seq` keeps only its first `length` bytes. */
  | { readonly kind: 'Trim'; readonly seq: number; readonly length: number }
  /** Chunk `seq` was the short last chunk and is now longer: it is extended with zeros. */
  | { readonly kind: 'Pad'; readonly seq: number }
  /** Chunks `from` up to but excluding `to` are new and hold CHUNK_SIZE zeros each. */
  | { readonly kind: 'ZeroChunks'; readonly from: number; readonly to: number }
  /** Chunk `seq` is the new short last chunk and holds zeros. */
  | { readonly kind: 'ZeroTail'; readonly seq: number };

export function planResize(size: number, newSize: number): readonly ResizeOp[] {
  if (newSize === size) return [];
  const before = chunkCount(size);
  const after = chunkCount(newSize);
  const ops: ResizeOp[] = [];
  if (newSize < size) {
    if (after < before) ops.push({ kind: 'DropFrom', seq: after });
    const tail = newSize % CHUNK_SIZE;
    if (tail !== 0) ops.push({ kind: 'Trim', seq: after - 1, length: tail });
    return ops;
  }
  if (size % CHUNK_SIZE !== 0) ops.push({ kind: 'Pad', seq: before - 1 });
  if (after > before) {
    const fullEnd = newSize % CHUNK_SIZE === 0 ? after : after - 1;
    if (fullEnd > before) ops.push({ kind: 'ZeroChunks', from: before, to: fullEnd });
    if (fullEnd < after) ops.push({ kind: 'ZeroTail', seq: after - 1 });
  }
  return ops;
}

// Writing at an offset.

export interface WriteSegment {
  readonly seq: number;
  readonly chunkOffset: number;
  /** Where in the written data this segment starts. */
  readonly dataOffset: number;
  readonly length: number;
  /**
   * What the chunk holds before the segment is applied. `Whole`: the segment
   * is the chunk's entire new content, so nothing is loaded. `Existing`: the
   * chunk is already part of the file. `Zero`: the chunk is new.
   */
  readonly base: 'Whole' | 'Existing' | 'Zero';
}

export interface WritePlan {
  readonly newSize: number;
  /** Fills the gap when the write starts past the end of the file. Applied first. */
  readonly grow: readonly ResizeOp[];
  readonly segments: readonly WriteSegment[];
}

/** Plans writing `length` bytes at `offset` into a file of `size` bytes. An empty write changes nothing. */
export function planWrite(size: number, offset: number, length: number): WritePlan {
  if (length === 0) return { newSize: size, grow: [], segments: [] };
  const grow = offset > size ? planResize(size, offset) : [];
  const grown = Math.max(size, offset);
  const end = offset + length;
  const newSize = Math.max(grown, end);
  const present = chunkCount(grown);
  const segments: WriteSegment[] = [];
  let position = offset;
  while (position < end) {
    const seq = Math.floor(position / CHUNK_SIZE);
    const chunkOffset = position - seq * CHUNK_SIZE;
    const take = Math.min(CHUNK_SIZE - chunkOffset, end - position);
    const whole = chunkOffset === 0 && take === chunkLength(newSize, seq);
    segments.push({
      seq,
      chunkOffset,
      dataOffset: position - offset,
      length: take,
      base: whole ? 'Whole' : seq < present ? 'Existing' : 'Zero',
    });
    position += take;
  }
  return { newSize, grow, segments };
}
