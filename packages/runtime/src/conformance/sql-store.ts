// The conformance suite of the SQL store the project memory runs on
// (`SqlStore` of `@fwa/facts`, D31): statements with positional parameters,
// rows by column name, all-or-nothing transactions, and the SQLite features the
// project memory's schema relies on (FTS5 with the unicode61 tokenizer,
// triggers that refuse a change, upserts). Each case opens a new, empty
// database through `open`; `reopen` is a second connection to the same one.

import type { SqlRow, SqlStore, SqlValue } from '@fwa/facts';
import { caseList, check, equal, fail, throws } from './expect.ts';
import type { ConformanceCase } from './expect.ts';

export interface SqlStoreUnderTest {
  readonly store: SqlStore;
  readonly reopen: () => SqlStore;
}

/** An integer as SQLite returns it: a number, or a bigint where the host gives one. Either is read as a number. */
function integer(value: SqlValue | undefined, what: string): number {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  return fail(`${what}: expected an integer, got ${typeof value}`);
}

function only(rows: readonly SqlRow[], what: string): SqlRow {
  const [row, ...more] = rows;
  if (row === undefined || more.length > 0) fail(`${what}: expected one row, got ${rows.length}`);
  return row;
}

function count(store: SqlStore, table: string): number {
  return integer(only(store.all(`SELECT count(*) AS n FROM ${table}`, []), table)['n'], `rows of ${table}`);
}

export function sqlStoreConformanceCases(open: () => SqlStoreUnderTest): readonly ConformanceCase[] {
  const { cases, add } = caseList();

  add('SqlStore: each kind of value is stored and read back by column name', () => {
    const { store } = open();
    store.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, label TEXT, ratio REAL, data BLOB, absent TEXT)');
    const bytes = new Uint8Array([0, 1, 2, 250, 255]);
    store.run('INSERT INTO t (id, label, ratio, data, absent) VALUES (?, ?, ?, ?, ?)', [7, 'ça va 日本 🙂', 0.25, bytes, null]);
    store.run('INSERT INTO t (id, label, ratio, data, absent) VALUES (?, ?, ?, ?, ?)', [8_000_000_000, '', -1.5, new Uint8Array(0), null]);
    const rows = store.all('SELECT id, label, ratio, data, absent FROM t ORDER BY id', []);
    equal(rows.length, 2, 'rows');
    const [first, second] = rows;
    if (first === undefined || second === undefined) return fail('rows');
    equal(integer(first['id'], 'id'), 7, 'an integer');
    equal(integer(second['id'], 'id'), 8_000_000_000, 'an integer past 2^32');
    equal(first['label'], 'ça va 日本 🙂', 'text');
    equal(second['label'], '', 'empty text');
    equal(first['ratio'], 0.25, 'a real');
    check(first['data'] instanceof Uint8Array, 'a blob is bytes');
    equal(first['data'], bytes, 'the bytes');
    equal(first['absent'], null, 'NULL is null');
    equal(Object.keys(first).sort(), ['absent', 'data', 'id', 'label', 'ratio'], 'one property per column, by name');
  });

  add('SqlStore: parameters bind by position, and a statement can be run again with others', () => {
    const { store } = open();
    store.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)');
    for (let index = 0; index < 50; index += 1) store.run('INSERT INTO kv (k, v) VALUES (?, ?)', [`k${index}`, `v${index}`]);
    equal(store.all('SELECT v FROM kv WHERE k = ?', ['k31']), [{ v: 'v31' }], 'one row');
    equal(store.all('SELECT v FROM kv WHERE k IN (?, ?) ORDER BY k', ['k2', 'k10']), [{ v: 'v10' }, { v: 'v2' }], 'two parameters');
    equal(store.all('SELECT v FROM kv WHERE k = ?', ["k'; DROP TABLE kv; --"]), [], 'a parameter is a value, never SQL');
    equal(count(store, 'kv'), 50, 'every row');
    equal(store.all('SELECT v FROM kv WHERE k = ?', ['missing']), [], 'no rows');
  });

  add('SqlStore: a transaction commits when its work returns and returns what it returned', () => {
    const { store } = open();
    store.exec('CREATE TABLE t (v INTEGER)');
    const value = store.transaction(() => {
      store.run('INSERT INTO t (v) VALUES (?)', [1]);
      store.run('INSERT INTO t (v) VALUES (?)', [2]);
      return 'done';
    });
    equal(value, 'done', 'the value');
    equal(count(store, 't'), 2, 'both rows');
  });

  add('SqlStore: a transaction whose work throws leaves nothing behind, and the store goes on', () => {
    const { store } = open();
    store.exec('CREATE TABLE t (v INTEGER UNIQUE)');
    store.run('INSERT INTO t (v) VALUES (?)', [1]);
    throws(
      () =>
        store.transaction(() => {
          store.run('INSERT INTO t (v) VALUES (?)', [2]);
          throw new Error('the work failed');
        }),
      'work that throws',
    );
    throws(
      () =>
        store.transaction(() => {
          store.run('INSERT INTO t (v) VALUES (?)', [3]);
          store.run('INSERT INTO t (v) VALUES (?)', [1]);
        }),
      'a statement that breaks a constraint',
    );
    equal(store.all('SELECT v FROM t ORDER BY v', []).map((row) => integer(row['v'], 'v')), [1], 'only what was there before');
    store.transaction(() => store.run('INSERT INTO t (v) VALUES (?)', [4]));
    equal(count(store, 't'), 2, 'a later transaction commits');
  });

  add('SqlStore: transactions do not nest', () => {
    const { store } = open();
    store.exec('CREATE TABLE t (v INTEGER)');
    throws(() => store.transaction(() => store.transaction(() => store.run('INSERT INTO t (v) VALUES (?)', [1]))), 'a transaction inside another');
    equal(count(store, 't'), 0, 'nothing of it is kept');
    store.transaction(() => store.run('INSERT INTO t (v) VALUES (?)', [2]));
    equal(count(store, 't'), 1, 'and the store is usable afterwards');
  });

  add('SqlStore: a trigger can refuse a change, and the refusal is an error', () => {
    const { store } = open();
    store.exec(`CREATE TABLE log (seq INTEGER PRIMARY KEY, body TEXT NOT NULL);
CREATE TRIGGER log_never_updated BEFORE UPDATE ON log BEGIN SELECT RAISE(ABORT, 'the log is append-only'); END;
CREATE TRIGGER log_never_deleted BEFORE DELETE ON log BEGIN SELECT RAISE(ABORT, 'the log is append-only'); END;`);
    store.run('INSERT INTO log (seq, body) VALUES (?, ?)', [1, 'first']);
    const updated = throws(() => store.run('UPDATE log SET body = ? WHERE seq = ?', ['changed', 1]), 'an update');
    check(String(updated).includes('append-only'), 'the error carries the trigger\'s message');
    throws(() => store.run('DELETE FROM log WHERE seq = ?', [1]), 'a delete');
    equal(store.all('SELECT body FROM log', []), [{ body: 'first' }], 'the row is as written');
  });

  add('SqlStore: an upsert replaces on conflict', () => {
    const { store } = open();
    store.exec('CREATE TABLE state (id INTEGER PRIMARY KEY, version INTEGER NOT NULL, applied INTEGER NOT NULL)');
    const upsert = 'INSERT INTO state (id, version, applied) VALUES (0, ?, ?) ON CONFLICT (id) DO UPDATE SET version = excluded.version, applied = excluded.applied';
    store.run(upsert, [1, 10]);
    store.run(upsert, [2, 20]);
    const row = only(store.all('SELECT version, applied FROM state', []), 'state');
    equal([integer(row['version'], 'version'), integer(row['applied'], 'applied')], [2, 20], 'the second write');
  });

  add('SqlStore: FTS5 with the unicode61 tokenizer finds words by prefix, as the project memory searches', () => {
    const { store } = open();
    store.exec('CREATE VIRTUAL TABLE search_text USING fts5 (words, tokenize = "unicode61 remove_diacritics 0")');
    const words = ['parse configuration file', 'Parser of the event log', 'café crème', 'unrelated text'];
    words.forEach((text, index) => store.run('INSERT INTO search_text (rowid, words) VALUES (?, ?)', [index + 1, text]));
    const found = (query: string): number[] => store.all('SELECT rowid AS id FROM search_text WHERE search_text MATCH ? ORDER BY rowid', [query]).map((row) => integer(row['id'], 'rowid'));
    equal(found('"pars"*'), [1, 2], 'a prefix, ignoring case');
    equal(found('"pars"* "conf"*'), [1], 'every term');
    equal(found('"café"'), [3], 'a word with an accent, as written');
    equal(found('"cafe"'), [], 'diacritics are kept');
  });

  add('SqlStore: what is committed is there for a second connection (principle 8)', () => {
    const fixture = open();
    fixture.store.exec('CREATE TABLE t (v TEXT)');
    fixture.store.transaction(() => fixture.store.run('INSERT INTO t (v) VALUES (?)', ['kept']));
    fixture.store.run('INSERT INTO t (v) VALUES (?)', ['also kept']);
    // The first connection is abandoned here, as a killed process leaves it: never closed.
    const second = fixture.reopen();
    equal(second.all('SELECT v FROM t ORDER BY rowid', []), [{ v: 'kept' }, { v: 'also kept' }], 'both writes');
    second.transaction(() => second.run('INSERT INTO t (v) VALUES (?)', ['after']));
    equal(count(second, 't'), 3, 'the second connection writes on');
  });

  return cases;
}
