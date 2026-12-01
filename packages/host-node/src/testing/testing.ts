// For tests only. The same test files run on Node and on Deno, started by each
// runtime's own test runner and not by one of this package's entry points, so
// nothing has said which runtime this is. Here, and nowhere else, the runtime
// is asked. No module outside a test may import this one.

import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { none } from '@fwa/core';
import { fileURLToPath } from 'node:url';
import { deno } from '../hosts/deno-api.ts';
import { denoAgentPermissions, denoHost } from '../hosts/deno-host.ts';
import { nodeHost } from '../hosts/node-host.ts';
import type { RuntimeHost } from '../hosts/runtime-host.ts';

const onDeno = 'Deno' in globalThis;
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

export function hostUnderTest(): RuntimeHost {
  return onDeno ? denoHost() : nodeHost();
}

/**
 * How a test starts a module as another agent process on the runtime under
 * test. On Deno it gets what the launcher gives the agent for a session in
 * `sessionDirectory`, with no host to connect to and no secret to read: no
 * test reaches the network.
 */
export function agentProcess(module: string, args: readonly string[], sessionDirectory: string, configFile: string): { readonly command: string; readonly args: readonly string[] } {
  if (!onDeno) return { command: process.execPath, args: ['--no-warnings', module, ...args] };
  const permissions = denoAgentPermissions({ repository, configFile, sessionDirectory, egressHosts: [], secretVariables: [], serving: none });
  return { command: deno().execPath(), args: ['run', ...permissions, module, ...args] };
}
