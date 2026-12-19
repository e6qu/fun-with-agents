// The Store port over a synchronous SQL connection (7.3). The statements and
// the layout are the same on every host; a host supplies the connection:
// `node:sqlite` on Node, SQLite compiled to WebAssembly over OPFS in the
// browser. There is no in-memory mode (S3 in spirit: state that matters is
// durable, section 23); the host's opener refuses one.

import { ActorId, none, some } from '@fwa/core';
import type { Option, Priority } from '@fwa/core';
import type { ActorRecord, SearchHit, Store, StoredEffect, StoredEvent, StoredMessage } from '@fwa/ports';

/** A value SQLite stores or returns. `null` is SQL's NULL and exists only at this boundary. */
export type SqlStoreValue = string | number | bigint | Uint8Array | null;

/** What the store needs of a database: statements with positional parameters, rows by column name. */
export interface SqlConnection {
  /** Runs statements that take no parameters and return nothing. */
  exec(sql: string): void;
  run(sql: string, params: readonly SqlStoreValue[]): void;
  all(sql: string, params: readonly SqlStoreValue[]): readonly { readonly [column: string]: unknown }[];
  /**
   * Runs `work` as one transaction: committed when it returns, undone when it
   * throws. Not re-entrant. A host whose database takes no `BEGIN` (a
   * Durable Object's) has its own way.
   */
  transaction<T>(work: () => T): T;
  /**
   * The names of the database's tables, leaving out those the platform keeps
   * in it for itself (a Durable Object's `_cf_` tables, which hold its alarm
   * among other things). A database with none holds nothing yet.
   */
  tables(): readonly string[];
  /** The layout version this database records for the store; 0 when it records none. */
  layoutVersion(): number;
  setLayoutVersion(version: number): void;
}

/** Transactions, the tables and the layout version for a SQLite connection that takes `BEGIN` and `PRAGMA user_version`, as Node's and the browser's do. */
export function sqliteTransactions(db: Pick<SqlConnection, 'exec' | 'all'>): Pick<SqlConnection, 'transaction' | 'tables' | 'layoutVersion' | 'setLayoutVersion'> {
  return {
    transaction: <T>(work: () => T): T => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = work();
        db.exec('COMMIT');
        return result;
      } catch (cause) {
        db.exec('ROLLBACK');
        throw cause;
      }
    },
    tables: () => db.all("SELECT name FROM sqlite_master WHERE type = 'table'", []).map((row) => text(row, 'name')),
    layoutVersion: () => {
      const row = db.all('PRAGMA user_version', [])[0];
      return row === undefined ? 0 : int(row, 'user_version');
    },
    setLayoutVersion: (version) => db.exec(`PRAGMA user_version = ${version}`),
  };
}

/** The layout below. A store with another version is refused. */
const STORE_VERSION = 2;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events(
  actor TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL,
  version INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(actor, seq)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS events_by_kind ON events(actor, kind, seq);
CREATE TABLE IF NOT EXISTS mailbox(
  id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT NOT NULL, priority INTEGER NOT NULL, body TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS mailbox_order ON mailbox(actor, priority, id);
CREATE TABLE IF NOT EXISTS outbox(
  ord INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT NOT NULL, id TEXT NOT NULL, mode TEXT NOT NULL,
  deadline_at INTEGER NOT NULL, settled INTEGER NOT NULL, body TEXT NOT NULL, UNIQUE(actor, id));
CREATE TABLE IF NOT EXISTS actors(id TEXT PRIMARY KEY, kind TEXT NOT NULL, spec TEXT NOT NULL, created_at INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS blobs(hash TEXT PRIMARY KEY, bytes BLOB NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS blob_uses(actor TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(actor, hash)) WITHOUT ROWID;
CREATE VIRTUAL TABLE IF NOT EXISTS history USING fts5(body, actor UNINDEXED, seq UNINDEXED, kind UNINDEXED);
`;

const PRIORITY_RANK: { readonly [P in Priority]: number } = { Interrupt: 0, Next: 1, Later: 2 };

function priorityOf(rank: number): Priority {
  if (rank === 0) return 'Interrupt';
  if (rank === 1) return 'Next';
  if (rank === 2) return 'Later';
  throw new Error(`mailbox holds an unknown priority rank ${rank}`);
}

/** Events whose text is worth searching. A checkpoint repeats state and is left out. */
const SEARCHABLE = new Set(['user_message', 'assistant_message', 'tool_call', 'tool_result', 'compaction', 'mail_in', 'mail_out', 'error']);

type Row = { readonly [column: string]: unknown };

function text(row: Row, column: string): string {
  const value = row[column];
  if (typeof value === 'string') return value;
  throw new Error(`column ${column} is not text`);
}

function int(row: Row, column: string): number {
  const value = row[column];
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  throw new Error(`column ${column} is not an integer`);
}

/** Bytes as the host's SQLite gives them back: a typed array, or an ArrayBuffer where a Durable Object's does. */
function bytesOf(row: Row, column: string): Uint8Array {
  const value = row[column];
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new Error(`column ${column} is not bytes`);
}

function actorOf(value: string): ActorId {
  if (ActorId.is(value)) return value;
  throw new Error(`the store holds a malformed actor id "${value}"`);
}

function kindOf(value: string): ActorRecord['kind'] {
  if (value === 'Agent' || value === 'Directory' || value === 'ProjectMemory' || value === 'Workflow') return value;
  throw new Error(`the store holds an unknown actor kind "${value}"`);
}

/**
 * The store kept in `db`. `name` says which database in errors. The
 * connection is already open and durable; the layout is created here.
 */
export function sqlStore(db: SqlConnection, name: string): Store {
  const first = (sql: string, params: readonly SqlStoreValue[]): Row | undefined => db.all(sql, params)[0];
  // A store written by another layout is not read: there is no guessing at what its tables mean.
  const tables = db.tables();
  const found = db.layoutVersion();
  if (tables.length > 0 && found !== STORE_VERSION) {
    throw new Error(`the store at ${name} has layout version ${found} (tables ${tables.join(', ')}); this build reads version ${STORE_VERSION}`);
  }
  db.exec(SCHEMA);
  db.setLayoutVersion(STORE_VERSION);

  let depth = 0;
  const transaction = <T>(work: () => T): T => {
    if (depth > 0) {
      depth++;
      try {
        return work();
      } finally {
        depth--;
      }
    }
    depth = 1;
    try {
      return db.transaction(work);
    } finally {
      depth = 0;
    }
  };

  const optionalSeq = (row: Row | undefined): Option<number> => {
    if (row === undefined) return none;
    const value = row['seq'];
    if (value === null || value === undefined) return none;
    return some(int(row, 'seq'));
  };

  return {
    transaction,

    appendEvents: (actor, events) =>
      transaction(() => {
        for (const event of events) {
          db.run('INSERT INTO events(actor, seq, at, kind, version, body) VALUES (?, ?, ?, ?, ?, ?)', [actor, event.seq, event.at, event.kind, event.version, event.body]);
          if (SEARCHABLE.has(event.kind)) {
            db.run('INSERT INTO history(body, actor, seq, kind) VALUES (?, ?, ?, ?)', [event.body, actor, event.seq, event.kind]);
          }
        }
      }),

    readEvents: (actor, from, through) =>
      db.all('SELECT seq, at, kind, version, body FROM events WHERE actor = ? AND seq >= ? AND seq <= ? ORDER BY seq', [actor, from, through])
        .map((row): StoredEvent => ({ seq: int(row, 'seq'), at: int(row, 'at'), kind: text(row, 'kind'), version: int(row, 'version'), body: text(row, 'body') })),

    latestOfKind: (actor, kind) => optionalSeq(first('SELECT MAX(seq) AS seq FROM events WHERE actor = ? AND kind = ?', [actor, kind])),

    lastSeq: (actor) => optionalSeq(first('SELECT MAX(seq) AS seq FROM events WHERE actor = ?', [actor])),

    enqueue: (actor, priority, body) => {
      db.run('INSERT INTO mailbox(actor, priority, body) VALUES (?, ?, ?)', [actor, PRIORITY_RANK[priority], body]);
    },

    peek: (actor, includeLater) => {
      const row = first('SELECT id, priority, body FROM mailbox WHERE actor = ? AND priority <= ? ORDER BY priority, id LIMIT 1', [actor, includeLater ? 2 : 1]);
      if (row === undefined) return none;
      const message: StoredMessage = { id: int(row, 'id'), priority: priorityOf(int(row, 'priority')), body: text(row, 'body') };
      return some(message);
    },

    dequeue: (id) => {
      db.run('DELETE FROM mailbox WHERE id = ?', [id]);
    },

    mailboxDepth: (actor) => {
      const row = first('SELECT COUNT(*) AS depth FROM mailbox WHERE actor = ?', [actor]);
      return row === undefined ? 0 : int(row, 'depth');
    },

    putEffect: (actor, effect) => {
      db.run(
        'INSERT INTO outbox(actor, id, mode, deadline_at, settled, body) VALUES (?, ?, ?, ?, 0, ?) ' +
          'ON CONFLICT(actor, id) DO UPDATE SET mode = excluded.mode, deadline_at = excluded.deadline_at, settled = 0, body = excluded.body',
        [actor, effect.id, effect.mode, effect.deadlineAt, effect.body],
      );
    },

    settleEffect: (actor, id) => {
      db.run('UPDATE outbox SET settled = 1 WHERE actor = ? AND id = ?', [actor, id]);
    },

    pendingEffects: (actor, only) =>
      db.all('SELECT id, mode, deadline_at, body FROM outbox WHERE actor = ? AND settled = 0 AND (? IS NULL OR mode = ?) ORDER BY ord',
        [actor, only ?? null, only ?? null])
        .map((row): StoredEffect => {
          const mode = text(row, 'mode');
          if (mode !== 'Awaited' && mode !== 'Detached') throw new Error(`outbox holds an unknown effect mode "${mode}"`);
          return { id: text(row, 'id'), mode, deadlineAt: int(row, 'deadline_at'), body: text(row, 'body') };
        }),

    putActor: (record) => {
      db.run('INSERT INTO actors(id, kind, spec, created_at) VALUES (?, ?, ?, ?)', [record.id, record.kind, record.spec, record.createdAt]);
    },

    getActor: (id) => {
      const row = first('SELECT id, kind, spec, created_at FROM actors WHERE id = ?', [id]);
      if (row === undefined) return none;
      return some({ id: actorOf(text(row, 'id')), kind: kindOf(text(row, 'kind')), spec: text(row, 'spec'), createdAt: int(row, 'created_at') });
    },

    listActors: () =>
      db.all('SELECT id, kind, spec, created_at FROM actors ORDER BY created_at, id', [])
        .map((row): ActorRecord => ({ id: actorOf(text(row, 'id')), kind: kindOf(text(row, 'kind')), spec: text(row, 'spec'), createdAt: int(row, 'created_at') })),

    getValue: (key) => {
      const row = first('SELECT value FROM kv WHERE key = ?', [key]);
      return row === undefined ? none : some(text(row, 'value'));
    },

    setValue: (key, value) => {
      db.run('INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, value]);
    },

    putBlob: (actor, hash, bytes) =>
      transaction(() => {
        db.run('INSERT INTO blobs(hash, bytes) VALUES (?, ?) ON CONFLICT(hash) DO NOTHING', [hash, bytes]);
        db.run('INSERT INTO blob_uses(actor, hash) VALUES (?, ?) ON CONFLICT(actor, hash) DO NOTHING', [actor, hash]);
      }),

    getBlob: (hash) => {
      const row = first('SELECT bytes FROM blobs WHERE hash = ?', [hash]);
      return row === undefined ? none : some(bytesOf(row, 'bytes'));
    },

    search: (query, limit, actor) => {
      // Each word is quoted, so the text is matched as words and never parsed as query syntax.
      const words = query.split(/\s+/).filter((word) => word !== '');
      if (words.length === 0) return [];
      const match = words.map((word) => `"${word.replaceAll('"', '""')}"`).join(' ');
      return db.all("SELECT actor, seq, kind, snippet(history, 0, '', '', ' … ', 24) AS excerpt FROM history WHERE history MATCH ? AND actor = ? ORDER BY rank LIMIT ?", [match, actor, limit])
        .map((row): SearchHit => ({ actor: actorOf(text(row, 'actor')), seq: int(row, 'seq'), kind: text(row, 'kind'), excerpt: text(row, 'excerpt') }));
    },

    deleteActor: (id) =>
      transaction(() => {
        db.run('DELETE FROM events WHERE actor = ?', [id]);
        db.run('DELETE FROM history WHERE actor = ?', [id]);
        db.run('DELETE FROM mailbox WHERE actor = ?', [id]);
        db.run('DELETE FROM outbox WHERE actor = ?', [id]);
        db.run('DELETE FROM actors WHERE id = ?', [id]);
        // An image another actor also showed its model stays for that actor.
        db.run('DELETE FROM blob_uses WHERE actor = ?', [id]);
        db.run('DELETE FROM blobs WHERE hash NOT IN (SELECT hash FROM blob_uses)', []);
      }),
  };
}
