// The Workspace port on Node and Deno: the agent's side of the channel to the
// realm process. It starts the realm confined (section 11) the way the runtime
// it was given says to, speaks newline-delimited JSON with it, and parses
// every message it receives as untrusted input.
//
// The requests, their answers and the hard time limit (7.1) are the realm
// client's, which every host shares; this file is the process and its pipes.

import { spawn } from 'node:child_process';
import { RealmClient } from '@fwa/runtime';
import type { OpenedRealm } from '@fwa/runtime';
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

export const NodeWorkspace = {
  /** Starts the realm and waits until it reports that it is contained and ready. */
  open(options: NodeWorkspaceOptions): Promise<Opened> {
    return RealmClient.open({
      prelude: options.prelude,
      hardKillGraceMs: options.hardKillGraceMs,
      diagnostics: options.diagnostics,
      start: (events) => {
        const host = options.host;
        const args = [...host.confinement(options.realm), host.realmModule, realmOptions.encode(options.realm)];
        // The realm inherits nothing from the agent's environment: no secret can reach it that way (section 11).
        const child = spawn(host.binary, args, { env: host.environment(options.realm), stdio: ['pipe', 'pipe', 'pipe'] });
        child.stderr?.on('data', (chunk: Buffer) => options.diagnostics(chunk.toString('utf8')));
        if (child.stdout === null) throw new Error('the realm has no output channel');
        onLines(child.stdout, events.line, () => undefined);
        let ended = false;
        const end = (detail: string): void => {
          if (ended) return;
          ended = true;
          events.ended(detail);
        };
        child.on('exit', (code, signal) => end(signal ?? `exit code ${code}`));
        // The process could not be started at all.
        child.on('error', (cause) => end(cause.message));
        return {
          send: (line) => {
            child.stdin?.write(`${line}\n`);
          },
          kill: () => {
            child.kill('SIGKILL');
          },
        };
      },
    });
  },
};
