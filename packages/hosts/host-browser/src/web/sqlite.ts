// SQLite in a Worker of the browser, on the origin's private file system
// (7.3, V3). The VFS used keeps a pool of files open with synchronous access
// handles, so every call is synchronous, as the Store and BlockStore ports
// are, and it needs neither cross-origin isolation nor shared memory.
//
// The SQLite binary is handed in as bytes: the workspace realm may fetch
// nothing (section 11), and the agent's Worker is given it the same way.
//
// A database is a file in the pool, and opening fails if the pool cannot be
// had (S3). When the browser will store no more for the origin, a write fails
// with that said plainly (`STORAGE_FULL`), not as SQLite's "disk I/O error".
// The one exception is a realm in an opaque origin, which has no storage at
// all (`openSqliteInMemory`): only a configuration that names the sandbox
// origin "null" makes one.

import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import type { Database, PreparedStatement, Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { hashBytes, none, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import type { SqlStore } from '@fwa/facts';
import { sqliteTransactions } from '@fwa/runtime';
import type { Observer, SqlConnection } from '@fwa/runtime';
import type { BlockStore, SqlRow, SqlValue, Statement, TransactionEnd } from '@fwa/workspace-host';
import { SQLITE_WASM } from '../messages/messages.ts';

/** How long a new Worker waits for the files of the one it replaces, in all. */
const HANDLE_WAIT_MS = 6000;
const HANDLE_RETRY_MS = 100;

export interface SqlitePoolOptions {
  readonly wasm: ArrayBuffer;
  /** The pool's name. It is also its directory in the origin's private file system. */
  readonly name: string;
  /** How many files the pool holds: each database is one, and its journal another. */
  readonly files: number;
  /** Where what SQLite prints is logged: the agent's logger, or the realm Worker's console (the realm writes no signals). */
  readonly log: Pick<Observer, 'info' | 'warn'>;
}

export interface SqlitePool {
  /** Opens, or creates, the database of this name. */
  readonly open: (name: string) => Database;
}

type InitModule = (options: {
  readonly wasmBinary: ArrayBuffer;
  readonly print: (text: string) => void;
  readonly printErr: (text: string) => void;
  readonly locateFile?: (file: string) => string;
}) => Promise<Sqlite3Static>;

/** What a write the browser refused for want of space fails with, in place of SQLite's "disk I/O error". */
export const STORAGE_FULL = "the browser will store no more for this site: its storage quota is used up (QuotaExceededError), so the change was not saved. Removing sessions, or other sites' data, frees space";

/**
 * Whether the pool's files were refused a write for want of space since the
 * last commit. The pool reports the browser's QuotaExceededError to SQLite's
 * error logger, then fails the write; the logger is this module's
 * (`loggers`), so the refusal is known when the error comes. It holds until a
 * commit succeeds: the rollback after a failed write can fail the same way.
 */
let refusedForSpace = false;

function quotaRefusal(value: unknown): boolean {
  return typeof value === 'object' && value !== null && 'name' in value && value.name === 'QuotaExceededError';
}

function text(values: readonly unknown[]): string {
  return values.map((value) => (value instanceof Error ? `${value.name}: ${value.message}` : String(value))).join(' ');
}

/** SQLite's loggers for this Worker, set before the module starts: where it reports, and how a refusal for space is heard. */
function loggers(log: SqlitePoolOptions['log']): void {
  const config = {
    error: (...values: unknown[]) => {
      if (values.some(quotaRefusal)) refusedForSpace = true;
      log.warn(text(values));
    },
    warn: (...values: unknown[]) => log.warn(text(values)),
    log: (...values: unknown[]) => log.info(text(values)),
    debug: () => undefined,
  };
  // The module reads this documented global once, when it starts.
  (globalThis as { sqlite3ApiConfig?: unknown }).sqlite3ApiConfig = config;
}

/** SQLITE_IOERR, SQLITE_FULL and SQLITE_CANTOPEN: what the pool answers when a file cannot be written, grown or made. */
const STORAGE_CODES: readonly number[] = [10, 13, 14];

/** A failure to write, grow or make a file, by SQLite's primary result code. */
function storageFailure(cause: unknown): boolean {
  if (typeof cause !== 'object' || cause === null || !('resultCode' in cause) || typeof cause.resultCode !== 'number') return false;
  return STORAGE_CODES.includes(cause.resultCode & 0xff);
}

/** SQLITE_CORRUPT: SQLite found the file is not a database it wrote. */
const CORRUPT = 11;

/**
 * What a malformed database is examined with: the pool's databases, its files
 * and its log. Seen intermittently in Firefox's CI and never reproduced (see
 * STATUS); SQLite's own integrity check of each database is logged once, the
 * first time, so the next time says more than the error does.
 */
let examination: { readonly databases: Map<Database, string>; readonly files: () => readonly string[]; readonly log: SqlitePoolOptions['log'] } | undefined;
let examined = false;

function examine(cause: unknown): void {
  if (examination === undefined || examined) return;
  if (typeof cause !== 'object' || cause === null || !('resultCode' in cause) || typeof cause.resultCode !== 'number' || (cause.resultCode & 0xff) !== CORRUPT) return;
  examined = true;
  const { databases, files, log } = examination;
  log.warn(`a database reports itself malformed (${cause instanceof Error ? cause.message : String(cause)}); the pool holds ${files().join(', ')}`);
  for (const [db, name] of databases) {
    try {
      log.warn(`integrity check of ${name}: ${db.selectValues('PRAGMA integrity_check(20)').map(String).join('; ')}`);
    } catch (failed) {
      log.warn(`integrity check of ${name} could not run: ${failed instanceof Error ? failed.message : String(failed)}`);
    }
  }
}

/** `cause`, or, when it is a failed write the browser refused for want of space, the error that says so. */
function plainly(cause: unknown): unknown {
  examine(cause);
  if (!refusedForSpace || !storageFailure(cause)) return cause;
  return new Error(`${STORAGE_FULL} (SQLite: ${cause instanceof Error ? cause.message : String(cause)})`, { cause });
}

let inSqlite = false;

/**
 * Runs one call into SQLite, refusing one that starts while another is under
 * way. JavaScript runs one thing at a time, but a browser can run a debugger's
 * evaluation in the middle of a synchronous call (Firefox does, inside the
 * file handles' calls), and a statement run there would meet the database half
 * written and could take it for malformed.
 */
function entered<T>(run: () => T): T {
  if (inSqlite) throw new Error('SQLite was called while another call into it was under way in this Worker, and the call is refused: something ran in the middle of a synchronous call');
  inSqlite = true;
  try {
    return run();
  } catch (cause) {
    throw plainly(cause);
  } finally {
    inSqlite = false;
  }
}

function exec(db: Database, sql: string): void {
  entered(() => db.exec(sql));
  if (sql === 'COMMIT') refusedForSpace = false;
}

function step(statement: PreparedStatement): boolean {
  return entered(() => statement.step());
}

/** Resets a statement for its next use. After a failed step it throws that step's error again, which is said the same way. */
function reset(statement: PreparedStatement): void {
  entered(() => statement.reset(true));
}

function databasePath(name: string): string {
  if (!/^[a-z][a-z0-9-]*\.sqlite$/.test(name)) throw new Error(`a database name is lower-case letters, digits and "-" ending in .sqlite, not "${name}": there is no in-memory mode`);
  return `/${name}`;
}

/**
 * Whether this Worker is being ended, and the attempt to open a pool under
 * way, if one is. Each attempt first checks the platform by making a file
 * at the root of the origin's private file system and removing it again
 * (the VFS's own check). A Worker ended between the two leaves that file
 * there for good, so a Worker is ended only once no attempt is under way
 * (`closeSqlitePools`).
 */
let closing = false;
let attempt: Promise<unknown> = Promise.resolve();
const releases = new Set<() => void>();

// Release the origin's exclusive file handles before acknowledging Close.
// Worker termination alone can leave a replacement waiting on the old pool.
export async function closeSqlitePools(): Promise<void> {
  closing = true;
  await attempt.catch(() => undefined);
  for (const release of releases) {
    release();
    releases.delete(release);
  }
  examination = undefined;
}

/**
 * Opens the pool. A Worker that was just ended, by a hard kill or a reload,
 * gives its files up a moment after it is gone, so this waits a bounded time
 * for them. A pool another live Worker holds is never had, and that is an
 * error: one session is run from one place.
 */
export async function openSqlitePool(options: SqlitePoolOptions): Promise<SqlitePool> {
  // The binary is third-party code handed over as bytes: it is the pinned one or it is not run.
  if (hashBytes(new Uint8Array(options.wasm)) !== SQLITE_WASM.sha256) throw new Error(`the SQLite binary is not the pinned one (${SQLITE_WASM.version})`);
  // The module's own declaration leaves out the options every Emscripten module takes.
  const init = sqlite3InitModule as unknown as InitModule;
  loggers(options.log);
  const sqlite3 = await init({ wasmBinary: options.wasm, print: (line) => options.log.info(line), printErr: (line) => options.log.warn(line) });
  const started = Date.now();
  // Both of the last two matter. Without the first, a failure to open deletes the pool's files: a Worker
  // that started a moment too early would erase the session. Without the second, a failure is remembered
  // and never tried again. (The module's declaration leaves the second out.)
  const install = { name: options.name, directory: `/${options.name}`, initialCapacity: options.files, clearOnInit: false, preserveOnInitFailure: true, forceReinitIfPreviouslyFailed: true };
  for (;;) {
    if (closing) throw new Error(`the database files of "${options.name}" are not opened: this Worker is being ended`);
    try {
      const opening = sqlite3.installOpfsSAHPoolVfs(install).then(async (pool) => {
        try {
          await pool.reserveMinimumCapacity(options.files);
          return pool;
        } catch (error) {
          pool.pauseVfs();
          throw error;
        }
      });
      attempt = opening;
      const pool = await opening;
      // More than one connection may have opened the same file.
      const databases = new Map<Database, string>();
      releases.add(() => {
        // Closing the DB finalizes cached statements. Only then can SQLite
        // relinquish the pool without deleting its files.
        for (const db of databases.keys()) db.close();
        databases.clear();
        pool.pauseVfs();
      });
      if (closing) throw new Error('the database pool is closing');
      examination = { databases, files: () => pool.getFileNames(), log: options.log };
      return {
        open: (name) => {
          if (closing) throw new Error('the database pool is closing');
          const db = new pool.OpfsSAHPoolDb(databasePath(name));
          databases.set(db, name);
          // The pool has no shared memory for a write-ahead log; the rollback journal is synchronised at each commit.
          exec(db, 'PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;');
          return db;
        },
      };
    } catch (cause) {
      if (closing) throw cause;
      // Space does not come back by waiting: the pool's files could not be made at their size.
      if (quotaRefusal(cause)) throw new Error(`the database files of "${options.name}" could not be made: ${STORAGE_FULL}`, { cause });
      if (Date.now() - started > HANDLE_WAIT_MS) {
        throw new Error(`the database files of "${options.name}" could not be opened in this origin's private file system: ${cause instanceof Error ? cause.message : String(cause)}. Another tab may have the session open`);
      }
      await new Promise((resolve) => setTimeout(resolve, HANDLE_RETRY_MS));
    }
  }
}

/** A database in a Worker's memory, and what is needed to keep it elsewhere. */
export interface MemoryDatabase {
  readonly db: Database;
  /** How many rows were changed since it was opened, committed or not. */
  readonly changes: () => number;
  /** The database as a file's bytes, or nothing while a write is not committed: only what is committed is kept. */
  readonly image: () => Uint8Array<ArrayBuffer> | undefined;
}

/**
 * One database in this Worker's memory, for a workspace realm in an opaque
 * origin (`browser.sandboxOrigin` "null"), where there is no storage to open.
 * It starts from `image`, a database file the page kept (the demo), or empty.
 * It is gone when the Worker is.
 */
export async function openSqliteInMemory(options: Pick<SqlitePoolOptions, 'wasm' | 'log'> & { readonly image: Option<ArrayBuffer> }): Promise<MemoryDatabase> {
  if (hashBytes(new Uint8Array(options.wasm)) !== SQLITE_WASM.sha256) throw new Error(`the SQLite binary is not the pinned one (${SQLITE_WASM.version})`);
  const init = sqlite3InitModule as unknown as InitModule;
  // The module names its binary relative to its own script, and a script started from a blob has no address to be
  // relative to. The binary is given as bytes, so the name is never fetched; this only keeps it from being worked out.
  const sqlite3 = await init({ wasmBinary: options.wasm, print: (line) => options.log.info(line), printErr: (line) => options.log.warn(line), locateFile: (file) => file });
  const { capi, wasm } = sqlite3;
  const db = new sqlite3.oo1.DB(':memory:', 'c');
  if (options.image.kind === 'Some') {
    const bytes = new Uint8Array(options.image.value);
    // SQLite owns the copy from here, frees it when the database closes and may grow it.
    const copy = wasm.allocFromTypedArray(bytes);
    db.checkRc(capi.sqlite3_deserialize(db, 'main', copy, bytes.length, bytes.length, capi.SQLITE_DESERIALIZE_FREEONCLOSE | capi.SQLITE_DESERIALIZE_RESIZEABLE));
  }
  return {
    db,
    changes: () => Number(db.changes(true)),
    image: () => (capi.sqlite3_txn_state(db, 'main') === capi.SQLITE_TXN_WRITE ? undefined : capi.sqlite3_js_db_export(db)),
  };
}

type Bound = string | number | bigint | Uint8Array | null;

/** Prepared statements, kept by their text. */
function statements(db: Database): (sql: string) => PreparedStatement {
  const known = new Map<string, PreparedStatement>();
  return (sql) => {
    let statement = known.get(sql);
    if (statement === undefined) {
      statement = db.prepare(sql);
      known.set(sql, statement);
    }
    return statement;
  };
}

function runStatement(statement: PreparedStatement, params: readonly Bound[]): void {
  try {
    if (params.length > 0) statement.bind([...params]);
    while (step(statement)) {
      // A statement that returns rows is run to its end all the same.
    }
  } finally {
    reset(statement);
  }
}

function rowsByName(statement: PreparedStatement, params: readonly Bound[]): { [column: string]: Bound }[] {
  const rows: { [column: string]: Bound }[] = [];
  try {
    if (params.length > 0) statement.bind([...params]);
    const names = statement.getColumnNames();
    while (step(statement)) {
      const row: { [column: string]: Bound } = {};
      names.forEach((name, index) => {
        row[name] = cell(statement.get(index));
      });
      rows.push(row);
    }
  } finally {
    reset(statement);
  }
  return rows;
}

function cell(value: unknown): Bound {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint' || value instanceof Uint8Array) return value;
  throw new Error('SQLite returned a value that is not text, a number, a blob or null');
}

/** The connection the session's Store runs on. */
export function storeConnection(db: Database): SqlConnection {
  exec(db, 'PRAGMA foreign_keys = ON;');
  const prepare = statements(db);
  const base: Pick<SqlConnection, 'exec' | 'all'> = {
    exec: (sql) => {
      exec(db, sql);
    },
    all: (sql, params) => rowsByName(prepare(sql), params),
  };
  return { ...base, run: (sql, params) => runStatement(prepare(sql), params), ...sqliteTransactions(base) };
}

/** The SQL store the project memory runs on. */
export function factStore(db: Database): SqlStore {
  const prepare = statements(db);
  let inTransaction = false;
  return {
    exec: (sql) => {
      exec(db, sql);
    },
    run: (sql, params) => runStatement(prepare(sql), params),
    all: (sql, params) => rowsByName(prepare(sql), params),
    transaction: (fn) => {
      if (inTransaction) throw new Error('a transaction is already open on this store');
      exec(db, 'BEGIN IMMEDIATE');
      inTransaction = true;
      try {
        const value = fn();
        exec(db, 'COMMIT');
        return value;
      } catch (cause) {
        exec(db, 'ROLLBACK');
        throw cause;
      } finally {
        inTransaction = false;
      }
    },
  };
}

function blockValue(value: unknown): SqlValue {
  if (value === null || typeof value === 'string' || typeof value === 'number' || value instanceof Uint8Array) return value;
  throw new Error('SQLite returned a row that is not a list of text, number, blob and null values');
}

/** The BlockStore the workspace filesystem runs on: the same batching as on Node (`node-store.ts`). */
export function blockStore(db: Database): BlockStore {
  // A batch is the SQLite transaction that holds everything since the last commit.
  let batchOpen = false;
  let inTransaction = false;

  const ensureBatch = (): void => {
    if (batchOpen) return;
    exec(db, 'BEGIN');
    batchOpen = true;
  };

  const rows = (statement: PreparedStatement, params: readonly SqlValue[], limit: number): SqlRow[] => {
    const found: SqlRow[] = [];
    try {
      if (params.length > 0) statement.bind([...params]);
      while (found.length < limit && step(statement)) {
        const row: SqlValue[] = [];
        for (let index = 0; index < statement.columnCount; index += 1) row.push(blockValue(statement.get(index)));
        found.push(row);
      }
    } finally {
      reset(statement);
    }
    return found;
  };

  const prepare = (sql: string): Statement => {
    const statement = db.prepare(sql);
    return {
      run: (params) => {
        ensureBatch();
        runStatement(statement, params);
        return db.changes();
      },
      all: (params) => {
        ensureBatch();
        return rows(statement, params, Number.MAX_SAFE_INTEGER);
      },
      get: (params): Option<SqlRow> => {
        ensureBatch();
        const first = rows(statement, params, 1)[0];
        return first === undefined ? none : some(first);
      },
    };
  };

  const transaction = <T>(fn: () => TransactionEnd<T>): T => {
    if (inTransaction) throw new Error('transactions do not nest');
    ensureBatch();
    exec(db, 'SAVEPOINT fwa_unit');
    inTransaction = true;
    let end: TransactionEnd<T>;
    try {
      end = fn();
    } catch (cause) {
      exec(db, 'ROLLBACK TO fwa_unit');
      exec(db, 'RELEASE fwa_unit');
      inTransaction = false;
      throw cause;
    }
    if (end.kind === 'Rollback') exec(db, 'ROLLBACK TO fwa_unit');
    exec(db, 'RELEASE fwa_unit');
    inTransaction = false;
    return end.value;
  };

  return {
    exec: (sql) => {
      ensureBatch();
      exec(db, sql);
    },
    prepare,
    transaction,
    commit: () => {
      if (inTransaction) throw new Error('commit inside a transaction');
      if (!batchOpen) return;
      exec(db, 'COMMIT');
      batchOpen = false;
    },
  };
}
