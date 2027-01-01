// Starts the command line on Deno with the narrowest permissions it runs with.
// Those depend on the configuration (the hosts its egress rules name, the
// variables that hold its secrets) and on where the session lives, so they are
// worked out here and not typed by hand:
//
//   deno run --no-prompt --allow-read=<file> --allow-run=<path of deno> packages/hosts/host-node/src/cli/deno-launch.ts run|chat|log|serve|record|records|decisions|import|diff|export|turns|rewind --config <file> --dir <session directory> ...
//
// This process needs only to read the configuration and its hooks file and to start the
// runtime's own binary, as the permissions above say. It does nothing else: it
// starts `cli-deno.ts` with the same arguments and ends with its exit code.
//
// `fwa policy --config <file>` (30.7) is given the configuration and hooks file to read
// and nothing else. `fwa sandbox ...` (section 28) is launched the same way;
// for `sandbox list` this process must also be allowed to read the directory
// of sandboxes, to find their sockets. `sandbox verify` is given the same as the others, with the
// configuration it reads, and starts Deno for the realm it checks.
// `fwa logs`, `traces` and `metrics` (31) read the directory they are given and
// nothing else.

import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { none, some } from '@fwa/core';
import type { Config } from '@fwa/runtime';
import { inputFilesOf, parseCommandLine } from './cli-main.ts';
import { parsedArguments } from './usage.ts';
import { deno } from '../hosts/deno-api.ts';
import { denoAgentAccess, denoAgentPermissions, denoPolicyPermissions, denoSandboxCommandPermissions, denoSignalsPermissions, withHostPaths } from '../hosts/deno-host.ts';
import { parseSignalsLine } from './cli-signals.ts';
import type { SignalsCommand } from './cli-signals.ts';
import { sandboxPaths } from '../sandbox/sandbox-paths.ts';
import { sandboxNameProblem } from '../sandbox/pure/sandbox-rules.ts';
import { readPolicyConfig } from './cli-policy.ts';

const here = dirname(fileURLToPath(import.meta.url));

// The launcher must itself be allowed to read any external hooks. Grant
// the child only the file the parser actually loaded, never its parent.
function hookFiles(config: Config): string[] {
  return config.hooksFile.kind === 'File' ? [config.hooksFile.path] : [];
}

/** The permissions of a command line that only prints its usage: none. */
const NOTHING: readonly string[] = ['--no-prompt'];

/**
 * The permissions of `fwa sandbox` (section 28). For `list`, the sockets are
 * those of the sandboxes in the directory, which this launcher must be
 * allowed to read to find them.
 */
function sandboxPermissions(): readonly string[] {
  const parsed = parsedArguments(() =>
    parseArgs({ args: process.argv.slice(3), allowPositionals: true, options: { help: { type: 'boolean', short: 'h' }, sandboxes: { type: 'string' }, workspaces: { type: 'string' }, config: { type: 'string' } } }),
  );
  // The command line itself says what is wrong with arguments it does not take, and prints its usage; it needs nothing to do so.
  if (!parsed.ok) return NOTHING;
  const { values, positionals } = parsed.value;
  const directory = process.argv[2] === 'workspace' ? values.workspaces : values.sandboxes;
  if (values.help === true || directory === undefined) return NOTHING;
  const [command, name] = positionals;
  const sandboxes = resolve(directory);
  const names = command === 'list' ? (existsSync(sandboxes) ? readdirSync(sandboxes) : []) : name === undefined ? [] : [name];
  // Only names of sandboxes: anything else in the directory, or a name that would reach out of it, is granted nothing.
  const sockets = names.filter((entry) => sandboxNameProblem(entry).kind === 'None').map((entry) => sandboxPaths(sandboxes, entry).socket);
  const permissions = denoSandboxCommandPermissions(resolve(here, '../../../../..'), sandboxes, values.config === undefined ? none : some(resolve(values.config)), sockets);
  return (command === 'verify' || (process.argv[2] === 'workspace' && command === 'create')) && values.config !== undefined ? withHostPaths(permissions, hookFiles(readPolicyConfig(values.config)), []) : permissions;
}

/** The permissions of `fwa logs`, `traces` or `metrics`: reading the directory of signal files given. */
function signalsPermissions(command: SignalsCommand): readonly string[] {
  const parsed = parseSignalsLine(command, process.argv.slice(3));
  // The command line says what is wrong with its arguments, and needs nothing to do so.
  if (!parsed.ok) return NOTHING;
  return denoSignalsPermissions(resolve(here, '../../../../..'), resolve(parsed.line.directory));
}

/** The permissions of `fwa policy` (30.7): it reads the configuration and its hooks file. */
function policyPermissions(): readonly string[] {
  const parsed = parsedArguments(() => parseArgs({ args: process.argv.slice(3), allowPositionals: true, options: { help: { type: 'boolean', short: 'h' }, config: { type: 'string' } } }));
  if (!parsed.ok || parsed.value.values.help === true || parsed.value.values.config === undefined) return NOTHING;
  const file = resolve(parsed.value.values.config);
  return withHostPaths(denoPolicyPermissions(file), hookFiles(readPolicyConfig(file)), []);
}

function sessionPermissions(staging: string): readonly string[] {
  const parsed = parseCommandLine(process.argv.slice(2));
  // Asked for the usage, or given a command line it does not take: the command line prints the usage, with the
  // reason, as it does on Node, and needs nothing to do so.
  if (parsed.kind !== 'Line') return NOTHING;
  const line = parsed.line;
  if (line.local) throw new Error('--local needs the Node host');
  const config = readPolicyConfig(line.config);
  // `serve` is given the one address it was told to listen on and the variable that holds its token; nothing else is.
  const serving = line.command === 'serve' ? some({ listen: line.serve.listen, tokenVariable: line.serve.tokenEnv }) : none;
  const place = line.sandbox.kind === 'Some' ? some(sandboxPaths(resolve(line.sandbox.value.sandboxes), line.sandbox.value.name)) : none;
  const permissions = denoAgentPermissions(denoAgentAccess(config, line.config, [...inputFilesOf(line), ...hookFiles(config)], line.directory, serving, place.kind === 'Some' ? some({ directory: place.value.directory, socket: place.value.socket }) : none));
  if (!('project' in line)) return permissions;
  // `import` reads the directory it names, `export` writes the file or directory it names (30.1); nothing else of the user's.
  const asked = line.project;
  switch (asked.kind) {
    case 'Import':
      return withHostPaths(permissions, [resolve(asked.from)], []);
    case 'ExportPatch':
    case 'ExportPiSession': {
      // Read back just these two names. Publication needs no access to
      // any other entry in the output directory.
      const file = resolve(asked.file);
      const paths = [file, resolve(dirname(file), `.fwa-export-${staging}`)];
      return withHostPaths(permissions, paths, paths);
    }
    case 'ExportTo':
      return withHostPaths(permissions, [resolve(asked.directory)], [resolve(asked.directory)]);
    case 'Diff':
    case 'Turns':
    case 'Rewind':
      return permissions;
  }
}

async function launch(): Promise<number> {
  const command = process.argv[2];
  const staging = randomUUID();
  const permissions =
    command === 'sandbox' || command === 'workspace'
      ? sandboxPermissions()
      : command === 'policy'
        ? policyPermissions()
        : command === 'logs' || command === 'traces' || command === 'metrics'
          ? signalsPermissions(command)
          : sessionPermissions(staging);
  const internal = command === 'export' ? [`--staging-id=${staging}`] : [];
  const args = ['run', ...permissions, resolve(here, 'cli-deno.ts'), ...internal, ...process.argv.slice(2)];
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
