// A `BlockStore` on a Durable Object's own SQLite storage (assumption V1).
// Worker-side code: it runs inside the Durable Object.
//
// What the platform gives and what the `BlockStore` contract asks do not line
// up in one place, and this file does not hide it:
//
// - Every call here is synchronous, as the contract needs.
// - There is no call that makes writes durable. The object's writes since it
//   last gave control back to the runtime are made durable together, a moment
//   later, by the runtime; until then nothing the object sends is let out. So
//   `commit` has nothing to call and does nothing.
// - It follows that statements are also made durable when the object waits
//   for anything, whether or not `commit` was called. The contract says a
//   crash before `commit` loses everything since the last one. That holds
//   here only for code that does not wait between its first statement and
//   `commit`. `v1-do-sqlite.ts` shows both halves by killing the runtime.

import { none, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import type { BlockStore, SqlRow, SqlValue, Statement, TransactionEnd } from '../../../sandbox/workspace-host/src/fs/block-store.ts';

/** The parts of the platform's storage interface this store uses. */
export interface SqlCursor {
  readonly raw: () => { readonly toArray: () => unknown[][] };
  readonly toArray: () => unknown[];
  readonly rowsWritten: number;
}
export interface DurableStorage {
  readonly sql: { readonly exec: (query: string, ...bindings: unknown[]) => SqlCursor; readonly databaseSize: number };
  readonly transactionSync: <T>(closure: () => T) => T;
}

function sqlValue(value: unknown): SqlValue {
  if (value === null || typeof value === 'number' || typeof value === 'string') return value;
  // Blobs come back as buffers.
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (value instanceof Uint8Array) return value;
  throw new Error(`the storage returned a value that is not text, a number, a blob or null: ${typeof value}`);
}

const ROLLED_BACK = Symbol('rolled back');

export function durableObjectBlockStore(storage: DurableStorage): BlockStore {
  let inTransaction = false;
  const rows = (query: string, params: readonly SqlValue[]): SqlRow[] =>
    storage.sql
      .exec(query, ...params)
      .raw()
      .toArray()
      .map((row) => row.map(sqlValue));

  const prepare = (query: string): Statement => ({
    run: (params) => {
      storage.sql.exec(query, ...params).toArray();
      // `rowsWritten` counts index rows too; SQLite's own count is the one the contract means.
      const changed = rows('SELECT changes()', [])[0]?.[0];
      if (typeof changed !== 'number') throw new Error('the storage did not say how many rows changed');
      return changed;
    },
    all: (params) => rows(query, params),
    get: (params): Option<SqlRow> => {
      const first = rows(query, params)[0];
      return first === undefined ? none : some(first);
    },
  });

  const transaction = <T>(fn: () => TransactionEnd<T>): T => {
    if (inTransaction) throw new Error('transactions do not nest');
    inTransaction = true;
    let end: TransactionEnd<T> | undefined;
    try {
      // The platform's synchronous transaction undoes its statements only when the closure throws.
      storage.transactionSync(() => {
        end = fn();
        if (end.kind === 'Rollback') throw ROLLED_BACK;
      });
    } catch (cause) {
      if (cause !== ROLLED_BACK) throw cause;
    } finally {
      inTransaction = false;
    }
    if (end === undefined) throw new Error('the transaction ended without a result');
    return end.value;
  };

  return {
    exec: (query) => {
      storage.sql.exec(query).toArray();
    },
    prepare,
    transaction,
    commit: () => {
      if (inTransaction) throw new Error('commit inside a transaction');
    },
  };
}
