// One process at a time has a session open (K2): a second that opened it would
// recover the same log beside the first. Not exported from the package: only
// opening a session takes the lock, and only a test, or a server whose new
// session failed to open and is removed, lets go of it.

import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { takeProcessLock } from '../sandbox/process-lock.ts';

/**
 * The session directories this process holds, by real path, with the lock
 * each is held by. A second process that opened one would recover the same
 * log beside this one: repeat its unanswered model calls, replay its programs
 * into the same workspace, and append to the same event log.
 */
const heldDirectories = new Map<string, DatabaseSync>();

/**
 * Takes the lock on a session directory for this process, or throws when
 * another process holds it. It is held until the process ends, however it
 * ends: a session has no close, and a crash must not leave the directory
 * locked (section 13). A session opened again in the process that holds it
 * (recovery in place, as the tests and the evaluation's grading do) keeps it.
 */
export function holdSessionDirectory(directory: string): void {
  const key = realpathSync(directory);
  if (heldDirectories.has(key)) return;
  const lock = takeProcessLock(join(directory, 'session.lock'));
  if (lock.kind === 'None') throw new Error(`the session in ${directory} is open in another process`);
  heldDirectories.set(key, lock.value);
}

/**
 * Lets go of this process's hold on a session directory, as the end of the
 * process would. For a test that opens a session in its own process and then
 * hands the directory to a process it starts (`@fwa/host-node/testing`), and
 * for a server's home that removes a new session it could not open: either
 * way the session opened here is not used again.
 */
export function letGoOfSessionDirectory(directory: string): void {
  const key = realpathSync(directory);
  heldDirectories.get(key)?.close();
  heldDirectories.delete(key);
}
