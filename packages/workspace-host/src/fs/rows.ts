// The schema (design 6.1) and the one place SQL rows become domain values.
// A row that does not parse means the database is corrupt: that throws.

import { LayerId, Millis, none, Sha256, some, WorkspacePath } from '@fwa/core';
import type { Option } from '@fwa/core';
import { CHUNK_SIZE, LayerKey } from '@fwa/workspace-core';
import type { StoredEntry } from '@fwa/workspace-core';

import type { SqlRow } from './block-store.ts';

export const SCHEMA_VERSION = '3';

/**
 * `layers.id` is the storage key that `entries.layer_id` refers to; the
 * public `LayerId` is `public_id`. Keeping them apart lets a squash hand a
 * layer's identity to its parent's rows without rewriting those rows (S5).
 * `entries.parent` is the directory a path is in, for listing. `entries.hash`
 * is the file's content hash, NULL while it has yet to be computed.
 */
export const SCHEMA: readonly string[] = [
  `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID`,
  `CREATE TABLE layers (
     id INTEGER PRIMARY KEY,
     public_id TEXT NOT NULL UNIQUE,
     parent_id INTEGER,
     sealed INTEGER NOT NULL CHECK (sealed IN (0, 1)),
     label TEXT NOT NULL,
     created_at INTEGER NOT NULL
   )`,
  `CREATE INDEX layers_by_parent ON layers(parent_id)`,
  `CREATE TABLE entries (
     layer_id INTEGER NOT NULL,
     path TEXT NOT NULL,
     parent TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('File', 'Directory')),
     mode INTEGER NOT NULL,
     size INTEGER NOT NULL,
     mtime INTEGER NOT NULL,
     deleted INTEGER NOT NULL CHECK (deleted IN (0, 1)),
     hash TEXT,
     PRIMARY KEY (layer_id, path)
   ) WITHOUT ROWID`,
  `CREATE INDEX entries_by_parent ON entries(parent, path, layer_id)`,
  `CREATE TABLE entry_chunks (
     layer_id INTEGER NOT NULL,
     path TEXT NOT NULL,
     seq INTEGER NOT NULL,
     hash TEXT NOT NULL,
     PRIMARY KEY (layer_id, path, seq)
   ) WITHOUT ROWID`,
  `CREATE TABLE chunks (hash TEXT PRIMARY KEY, data BLOB NOT NULL, refcount INTEGER NOT NULL)`,
  // What was answered to each keyed layer operation, so that one asked again is answered the same and done once (O4).
  // `dropped` holds layer ids separated by spaces.
  `CREATE TABLE replies (
     key TEXT PRIMARY KEY,
     kind TEXT NOT NULL CHECK (kind IN ('Snapshotted', 'Rewound', 'Forked')),
     sealed TEXT,
     opened TEXT NOT NULL,
     dropped TEXT NOT NULL
   ) WITHOUT ROWID`,
  // What a rewind of a shared working tree changed back, kept with its reply so that the rewind asked
  // again tells the other sessions the same (section 28). `paths` holds at most `SHARED_UNDONE_SHOWN`.
  `CREATE TABLE shared_rewinds (key TEXT PRIMARY KEY, total INTEGER NOT NULL) WITHOUT ROWID`,
  `CREATE TABLE shared_rewind_paths (
     key TEXT NOT NULL,
     seq INTEGER NOT NULL,
     path TEXT NOT NULL,
     PRIMARY KEY (key, seq)
   ) WITHOUT ROWID`,
];

export const META: readonly (readonly [string, string])[] = [
  ['schema_version', SCHEMA_VERSION],
  ['chunk_size', String(CHUNK_SIZE)],
];

function corrupt(what: string): Error {
  return new Error(`workspace database is corrupt: ${what}`);
}

export function intAt(row: SqlRow, index: number): number {
  const value = row[index];
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  throw corrupt(`column ${index} is not an integer`);
}

export function textAt(row: SqlRow, index: number): string {
  const value = row[index];
  if (typeof value === 'string') return value;
  throw corrupt(`column ${index} is not text`);
}

export function blobAt(row: SqlRow, index: number): Uint8Array {
  const value = row[index];
  if (value instanceof Uint8Array) return value;
  throw corrupt(`column ${index} is not a blob`);
}

function flagAt(row: SqlRow, index: number): boolean {
  const value = intAt(row, index);
  if (value === 0 || value === 1) return value === 1;
  throw corrupt(`column ${index} is not 0 or 1`);
}

export function keyAt(row: SqlRow, index: number): LayerKey {
  const value = intAt(row, index);
  if (LayerKey.is(value)) return value;
  throw corrupt(`${value} is not a layer key`);
}

export function pathAt(row: SqlRow, index: number): WorkspacePath {
  const value = textAt(row, index);
  if (WorkspacePath.is(value)) return value;
  throw corrupt(`"${value.slice(0, 80)}" is not a workspace path`);
}

export function hashAt(row: SqlRow, index: number): Sha256 {
  const value = textAt(row, index);
  if (Sha256.is(value)) return value;
  throw corrupt(`"${value.slice(0, 80)}" is not a hash`);
}

function millisAt(row: SqlRow, index: number): Millis {
  const value = intAt(row, index);
  if (Millis.is(value)) return value;
  throw corrupt(`${value} is not a time`);
}

/** A file's content hash as stored: `None` until it has been computed. */
export type StoredHash = Option<Sha256>;

export type Stored = StoredEntry<StoredHash>;

export const ENTRY_COLUMNS = 'layer_id, path, kind, mode, size, mtime, deleted, hash';

export function parseEntry(row: SqlRow): Stored {
  const layer = keyAt(row, 0);
  const path = pathAt(row, 1);
  if (flagAt(row, 6)) return { layer, path, state: { kind: 'Tombstone' } };
  const kind = textAt(row, 2);
  const mode = intAt(row, 3);
  const mtime = millisAt(row, 5);
  if (kind === 'Directory') return { layer, path, state: { kind: 'Directory', mode, mtime } };
  if (kind !== 'File') throw corrupt(`"${kind}" is not an entry kind`);
  const hash: StoredHash = row[7] === null ? none : some(hashAt(row, 7));
  return { layer, path, state: { kind: 'File', mode, size: intAt(row, 4), mtime, hash } };
}

export interface LayerRow {
  readonly key: LayerKey;
  readonly id: LayerId;
  readonly parent: Option<LayerKey>;
  readonly sealed: boolean;
  readonly label: string;
  readonly createdAt: Millis;
}

export const LAYER_COLUMNS = 'id, public_id, parent_id, sealed, label, created_at';

export function parseLayer(row: SqlRow): LayerRow {
  const id = textAt(row, 1);
  if (!LayerId.is(id)) throw corrupt(`"${id.slice(0, 80)}" is not a layer id`);
  return {
    key: keyAt(row, 0),
    id,
    parent: row[2] === null ? none : some(keyAt(row, 2)),
    sealed: flagAt(row, 3),
    label: textAt(row, 4),
    createdAt: millisAt(row, 5),
  };
}
