// The workspace's `BlockStore` on a Durable Object's own SQLite storage (6,
// V1), with a journal of its own so that S4 holds here as on every host.
//
// The platform has no call that commits. A Durable Object's statements become
// durable together whenever the object waits for anything, whether or not the
// workspace meant to commit (the V1 spike killed the runtime to show it). The
// contract of `BlockStore` is the opposite: a crash before `commit` loses
// everything since the last one, and nothing else. So every change to a table
// of the workspace is recorded, by triggers, in a journal: how to undo it.
// `commit` empties the journal. Opening the store finds a journal that is not
// empty only after a crash, and undoes it, newest first, before anything reads
// the database. What is durable and not committed is thereby discarded; what
// was committed is never in the journal and is kept.
//
// A change and its undo record are written by one statement, so they become
// durable together. The journal is emptied by one statement, so a commit is
// whole or absent. Before the agent hears that a commit happened, the platform
// has made it durable: a Durable Object's messages wait for its writes.
//
// How each change is undone:
// - an inserted row is deleted by its primary key;
// - a deleted row is copied, before it goes, into a shadow table of the same
//   columns, and copied back from there, so a large value (a chunk of 256 KiB)
//   never becomes the text of a statement;
// - an updated row has the columns that changed set back, by literal value;
// - a table or index the store created is dropped.
// The workspace never updates a large value in place (a chunk's bytes are
// written once), and never drops a table; a `DROP` is refused here.

import { none, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import type { BlockStore, SqlRow, SqlValue, Statement, TransactionEnd } from '@fwa/workspace-host';
import type { DurableStorage } from '../platform/platform.ts';

/** Every name the journal owns starts with this; the store refuses a table of the workspace that does. */
const OWN = '_fwa_';
const JOURNAL = '_fwa_journal';
const SHADOW = '_fwa_old_';

/** Tables the platform or SQLite keep, which are never the workspace's. */
function isForeign(name: string): boolean {
  return name.startsWith(OWN) || name.startsWith('_cf_') || name.startsWith('sqlite_');
}

function identifier(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`the journal does not handle the name ${JSON.stringify(name)}`);
  return `"${name}"`;
}

function sqlValue(value: unknown): SqlValue {
  if (value === null || typeof value === 'number' || typeof value === 'string') return value;
  // Blobs come back as buffers.
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (value instanceof Uint8Array) return value;
  throw new Error(`the storage returned a value that is not text, a number, a blob or null: ${typeof value}`);
}

interface SchemaObject {
  readonly type: string;
  readonly name: string;
}

/** What `openJournaledStore` found and did. */
export interface JournaledStore {
  readonly store: BlockStore;
  /** How many journal records were undone when the store was opened: changes durable but never committed. */
  readonly undone: number;
}

/**
 * Opens the store on `storage`, first undoing whatever a crash left
 * uncommitted. Synchronous throughout, as the workspace is.
 */
export function openJournaledStore(storage: DurableStorage): JournaledStore {
  const sql = storage.sql;
  const rows = (query: string, params: readonly SqlValue[]): SqlRow[] =>
    sql
      .exec(query, ...params)
      .raw()
      .toArray()
      .map((row) => row.map(sqlValue));
  const run = (query: string): void => {
    sql.exec(query).toArray();
  };

  run(`CREATE TABLE IF NOT EXISTS ${JOURNAL} (seq INTEGER PRIMARY KEY, statement TEXT NOT NULL)`);

  const schema = (): SchemaObject[] =>
    rows("SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index', 'view', 'trigger')", [])
      .map(([type, name]) => ({ type: String(type), name: String(name) }))
      .filter((object) => !isForeign(object.name) && !(object.type === 'index' && object.name.startsWith('sqlite_autoindex')));
  const journaledTables = (): string[] =>
    rows(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '${SHADOW}%'`, []).map(([name]) => String(name).slice(SHADOW.length));

  /** Appends one undo record. Used outside triggers, for what the store itself creates. */
  const record = (statement: string): void => {
    sql.exec(`INSERT INTO ${JOURNAL} (statement) VALUES (?)`, statement).toArray();
  };

  /** The undo record that the next journal row will be, as SQL evaluated inside a trigger. */
  const NEXT_SEQ = `(SELECT coalesce(max(seq), 0) + 1 FROM ${JOURNAL})`;

  /** Makes the shadow table and the three triggers that journal every change to `table`. */
  const journal = (table: string): void => {
    const columns = rows('SELECT name, pk FROM pragma_table_info(?) ORDER BY cid', [table]).map(([name, pk]) => ({ name: String(name), pk: Number(pk) }));
    const keys = columns.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk);
    if (keys.length === 0) throw new Error(`the table ${table} has no primary key, which the journal needs to undo a change to it`);
    const t = identifier(table);
    const names = columns.map((column) => identifier(column.name));
    const list = names.join(', ');
    const shadow = identifier(`${SHADOW}${table}`);
    // `row` is `new` or `old`: SQL that evaluates, in a trigger, to the text of a condition naming that row by its key.
    const keyMatch = (row: string): string => keys.map((key) => `'${identifier(key.name)} = ' || quote(${row}.${identifier(key.name)})`).join(` || ' AND ' || `);
    run(`CREATE TABLE ${shadow} ("_seq" INTEGER PRIMARY KEY, ${list})`);
    run(
      `CREATE TRIGGER ${identifier(`${OWN}i_${table}`)} AFTER INSERT ON ${t} BEGIN ` +
        `INSERT INTO ${JOURNAL} (statement) VALUES ('DELETE FROM ${t} WHERE ' || ${keyMatch('new')}); END`,
    );
    run(
      `CREATE TRIGGER ${identifier(`${OWN}d_${table}`)} BEFORE DELETE ON ${t} BEGIN ` +
        `INSERT INTO ${shadow} ("_seq", ${list}) VALUES (${NEXT_SEQ}, ${names.map((name) => `old.${name}`).join(', ')}); ` +
        `INSERT INTO ${JOURNAL} (seq, statement) VALUES (${NEXT_SEQ}, 'INSERT INTO ${t} (${list}) SELECT ${list} FROM ${shadow} WHERE "_seq" = ' || ${NEXT_SEQ}); END`,
    );
    const changed = names.map((name) => `old.${name} IS NOT new.${name}`).join(' OR ');
    const sets = names.map((name) => `CASE WHEN old.${name} IS NOT new.${name} THEN ', ${name} = ' || quote(old.${name}) ELSE '' END`).join(' || ');
    run(
      `CREATE TRIGGER ${identifier(`${OWN}u_${table}`)} AFTER UPDATE ON ${t} WHEN ${changed} BEGIN ` +
        `INSERT INTO ${JOURNAL} (statement) VALUES ('UPDATE ${t} SET ' || substr(${sets}, 3) || ' WHERE ' || ${keyMatch('new')}); END`,
    );
  };

  /** Puts in the journal the undoing of whatever `exec` added to the schema, and journals each new table. */
  const recordSchema = (before: readonly SchemaObject[]): void => {
    const after = schema();
    const known = new Set(before.map((object) => `${object.type} ${object.name}`));
    const kept = new Set(after.map((object) => `${object.type} ${object.name}`));
    for (const object of before) if (!kept.has(`${object.type} ${object.name}`)) throw new Error(`the journal cannot undo removing the ${object.type} ${object.name}`);
    for (const object of after) {
      if (known.has(`${object.type} ${object.name}`)) continue;
      if (object.type === 'table') {
        journal(object.name);
        // Dropping the table drops its triggers; the shadow goes with it.
        record(`DROP TABLE IF EXISTS ${identifier(`${SHADOW}${object.name}`)}`);
      }
      record(`DROP ${object.type.toUpperCase()} IF EXISTS ${identifier(object.name)}`);
    }
  };

  /** Empties the journal and the shadow tables: everything so far is committed. */
  const clear = (): void => {
    run(`DELETE FROM ${JOURNAL}`);
    for (const table of journaledTables()) run(`DELETE FROM ${identifier(`${SHADOW}${table}`)}`);
  };

  // Recovery. One record at a time, newest first, so that what is undone is never all in memory. The
  // undoing fires the triggers too; what they add is newer than `top` and is cleared with the rest.
  let undone = 0;
  storage.transactionSync(() => {
    const top = rows(`SELECT coalesce(max(seq), 0) FROM ${JOURNAL}`, [])[0]?.[0];
    if (typeof top !== 'number') throw new Error('the journal has no highest record');
    let next = top;
    for (;;) {
      const entry = rows(`SELECT seq, statement FROM ${JOURNAL} WHERE seq <= ? ORDER BY seq DESC LIMIT 1`, [next])[0];
      if (entry === undefined) break;
      const [seq, statement] = entry;
      if (typeof seq !== 'number' || typeof statement !== 'string') throw new Error('the journal holds a malformed record');
      run(statement);
      undone += 1;
      next = seq - 1;
    }
    clear();
  });

  let inTransaction = false;
  const prepare = (query: string): Statement => ({
    run: (params) => {
      sql.exec(query, ...params).toArray();
      // The platform's count includes index rows; SQLite's own count is the one the contract means.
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

  const ROLLED_BACK = Symbol('rolled back');
  const transaction = <T>(fn: () => TransactionEnd<T>): T => {
    if (inTransaction) throw new Error('transactions do not nest');
    inTransaction = true;
    let end: TransactionEnd<T> | undefined;
    try {
      // The platform's transaction undoes its statements, journal records included, only when the closure throws.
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

  const store: BlockStore = {
    exec: (query) => {
      // Schema only. The statement and the journaling of what it made are one unit.
      storage.transactionSync(() => {
        const before = schema();
        run(query);
        recordSchema(before);
      });
    },
    prepare,
    transaction,
    commit: () => {
      if (inTransaction) throw new Error('commit inside a transaction');
      if (rows(`SELECT 1 FROM ${JOURNAL} LIMIT 1`, []).length === 0) return;
      storage.transactionSync(clear);
    },
  };
  return { store, undone };
}
