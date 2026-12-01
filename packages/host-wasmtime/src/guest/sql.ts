// The SQL connections a component runs on, over the host's `sql` import. The
// host keeps the database files; inside the component the same three
// interfaces as on every other host are built on it: the Store's connection,
// the project memory's store and the workspace's BlockStore. The batching of
// the BlockStore is the one Node and the browser use (`node-store.ts`,
// `sqlite.ts`), so the schema and the crash behaviour are the same.

import { exec, open, query, run } from 'fwa:host/sql@0.1.0';
import type { Value } from 'fwa:host/sql@0.1.0';
import { none, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import type { SqlStore } from '@fwa/facts';
import { sqliteTransactions } from '@fwa/runtime';
import type { SqlConnection, SqlStoreValue } from '@fwa/runtime';
import type { BlockStore, SqlRow, SqlValue, Statement, TransactionEnd } from '@fwa/workspace-host';

/** A database the host opened for this component. */
export interface HostDatabase {
  readonly name: string;
  readonly handle: number;
}

/** Opens the database called `name`. The host refuses a name it does not give this component. */
export function openDatabase(name: string): HostDatabase {
  return { name, handle: open(name) };
}

function toValue(value: SqlStoreValue): Value {
  if (value === null) return { tag: 'null' };
  if (typeof value === 'string') return { tag: 'text', val: value };
  if (typeof value === 'bigint') return { tag: 'integer', val: value };
  if (value instanceof Uint8Array) return { tag: 'blob', val: value };
  // A JavaScript number that is a whole number is bound as an integer, as `node:sqlite` binds it.
  return Number.isSafeInteger(value) ? { tag: 'integer', val: BigInt(value) } : { tag: 'real', val: value };
}

function toNumber(value: bigint, where: string): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result)) throw new Error(`${where}: the integer ${value} is outside the range a number holds exactly`);
  return result;
}

/** A value as the workspace reads it: integers as numbers, which is how its columns are used. */
function fromValue(value: Value, where: string): SqlValue {
  switch (value.tag) {
    case 'null':
      return null;
    case 'integer':
      return toNumber(value.val, where);
    case 'real':
    case 'text':
      return value.val;
    case 'blob':
      return ownBytes(value.val);
  }
}

/**
 * The engine hands a `list<u8>` over as a Uint8Array that is not an instance
 * of this global's Uint8Array, and the workspace's row readers check for one.
 * The bytes are copied into one that is.
 */
function ownBytes(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(bytes);
}

/** Rows by column name, as the Store and the project memory read them. Integers stay exact. */
function rowsByName(db: HostDatabase, statement: string, params: readonly SqlStoreValue[]): { [column: string]: SqlStoreValue }[] {
  const result = query(db.handle, statement, params.map(toValue));
  return result.values.map((values) => {
    const row: { [column: string]: SqlStoreValue } = {};
    result.columns.forEach((column, index) => {
      const value = values[index];
      if (value === undefined) throw new Error(`${db.name}: a row has fewer values than columns`);
      row[column] = value.tag === 'null' ? null : value.tag === 'integer' && Number.isSafeInteger(Number(value.val)) ? Number(value.val) : value.tag === 'blob' ? ownBytes(value.val) : value.val;
    });
    return row;
  });
}

/** The connection the session's Store runs on (`sqlStore`). */
export function storeConnection(db: HostDatabase): SqlConnection {
  exec(db.handle, 'PRAGMA foreign_keys = ON;');
  const base: Pick<SqlConnection, 'exec' | 'run' | 'all'> = {
    exec: (statements) => exec(db.handle, statements),
    run: (statement, params) => {
      run(db.handle, statement, params.map(toValue));
    },
    all: (statement, params) => rowsByName(db, statement, params),
  };
  return { ...base, ...sqliteTransactions(base) };
}

/** The store the project memory runs on. */
export function factStore(db: HostDatabase): SqlStore {
  let inTransaction = false;
  return {
    exec: (statements) => exec(db.handle, statements),
    run: (statement, params) => {
      run(db.handle, statement, params.map(toValue));
    },
    all: (statement, params) => rowsByName(db, statement, params),
    transaction: (fn) => {
      if (inTransaction) throw new Error('a transaction is already open on this store');
      exec(db.handle, 'BEGIN IMMEDIATE');
      inTransaction = true;
      try {
        const value = fn();
        exec(db.handle, 'COMMIT');
        return value;
      } catch (cause) {
        exec(db.handle, 'ROLLBACK');
        throw cause;
      } finally {
        inTransaction = false;
      }
    },
  };
}

/** The BlockStore the workspace filesystem runs on: one SQLite transaction holds everything since the last commit. */
export function blockStore(db: HostDatabase): BlockStore {
  let batchOpen = false;
  let inTransaction = false;

  const ensureBatch = (): void => {
    if (batchOpen) return;
    exec(db.handle, 'BEGIN');
    batchOpen = true;
  };

  const rows = (statement: string, params: readonly SqlValue[]): SqlRow[] => {
    const result = query(db.handle, statement, params.map(toValue));
    return result.values.map((values) => values.map((value) => fromValue(value, db.name)));
  };

  const prepare = (statement: string): Statement => ({
    run: (params) => {
      ensureBatch();
      return toNumber(run(db.handle, statement, params.map(toValue)), db.name);
    },
    all: (params) => {
      ensureBatch();
      return rows(statement, params);
    },
    get: (params): Option<SqlRow> => {
      ensureBatch();
      const first = rows(statement, params)[0];
      return first === undefined ? none : some(first);
    },
  });

  const transaction = <T>(fn: () => TransactionEnd<T>): T => {
    if (inTransaction) throw new Error('transactions do not nest');
    ensureBatch();
    exec(db.handle, 'SAVEPOINT fwa_unit');
    inTransaction = true;
    let end: TransactionEnd<T>;
    try {
      end = fn();
    } catch (cause) {
      exec(db.handle, 'ROLLBACK TO fwa_unit');
      exec(db.handle, 'RELEASE fwa_unit');
      inTransaction = false;
      throw cause;
    }
    if (end.kind === 'Rollback') exec(db.handle, 'ROLLBACK TO fwa_unit');
    exec(db.handle, 'RELEASE fwa_unit');
    inTransaction = false;
    return end.value;
  };

  return {
    exec: (statements) => {
      ensureBatch();
      exec(db.handle, statements);
    },
    prepare,
    transaction,
    commit: () => {
      if (inTransaction) throw new Error('commit inside a transaction');
      if (!batchOpen) return;
      exec(db.handle, 'COMMIT');
      batchOpen = false;
    },
  };
}
