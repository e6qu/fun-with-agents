// A lock that one process holds on a file until it ends, however it ends:
// SQLite's exclusive locking mode, on a database file of the lock's own. The
// system lets go of it when the process exits or is killed, so nothing has to
// release it and a crash leaves nothing behind that blocks the next process
// (crash-only, section 13). A named sandbox's process holds one, and so does a
// process that has a session open.

import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { none, some } from '@fwa/core';
import type { Option } from '@fwa/core';

/**
 * How long taking the lock waits for a process that only looks at it
 * (`processLockHeld`). A process that holds it never lets go, so waiting
 * longer would not help.
 */
const LOOK_WAIT_MS = 2_000;

/**
 * Takes the lock on `file`, or none when another process holds it. The
 * connection is the lock: it is held while the connection is open, so the
 * caller keeps a reference to it for as long as the lock is wanted.
 */
export function takeProcessLock(file: string): Option<DatabaseSync> {
  const lock = new DatabaseSync(file);
  try {
    // In exclusive locking mode SQLite keeps the lock this transaction takes until the connection closes. The
    // file holds nothing worth a journal on disk, so it is kept in memory, and no journal file is left beside the
    // lock. (Turning the journal off is refused: node:sqlite opens databases in defensive mode.)
    lock.exec(`PRAGMA busy_timeout = ${LOOK_WAIT_MS}; PRAGMA journal_mode = MEMORY; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;`);
  } catch (cause) {
    lock.close();
    if (cause instanceof Error && cause.message.includes('database is locked')) return none;
    throw cause;
  }
  return some(lock);
}

/** Whether a process holds the lock on `file` now. Looking takes nothing that outlasts the look. */
export function processLockHeld(file: string): boolean {
  // No file: no process has ever taken the lock.
  if (!existsSync(file)) return false;
  const look = new DatabaseSync(file, { readOnly: true });
  try {
    look.prepare('SELECT count(*) AS n FROM sqlite_master').all();
    return false;
  } catch (cause) {
    if (cause instanceof Error && cause.message.includes('database is locked')) return true;
    throw cause;
  } finally {
    look.close();
  }
}
