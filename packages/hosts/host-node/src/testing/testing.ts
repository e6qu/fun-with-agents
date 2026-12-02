// For tests only. The same test files run on Node and on Deno, started by each
// runtime's own test runner and not by one of this package's entry points, so
// nothing has said which runtime this is. Here, and nowhere else, the runtime
// is asked. No module outside a test may import this one.

import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { none } from '@fwa/core';
import { fileURLToPath } from 'node:url';
import { deno } from '../hosts/deno-api.ts';
import { NO_REMOTE_CODE, denoAgentPermissions, denoHost } from '../hosts/deno-host.ts';
import { nodeHost } from '../hosts/node-host.ts';
import type { RuntimeHost } from '../hosts/runtime-host.ts';

export { letGoOfSessionDirectory } from '../session/session-lock.ts';

const onDeno = 'Deno' in globalThis;
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');

export function hostUnderTest(): RuntimeHost {
  return onDeno ? denoHost() : nodeHost();
}

/**
 * How a test starts a module that makes named sandboxes under `root`, starts
 * their processes and opens sessions in them (section 28). On Deno it gets
 * what an agent is given, with `root` in place of a session directory, and
 * the sockets of the sandboxes it will use: Deno grants a Unix-domain socket
 * by its exact path only, so a test process cannot be given them in advance.
 */
export function sandboxDriverProcess(module: string, args: readonly string[], root: string, sockets: readonly string[]): { readonly command: string; readonly args: readonly string[] } {
  if (!onDeno) return { command: process.execPath, args: ['--no-warnings', module, ...args] };
  const permissions = [
    '--no-prompt',
    ...NO_REMOTE_CODE,
    `--allow-read=${repository},${root}`,
    `--allow-write=${root}`,
    `--allow-run=${deno().execPath()},git`,
    '--allow-env=NODE_V8_COVERAGE',
    `--allow-net=${sockets.map((socket) => `unix:${socket}`).join(',')}`,
    '--allow-sys=uid',
  ];
  return { command: deno().execPath(), args: ['run', ...permissions, module, ...args] };
}

/**
 * How a test starts a module as another agent process on the runtime under
 * test. On Deno it gets what the launcher gives the agent for a session in
 * `sessionDirectory`, with no host to connect to and no secret to read: no
 * test reaches the network.
 */
export function agentProcess(module: string, args: readonly string[], sessionDirectory: string, configFile: string): { readonly command: string; readonly args: readonly string[] } {
  if (!onDeno) return { command: process.execPath, args: ['--no-warnings', module, ...args] };
  const permissions = denoAgentPermissions({ repository, configFile, inputFiles: [], sessionDirectory, egressHosts: [], secretVariables: [], serving: none, sandbox: none, turnEndCommand: none });
  return { command: deno().execPath(), args: ['run', ...permissions, module, ...args] };
}
