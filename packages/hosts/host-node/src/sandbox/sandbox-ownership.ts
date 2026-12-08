// Whether a named sandbox's directory is this user's alone (section 28; C1 of
// the security review). Whatever answers on the socket in it is sent every
// program of every session in the sandbox, with the files they read, and is
// believed about what they did. The socket's own mode does not settle that:
// a socket another user made is theirs to open to anyone. So before a session
// joins, a command asks, or a process serves, the directory is checked: owned
// by this user, closed to everyone else, and in a directory of sandboxes that
// no other user can put another directory in place of it.

import { existsSync, lstatSync, statSync } from 'node:fs';
import process from 'node:process';
import { none, some } from '@fwa/core';
import type { Option } from '@fwa/core';

const STICKY = 0o1000;
const WRITABLE_BY_OTHERS = 0o022;
const OPEN_TO_OTHERS = 0o077;

function mode(bits: number): string {
  return (bits & 0o7777).toString(8).padStart(4, '0');
}

/** This process's user. On Deno, reading it needs `--allow-sys=uid`, which the launcher gives every process that uses a named sandbox. */
function me(): number {
  if (typeof process.getuid !== 'function') throw new Error('this platform has no user ids, and a named sandbox needs them to be kept to its user');
  return process.getuid();
}

/**
 * Why the directory `sandboxes` cannot safely hold sandboxes of this user's,
 * if it cannot: when users other than its owner may write it and it is not
 * sticky, any of them may rename a sandbox's directory and put one of their
 * own in its place.
 */
export function sandboxesProblem(sandboxes: string): Option<string> {
  return holderProblem(sandboxes, 'sandboxes', "a sandbox's");
}

/**
 * The same for a directory of sessions (`serve --sessions`): a session's directory holds its log, its
 * terminals and its files, and another user who could put a directory of theirs in its place would be
 * served what the session wrote there, and could plant a session for the page to open.
 */
export function sessionsDirectoryProblem(sessions: string): Option<string> {
  return holderProblem(sessions, 'sessions', "a session's");
}

function holderProblem(directory: string, kept: string, whose: string): Option<string> {
  if (!existsSync(directory)) return none;
  const found = statSync(directory);
  const user = me();
  if (found.uid !== user && found.uid !== 0) return some(`${directory} belongs to another user (${found.uid}): keep ${kept} in a directory of your own`);
  if ((found.mode & WRITABLE_BY_OTHERS) !== 0 && (found.mode & STICKY) === 0) {
    return some(`${directory} may be written by other users (mode ${mode(found.mode)}) and is not sticky, so one of them could put a directory of theirs in place of ${whose}: keep ${kept} in a directory of your own`);
  }
  return none;
}

/**
 * Why the sandbox in `directory`, inside `sandboxes`, is not this user's
 * alone, if it is not. A directory that is not there yet is not a problem
 * here: making one is `makeSandbox`'s, and every other command says it is missing.
 */
export function sandboxPlaceProblem(sandboxes: string, directory: string): Option<string> {
  const outer = sandboxesProblem(sandboxes);
  return outer.kind === 'Some' ? outer : sandboxDirectoryProblem(directory);
}

/**
 * The same, for the sandbox's directory alone. A session and the sandbox's
 * process check only this: on Deno they may read their sandbox's directory and
 * not the one it is in. A directory put in place of the sandbox's by another
 * user is theirs, and is refused here all the same.
 */
export function sandboxDirectoryProblem(directory: string): Option<string> {
  if (!existsSync(directory)) return none;
  // Not followed: a link could lead anywhere, and to a directory of another user's.
  const found = lstatSync(directory);
  if (!found.isDirectory()) return some(`${directory} is not a directory${found.isSymbolicLink() ? ' but a symbolic link' : ''}: a sandbox's directory is made by \`fwa sandbox create\` and is nothing else`);
  const user = me();
  if (found.uid !== user) return some(`${directory} belongs to another user (${found.uid}), and whatever answers on its socket would be sent every program of the session: it is not joined`);
  if ((found.mode & OPEN_TO_OTHERS) !== 0) return some(`${directory} is open to other users (mode ${mode(found.mode)}); a sandbox's directory is its user's alone (mode 0700): chmod 700 it, or make the sandbox again`);
  return none;
}
