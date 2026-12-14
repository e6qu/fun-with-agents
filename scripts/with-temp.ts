// Runs a command with a temporary directory of its own, and removes the
// directory when the command ends. The test suites make a few gigabytes of
// session directories per run; left in the system's temporary directory they
// fill a disk within a day of work.
//
// An interrupt (Ctrl-C) or a termination does not end this process at once: it
// is passed on to the command, and the directory is removed when the command
// has ended. Ending this process first would leave the directory behind.
//
// The command runs in a process group of its own, and when it ends whatever is
// left in that group is killed: a test that leaked a child (a realm, a browser,
// a server) does not keep running, holding files in a directory that is gone.
// A process that made a session of its own, as a named sandbox's process does,
// is not in the group. It ends by itself: its records are in the directory,
// and it ends within seconds of finding them gone (section 28).
//
// usage: node scripts/with-temp.ts <command> [arguments...]

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

const [command, ...args] = process.argv.slice(2);
if (command === undefined) {
  process.stderr.write('usage: node scripts/with-temp.ts <command> [arguments...]\n');
  process.exit(2);
}

// macOS's per-user temp directory leaves too little of the 103-byte socket
// path for a named sandbox. Keep the suite's private directory short there.
const directory = mkdtempSync(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'fwa-run-'));

/** Sends a signal to every process in the command's group, if any is left. */
function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    // The group is empty: everything in it has ended.
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

const child = spawn(command, args, { stdio: 'inherit', env: { ...process.env, TMPDIR: directory }, detached: true });

function finish(status: number): never {
  if (child.pid !== undefined) signalGroup(child.pid, 'SIGKILL');
  rmSync(directory, { recursive: true, force: true });
  process.exit(status);
}

// In a group of its own, the command no longer gets the terminal's Ctrl-C: it is passed on to the whole group here.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    if (child.pid !== undefined) signalGroup(child.pid, signal);
  });
}
child.once('error', (error) => {
  process.stderr.write(`${command} could not be started: ${error.message}\n`);
  finish(1);
});
// Ended by a signal: there is no exit code to pass on, and it did not succeed.
child.once('exit', (code) => finish(code ?? 1));
