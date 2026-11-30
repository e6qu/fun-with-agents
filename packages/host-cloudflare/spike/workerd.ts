// Shared by the spikes for the Cloudflare assumptions (section 15: V1, V2,
// V10). Each spike bundles a Worker, writes a `workerd` configuration for it
// into a temporary directory, starts the local `workerd` binary that the
// `workerd` package brings, and talks to it over the loopback interface only.
//
// Local `workerd` is the open-source runtime, not the platform. It runs the
// same JavaScript engine and the same Durable Object SQLite code, but it does
// not enforce the platform's script size, CPU time, memory or startup limits,
// and its storage is a file on this machine. Each spike says which of its
// findings that leaves open.

import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);

/** The path of the `workerd` binary for this machine, as the package resolves it. */
export function workerdBinary(): string {
  const loaded: unknown = require('workerd');
  if (typeof loaded === 'object' && loaded !== null && 'default' in loaded && typeof loaded.default === 'string') return loaded.default;
  throw new Error('the workerd package did not give the path of its binary');
}

/** The newest compatibility date the installed `workerd` accepts. */
export function compatibilityDate(): string {
  const loaded: unknown = require('workerd');
  if (typeof loaded === 'object' && loaded !== null && 'compatibilityDate' in loaded && typeof loaded.compatibilityDate === 'string') return loaded.compatibilityDate;
  throw new Error('the workerd package did not give its compatibility date');
}

export function scratchDirectory(name: string): string {
  return mkdtempSync(join(tmpdir(), `fwa-${name}-`));
}

/** Bundles a Worker's entry module into one ES module. Imports named in `external` stay as imports of configured modules. */
export async function bundleWorker(entry: string, external: readonly string[]): Promise<Uint8Array> {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    minify: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2023',
    logLevel: 'silent',
    conditions: ['workerd', 'worker', 'browser'],
    mainFields: ['module', 'main'],
    external: [...external, 'cloudflare:*', 'node:*'],
  });
  const output = result.outputFiles[0];
  if (output === undefined) throw new Error(`bundling ${entry} produced nothing`);
  return output.contents;
}

/** A module of the workspace Worker other than its entry: compiled WebAssembly, bytes, or another ES module. */
export interface FacetModule {
  readonly name: string;
  readonly kind: 'wasm' | 'data' | 'esModule';
}

/**
 * The entry module of the outer Worker of the facet form, and the module list
 * for its configuration. The entry imports the workspace Worker's bundle as
 * text and its other modules as the platform loaded them, and hands them to
 * `facet-host.ts`, which gives them to the Worker loader together with the
 * workspace Worker's compatibility flags.
 */
export function facetEntry(modules: readonly FacetModule[], workspaceFlags: readonly string[]): { readonly entry: string; readonly configModules: string } {
  // The outer Worker must not run the workspace's ES modules itself, so it holds them as text under another name.
  const held = (module: FacetModule): string => (module.kind === 'esModule' ? `${module.name}.txt` : module.name);
  const imports = modules.map((module, index) => `import m${index} from './${held(module)}';`).join('\n');
  // Bytes are named as such for the loader; a compiled module and the text of an ES module are passed as they are.
  const passed = modules.map((module, index) => `${JSON.stringify(module.name)}: ${module.kind === 'data' ? `{ data: m${index} }` : `m${index}`}`).join(', ');
  const entry = `import { facetHost } from './facet-host.js';
import code from './worker.txt';
${imports}
const made = facetHost(${JSON.stringify(compatibilityDate())}, ${JSON.stringify(workspaceFlags)}, { 'worker.js': code, ${passed} });
export const Host = made.Host;
export default made.handler;
`;
  const configModules = [
    '(name = "outer.js", esModule = embed "outer.js")',
    '(name = "facet-host.js", esModule = embed "facet-host.js")',
    '(name = "worker.txt", text = embed "worker.js")',
    ...modules.map((module) => `(name = ${JSON.stringify(held(module))}, ${module.kind === 'esModule' ? 'text' : module.kind} = embed ${JSON.stringify(module.name)})`),
  ].join(',\n    ');
  return { entry, configModules };
}

export interface Running {
  /** The origin of the socket named `http`. */
  readonly origin: string;
  /** The origin of every socket asked for, by name. */
  readonly origins: { readonly [socket: string]: string };
  readonly process: ChildProcess;
  /** What the runtime wrote to its error stream so far. */
  readonly errors: () => string;
  /** Ends the runtime the only way a spike ends anything: by killing it. */
  readonly kill: () => Promise<void>;
}

/**
 * Starts `workerd serve` on a configuration with the named sockets, each on a
 * port the system picks. There is always one named `http`. Resolves when all
 * of them are open.
 */
export async function serve(directory: string, config: string, sockets: readonly string[] = ['http']): Promise<Running> {
  const file = join(directory, 'config.capnp');
  writeFileSync(file, config);
  // The fourth descriptor is where the runtime reports the ports it was given.
  const child = spawn(workerdBinary(), ['serve', '--experimental', '--control-fd=3', ...sockets.map((name) => `--socket-addr=${name}=127.0.0.1:0`), file], {
    cwd: directory,
    stdio: ['ignore', 'inherit', 'pipe', 'pipe'],
  });
  let errors = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    errors += chunk.toString();
  });
  const control = child.stdio[3];
  if (!(control instanceof Readable)) throw new Error('no control channel');
  const origins: { [socket: string]: string } = {};
  await new Promise<void>((resolve, reject) => {
    const lines = createInterface({ input: control });
    lines.on('line', (line) => {
      const event: unknown = JSON.parse(line);
      if (typeof event !== 'object' || event === null || !('event' in event) || event.event !== 'listen') return;
      if (!('socket' in event) || typeof event.socket !== 'string' || !('port' in event) || typeof event.port !== 'number') return;
      origins[event.socket] = `http://127.0.0.1:${event.port}`;
      if (sockets.every((name) => name in origins)) resolve();
    });
    child.once('exit', (code, signal) => reject(new Error(`workerd ended before it listened (code ${code}, signal ${signal}):\n${errors}`)));
  });
  const origin = origins['http'];
  if (origin === undefined) throw new Error('no socket named http');
  return {
    origin,
    origins,
    process: child,
    errors: () => errors,
    kill: () =>
      new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once('exit', () => resolve());
        child.kill('SIGKILL');
      }),
  };
}

export interface ProcessUsage {
  /** Resident memory now and the most it has been, in bytes, from the kernel's accounting. */
  readonly residentBytes: number;
  readonly peakResidentBytes: number;
  /** Processor time used so far, user and system, in milliseconds. */
  readonly cpuMs: number;
}

/** What a process has used. Linux only: it reads `/proc`. */
export function processUsage(pid: number): ProcessUsage {
  const status = readFileSync(`/proc/${pid}/status`, 'utf8');
  const kilobytes = (name: string): number => {
    const match = new RegExp(`^${name}:\\s+(\\d+) kB$`, 'm').exec(status);
    if (match === null || match[1] === undefined) throw new Error(`no ${name} line`);
    return Number(match[1]) * 1024;
  };
  // The fields after the command name, which may itself hold spaces: user and system time are the 12th and 13th.
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const ticks = Number(fields[11]) + Number(fields[12]);
  if (!Number.isFinite(ticks)) throw new Error('no processor time');
  // The kernel reports these in ticks of 10 ms.
  return { residentBytes: kilobytes('VmRSS'), peakResidentBytes: kilobytes('VmHWM'), cpuMs: ticks * 10 };
}

/** The size of bytes after gzip at its strongest setting. */
export function gzippedBytes(bytes: Uint8Array): number {
  return gzipSync(bytes, { level: 9 }).length;
}

export function mib(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}
