// Running Workers in local `workerd`, the open-source runtime of the platform
// (Node-side). The host's tests and its local runs use it; nothing here is
// deployed, and nothing contacts a Cloudflare service.
//
// Local `workerd` runs the same JavaScript engine and the same Durable Object
// SQLite code as the platform, but it does not enforce the platform's script
// size, CPU time, memory or startup limits, and its storage is a directory on
// this machine. What is measured here is said to be measured locally.

import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';

const require = createRequire(import.meta.url);

/** The path of the `workerd` binary for this machine, as the pinned package resolves it. */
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

/** A directory of its own under the system's temporary directory, which the caller removes. */
export function scratchDirectory(name: string): { readonly path: string; readonly remove: () => void } {
  const path = mkdtempSync(join(tmpdir(), `fwa-${name}-`));
  return { path, remove: () => rmSync(path, { recursive: true, force: true }) };
}

export interface Running {
  /** The origin of every socket asked for, by name. */
  readonly origins: { readonly [socket: string]: string };
  readonly process: ChildProcess;
  /** What the runtime wrote to its error stream so far. */
  readonly errors: () => string;
  /** Ends the runtime the only way anything is ended here: by killing it (K1). */
  readonly kill: () => Promise<void>;
}

/**
 * Starts `workerd serve` on a configuration whose named sockets each get a
 * port the system picks. Resolves when all of them are open.
 */
export async function serve(directory: string, config: string, sockets: readonly string[]): Promise<Running> {
  const file = join(directory, 'config.capnp');
  writeFileSync(file, config);
  // The fourth descriptor is where the runtime reports the ports it was given.
  const child = spawn(workerdBinary(), ['serve', '--experimental', '--control-fd=3', ...sockets.map((name) => `--socket-addr=${name}=127.0.0.1:0`), file], {
    cwd: directory,
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
  });
  let errors = '';
  const keep = (chunk: Buffer): void => {
    errors += chunk.toString();
    // A long-running runtime is not allowed to hold all it ever said.
    if (errors.length > 200_000) errors = errors.slice(-100_000);
  };
  child.stderr?.on('data', keep);
  child.stdout?.on('data', keep);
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
  return {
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

/** The size of bytes after gzip at its strongest setting, as the budgets of 3.8 count compressed size. */
export function gzippedBytes(bytes: Uint8Array): number {
  return gzipSync(bytes, { level: 9 }).length;
}

/** A string as a Cap'n Proto text literal. */
export function capnpText(text: string): string {
  return JSON.stringify(text);
}
