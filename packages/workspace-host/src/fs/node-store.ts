// BlockStore on Node's built-in SQLite. There is no in-memory mode (S3): the
// database is a file, and opening fails if it cannot be one.

import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';

import { none, some } from '@fwa/core';
import type { Option } from '@fwa/core';

import type { BlockStore, SqlRow, SqlValue, Statement, TransactionEnd } from './block-store.ts';

function isSqlValue(value: unknown): value is SqlValue {
  return value === null || typeof value === 'number' || typeof value === 'string' || value instanceof Uint8Array;
}

function isSqlRow(row: unknown): row is SqlRow {
  return Array.isArray(row) && row.every(isSqlValue);
}

function parseRow(row: unknown): SqlRow {
  if (isSqlRow(row)) return row;
  throw new Error('SQLite returned a row that is not a list of text, number, blob and null values');
}

export function openNodeBlockStore(filePath: string): BlockStore {
  if (filePath === '' || filePath === ':memory:' || filePath.startsWith('file:')) {
    throw new Error(`the workspace database must be a file path, not "${filePath}": there is no in-memory mode`);
  }
  const db = new DatabaseSync(filePath);
  const mode = parseRow(prepareArrays(db, 'PRAGMA journal_mode = WAL').get())[0];
  if (mode !== 'wal') throw new Error(`could not put ${filePath} in write-ahead-log mode (got ${String(mode)})`);
  db.exec('PRAGMA synchronous = FULL');

  // A batch is the SQLite transaction that holds everything since the last commit.
  let batchOpen = false;
  let inTransaction = false;

  const ensureBatch = (): void => {
    if (batchOpen) return;
    db.exec('BEGIN');
    batchOpen = true;
  };

  const prepare = (sql: string): Statement => {
    const statement = prepareArrays(db, sql);
    return {
      run: (params) => {
        ensureBatch();
        return Number(statement.run(...params).changes);
      },
      all: (params) => {
        ensureBatch();
        return statement.all(...params).map(parseRow);
      },
      get: (params): Option<SqlRow> => {
        ensureBatch();
        const row: unknown = statement.get(...params);
        return row === undefined ? none : some(parseRow(row));
      },
    };
  };

  const transaction = <T>(fn: () => TransactionEnd<T>): T => {
    if (inTransaction) throw new Error('transactions do not nest');
    ensureBatch();
    db.exec('SAVEPOINT fwa_unit');
    inTransaction = true;
    let end: TransactionEnd<T>;
    try {
      end = fn();
    } catch (cause) {
      db.exec('ROLLBACK TO fwa_unit');
      db.exec('RELEASE fwa_unit');
      inTransaction = false;
      throw cause;
    }
    if (end.kind === 'Rollback') db.exec('ROLLBACK TO fwa_unit');
    db.exec('RELEASE fwa_unit');
    inTransaction = false;
    return end.value;
  };

  return {
    exec: (sql) => {
      ensureBatch();
      db.exec(sql);
    },
    prepare,
    transaction,
    commit: () => {
      if (inTransaction) throw new Error('commit inside a transaction');
      if (!batchOpen) return;
      db.exec('COMMIT');
      batchOpen = false;
    },
  };
}

function prepareArrays(db: DatabaseSync, sql: string): StatementSync {
  const statement = db.prepare(sql);
  statement.setReturnArrays(true);
  return statement;
}
