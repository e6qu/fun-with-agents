// What both entry modules of a named sandbox's process share: its arguments,
// and that a process that cannot serve ends and says why in its log.

import process from 'node:process';
import type { RuntimeHost } from '../hosts/runtime-host.ts';
import { sandboxPaths } from './sandbox-protocol.ts';
import { runSandboxProcess } from './sandbox-process.ts';

export function runSandboxEntry(host: RuntimeHost): void {
  const [sandboxes, name] = process.argv.slice(2);
  if (sandboxes === undefined || name === undefined) {
    process.stderr.write('usage: sandbox-node.ts <sandboxes directory> <name>\n');
    process.exit(2);
  }
  runSandboxProcess(host, sandboxPaths(sandboxes, name), sandboxes).catch((cause: unknown) => {
    process.stderr.write(`${new Date().toISOString()} the sandbox process ends: ${cause instanceof Error ? cause.message : String(cause)}\n`);
    process.exit(1);
  });
}
