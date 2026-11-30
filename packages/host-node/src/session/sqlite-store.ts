// The Store port on Node's built-in SQLite (7.3: "Event log: SQLite file").
// One database file per session. There is no in-memory mode (S3 in spirit:
// state that matters is durable, section 23). The statements are the ones
// every host uses (`sqlStore`); this file is the connection.

import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';
import { sqlStore } from '@fwa/runtime';
import type { SqlConnection, Store } from '@fwa/runtime';

export function openSqliteStore(file: string): Store {
  if (file === ':memory:' || file === '') throw new Error('the store needs a file: there is no in-memory mode');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
  const statements = new Map<string, StatementSync>();
  const prepare = (sql: string): StatementSync => {
    let statement = statements.get(sql);
    if (statement === undefined) {
      statement = db.prepare(sql);
      statements.set(sql, statement);
    }
    return statement;
  };
  const connection: SqlConnection = {
    exec: (sql) => db.exec(sql),
    run: (sql, params) => {
      prepare(sql).run(...params);
    },
    all: (sql, params) => prepare(sql).all(...params),
  };
  return sqlStore(connection, file);
}
