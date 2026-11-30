// The synchronous SQL interface the project memory is built on. Each host
// gives its own implementation: `node:sqlite` on Node (`node-sql.ts`), SQLite
// compiled to WebAssembly over OPFS in the browser. There is no in-memory
// mode: the store is the durable state (principle 8).

/** A value SQLite stores or returns. `null` is SQL's NULL and exists only at this boundary. */
export type SqlValue = string | number | bigint | Uint8Array | null;

/** One result row, by column name. Rows are parsed into domain values where they are read. */
export interface SqlRow {
  readonly [column: string]: SqlValue;
}

export interface SqlStore {
  /** Runs statements that take no parameters and return nothing: schema. */
  exec(sql: string): void;
  run(sql: string, params: readonly SqlValue[]): void;
  all(sql: string, params: readonly SqlValue[]): readonly SqlRow[];
  /** Runs `fn` in one transaction: committed when it returns, rolled back when it throws. Not re-entrant. */
  transaction<T>(fn: () => T): T;
}
