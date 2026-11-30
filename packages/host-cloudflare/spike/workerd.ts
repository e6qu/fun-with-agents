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
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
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

export interface Running {
  readonly origin: string;
  readonly process: ChildProcess;
  /** What the runtime wrote to its error stream so far. */
  readonly errors: () => string;
  /** Ends the runtime the only way a spike ends anything: by killing it. */
  readonly kill: () => Promise<void>;
}

/**
 * Starts `workerd serve` on a configuration whose one socket is named `http`
 * and listens on a port the system picks. Resolves when the socket is open.
 */
export async function serve(directory: string, config: string): Promise<Running> {
  const file = join(directory, 'config.capnp');
  writeFileSync(file, config);
  // The fourth descriptor is where the runtime reports the port it was given.
  const child = spawn(workerdBinary(), ['serve', '--experimental', '--control-fd=3', '--socket-addr=http=127.0.0.1:0', file], {
    cwd: directory,
    stdio: ['ignore', 'inherit', 'pipe', 'pipe'],
  });
  let errors = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    errors += chunk.toString();
  });
  const control = child.stdio[3];
  if (!(control instanceof Readable)) throw new Error('no control channel');
  const port = await new Promise<number>((resolve, reject) => {
    const lines = createInterface({ input: control });
    lines.on('line', (line) => {
      const event: unknown = JSON.parse(line);
      if (typeof event === 'object' && event !== null && 'event' in event && event.event === 'listen' && 'port' in event && typeof event.port === 'number') resolve(event.port);
    });
    child.once('exit', (code, signal) => reject(new Error(`workerd ended before it listened (code ${code}, signal ${signal}):\n${errors}`)));
  });
  return {
    origin: `http://127.0.0.1:${port}`,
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

/** Resident memory of a process in bytes, from the kernel's accounting. Linux only. */
export async function residentBytes(pid: number): Promise<number> {
  const { readFileSync } = await import('node:fs');
  const status = readFileSync(`/proc/${pid}/status`, 'utf8');
  const match = /^VmRSS:\s+(\d+) kB$/m.exec(status);
  if (match === null || match[1] === undefined) throw new Error('no VmRSS line');
  return Number(match[1]) * 1024;
}

export function mib(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}
