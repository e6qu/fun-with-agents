// Bringing a store of an older layout, or one chunked with other lengths, to
// what this build writes (design 6.2). Every file is chunked again, one file
// at a time, so no more than a chunk or two of content is in memory (S1).
// The caller runs all of it in one transaction: after a crash the store is as
// it was, and opening it again starts over.

import { hashBytes } from '@fwa/core';
import type { Sha256 } from '@fwa/core';
import { contentHash, cutPoint, parseChunking } from '@fwa/workspace-core';
import type { ChunkRow, Chunking } from '@fwa/workspace-core';

import type { BlockStore, Statement } from './block-store.ts';
import type { ChunkStore } from './chunk-store.ts';
import { FILE_CHUNKS_SCHEMA, hashAt, intAt, metaFor, SCHEMA_VERSION, textAt } from './rows.ts';

/** Layout 3 cut every file into chunks of this many bytes, kept by number in `entry_chunks`. */
const VERSION_3_CHUNK_BYTES = 256 * 1024;

const PAGE_FILES = 256;

/** What a store's `meta` says of how it is laid out. */
export type StoredLayout =
  | { readonly kind: 'Version3' }
  | { readonly kind: 'Current'; readonly chunking: Chunking };

function metaValue(store: BlockStore, key: string): string {
  const row = store.prepare('SELECT value FROM meta WHERE key = ?').get([key]);
  if (row.kind === 'None') throw new Error(`workspace database has no ${key}`);
  return textAt(row.value, 0);
}

function metaInt(store: BlockStore, key: string): number {
  const text = metaValue(store, key);
  const value = Number(text);
  if (!Number.isSafeInteger(value) || String(value) !== text) throw new Error(`workspace database has ${key} = ${text}, which is not an integer`);
  return value;
}

/** Reads the layout. One this build cannot bring up to date throws. */
export function storedChunking(store: BlockStore): StoredLayout {
  const version = metaValue(store, 'schema_version');
  if (version === '3') {
    const size = metaInt(store, 'chunk_size');
    if (size !== VERSION_3_CHUNK_BYTES) throw new Error(`workspace database of layout 3 has chunk_size = ${size}, which no build wrote`);
    return { kind: 'Version3' };
  }
  if (version !== SCHEMA_VERSION) {
    throw new Error(`workspace database has schema_version = ${version}; this build reads 3 and ${SCHEMA_VERSION}`);
  }
  const chunking = parseChunking(metaInt(store, 'chunk_min_bytes'), metaInt(store, 'chunk_average_bytes'), metaInt(store, 'chunk_max_bytes'));
  if (!chunking.ok) throw new Error(`workspace database has chunk lengths that do not fit together: ${chunking.error}`);
  return { kind: 'Current', chunking: chunking.value };
}

type Table = 'entry_chunks' | 'file_chunks';

/**
 * Chunks every file again with `chunking` and records the layout as current.
 * For a store of layout 3 this also makes the tables layout 4 added; its
 * `entry_chunks` table is left empty rather than dropped, as not every store
 * can drop a table (the Cloudflare journal cannot).
 */
export function upgradeStore(store: BlockStore, from: StoredLayout, chunking: Chunking, chunks: ChunkStore): void {
  const statements = new Map<string, Statement>();
  const sql = (text: string): Statement => {
    const found = statements.get(text);
    if (found !== undefined) return found;
    const made = store.prepare(text);
    statements.set(text, made);
    return made;
  };
  const table: Table = from.kind === 'Version3' ? 'entry_chunks' : 'file_chunks';
  const order = from.kind === 'Version3' ? 'seq' : 'start';
  if (from.kind === 'Version3') for (const statement of FILE_CHUNKS_SCHEMA) store.exec(statement);
  eachFile(sql, table, order, (layer, path) => {
    const old = sql(`SELECT hash FROM ${table} WHERE layer_id = ? AND path = ? ORDER BY ${order}`)
      .all([layer, path])
      .map((row) => hashAt(row, 0));
    // The new chunks are stored before the old are released, so one in both is never deleted and stored again.
    const rows = rechunkFile(chunks, chunking, old);
    for (const hash of old) chunks.release(hash);
    sql(`DELETE FROM ${table} WHERE layer_id = ? AND path = ?`).run([layer, path]);
    const insert = sql('INSERT INTO file_chunks (layer_id, path, start, length, hash) VALUES (?, ?, ?, ?, ?)');
    for (const row of rows) insert.run([layer, path, row.start, row.length, row.hash]);
    return rows.map((row) => row.hash);
  });
  sql("DELETE FROM meta WHERE key IN ('chunk_size', 'chunk_min_bytes', 'chunk_average_bytes', 'chunk_max_bytes', 'schema_version')").run([]);
  for (const [key, value] of metaFor(chunking)) sql('INSERT INTO meta (key, value) VALUES (?, ?)').run([key, value]);
}

/** Visits every file that has chunks in `table`, a page at a time, and stores the content hash it is given back. */
function eachFile(
  sql: (text: string) => Statement,
  table: Table,
  first: string,
  visit: (layer: number, path: string) => readonly Sha256[],
): void {
  let afterLayer = -1;
  let afterPath = '';
  for (;;) {
    const files = sql(
      `SELECT layer_id, path FROM ${table} WHERE ${first} = 0 AND (layer_id, path) > (?, ?) ORDER BY layer_id, path LIMIT ?`,
    ).all([afterLayer, afterPath, PAGE_FILES]);
    for (const file of files) {
      afterLayer = intAt(file, 0);
      afterPath = textAt(file, 1);
      const hashes = visit(afterLayer, afterPath);
      sql(`UPDATE entries SET hash = ? WHERE layer_id = ? AND path = ? AND kind = 'File' AND deleted = 0`).run([
        contentHash(hashes),
        afterLayer,
        afterPath,
      ]);
    }
    if (files.length < PAGE_FILES) return;
  }
}

/**
 * Streams the content of `old` (chunk hashes in order) through the chunker
 * and stores each new chunk. Returns the new chunk rows, in order; the caller
 * puts them in place of the old.
 */
function rechunkFile(chunks: ChunkStore, chunking: Chunking, old: readonly Sha256[]): readonly ChunkRow[] {
  const rows: ChunkRow[] = [];
  let start = 0;
  const emit = (data: Uint8Array): void => {
    const hash = hashBytes(data);
    chunks.put(hash, data);
    rows.push({ start, length: data.length, hash });
    start += data.length;
  };
  let held = new Uint8Array(0);
  for (const hash of old) {
    const data = chunks.load(hash);
    const joined = new Uint8Array(held.length + data.length);
    joined.set(held);
    joined.set(data, held.length);
    held = joined;
    // A cut is decided by at most the maximum's worth of bytes: with less than that, the next piece may move it.
    while (held.length >= chunking.maxBytes) {
      const length = cutPoint(chunking, held);
      emit(held.subarray(0, length));
      held = held.subarray(length);
    }
  }
  while (held.length > 0) {
    const length = cutPoint(chunking, held);
    emit(held.subarray(0, length));
    held = held.subarray(length);
  }
  return rows;
}
