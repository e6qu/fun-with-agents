// Workspace data is opaque to the agent. Only the worker opens the workspace
// as SQLite. The agent stores blocks and a manifest in its own SQLite schema.
import { LayerId } from '@fwa/core';
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export const BLOCK = 64 * 1024;
export const MAX_IMAGE = 256 * 1024 * 1024;
export const MAX_FRAME = 64 * 1024 * 1024;
export const hash = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');
export const commit = (bytes: number, hashes: string[]): string => `C${bytes}:${hash(hashes.join(''))}`;
export const block = (i: number, bytes: Uint8Array): string => `B${i}:${Buffer.from(bytes).toString('base64')}`;

export function decodeBlock(line: string) {
  const match = /^B(0|[1-9]\d{0,3}):([a-zA-Z0-9+/]+={0,2})$/.exec(line);
  if (!match || line.length > BLOCK * 2) throw new Error('invalid workspace block');
  const index = Number(match[1]);
  const data = Buffer.from(match[2]!, 'base64');
  if (index >= MAX_IMAGE / BLOCK || !data.length || data.length > BLOCK || block(index, data) !== line) {
    throw new Error('invalid workspace block');
  }
  return { index, data };
}

export function lengthOf(line: string): number {
  const match = /^C(\d{1,9}):[a-f0-9]{64}$/.exec(line);
  if (!match || Number(match[1]) > MAX_IMAGE) throw new Error('invalid workspace size');
  return Number(match[1]);
}

export class Replica {
  private readonly db: DatabaseSync;
  private readonly existed: boolean;
  readonly pinnedRoot: string | undefined;
  private hashes: string[] = [];
  private lengths: number[] = [];
  private last = -1;
  private bytes = 0;
  private sealed = false;
  private ready = false;
  private manifest = commit(0, []);

  constructor(file: string, required: boolean, sessionRoot?: string) {
    const info = lstatSync(file, { throwIfNoEntry: false });
    if ((info && !info.isFile()) || (required && !info?.size)) throw new Error('missing or corrupt remote workspace');
    this.db = new DatabaseSync(file);
    try {
      this.db.exec(`PRAGMA synchronous=FULL; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;
        CREATE TABLE IF NOT EXISTS blocks (i INTEGER PRIMARY KEY, data BLOB NOT NULL);
        CREATE TABLE IF NOT EXISTS image (id INTEGER PRIMARY KEY CHECK(id=1), seal TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS identity (id INTEGER PRIMARY KEY CHECK(id=1), root TEXT NOT NULL);`);
      const identity = this.db.prepare('SELECT root FROM identity WHERE id=1').get()?.['root'];
      if (identity !== undefined && (typeof identity !== 'string' || !LayerId.is(identity))) throw new Error('invalid workspace root');
      this.pinnedRoot = identity;
      if (sessionRoot !== undefined && identity !== sessionRoot) {
        throw new Error('workspace root changed');
      }
      const row = this.db.prepare('SELECT seal FROM image WHERE id=1').get();
      for (const part of this.db.prepare('SELECT i, data FROM blocks ORDER BY i').iterate()) {
        const data = part['data'];
        if (!(data instanceof Uint8Array) || part['i'] !== this.hashes.length || this.bytes % BLOCK ||
            !data.length || data.length > BLOCK || this.bytes + data.length > MAX_IMAGE) throw new Error('invalid stored workspace block');
        this.hashes.push(hash(data));
        this.lengths.push(data.length);
        this.bytes += data.length;
      }
      this.existed = this.bytes > 0;
      this.manifest = commit(this.bytes, this.hashes);
      if (row ? row['seal'] !== this.manifest || !this.bytes : required || this.bytes) throw new Error('missing or corrupt remote workspace');
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  *restore() {
    if (this.last !== -1 || this.sealed) throw new Error('incomplete workspace transfer');
    for (const row of this.db.prepare('SELECT i, data FROM blocks ORDER BY i').iterate()) {
      yield block(Number(row['i']), row['data'] as Uint8Array);
    }
    yield this.manifest;
  }

  // A dropped link rolls back the entire unfinished delta. The caller must
  // end the link on any error, before passing another reply to RealmClient.
  receive(line: string) {
    if (this.sealed) throw new Error('expected a reply after the seal');
    if (line.startsWith('B')) {
      const { index, data } = decodeBlock(line);
      if (index <= this.last || index > this.hashes.length) throw new Error('out of order workspace block');
      if (this.last < 0) this.db.exec('BEGIN IMMEDIATE');
      this.last = index;
      this.db.prepare('INSERT OR REPLACE INTO blocks VALUES (?, ?)').run(index, data);
      this.hashes[index] = hash(data);
      this.lengths[index] = data.length;
      return;
    }
    const size = lengthOf(line);
    const count = Math.ceil(size / BLOCK);
    if (!size || count > this.hashes.length || this.last >= count) throw new Error('incomplete workspace');
    this.hashes.length = this.lengths.length = count;
    if (this.lengths.some((n, i) => n !== Math.min(BLOCK, size - i * BLOCK)) || commit(size, this.hashes) !== line) {
      throw new Error('workspace integrity check failed');
    }
    if (this.last < 0) this.db.exec('BEGIN IMMEDIATE');
    this.db.prepare('DELETE FROM blocks WHERE i >= ?').run(count);
    this.db.prepare('INSERT OR REPLACE INTO image VALUES (1, ?)').run(line);
    // A valid digest says nothing about whether this worker reopened the
    // requested workspace. Leave the entire delta in the transaction.
    this.sealed = true;
    this.bytes = size;
    this.manifest = line;
    this.last = -1;
  }

  // Older replicas have no root row. Pin it on their first successful reopen.
  acceptReady(database: 'Created' | 'Opened', root: string): void {
    if (this.ready || !this.sealed || database !== (this.existed ? 'Opened' : 'Created')) {
      throw new Error('worker did not restore the expected workspace');
    }
    const saved = this.db.prepare('SELECT root FROM identity WHERE id=1').get();
    if (saved && saved['root'] !== root) throw new Error('workspace root changed');
    if (!saved) this.db.prepare('INSERT INTO identity VALUES (1, ?)').run(root);
    this.ready = true;
    this.acceptReply();
  }

  acceptReply(): void {
    if (!this.ready || this.last !== -1) throw new Error('incomplete workspace transfer');
    // Read-only operations can answer without sending another image.
    if (!this.sealed) return;
    this.db.exec('COMMIT');
    this.sealed = false;
  }

  close() { this.db.close(); }
}
