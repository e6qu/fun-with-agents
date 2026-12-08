// A session's directory is its user's alone (fourth review, F2): it holds the
// session's log, with every tool result, the user's terminals and the
// workspace's files. Like a named sandbox's, it is closed to other users.

import { chmodSync, lstatSync, mkdirSync } from 'node:fs';

const OPEN_TO_OTHERS = 0o077;

/**
 * Makes `directory` with any parents it lacks, each closed to other users
 * (mode 0700), and closes one that was there already: it is the session's.
 * Something other than a directory there is refused, not followed.
 */
export function makePrivateDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const found = lstatSync(directory);
  if (!found.isDirectory()) throw new Error(`${directory} is not a directory${found.isSymbolicLink() ? ' but a symbolic link' : ''}`);
  if ((found.mode & OPEN_TO_OTHERS) !== 0) chmodSync(directory, 0o700);
}
