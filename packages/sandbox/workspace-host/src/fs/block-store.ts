// The synchronous SQL interface the workspace filesystem runs on (design
// section 6). Every host backs it with SQLite: a file on Node and Deno, OPFS
// in the browser, a Durable Object's storage on Cloudflare.

import type { Option } from '@fwa/core';

export type SqlValue = null | number | string | Uint8Array;

/** One result row: the selected columns, in order. */
export type SqlRow = readonly SqlValue[];

export interface Statement {
  /** Executes the statement and returns how many rows it changed. */
  readonly run: (params: readonly SqlValue[]) => number;
  readonly all: (params: readonly SqlValue[]) => readonly SqlRow[];
  readonly get: (params: readonly SqlValue[]) => Option<SqlRow>;
}

export type TransactionEnd<T> =
  | { readonly kind: 'Commit'; readonly value: T }
  | { readonly kind: 'Rollback'; readonly value: T };

/**
 * Statements take effect at once for the connection that ran them and become
 * durable together at the next `commit`. A crash before that loses all of
 * them and nothing else: the database is as the last `commit` left it.
 */
export interface BlockStore {
  /** Runs SQL that takes no parameters and returns no rows. */
  readonly exec: (sql: string) => void;
  /** Parameters are positional: `?` in the SQL, in order. */
  readonly prepare: (sql: string) => Statement;
  /**
   * Runs `fn` as one unit: if it ends with `Rollback`, or throws, none of its
   * statements take effect. Transactions do not nest.
   */
  readonly transaction: <T>(fn: () => TransactionEnd<T>) => T;
  /** Makes everything executed so far durable. */
  readonly commit: () => void;
}

/**
 * A SQLite transaction holds everything since the last durable commit.
 * Each workspace operation gets a savepoint in that transaction. SQLite
 * can roll back the entire batch on a storage error. If cleanup then fails,
 * preserve the initiating error and refuse further work on this connection.
 * Otherwise the next write could silently run in autocommit mode.
 */
export function sqliteBlockStore(exec: (sql: string) => void, prepare: (sql: string) => Statement): BlockStore {
  let batchOpen = false;
  let inTransaction = false;
  let failed: Error | undefined;

  const check = () => {
    if (failed) throw failed;
  };
  const invalidate = (cause: unknown) => {
    failed = new Error('the workspace batch failed and must be reopened', { cause });
  };
  const execute = <T>(work: () => T): T => {
    check();
    try {
      if (!batchOpen) {
        exec('BEGIN');
        batchOpen = true;
      }
      return work();
    } catch (cause) {
      // Block further writes even if the operation catches the error.
      // Only a successful rollback to the savepoint can clear it.
      invalidate(cause);
      throw cause;
    }
  };

  const transaction = <T>(fn: () => TransactionEnd<T>): T => {
    if (inTransaction) throw new Error('transactions do not nest');
    execute(() => exec('SAVEPOINT fwa_unit'));
    inTransaction = true;
    let end: TransactionEnd<T> | undefined;
    try {
      const result = fn();
      check();
      end = result;
      return end.value;
    } finally {
      inTransaction = false;
      try {
        if (end?.kind !== 'Commit') exec('ROLLBACK TO fwa_unit');
        exec('RELEASE fwa_unit');
        failed = undefined;
      } catch (cleanup) {
        invalidate(cleanup);
        // If fn threw, let its original error reach the caller.
        if (end !== undefined) throw cleanup;
      }
    }
  };

  return {
    exec: sql => execute(() => exec(sql)),
    prepare: sql => {
      check();
      const statement = prepare(sql);
      return {
        run: params => execute(() => statement.run(params)),
        get: params => execute(() => statement.get(params)),
        all: params => execute(() => statement.all(params)),
      };
    },
    transaction,
    commit: () => {
      check();
      if (inTransaction) throw new Error('commit inside a transaction');
      if (!batchOpen) return;
      execute(() => exec('COMMIT'));
      batchOpen = false;
    },
  };
}
