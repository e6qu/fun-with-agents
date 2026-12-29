// BlockStore on Node's built-in SQLite. There is no in-memory mode (S3): the
// database is a file, and opening fails if it cannot be one.

import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';

import { none, some } from '@fwa/core';
import type { Option } from '@fwa/core';

import { sqliteBlockStore } from './block-store.ts';
import type { BlockStore, SqlRow, SqlValue, Statement } from './block-store.ts';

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

export function openNodeBlockStore(filePath: string): BlockStore & { readonly close: () => void } {
  if (filePath === '' || filePath === ':memory:' || filePath.startsWith('file:')) {
    throw new Error(`the workspace database must be a file path, not "${filePath}": there is no in-memory mode`);
  }
  const db = new DatabaseSync(filePath);
  try {
    // After SIGKILL the realm lock and the WAL locks can disappear at
    // different times. Let SQLite wait for cleanup before reading schema.
    db.exec('PRAGMA busy_timeout = 2000');
    return { ...configure(db, filePath), close: () => db.close() };
  } catch (cause) {
    db.close();
    throw cause;
  }
}

function configure(db: DatabaseSync, filePath: string): BlockStore {
  const mode = parseRow(prepareArrays(db, 'PRAGMA journal_mode = WAL').get())[0];
  if (mode !== 'wal') throw new Error(`could not put ${filePath} in write-ahead-log mode (got ${String(mode)})`);
  db.exec('PRAGMA synchronous = FULL');

  const prepare = (sql: string): Statement => {
    const statement = prepareArrays(db, sql);
    return {
      run: (params) => {
        return Number(statement.run(...params).changes);
      },
      all: (params) => {
        return statement.all(...params).map(parseRow);
      },
      get: (params): Option<SqlRow> => {
        const row: unknown = statement.get(...params);
        return row === undefined ? none : some(parseRow(row));
      },
    };
  };

  return sqliteBlockStore(sql => db.exec(sql), prepare);
}

function prepareArrays(db: DatabaseSync, sql: string): StatementSync {
  const statement = db.prepare(sql);
  statement.setReturnArrays(true);
  return statement;
}
