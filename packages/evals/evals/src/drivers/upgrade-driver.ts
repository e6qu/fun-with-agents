// Opens an existing session in its own process, as the build that runs, and
// kills that process with SIGKILL at a chosen point of replacing another
// build's `/self` (design 16, X2). Killing is the only way a test stops a
// component (design 13).
//
// usage: node upgrade-driver.ts <directory> <config file> <die-at>
// `die-at` is `replacing`, before the workspace is changed, or `replaced`,
// when the workspace holds the new mounts and no record of it has been made.

import { readFileSync } from 'node:fs';
import process from 'node:process';
import { none } from '@fwa/core';
import { openNodeSession, silentTelemetry } from '@fwa/host-node';
import { hostUnderTest } from '@fwa/host-node/testing';
import { scriptedProvider } from '../scripted/scripted.ts';

const [directory, configFile, dieAt] = process.argv.slice(2);
if (directory === undefined || configFile === undefined || (dieAt !== 'replacing' && dieAt !== 'replaced')) {
  throw new Error('usage: upgrade-driver <directory> <config file> replacing|replaced');
}

/** The point an operator's line marks, if it marks one. */
function pointOf(line: string): string {
  if (line.startsWith('self: replacing ')) return 'replacing';
  if (line.startsWith('self: /self and /tools now hold ')) return 'replaced';
  return 'other';
}

await openNodeSession({
  host: hostUnderTest(),
  directory,
  session: 'test',
  configText: readFileSync(configFile, 'utf8'),
  environment: {},
  fetch: async () => {
    throw new Error('offline');
  },
  providers: [scriptedProvider('anthropic', []).provider],
  // The points are the warnings the open logs as it replaces the mounts; the process dies at the one asked for.
  telemetry: {
    emit: (signal) => {
      if (signal.kind !== 'Log') return;
      process.stderr.write(`${signal.message}\n`);
      if (pointOf(signal.message) === dieAt) process.kill(process.pid, 'SIGKILL');
    },
    read: (query) => silentTelemetry.read(query),
  },
  notify: () => undefined,
  evaluation: none,
});
// The session opened without reaching the point: say so, and leave no process behind.
process.stderr.write(`the session opened without reaching "${dieAt}"\n`);
process.exit(1);
