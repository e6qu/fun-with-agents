// Runs a command with a temporary directory of its own, and removes the
// directory when the command ends. The test suites make a few gigabytes of
// session directories per run; left in the system's temporary directory they
// fill a disk within a day of work.
//
// usage: node scripts/with-temp.ts <command> [arguments...]

import { spawnSync } from 'node:child_process';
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
let status = 1;
try {
  const ran = spawnSync(command, args, { stdio: 'inherit', env: { ...process.env, TMPDIR: directory } });
  if (ran.error !== undefined) process.stderr.write(`${command} could not be started: ${ran.error.message}\n`);
  // Ended by a signal: there is no exit code to pass on, and it did not succeed.
  else status = ran.status ?? 1;
} finally {
  rmSync(directory, { recursive: true, force: true });
}
process.exit(status);
