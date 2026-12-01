// A `BlockStore` on a Durable Object's storage with no journal, as the V1
// spike had it: `commit` does nothing, and statements become durable whenever
// the object waits. The journal tests run it beside the journaled store to
// show that their kills reach writes that were never committed.

import { none, some } from '@fwa/core';
import type { BlockStore, SqlValue, TransactionEnd } from '@fwa/workspace-host';
import type { DurableStorage } from '../../src/platform/platform.ts';

export function plainStore(storage: DurableStorage): BlockStore {
  const rows = (query: string, params: readonly SqlValue[]): SqlValue[][] =>
    storage.sql
      .exec(query, ...params)
      .raw()
      .toArray()
      .map((row) => row.map((value) => (value instanceof ArrayBuffer ? new Uint8Array(value) : (value as SqlValue))));
  const ROLLED_BACK = Symbol('rolled back');
  return {
    exec: (query) => {
      storage.sql.exec(query).toArray();
    },
    prepare: (query) => ({
      run: (params) => {
        storage.sql.exec(query, ...params).toArray();
        return Number(rows('SELECT changes()', [])[0]?.[0]);
      },
      all: (params) => rows(query, params),
      get: (params) => {
        const first = rows(query, params)[0];
        return first === undefined ? none : some(first);
      },
    }),
    transaction: <T>(fn: () => TransactionEnd<T>): T => {
      let end: TransactionEnd<T> | undefined;
      try {
        storage.transactionSync(() => {
          end = fn();
          if (end.kind === 'Rollback') throw ROLLED_BACK;
        });
      } catch (cause) {
        if (cause !== ROLLED_BACK) throw cause;
      }
      if (end === undefined) throw new Error('no result');
      return end.value;
    },
    commit: () => undefined,
  };
}
