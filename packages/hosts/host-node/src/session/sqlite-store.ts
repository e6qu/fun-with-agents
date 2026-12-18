// The Store port on Node's built-in SQLite (7.3: "Event log: SQLite file").
// One database file per session. There is no in-memory mode (S3 in spirit:
// state that matters is durable, section 23). The statements are the ones
// every host uses (`sqlStore`); this file is the connection.

import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';
import { sqlStore, sqliteTransactions } from '@fwa/runtime';
import type { SqlConnection } from '@fwa/runtime';
import type { Store } from '@fwa/ports';

export function openSqliteStore(file: string): Store {
  return openStore(file, 'ReadWrite');
}

/**
 * The store of a session that may be open in another process, for reading
 * only (`fwa log`): no write is attempted, so none waits on that process's
 * writes or fails for them, and nothing is changed. The file must exist.
 */
export function openSqliteStoreForReading(file: string): Store {
  return openStore(file, 'ReadOnly');
}

/**
 * Reads the store of a session as `openSqliteStoreForReading` does, and closes it after: for a reader that
 * looks at many sessions, often, such as a server's list of sessions, which would otherwise hold a file open
 * for each until it is collected.
 */
export function readSqliteStore<T>(file: string, read: (store: Store) => T): T {
  const opened = openConnection(file, 'ReadOnly');
  try {
    return read(opened.store);
  } finally {
    opened.db.close();
  }
}

function openStore(file: string, mode: 'ReadWrite' | 'ReadOnly'): Store {
  return openConnection(file, mode).store;
}

function openConnection(file: string, mode: 'ReadWrite' | 'ReadOnly'): { readonly store: Store; readonly db: DatabaseSync } {
  if (file === ':memory:' || file === '') throw new Error('the store needs a file: there is no in-memory mode');
  const db = new DatabaseSync(file, { readOnly: mode === 'ReadOnly' });
  try {
    return { store: configureStore(db, file, mode), db };
  } catch (cause) {
    // Invalid stores fail before the caller can enter its own cleanup block.
    db.close();
    throw cause;
  }
}

function configureStore(db: DatabaseSync, file: string, mode: 'ReadWrite' | 'ReadOnly'): Store {
  if (mode === 'ReadWrite') db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
  const statements = new Map<string, StatementSync>();
  const prepare = (sql: string): StatementSync => {
    let statement = statements.get(sql);
    if (statement === undefined) {
      statement = db.prepare(sql);
      statements.set(sql, statement);
    }
    return statement;
  };
  const base = {
    exec: (sql: string) => db.exec(sql),
    all: (sql: string, params: Parameters<SqlConnection['all']>[1]) => prepare(sql).all(...params),
  };
  const transactions = sqliteTransactions(base);
  const connection: SqlConnection = {
    ...base,
    run: (sql, params) => {
      prepare(sql).run(...params);
    },
    ...transactions,
    // Opening a store records its layout version. One opened for reading already has it, or was refused for
    // another one, and writing it again would be the one write such a store would make.
    setLayoutVersion:
      mode === 'ReadWrite'
        ? transactions.setLayoutVersion
        : (version) => {
            if (transactions.layoutVersion() !== version) throw new Error(`the store at ${file} holds no session`);
          },
  };
  return sqlStore(connection, file);
}
