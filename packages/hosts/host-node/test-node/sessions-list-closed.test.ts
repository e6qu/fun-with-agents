// `fwa sessions list` (30.6) reads each session's store and closes it: a
// directory may hold many sessions, and a store left open holds its file
// until it is collected. Run in this process, so that its open files can be
// counted. Node only: `fwa sessions` is, and the count reads /proc.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { sessionsCommand } from '../src/cli/cli-sessions.ts';
import { openSqliteStore, readSqliteStore } from '../src/session/sqlite-store.ts';
import { tempDirectory } from '../test/support.ts';

/** How many of this process's files are open on `path`. */
function handlesOn(path: string): number {
  return readdirSync('/proc/self/fd').filter((fd) => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`) === path;
    } catch {
      return false;
    }
  }).length;
}

test('30.6: `fwa sessions list` closes each store it reads', { skip: !existsSync('/proc/self/fd') }, () => {
  const directory = tempDirectory('sessions-list-closed');
  // A store with its layout, copied into each session by SQLite, so that no connection of this test is open on the copies.
  const template = join(directory, 'template.sqlite');
  openSqliteStore(template);
  const sessions = join(directory, 'sessions');
  for (const name of ['one', 'two']) {
    mkdirSync(join(sessions, name), { recursive: true });
    const copying = new DatabaseSync(template, { readOnly: true });
    try {
      copying.prepare('VACUUM INTO ?').run(join(sessions, name, 'session.sqlite'));
    } finally {
      copying.close();
    }
  }

  const written: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk: string | Uint8Array): boolean => {
    written.push(String(chunk));
    return true;
  };
  let code: number;
  try {
    code = sessionsCommand(['list', '--dir', sessions]);
  } finally {
    process.stdout.write = write;
  }
  assert.equal(code, 0);
  assert.deepEqual(written, ['one\tclosed\tat rest\tno events\n', 'two\tclosed\tat rest\tno events\n']);
  for (const name of ['one', 'two']) assert.equal(handlesOn(join(sessions, name, 'session.sqlite')), 0, `the store of ${name} is closed once it is read`);
});

test('listing a damaged session closes its store even if reading the layout fails', { skip: !existsSync('/proc/self/fd') }, () => {
  const file = join(tempDirectory('list-broken'), 'session.sqlite');
  writeFileSync(file, 'not a database');
  assert.throws(() => readSqliteStore(file, () => undefined));
  assert.equal(handlesOn(file), 0);
});
