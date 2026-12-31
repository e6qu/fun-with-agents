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
import type { ObservabilityConfig } from '@fwa/runtime';

export { projectCommand } from '../cli/cli-project.ts';
export { letGoOfSessionDirectory } from '../session/session-lock.ts';

const onDeno = 'Deno' in globalThis;
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');

/**
 * The observability settings a test's sandbox or relay is made with: every
 * signal, at every level, in `signals` under the directory of what writes
 * them, as the shipped configuration has it.
 */
export const TEST_OBSERVABILITY: ObservabilityConfig = {
  directory: 'signals',
  levels: { cli: 'debug', session: 'debug', provider: 'debug', egress: 'debug', relay: 'debug', realm: 'debug', sandbox: 'debug', server: 'debug', decisions: 'debug', store: 'debug', evals: 'debug', host: 'debug' },
  signals: { logs: 'on', traces: 'on', metrics: 'on' },
  maxFileBytes: 16_777_216,
  maxFiles: 8,
};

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
 * test reaches the network. The test configurations write their signals to
 * `signals` under the session directory, as `TEST_OBSERVABILITY` does.
 */
export function agentProcess(module: string, args: readonly string[], sessionDirectory: string, configFile: string): { readonly command: string; readonly args: readonly string[] } {
  return agentProcessReaching(module, args, sessionDirectory, configFile, []);
}

/**
 * `agentProcess`, for a process that must also connect to the loopback
 * addresses (`host:port`) in `connects`: the evaluation harness's relay, which
 * answers a run's model calls and counts them (W3).
 */
export function agentProcessReaching(
  module: string,
  args: readonly string[],
  sessionDirectory: string,
  configFile: string,
  connects: readonly string[],
): { readonly command: string; readonly args: readonly string[] } {
  if (!onDeno) return { command: process.execPath, args: ['--no-warnings', module, ...args] };
  const permissions = denoAgentPermissions({ repository, configFile, inputFiles: [], sessionDirectory, signalDirectory: resolve(sessionDirectory, TEST_OBSERVABILITY.directory), egressHosts: [], secretVariables: [], serving: none, sandbox: none, turnEndCommand: none });
  // With no egress host, no address to serve and no sandbox, the permissions above let the process connect to nothing.
  const net = connects.length === 0 ? [] : [`--allow-net=${connects.join(',')}`];
  return { command: deno().execPath(), args: ['run', ...permissions, ...net, module, ...args] };
}
export { freePort } from './free-port.ts';
