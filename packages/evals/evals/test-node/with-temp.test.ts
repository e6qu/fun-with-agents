// The script every test command runs under (scripts/with-temp.ts), run as the
// package scripts run it: as its own process. Its temporary directory must be
// removed however the run ends, an interrupt included: the suites leave
// gigabytes there. Run by Node only.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const SCRIPT = resolve(root, 'scripts/with-temp.ts');

/** A command that prints its temporary directory and its pid, then waits until it is ended. */
const WAITING = 'console.log(JSON.stringify({ directory: process.env.TMPDIR, pid: process.pid })); setInterval(() => {}, 1000);';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  test(`with-temp passes ${signal} on to the command and still removes its temporary directory (tooling)`, async () => {
    const runner = spawn(process.execPath, [SCRIPT, process.execPath, '-e', WAITING], { stdio: ['ignore', 'pipe', 'inherit'] });
    let commandPid: number | undefined;
    try {
      const started = await new Promise<{ directory: string; pid: number }>((resolveStarted, reject) => {
        let output = '';
        runner.stdout.setEncoding('utf8');
        runner.stdout.on('data', (piece: string) => {
          output += piece;
          const line = output.split('\n')[0];
          if (output.includes('\n') && line !== undefined) resolveStarted(JSON.parse(line));
        });
        runner.once('exit', () => reject(new Error(`with-temp ended before its command started: ${output}`)));
      });
      commandPid = started.pid;
      assert.ok(existsSync(started.directory), 'the command runs with a temporary directory that exists');

      const ended = new Promise<number | null>((resolveEnded) => runner.once('exit', (code) => resolveEnded(code)));
      // Only the runner is signalled, as a CI timeout or `kill` would; a terminal also signals the command.
      runner.kill(signal);
      const code = await ended;

      assert.equal(code, 1, 'a command ended by a signal did not succeed');
      assert.equal(existsSync(started.directory), false, 'the temporary directory is removed');
      assert.equal(alive(started.pid), false, 'the command was ended, not left running');
    } finally {
      if (commandPid !== undefined && alive(commandPid)) process.kill(commandPid, 'SIGKILL');
      if (runner.exitCode === null && runner.signalCode === null) runner.kill('SIGKILL');
    }
  });
}
