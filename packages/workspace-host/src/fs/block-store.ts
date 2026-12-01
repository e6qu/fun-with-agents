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
