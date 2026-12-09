// One realm on a workspace database at a time (K1). A realm holds a process
// lock beside its database for as long as it runs, and states its process id
// in a file beside that. Only one starter can have a realm on a database: a
// session holds its session's lock and a named sandbox's process its
// sandbox's. So a realm that holds the lock when a starter starts one is a
// realm whose starter has gone: its agent was killed, and the realm has not
// seen its input close because it is running a program synchronously. Such a
// realm runs on for as long as the program runs, holding the database's write
// lock; nothing it has not committed is worth keeping (S4), so the starter
// ends it before it starts the next one.

import { readFileSync, writeFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { none, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import { processLockHeld, takeProcessLock } from '../sandbox/process-lock.ts';

/** The lock a realm holds while it runs on `database`, and the file that names its process. */
export function realmLockFiles(database: string): { readonly lock: string; readonly process: string } {
  return { lock: `${database}-realm.lock`, process: `${database}-realm.pid` };
}

/**
 * In the realm: takes the lock on `database` and states this process's id,
 * or returns which process holds it. The lock is held while the returned
 * connection is open, so the realm keeps it for as long as it runs.
 */
export function holdRealmLock(database: string): { readonly ok: true; readonly lock: DatabaseSync } | { readonly ok: false; readonly holder: string } {
  const files = realmLockFiles(database);
  const lock = takeProcessLock(files.lock);
  if (lock.kind === 'None') {
    const holder = readHolder(files.process);
    return { ok: false, holder: holder.kind === 'Some' ? `process ${holder.value}` : 'another process' };
  }
  // Written once the lock is held: whoever finds the lock held reads the id of the process that holds it.
  writeFileSync(files.process, String(process.pid));
  return { ok: true, lock: lock.value };
}

/**
 * In a starter, before it starts a realm on `database`: ends the realm that
 * still holds the database, if one does, and returns its process id. The
 * system lets go of the lock when that process ends; the realm started next
 * waits for that as it takes the lock.
 */
export function endOrphanedRealm(database: string): Option<number> {
  const files = realmLockFiles(database);
  if (!processLockHeld(files.lock)) return none;
  const holder = readHolder(files.process);
  if (holder.kind === 'None') return none;
  try {
    process.kill(holder.value, 'SIGKILL');
  } catch (cause) {
    // It ended between the look and the kill.
    if (cause instanceof Error && 'code' in cause && cause.code === 'ESRCH') return none;
    throw cause;
  }
  return holder;
}

function readHolder(file: string): Option<number> {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (cause) {
    // No realm has stated its process yet.
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return none;
    throw cause;
  }
  const id = Number(text);
  return Number.isSafeInteger(id) && id > 0 ? some(id) : none;
}
