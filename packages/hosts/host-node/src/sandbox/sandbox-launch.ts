// Making a named sandbox and starting its process (section 28). The command
// line does both; tests start the process the same way, attached to them so
// they can kill it.

import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ObservabilityConfig } from '@fwa/runtime';
import type { RuntimeHost } from '../hosts/runtime-host.ts';
import { sandboxNameProblem } from './pure/sandbox-rules.ts';
import type { SandboxSettings } from './pure/sandbox-rules.ts';
import { processLockHeld } from './process-lock.ts';
import { askSandbox, createAdvice } from './sandbox-client.ts';
import type { NamedSandbox } from './sandbox-client.ts';
import { sandboxPaths } from './sandbox-protocol.ts';
import type { SandboxPaths, SandboxStatus } from './sandbox-protocol.ts';
import { createSandboxRecords, openSandboxRecords } from './sandbox-records.ts';
import { signalDirectory } from '../observability/process-signals.ts';
import { sandboxPlaceProblem, sandboxesProblem } from './sandbox-ownership.ts';

/** How long a process that was started has to answer before starting it is said to have failed. */
const START_DEADLINE_MS = 120_000;

/** The paths of a named sandbox, with its name checked and the directory it is in made absolute. */
export function namedSandboxPaths(sandbox: NamedSandbox): SandboxPaths {
  const problem = sandboxNameProblem(sandbox.name);
  if (problem.kind === 'Some') throw new Error(problem.value);
  return sandboxPaths(resolve(sandbox.sandboxes), sandbox.name);
}

/**
 * Makes a named sandbox's directory and records. Its process is not started.
 * `idleStopMs` is how long that process will run with no session joined
 * before it stops itself.
 */
export function makeSandbox(sandbox: NamedSandbox, settings: SandboxSettings, idleStopMs: number, observability: ObservabilityConfig): SandboxPaths {
  const paths = namedSandboxPaths(sandbox);
  if (existsSync(paths.directory)) throw new Error(`sandbox "${sandbox.name}" already exists in ${sandbox.sandboxes}`);
  // Only the user may enter the directory, and so only the user can reach the socket in it.
  mkdirSync(resolve(sandbox.sandboxes), { recursive: true, mode: 0o700 });
  // A directory that was there already keeps its mode: one that other users may write is no place for a sandbox (C1).
  const unsafe = sandboxesProblem(resolve(sandbox.sandboxes));
  if (unsafe.kind === 'Some') throw new Error(unsafe.value);
  mkdirSync(paths.directory, { mode: 0o700 });
  mkdirSync(resolve(paths.database, '..'), { mode: 0o700 });
  createSandboxRecords(paths.records, { id: randomUUID(), name: sandbox.name, settings, idleStopMs, observability });
  return paths;
}

/** The status of a sandbox's process, or none when nothing answers on its socket. */
export async function sandboxStatus(paths: SandboxPaths, timeoutMs: number): Promise<SandboxStatus | undefined> {
  const answer = await askSandbox(paths.socket, { kind: 'Status' }, timeoutMs);
  return answer.kind === 'Some' && answer.value.kind === 'Status' ? answer.value.status : undefined;
}

/**
 * Starts a sandbox's process on the runtime this one is, and waits until it
 * answers. `Detached` is how the command line starts it: it outlives the
 * command. `Attached` keeps it a child of the caller, for a test to kill.
 */
export async function startSandbox(host: RuntimeHost, sandbox: NamedSandbox, how: 'Detached' | 'Attached'): Promise<ChildProcess> {
  const paths = namedSandboxPaths(sandbox);
  const unsafe = sandboxPlaceProblem(resolve(sandbox.sandboxes), paths.directory);
  if (unsafe.kind === 'Some') throw new Error(unsafe.value);
  if (!existsSync(paths.records)) throw new Error(createAdvice(sandbox));
  if ((await sandboxStatus(paths, 2_000)) !== undefined) throw new Error(`sandbox "${sandbox.name}" is already running`);
  const records = openSandboxRecords(paths.records);
  const signals = signalDirectory(records.observability, paths.directory);
  records.close();
  const program = host.sandboxProcess(resolve(sandbox.sandboxes), sandbox.name, signals);
  const log = openSync(paths.log, 'a', 0o600);
  const child = spawn(program.command, [...program.args], { detached: how === 'Detached', stdio: ['ignore', log, log], env: { ...program.env } });
  closeSync(log);
  if (how === 'Detached') child.unref();
  let exited: string | undefined;
  child.once('exit', (code, signal) => {
    exited = signal ?? `exit code ${code}`;
  });
  child.once('error', (cause) => {
    exited = cause.message;
  });
  const started = Date.now();
  const tail = (): string => readFileSync(paths.log, 'utf8').split('\n').slice(-6).join('\n');
  for (;;) {
    if (exited !== undefined) {
      // Another start won the race for the process lock: the sandbox runs, in that one's process.
      if (processLockHeld(paths.lock)) throw new Error(`sandbox "${sandbox.name}" is already running: another process started it`);
      throw new Error(`the process of sandbox "${sandbox.name}" ended as it started (${exited}). The end of ${paths.log}:\n${tail()}`);
    }
    const status = await sandboxStatus(paths, 2_000);
    if (status !== undefined && status.realm === 'Running') return child;
    // The process starts its realm as soon as it listens, before it reads any request; stopped already, the realm could not start.
    if (status !== undefined && status.realm === 'Stopped') {
      child.kill('SIGKILL');
      throw new Error(`the realm of sandbox "${sandbox.name}" could not start. The end of ${paths.log}:\n${tail()}`);
    }
    if (Date.now() - started > START_DEADLINE_MS) {
      // Not left running: a process that answers later would hold the sandbox that this start says has failed.
      child.kill('SIGKILL');
      throw new Error(`the process of sandbox "${sandbox.name}" did not answer within ${START_DEADLINE_MS} ms; see ${paths.log}`);
    }
    await new Promise((done) => setTimeout(done, 100));
  }
}

/** Two conversations may wake the same workspace at once. The broker's
 * process lock decides which launch wins. Never create missing data. */
export async function ensureWorkspace(host: RuntimeHost, sandbox: NamedSandbox): Promise<void> {
  const paths = namedSandboxPaths(sandbox);
  const unsafe = sandboxPlaceProblem(resolve(sandbox.sandboxes), paths.directory);
  if (unsafe.kind === 'Some') throw new Error(unsafe.value);
  if (!existsSync(paths.records)) throw new Error(`workspace "${sandbox.name}" does not exist, use fwa workspace create`);
  if (await sandboxStatus(paths, 2000)) return;
  try {
    await startSandbox(host, sandbox, 'Detached');
  } catch (error) {
    for (let retry = 0; retry < 50 && processLockHeld(paths.lock); retry++) {
      if (await sandboxStatus(paths, 2000)) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw error;
  }
}
