// Imperative shell: the SQL store on Node, over `node:sqlite`. It is kept out
// of the package's main entry so that a browser bundle of the agent does not
// reach for a Node module.

import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';
import { err, ok } from '@fwa/core';
import type { Result } from '@fwa/core';
import type { SqlRow, SqlStore, SqlValue } from './sql.ts';

export interface NodeSqlStore extends SqlStore {
  /** Releases the file handle. Nothing depends on it being called: a store that is killed loses nothing committed. */
  close(): void;
}

export type SqlOpenError =
  | { readonly kind: 'InMemoryNotAllowed'; readonly path: string }
  | { readonly kind: 'OpenFailed'; readonly path: string; readonly message: string };

function isInMemory(filePath: string): boolean {
  return filePath === '' || filePath === ':memory:' || (filePath.startsWith('file:') && /(:memory:|mode=memory)/.test(filePath));
}

class NodeStore implements NodeSqlStore {
  readonly #database: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();
  #inTransaction = false;

  constructor(database: DatabaseSync) {
    this.#database = database;
  }

  #prepare(sql: string): StatementSync {
    const known = this.#statements.get(sql);
    if (known !== undefined) return known;
    const statement = this.#database.prepare(sql);
    this.#statements.set(sql, statement);
    return statement;
  }

  exec(sql: string): void {
    this.#database.exec(sql);
  }

  run(sql: string, params: readonly SqlValue[]): void {
    this.#prepare(sql).run(...params);
  }

  all(sql: string, params: readonly SqlValue[]): readonly SqlRow[] {
    return this.#prepare(sql).all(...params);
  }

  transaction<T>(fn: () => T): T {
    if (this.#inTransaction) throw new Error('a transaction is already open on this store');
    this.#database.exec('BEGIN IMMEDIATE');
    this.#inTransaction = true;
    try {
      const value = fn();
      this.#database.exec('COMMIT');
      return value;
    } catch (cause) {
      // Some errors end the transaction inside SQLite already; a ROLLBACK then would fail and hide the cause.
      if (this.#database.isTransaction) {
        try {
          this.#database.exec('ROLLBACK');
        } catch (rollback) {
          throw new AggregateError([cause, rollback], 'a transaction failed and could not be rolled back');
        }
      }
      throw cause;
    } finally {
      this.#inTransaction = false;
    }
  }

  close(): void {
    this.#statements.clear();
    this.#database.close();
  }
}

/**
 * Opens, or creates, the SQLite database file at `filePath`. Committed data is
 * on disk before a write returns: write-ahead log with full synchronisation.
 */
export function openNodeSqlStore(filePath: string): Result<NodeSqlStore, SqlOpenError> {
  if (isInMemory(filePath)) return err({ kind: 'InMemoryNotAllowed', path: filePath });
  const failed = (cause: unknown): Result<NodeSqlStore, SqlOpenError> =>
    err({ kind: 'OpenFailed', path: filePath, message: cause instanceof Error ? cause.message : String(cause) });
  let database: DatabaseSync;
  try {
    database = new DatabaseSync(filePath);
  } catch (cause) {
    return failed(cause);
  }
  try {
    database.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
  } catch (cause) {
    // SQLite opens a file lazily, so a file that is not a database is found
    // here, after the handle exists: release it before reporting.
    database.close();
    return failed(cause);
  }
  return ok(new NodeStore(database));
}
