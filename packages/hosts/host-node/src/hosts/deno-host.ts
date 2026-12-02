// The Deno runtime (P3): the realm is a child process under Deno's permission
// model (7.3, section 11), and the agent itself can run under it too.

import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { none, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import type { Config } from '@fwa/runtime';
import { deno } from './deno-api.ts';
import type { RuntimeHost } from './runtime-host.ts';
import { sandboxPaths } from '../sandbox/sandbox-paths.ts';
import { signalDirectory } from '../observability/process-signals.ts';

const here = dirname(fileURLToPath(import.meta.url));

/**
 * The hosts Deno fetches code from without being asked to allow it. A process
 * with no network permission can still import a module from any of them, which
 * is a request to that host. Denied by name, so the realm can see that they are.
 */
export const DENO_IMPORT_HOSTS: readonly string[] = [
  'deno.land:443',
  'jsr.io:443',
  'esm.sh:443',
  'raw.esm.sh:443',
  'cdn.jsdelivr.net:443',
  'raw.githubusercontent.com:443',
  'gist.githubusercontent.com:443',
];

/** Deno separates the entries of a permission list with commas and has no way to write one inside an entry. */
function listed(paths: readonly string[]): string {
  for (const path of paths) {
    if (path.includes(',')) throw new Error(`Deno cannot be given a permission for a path that contains a comma: ${path}`);
  }
  return paths.join(',');
}

/**
 * Where the realm's runtime keeps its own files: compiled code, and what
 * `localStorage` and the Cache API hold, which need no permission. One per
 * workspace, so nothing a realm stores is seen by another workspace's realm,
 * and beside the database directory, not inside it: the realm may write
 * anywhere in that directory, and it must not be able to rewrite the compiled
 * code the runtime will load next time.
 */
export function realmRuntimeDirectory(database: string): string {
  return `${dirname(database)}.runtime`;
}

/**
 * Module loading that needs the network is off for every Deno process this
 * package starts. Both flags are needed: `--deny-import` with no host list
 * leaves the hosts above allowed, and `--no-remote` alone is not something the
 * realm can see from inside. Packages come only from the `node_modules`
 * directory already on disk, stated here and not left to what Deno infers from
 * the files it finds: a `npm:` specifier that is not there fails without a
 * request, where otherwise Deno would ask the registry for it.
 */
export const NO_REMOTE_CODE: readonly string[] = ['--no-remote', '--node-modules-dir=manual', `--deny-import=${DENO_IMPORT_HOSTS.join(',')}`];

/** What `fwa policy` may do on Deno (30.7): read the configuration it reports on, and nothing else. */
export function denoPolicyPermissions(configFile: string): readonly string[] {
  return ['--no-prompt', ...NO_REMOTE_CODE, `--allow-read=${listed([configFile])}`];
}

/**
 * What `fwa sandbox` may do on Deno (section 28): read this checkout, the
 * configuration a sandbox is made with and the directory sandboxes are in,
 * write that directory, start Deno for a sandbox's process, and reach the
 * sockets of the sandboxes it names.
 */
export function denoSandboxCommandPermissions(repository: string, sandboxes: string, configFile: Option<string>, sockets: readonly string[]): readonly string[] {
  return [
    '--no-prompt',
    ...NO_REMOTE_CODE,
    `--allow-read=${listed([repository, sandboxes, ...(configFile.kind === 'Some' ? [configFile.value] : [])])}`,
    `--allow-write=${listed([sandboxes])}`,
    `--allow-run=${listed([deno().execPath()])}`,
    ...(sockets.length === 0 ? [] : [`--allow-net=${listed(sockets.map((socket) => `unix:${socket}`))}`]),
    '--allow-env=NODE_V8_COVERAGE',
    // Its user's id, to check that a sandbox's directory is that user's alone before its socket is believed (C1).
    '--allow-sys=uid',
  ];
}

/**
 * What `fwa logs`, `fwa traces` and `fwa metrics` may do on Deno (31): read
 * this checkout and the one directory of signal files they were given.
 */
export function denoSignalsPermissions(repository: string, signals: string): readonly string[] {
  return ['--no-prompt', ...NO_REMOTE_CODE, `--allow-read=${listed([repository, signals])}`];
}

/**
 * What a named sandbox's process may do on Deno (section 28): read this
 * checkout and its sandbox's directory, write that directory, start Deno for
 * its realm, and listen on its socket, which is its only network.
 */
export function denoSandboxPermissions(repository: string, sandboxDirectory: string, socket: string, signals: string): readonly string[] {
  return [
    '--no-prompt',
    ...NO_REMOTE_CODE,
    // Its signal directory (31) is under its directory unless it was configured elsewhere; it reads it for `self_traces`.
    `--allow-read=${listed([repository, sandboxDirectory, signals])}`,
    `--allow-write=${listed([sandboxDirectory, signals])}`,
    `--allow-run=${listed([deno().execPath()])}`,
    `--allow-net=${listed([`unix:${socket}`])}`,
    // Read by Deno's own code each time a child process is started.
    '--allow-env=NODE_V8_COVERAGE',
    // Its user's id, to check that the directory it serves is that user's alone (C1).
    '--allow-sys=uid',
  ];
}

export function denoHost(): RuntimeHost {
  return {
    name: 'deno',
    binary: deno().execPath(),
    realmModule: resolve(here, '../realm/realm-deno.ts'),
    // Nothing is allowed but reading the executors' files and the database directory, and writing
    // the database directory. Deno reads the realm's own modules itself, outside the permission model,
    // so the code is not readable by what runs in the realm. Each denial is stated, not left to the
    // absence of a grant: a stated denial cannot be lifted later and the realm can see it (S6).
    confinement: (realm) => {
      const directory = dirname(realm.database);
      const binaries = [
        realm.quickjsWasm,
        ...realm.wasiTools.map((tool) => tool.wasm),
        ...(realm.python.kind === 'Pyodide' ? [realm.python.wasm, realm.python.stdlib, realm.python.lock] : []),
        // The TypeScript indexer's compiler is read as text and run inside QuickJS (22.7).
        ...(realm.typescript.kind === 'Compiler' ? [realm.typescript.source, ...realm.typescript.libraries] : []),
      ];
      return [
        'run',
        '--no-prompt',
        ...NO_REMOTE_CODE,
        '--deny-net',
        '--deny-run',
        '--deny-ffi',
        '--deny-env',
        '--deny-sys',
        `--allow-read=${listed([directory, ...binaries])}`,
        `--allow-write=${listed([directory])}`,
        // As on Node: no eval and no Function from text, so a program out of Pyodide leaves no code behind (H1).
        '--v8-flags=--disallow-code-generation-from-strings',
      ];
    },
    // No secret, and nothing inherited. The realm cannot read even these two: its environment is denied to it.
    environment: (realm) => ({ DENO_DIR: realmRuntimeDirectory(realm.database), DENO_NO_UPDATE_CHECK: '1' }),
    // Deno's own way of starting a program: it hands the environment on without this process
    // having to be allowed to read it, which Node's interface on Deno cannot do.
    commit: (repository) => {
      const command = new (deno().Command)('git', { args: ['rev-parse', 'HEAD'], cwd: repository, stdin: 'null', stdout: 'piped', stderr: 'null' });
      try {
        const output = command.outputSync();
        return output.success ? some(new TextDecoder().decode(output.stdout).trim()) : none;
      } catch (cause) {
        // No such program is the same as no checkout. A refusal by the permission model is a
        // fault in how the agent was started, and is not hidden.
        if (cause instanceof Error && cause.name === 'NotFound') return none;
        throw cause;
      }
    },
    sandboxProcess: (sandboxes, name, signals) => {
      const paths = sandboxPaths(sandboxes, name);
      return {
        command: deno().execPath(),
        args: ['run', ...denoSandboxPermissions(resolve(here, '../../../../..'), paths.directory, paths.socket, signals), resolve(here, '../sandbox/sandbox-deno.ts'), sandboxes, name],
        env: { DENO_DIR: join(paths.directory, 'process.runtime'), DENO_NO_UPDATE_CHECK: '1' },
      };
    },
  };
}

/** What the agent's own process needs on Deno. Everything else stays denied. */
export interface DenoAgentAccess {
  /** The repository: the agent reads its own source, its documents and the executors' binaries from it. */
  readonly repository: string;
  readonly configFile: string;
  /** The files the command line names for the process to read besides the configuration: \`run\`'s goal and schema (30.4, 30.5), and the images to send (PJ3). */
  readonly inputFiles: readonly string[];
  /** The session directory: the event store, the project memory and the workspace database. */
  readonly sessionDirectory: string;
  /** Where the session writes its signals (31): under the session directory unless configured elsewhere. */
  readonly signalDirectory: string;
  /** The hosts the egress rules name. The proxy's transport is the only code that connects (E1), and only over HTTPS. */
  readonly egressHosts: readonly string[];
  /** The environment variables the configuration names as holding secrets (24.4). */
  readonly secretVariables: readonly string[];
  /** For `serve` (21.4): the one address it listens on, as `host:port`, and the variable that holds the client token. */
  readonly serving: Option<Serving>;
  /** For a session in a named sandbox (section 28): the sandbox's directory, and its socket, the one thing in it the agent connects to. */
  readonly sandbox: Option<SandboxAccess>;
  /** The program the configuration's turn-end notice runs, if it runs one (30.3). */
  readonly turnEndCommand: Option<string>;
}

export interface SandboxAccess {
  readonly directory: string;
  readonly socket: string;
}

export interface Serving {
  readonly listen: string;
  readonly tokenVariable: string;
}

/**
 * Adds to an agent process's permissions the user's paths that `fwa import`
 * reads and `fwa export` writes (30.1). Those commands alone are given them,
 * and only the paths named on their command line.
 */
export function withHostPaths(permissions: readonly string[], read: readonly string[], write: readonly string[]): readonly string[] {
  const widen = (flag: string, paths: readonly string[]): string => (paths.length === 0 ? flag : `${flag},${listed(paths)}`);
  return permissions.map((flag) => (flag.startsWith('--allow-read=') ? widen(flag, read) : flag.startsWith('--allow-write=') ? widen(flag, write) : flag));
}

/**
 * What a configuration lets the agent reach. A request the egress rules would
 * refuse cannot leave the process either: the hosts in the rules are the only
 * ones the runtime will connect to.
 */
export function denoAgentAccess(
  config: Config,
  configFile: string,
  inputFiles: readonly string[],
  sessionDirectory: string,
  serving: Option<Serving>,
  sandbox: Option<SandboxAccess>,
): DenoAgentAccess {
  return {
    serving,
    sandbox,
    turnEndCommand: config.turnEndNotice.kind === 'Command' ? some(config.turnEndNotice.argv[0]) : none,
    repository: resolve(here, '../../../../..'),
    configFile: resolve(configFile),
    inputFiles: inputFiles.map((file) => resolve(file)),
    sessionDirectory: resolve(sessionDirectory),
    signalDirectory: signalDirectory(config.observability, resolve(sessionDirectory)),
    egressHosts: [...new Set(config.egress.rules.map((rule) => String(rule.host)))],
    secretVariables: [...new Set(config.secrets.names.map((entry) => entry.variable))],
  };
}

/**
 * The narrowest permissions the agent's own process runs with on Deno, for
 * `deno run <these> cli-deno.ts ...`. They limit what the agent's code can do
 * by mistake, not what it could do on purpose: a process that may start the
 * runtime's binary can start it with any permission. The realm, which holds
 * the model's code, cannot start anything.
 */
export function denoAgentPermissions(access: DenoAgentAccess): readonly string[] {
  const sandbox = access.sandbox.kind === 'Some' ? [access.sandbox.value] : [];
  const net = [
    ...access.egressHosts.map((host) => `${host}:443`),
    ...(access.serving.kind === 'Some' ? [access.serving.value.listen] : []),
    // A named sandbox's socket: Deno counts connecting to one as network, and as reading and writing its path.
    ...sandbox.map((place) => `unix:${place.socket}`),
  ];
  return [
    '--no-prompt',
    ...NO_REMOTE_CODE,
    `--allow-read=${listed([access.repository, access.configFile, ...access.inputFiles, access.sessionDirectory, access.signalDirectory, ...sandbox.map((place) => place.directory)])}`,
    `--allow-write=${listed([access.sessionDirectory, access.signalDirectory, ...sandbox.map((place) => place.socket)])}`,
    // The realm is this same binary; `git` gives the commit in the agent's identity (section 16).
    // And the user's own turn-end notifier, when the configuration names one.
    `--allow-run=${listed([deno().execPath(), 'git', ...(access.turnEndCommand.kind === 'Some' ? [access.turnEndCommand.value] : [])])}`,
    // `NODE_V8_COVERAGE` is read by Deno's own code each time a child process is started.
    `--allow-env=${listed([...access.secretVariables, ...(access.serving.kind === 'Some' ? [access.serving.value.tokenVariable] : []), 'NODE_V8_COVERAGE'])}`,
    // Deno's network permission covers both connecting and listening: the egress hosts are connected to, the one address of `serve` is listened on.
    ...(net.length === 0 ? [] : [`--allow-net=${listed(net)}`]),
    // In a named sandbox: its user's id, to check that the sandbox's directory is that user's alone before joining (C1).
    ...(sandbox.length === 0 ? [] : ['--allow-sys=uid']),
  ];
}
