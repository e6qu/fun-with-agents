// The agent object's own SQLite storage as the session's two databases (7.3:
// "Event log: Agent object's SQLite"). The statements are the ones every host
// uses (`sqlStore`, `ProjectMemory`); this file is the connection.
//
// A Durable Object has one database, and the platform refuses `BEGIN`,
// `SAVEPOINT` and `PRAGMA user_version`: transactions are its own call, and
// the store's layout version is kept in a table of the host's. Unlike the
// workspace, the event log needs no journal: every write of the store is
// inside one of its transactions, which are synchronous and so become durable
// whole.
//
// The project memory (D31, 22.8) keeps its tables in the same database under
// a prefix, since its store is synchronous and another object is reached only
// by an asynchronous call. Its statements name a fixed set of tables, and
// those names are rewritten here. 22.8 says that on Cloudflare the project
// memory is a Durable Object of its own; that is a departure, stated in STATUS.

import type { SqlRow, SqlStore, SqlValue } from '@fwa/facts';
import type { SqlConnection, SqlStoreValue } from '@fwa/runtime';
import type { DurableStorage } from '../platform/platform.ts';

const VERSION_TABLE = '_fwa_store_layout';

/** The platform keeps tables of its own in an object's database under this prefix (the alarm among them); none is the store's. */
const PLATFORM_PREFIX = '_cf_';

function bound(value: SqlStoreValue): unknown {
  // The platform binds numbers, text, blobs and null; a whole number too large for a double does not occur in the store.
  return typeof value === 'bigint' ? Number(value) : value;
}

function cell(value: unknown): unknown {
  return value instanceof ArrayBuffer ? new Uint8Array(value) : value;
}

function sqlValue(value: unknown): SqlValue {
  if (value === null || typeof value === 'string' || typeof value === 'number' || value instanceof Uint8Array) return value;
  throw new Error('the storage returned a value that is not text, a number, a blob or null');
}

function rows(storage: DurableStorage, sql: string, params: readonly SqlStoreValue[]): { readonly [column: string]: unknown }[] {
  return storage.sql
    .exec(sql, ...params.map(bound))
    .toArray()
    .map((row) => Object.fromEntries(Object.entries(row).map(([column, value]) => [column, cell(value)])));
}

/** Runs each statement of `sql` in turn: the platform's `exec` takes several separated by semicolons. */
function execAll(storage: DurableStorage, sql: string): void {
  storage.sql.exec(sql).toArray();
}

/** The event log's connection. */
export function objectStoreConnection(storage: DurableStorage): SqlConnection {
  return {
    exec: (sql) => execAll(storage, sql),
    run: (sql, params) => {
      storage.sql.exec(sql, ...params.map(bound)).toArray();
    },
    all: (sql, params) => rows(storage, sql, params),
    transaction: (work) => storage.transactionSync(work),
    tables: () =>
      rows(storage, "SELECT name FROM sqlite_master WHERE type = 'table'", [])
        .map((row) => String(row['name']))
        .filter((name) => !name.startsWith(PLATFORM_PREFIX)),
    layoutVersion: () => {
      const table = rows(storage, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [VERSION_TABLE]);
      if (table.length === 0) return 0;
      const found = rows(storage, `SELECT version FROM ${VERSION_TABLE}`, [])[0]?.['version'];
      return typeof found === 'number' ? found : 0;
    },
    setLayoutVersion: (version) => {
      storage.transactionSync(() => {
        execAll(storage, `CREATE TABLE IF NOT EXISTS ${VERSION_TABLE} (version INTEGER NOT NULL)`);
        storage.sql.exec(`DELETE FROM ${VERSION_TABLE}`).toArray();
        storage.sql.exec(`INSERT INTO ${VERSION_TABLE} (version) VALUES (?)`, version).toArray();
      });
    },
  };
}

/** The tables the project memory's statements name. A statement naming another is not this store's. */
const PROJECT_MEMORY_TABLES = ['events', 'projection_state', 'facts', 'predicates', 'search_nodes', 'search_text'];
const NAMES = new RegExp(`\\b(${PROJECT_MEMORY_TABLES.join('|')})\\b`, 'g');
const PREFIX = 'pm_';

/** The project memory's statements with its table names under the prefix. */
export function prefixTables(sql: string): string {
  return sql.replace(NAMES, (name) => `${PREFIX}${name}`);
}

/** The project memory's store, in the same database as the event log. */
export function projectMemoryStore(storage: DurableStorage): SqlStore {
  let inTransaction = false;
  return {
    exec: (sql) => execAll(storage, prefixTables(sql)),
    run: (sql, params) => {
      storage.sql.exec(prefixTables(sql), ...params.map(bound)).toArray();
    },
    all: (sql, params) => rows(storage, prefixTables(sql), params).map((row): SqlRow => Object.fromEntries(Object.entries(row).map(([column, value]) => [column, sqlValue(value)]))),
    transaction: (fn) => {
      if (inTransaction) throw new Error('a transaction is already open on this store');
      inTransaction = true;
      try {
        return storage.transactionSync(fn);
      } finally {
        inTransaction = false;
      }
    },
  };
}
