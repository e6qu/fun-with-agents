// The Workspace port on Node and Deno: the agent's side of the channel to the
// realm process. It starts the realm confined (section 11) the way the runtime
// it was given says to, speaks newline-delimited JSON with it, and parses
// every message it receives as untrusted input.
//
// The requests, their answers and the hard time limit (7.1) are the realm
// client's, which every host shares; this file is the process and its pipes.

import { spawn } from 'node:child_process';
import { RealmClient } from '@fwa/runtime';
import type { Observer, OpenedRealm, RealmLinkEvents, StartRealm } from '@fwa/runtime';
import { onLines } from './lines.ts';
import { endOrphanedRealm } from './realm-lock.ts';
import { realmOptions, realmRecovery } from './realm-options.ts';
import type { RealmOptions, RealmRecovery } from './realm-options.ts';
import type { SandboxCapacity } from '../sandbox/fleet/capacity.ts';
import type { RuntimeHost } from '../hosts/runtime-host.ts';

export interface NodeWorkspaceOptions {
  readonly shell?: import('@fwa/runtime').ShellEnvironment;
  /** The runtime the agent runs on. It says how a realm is started confined. */
  readonly host: RuntimeHost;
  readonly idleMs?: number;
  readonly capacity?: SandboxCapacity;
  readonly realm: RealmOptions;
  readonly recovery?: RealmRecovery;
  /** Returns the script that defines a program's `tools` object (section 10). */
  readonly prelude: () => string;
  /** How long past its time limit a program may run before the realm is killed. */
  readonly hardKillGraceMs: number;
  /** Where what the realm writes to its standard error is logged, and what its client finds wrong. */
  readonly log: Observer;
}

/** The workspace on Node and Deno: the realm client every host uses, over a child process. */
export type NodeWorkspace = RealmClient;
export type Opened = OpenedRealm;

/** A realm process as its starter holds it: its input, and the kill. */
export interface RealmProcess {
  readonly send: (line: string) => void;
  readonly kill: () => void;
}

/**
 * Starts a realm process confined as the runtime says (section 11). A
 * session starts its own this way, and so does a named sandbox's process
 * (section 28): the realm and its confinement are the same in both.
 */
export function startRealmProcess(host: RuntimeHost, realm: RealmOptions, events: RealmLinkEvents, log: Observer, recovery?: RealmRecovery): RealmProcess {
  // This starter is the only one that may have a realm on this database: one there now is a killed agent's (K1).
  const orphan = endOrphanedRealm(realm.database);
  if (orphan.kind === 'Some') log.warn(`a realm whose agent had gone (process ${orphan.value}) still held the workspace database: it was ended`);
  const args = [...host.confinement(realm), host.realmModule, realmOptions.encode(realm)];
  if (recovery) args.push(realmRecovery.encode(recovery));
  // The realm inherits nothing from its starter's environment: no secret can reach it that way (section 11).
  const child = spawn(host.binary, args, { env: host.environment(realm), stdio: ['pipe', 'pipe', 'pipe'] });
  // The realm writes nothing there of its own accord: what comes is a runtime's complaint, worth a warning.
  child.stderr?.on('data', (chunk: Buffer) => log.warn(`the realm wrote to its standard error: ${chunk.toString('utf8').trimEnd()}`));
  if (child.stdout === null) throw new Error('the realm has no output channel');
  onLines(child.stdout, events.line, () => undefined);
  let ended = false;
  const end = (detail: string): void => {
    if (ended) return;
    ended = true;
    events.ended(detail);
  };
  // 'close', not 'exit': the output may still hold lines when the process has exited, and the last of them can
  // be why it ended (a Fault). 'close' comes once the output has been read to its end.
  child.on('close', (code, signal) => end(signal ?? `exit code ${code}`));
  // The process could not be started at all.
  child.on('error', (cause) => end(cause.message));
  // A realm that has ended takes no more input; a write to its closed pipe is not an error of the starter's.
  child.stdin?.on('error', () => undefined);
  return {
    send: (line) => {
      if (!ended) child.stdin?.write(`${line}\n`);
    },
    kill: () => {
      child.kill('SIGKILL');
    },
  };
}

export const NodeWorkspace = {
  /** Starts the realm and waits until it reports that it is contained and ready. */
  async open(options: NodeWorkspaceOptions): Promise<Opened> {
    let recovery = options.recovery;
    const start: StartRealm = events => {
      const realm = startRealmProcess(options.host, options.realm, events, options.log, recovery);
      return { send: realm.send, kill: realm.kill, leave: realm.kill };
    };
    const opened = await RealmClient.open({
      prelude: options.prelude,
      ...(options.shell ? { shell: options.shell } : {}),
      ...(options.idleMs === undefined ? {} : { idleMs: options.idleMs }),
      hardKillGraceMs: options.hardKillGraceMs,
      log: options.log,
      start: options.capacity?.wrap(start) ?? start,
    });
    recovery = { kind: 'Match', root: opened.workspace.identity };
    return opened;
  },
};
