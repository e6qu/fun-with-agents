// The Store port on Node's built-in SQLite (7.3: "Event log: SQLite file").
// One database file per session. There is no in-memory mode (S3 in spirit:
// state that matters is durable, section 23).

import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';
import { ActorId, none, some } from '@fwa/core';
import type { Option, Priority } from '@fwa/core';
import type { ActorRecord, SearchHit, Store, StoredEffect, StoredEvent, StoredMessage } from '@fwa/runtime';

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

function actorOf(value: string): ActorId {
  if (ActorId.is(value)) return value;
  throw new Error(`the store holds a malformed actor id "${value}"`);
}

function kindOf(value: string): ActorRecord['kind'] {
  if (value === 'Agent' || value === 'Directory' || value === 'ProjectMemory' || value === 'Workflow') return value;
  throw new Error(`the store holds an unknown actor kind "${value}"`);
}

export function openSqliteStore(file: string): Store {
  if (file === ':memory:' || file === '') throw new Error('the store needs a file: there is no in-memory mode');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
  // A store written by another layout is not read: there is no guessing at what its tables mean.
  const tables = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get();
  const version = db.prepare('PRAGMA user_version').get();
  const found = version === undefined ? 0 : int(version, 'user_version');
  if (tables !== undefined && int(tables, 'n') > 0 && found !== STORE_VERSION) {
    throw new Error(`the store at ${file} has layout version ${found}; this build reads version ${STORE_VERSION}`);
  }
  db.exec(SCHEMA);
  db.exec(`PRAGMA user_version = ${STORE_VERSION}`);

  const statements = new Map<string, StatementSync>();
  const prepare = (sql: string): StatementSync => {
    let statement = statements.get(sql);
    if (statement === undefined) {
      statement = db.prepare(sql);
      statements.set(sql, statement);
    }
    return statement;
  };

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
    db.exec('BEGIN IMMEDIATE');
    depth = 1;
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (cause) {
      db.exec('ROLLBACK');
      throw cause;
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
          prepare('INSERT INTO events(actor, seq, at, kind, version, body) VALUES (?, ?, ?, ?, ?, ?)').run(actor, event.seq, event.at, event.kind, event.version, event.body);
          if (SEARCHABLE.has(event.kind)) {
            prepare('INSERT INTO history(body, actor, seq, kind) VALUES (?, ?, ?, ?)').run(event.body, actor, event.seq, event.kind);
          }
        }
      }),

    readEvents: (actor, from, through) =>
      prepare('SELECT seq, at, kind, version, body FROM events WHERE actor = ? AND seq >= ? AND seq <= ? ORDER BY seq')
        .all(actor, from, through)
        .map((row): StoredEvent => ({ seq: int(row, 'seq'), at: int(row, 'at'), kind: text(row, 'kind'), version: int(row, 'version'), body: text(row, 'body') })),

    latestOfKind: (actor, kind) => optionalSeq(prepare('SELECT MAX(seq) AS seq FROM events WHERE actor = ? AND kind = ?').get(actor, kind)),

    lastSeq: (actor) => optionalSeq(prepare('SELECT MAX(seq) AS seq FROM events WHERE actor = ?').get(actor)),

    enqueue: (actor, priority, body) => {
      prepare('INSERT INTO mailbox(actor, priority, body) VALUES (?, ?, ?)').run(actor, PRIORITY_RANK[priority], body);
    },

    peek: (actor, includeLater) => {
      const row = prepare('SELECT id, priority, body FROM mailbox WHERE actor = ? AND priority <= ? ORDER BY priority, id LIMIT 1').get(actor, includeLater ? 2 : 1);
      if (row === undefined) return none;
      const message: StoredMessage = { id: int(row, 'id'), priority: priorityOf(int(row, 'priority')), body: text(row, 'body') };
      return some(message);
    },

    dequeue: (id) => {
      prepare('DELETE FROM mailbox WHERE id = ?').run(id);
    },

    putEffect: (actor, effect) => {
      prepare(
        'INSERT INTO outbox(actor, id, mode, deadline_at, settled, body) VALUES (?, ?, ?, ?, 0, ?) ' +
          'ON CONFLICT(actor, id) DO UPDATE SET mode = excluded.mode, deadline_at = excluded.deadline_at, settled = 0, body = excluded.body',
      ).run(actor, effect.id, effect.mode, effect.deadlineAt, effect.body);
    },

    settleEffect: (actor, id) => {
      prepare('UPDATE outbox SET settled = 1 WHERE actor = ? AND id = ?').run(actor, id);
    },

    pendingEffects: (actor) =>
      prepare('SELECT id, mode, deadline_at, body FROM outbox WHERE actor = ? AND settled = 0 ORDER BY ord')
        .all(actor)
        .map((row): StoredEffect => {
          const mode = text(row, 'mode');
          if (mode !== 'Awaited' && mode !== 'Detached') throw new Error(`outbox holds an unknown effect mode "${mode}"`);
          return { id: text(row, 'id'), mode, deadlineAt: int(row, 'deadline_at'), body: text(row, 'body') };
        }),

    putActor: (record) => {
      prepare('INSERT INTO actors(id, kind, spec, created_at) VALUES (?, ?, ?, ?)').run(record.id, record.kind, record.spec, record.createdAt);
    },

    getActor: (id) => {
      const row = prepare('SELECT id, kind, spec, created_at FROM actors WHERE id = ?').get(id);
      if (row === undefined) return none;
      return some({ id: actorOf(text(row, 'id')), kind: kindOf(text(row, 'kind')), spec: text(row, 'spec'), createdAt: int(row, 'created_at') });
    },

    listActors: () =>
      prepare('SELECT id, kind, spec, created_at FROM actors ORDER BY created_at, id')
        .all()
        .map((row): ActorRecord => ({ id: actorOf(text(row, 'id')), kind: kindOf(text(row, 'kind')), spec: text(row, 'spec'), createdAt: int(row, 'created_at') })),

    getValue: (key) => {
      const row = prepare('SELECT value FROM kv WHERE key = ?').get(key);
      return row === undefined ? none : some(text(row, 'value'));
    },

    setValue: (key, value) => {
      prepare('INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
    },

    search: (query, limit) => {
      // Each word is quoted, so the text is matched as words and never parsed as query syntax.
      const words = query.split(/\s+/).filter((word) => word !== '');
      if (words.length === 0) return [];
      const match = words.map((word) => `"${word.replaceAll('"', '""')}"`).join(' ');
      return prepare("SELECT actor, seq, kind, snippet(history, 0, '', '', ' … ', 24) AS excerpt FROM history WHERE history MATCH ? ORDER BY rank LIMIT ?")
        .all(match, limit)
        .map((row): SearchHit => ({ actor: actorOf(text(row, 'actor')), seq: int(row, 'seq'), kind: text(row, 'kind'), excerpt: text(row, 'excerpt') }));
    },

    deleteActor: (id) =>
      transaction(() => {
        prepare('DELETE FROM events WHERE actor = ?').run(id);
        prepare('DELETE FROM history WHERE actor = ?').run(id);
        prepare('DELETE FROM mailbox WHERE actor = ?').run(id);
        prepare('DELETE FROM outbox WHERE actor = ?').run(id);
        prepare('DELETE FROM actors WHERE id = ?').run(id);
      }),
  };
}
