// Runs a command with a temporary directory of its own, and removes the
// directory when the command ends. The test suites make a few gigabytes of
// session directories per run; left in the system's temporary directory they
// fill a disk within a day of work.
//
// An interrupt (Ctrl-C) or a termination does not end this process at once: it
// is passed on to the command, and the directory is removed when the command
// has ended. Ending this process first would leave the directory behind.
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

const directory = mkdtempSync(join(tmpdir(), 'fwa-run-'));

function finish(status: number): never {
  rmSync(directory, { recursive: true, force: true });
  process.exit(status);
}

const child = spawn(command, args, { stdio: 'inherit', env: { ...process.env, TMPDIR: directory } });
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    child.kill(signal);
  });
}
child.once('error', (error) => {
  process.stderr.write(`${command} could not be started: ${error.message}\n`);
  finish(1);
});
// Ended by a signal: there is no exit code to pass on, and it did not succeed.
child.once('exit', (code) => finish(code ?? 1));
