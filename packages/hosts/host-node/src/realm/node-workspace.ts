// The Workspace port on Node and Deno: the agent's side of the channel to the
// realm process. It starts the realm confined (section 11) the way the runtime
// it was given says to, speaks newline-delimited JSON with it, and parses
// every message it receives as untrusted input.
//
// The requests, their answers and the hard time limit (7.1) are the realm
// client's, which every host shares; this file is the process and its pipes.

import { spawn } from 'node:child_process';
import { RealmClient } from '@fwa/runtime';
import type { OpenedRealm, RealmLinkEvents } from '@fwa/runtime';
import { onLines } from './lines.ts';
import { realmOptions } from './realm-options.ts';
import type { RealmOptions } from './realm-options.ts';
import type { RuntimeHost } from '../hosts/runtime-host.ts';

export interface NodeWorkspaceOptions {
  /** The runtime the agent runs on. It says how a realm is started confined. */
  readonly host: RuntimeHost;
  readonly realm: RealmOptions;
  /** Returns the script that defines a program's `tools` object (section 10). */
  readonly prelude: () => string;
  /** How long past its time limit a program may run before the realm is killed. */
  readonly hardKillGraceMs: number;
  /** Diagnostics the realm writes to its standard error. */
  readonly diagnostics: (text: string) => void;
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
export function startRealmProcess(host: RuntimeHost, realm: RealmOptions, events: RealmLinkEvents, diagnostics: (text: string) => void): RealmProcess {
  const args = [...host.confinement(realm), host.realmModule, realmOptions.encode(realm)];
  // The realm inherits nothing from its starter's environment: no secret can reach it that way (section 11).
  const child = spawn(host.binary, args, { env: host.environment(realm), stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr?.on('data', (chunk: Buffer) => diagnostics(chunk.toString('utf8')));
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
  open(options: NodeWorkspaceOptions): Promise<Opened> {
    return RealmClient.open({
      prelude: options.prelude,
      hardKillGraceMs: options.hardKillGraceMs,
      diagnostics: options.diagnostics,
      start: (events) => {
        const realm = startRealmProcess(options.host, options.realm, events, options.diagnostics);
        // The realm is this session's own sandbox: leaving it is ending it.
        return { send: realm.send, kill: realm.kill, leave: realm.kill };
      },
    });
  },
};
