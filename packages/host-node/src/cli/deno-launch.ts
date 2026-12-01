// Starts the command line on Deno with the narrowest permissions it runs with.
// Those depend on the configuration (the hosts its egress rules name, the
// variables that hold its secrets) and on where the session lives, so they are
// worked out here and not typed by hand:
//
//   deno run --no-prompt --allow-read=<file> --allow-run=<path of deno> packages/host-node/src/cli/deno-launch.ts run|chat|log|serve|record|records|decisions --config <file> --dir <session directory> ...
//
// This process needs only to read the configuration file and to start the
// runtime's own binary, as the permissions above say. It does nothing else: it
// starts `cli-deno.ts` with the same arguments and ends with its exit code.
//
// `fwa sandbox ...` (section 28) is launched the same way; for `sandbox list` this
// process must also be allowed to read the directory of sandboxes, to find their
// sockets.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { none, some } from '@fwa/core';
import { describeConfigError, parseConfig } from '@fwa/runtime';
import { USAGE, parseCommandLine } from './cli-main.ts';
import { deno } from '../hosts/deno-api.ts';
import { denoAgentAccess, denoAgentPermissions, denoSandboxCommandPermissions } from '../hosts/deno-host.ts';
import { sandboxPaths } from '../sandbox/sandbox-paths.ts';
import { sandboxNameProblem } from '../sandbox/pure/sandbox-rules.ts';
import { nodeToolRegistry } from '../session/open-session.ts';

const here = dirname(fileURLToPath(import.meta.url));

/**
 * The permissions of `fwa sandbox` (section 28). For `list`, the sockets are
 * those of the sandboxes in the directory, which this launcher must be
 * allowed to read to find them.
 */
function sandboxPermissions(): readonly string[] {
  const { values, positionals } = parseArgs({ args: process.argv.slice(3), allowPositionals: true, options: { sandboxes: { type: 'string' }, config: { type: 'string' } } });
  const [command, name] = positionals;
  // The command line itself says what is wrong with arguments it does not take; it needs nothing to say so.
  if (values.sandboxes === undefined) return ['--no-prompt'];
  const sandboxes = resolve(values.sandboxes);
  const names = command === 'list' ? (existsSync(sandboxes) ? readdirSync(sandboxes) : []) : name === undefined ? [] : [name];
  // Only names of sandboxes: anything else in the directory, or a name that would reach out of it, is granted nothing.
  const sockets = names.filter((entry) => sandboxNameProblem(entry).kind === 'None').map((entry) => sandboxPaths(sandboxes, entry).socket);
  return denoSandboxCommandPermissions(resolve(here, '../../../..'), sandboxes, values.config === undefined ? none : some(resolve(values.config)), sockets);
}

function sessionPermissions(): readonly string[] | undefined {
  const line = parseCommandLine();
  if (line.kind === 'None') return undefined;
  const config = parseConfig(readFileSync(line.value.config, 'utf8'), nodeToolRegistry().descriptors);
  if (!config.ok) throw new Error(describeConfigError(config.error));
  const { command, listen, tokenEnv, sandbox } = line.value;
  // `serve` is given the one address it was told to listen on and the variable that holds its token; nothing else is.
  const serving = command === 'serve' && listen.kind === 'Some' && tokenEnv.kind === 'Some' ? some({ listen: listen.value, tokenVariable: tokenEnv.value }) : none;
  const place = sandbox.kind === 'Some' ? some(sandboxPaths(resolve(sandbox.value.sandboxes), sandbox.value.name)) : none;
  return denoAgentPermissions(denoAgentAccess(config.value, line.value.config, line.value.directory, serving, place.kind === 'Some' ? some({ directory: place.value.directory, socket: place.value.socket }) : none));
}

async function launch(): Promise<number> {
  const permissions = process.argv[2] === 'sandbox' ? sandboxPermissions() : sessionPermissions();
  if (permissions === undefined) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const args = ['run', ...permissions, resolve(here, 'cli-deno.ts'), ...process.argv.slice(2)];
  const child = new (deno().Command)(deno().execPath(), { args, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' }).spawn();
  // A signal sent to this process alone, as a service manager sends one to stop `serve`, is the command line's to handle.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) deno().addSignalListener(signal, () => child.kill(signal));
  const status = await child.status;
  // Killed by a signal: there is no exit code to pass on, and it did not succeed.
  return status.signal === null ? status.code : 1;
}

launch().then(
  (code) => process.exit(code),
  (cause: unknown) => {
    process.stderr.write(`${cause instanceof Error ? cause.message : String(cause)}\n`);
    process.exit(1);
  },
);
