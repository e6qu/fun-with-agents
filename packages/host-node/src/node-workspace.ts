// The Workspace port on Node and Deno: the agent's side of the channel to the
// realm process. It starts the realm confined (section 11) the way the runtime
// it was given says to, speaks newline-delimited JSON with it, and parses
// every message it receives as untrusted input.
//
// The hard time limit is here (7.1): a program that outlives its limit by the
// grace period gets the whole realm killed. Nothing committed is lost (S4);
// the next request starts a fresh realm on the same database.

import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { dirname } from 'node:path';
import { none, octetPayload, some } from '@fwa/core';
import type { ExecRequest, FsReply, FsRequest, HostCallResult, LayerId, WorkspacePath } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import { realmMessage, realmRequest } from '@fwa/runtime';
import type { HostCallRequest, MountContent, ProcessResult, RealmMessageBody, RealmRequestBody, WheelInstallRequest, Workspace } from '@fwa/runtime';
import type { WheelUnpackReply } from '@fwa/python/install';
import { onLines } from './lines.ts';
import { realmOptions } from './realm-options.ts';
import type { RealmOptions } from './realm-options.ts';
import type { RuntimeHost } from './runtime-host.ts';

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

interface Waiting {
  readonly settle: (body: RealmMessageBody) => void;
  readonly fail: (cause: Error) => void;
  readonly hostCall: (call: HostCallRequest) => void;
  readonly started: () => void;
}

interface Realm {
  readonly child: ChildProcess;
  readonly waiting: Map<number, Waiting>;
  alive: boolean;
}

export interface Opened {
  readonly workspace: NodeWorkspace;
  readonly root: LayerId;
  readonly database: 'Created' | 'Opened';
}

export class NodeWorkspace implements Workspace {
  private readonly options: NodeWorkspaceOptions;
  private realm: Promise<Realm>;
  private nextId = 1;

  private constructor(options: NodeWorkspaceOptions, realm: Promise<Realm>) {
    this.options = options;
    this.realm = realm;
  }

  /** Starts the realm and waits until it reports that it is contained and ready. */
  static async open(options: NodeWorkspaceOptions): Promise<Opened> {
    // Awaited before anything is built on it: a realm that refuses to start is this call's one
    // failure, not also a second promise that nobody holds.
    const ready = await NodeWorkspace.spawn(options);
    const workspace = new NodeWorkspace(options, Promise.resolve(ready.realm));
    return { workspace, root: ready.root, database: ready.database };
  }

  private static spawn(options: NodeWorkspaceOptions): Promise<{ readonly realm: Realm; readonly root: LayerId; readonly database: 'Created' | 'Opened' }> {
    return new Promise((resolve, reject) => {
      const host = options.host;
      const args = [...host.confinement(options.realm), host.realmModule, realmOptions.encode(options.realm)];
      // The realm inherits nothing from the agent's environment: no secret can reach it that way (section 11).
      const child = spawn(host.binary, args, { env: host.environment(options.realm), stdio: ['pipe', 'pipe', 'pipe'] });
      const realm: Realm = { child, waiting: new Map(), alive: true };
      let ready = false;

      child.stderr?.on('data', (chunk: Buffer) => options.diagnostics(chunk.toString('utf8')));
      if (child.stdout === null) throw new Error('the realm has no output channel');
      onLines(child.stdout, (line) => {
        const message = parseJson(realmMessage, line);
        if (!message.ok) {
          options.diagnostics(`realm sent something that does not parse at ${message.error.path}\n`);
          return;
        }
        const { id, body } = message.value;
        if (id === 0) {
          if (body.kind === 'Ready' && !ready) {
            ready = true;
            resolve({ realm, root: body.root, database: body.database });
          } else if (body.kind === 'Fault') {
            if (!ready) reject(new Error(`the workspace realm refused to start: ${body.detail}`));
            else options.diagnostics(`realm fault: ${body.detail}\n`);
          }
          return;
        }
        const waiting = realm.waiting.get(id);
        if (waiting === undefined) return;
        if (body.kind === 'HostCall') {
          waiting.hostCall({ index: body.index, tool: body.tool, args: body.args });
          return;
        }
        if (body.kind === 'Started') {
          waiting.started();
          return;
        }
        realm.waiting.delete(id);
        waiting.settle(body);
      }, () => undefined);
      child.on('exit', (code, signal) => {
        realm.alive = false;
        const cause = new Error(`the workspace realm ended (${signal ?? `exit code ${code}`})`);
        if (!ready) reject(cause);
        for (const waiting of realm.waiting.values()) waiting.fail(cause);
        realm.waiting.clear();
      });
      child.on('error', (cause) => {
        if (!ready) reject(cause);
      });
    });
  }

  private async current(): Promise<Realm> {
    for (;;) {
      const pending = this.realm;
      const realm = await pending;
      if (realm.alive) return realm;
      // Recovery of the realm is reopening its database (23.1). Several requests can find it dead at
      // once: only the first starts a new one, and the rest wait for that one.
      if (this.realm === pending) this.realm = NodeWorkspace.spawn(this.options).then((ready) => ready.realm);
    }
  }

  private async request(body: RealmRequestBody, hostCall: (call: HostCallRequest) => void, started: (realm: Realm) => void = () => undefined): Promise<RealmMessageBody> {
    const realm = await this.current();
    const id = this.nextId++;
    return new Promise<RealmMessageBody>((resolve, reject) => {
      realm.waiting.set(id, { settle: resolve, fail: reject, hostCall, started: () => started(realm) });
      realm.child.stdin?.write(`${realmRequest.encode({ id, body })}\n`);
    });
  }

  async fs(request: FsRequest): Promise<FsReply> {
    const reply = await this.request({ kind: 'Fs', request }, () => undefined);
    if (reply.kind === 'FsDone') return reply.reply;
    throw new Error(reply.kind === 'Fault' ? `workspace: ${reply.detail}` : `workspace: unexpected reply ${reply.kind}`);
  }

  async exec(request: ExecRequest, onHostCall: (call: HostCallRequest) => void): Promise<ProcessResult> {
    const empty = new Uint8Array(0);
    // The hard limit: kill the realm (7.1). It counts from when the program starts to run, not from
    // when it was asked for: programs run one at a time, and one that waits its turn is not running.
    let timer: ReturnType<typeof setTimeout> | undefined = undefined;
    const arm = (realm: Realm): void => {
      if (timer !== undefined) return;
      timer = setTimeout(() => realm.child.kill('SIGKILL'), request.limits.wallMs + this.options.hardKillGraceMs);
    };
    try {
      const reply = await this.request({ kind: 'Exec', request, prelude: this.options.prelude() }, onHostCall, arm);
      if (reply.kind === 'ProcessDone') {
        return {
          end: reply.end,
          stdout: reply.stdout.bytes,
          stderr: reply.stderr.bytes,
          value: reply.value.kind === 'Returned' ? some(reply.value.json) : none,
          changes: reply.changes,
        };
      }
      const detail = reply.kind === 'Fault' ? reply.detail : `unexpected reply ${reply.kind}`;
      return { end: { kind: 'Killed', detail }, stdout: empty, stderr: empty, value: none, changes: [] };
    } catch (cause) {
      // The realm died under the program: a kill, reported as one. No file data is lost.
      return { end: { kind: 'Killed', detail: cause instanceof Error ? cause.message : 'the workspace realm ended' }, stdout: empty, stderr: empty, value: none, changes: [] };
    } finally {
      clearTimeout(timer);
    }
  }

  async installWheel(request: WheelInstallRequest): Promise<WheelUnpackReply> {
    const reply = await this.request({ kind: 'InstallWheel', layer: request.layer, fileName: request.fileName, sha256: request.sha256, wheel: octetPayload(request.wheel) }, () => undefined);
    if (reply.kind === 'WheelDone') return reply.reply;
    throw new Error(reply.kind === 'Fault' ? `workspace: ${reply.detail}` : `workspace: unexpected reply ${reply.kind}`);
  }

  /**
   * Replaces what the base layer holds at each mount, all of them or none
   * (design 16, X2). For the host that opens a session: this is not part of
   * the `Workspace` port, so nothing an agent asks for can reach it.
   */
  async replaceMounts(mounts: readonly MountContent[]): Promise<void> {
    const reply = await this.request({ kind: 'ReplaceMounts', mounts }, () => undefined);
    if (reply.kind === 'Done') return;
    throw new Error(reply.kind === 'Fault' ? `workspace: ${reply.detail}` : `workspace: unexpected reply ${reply.kind}`);
  }

  /**
   * The paths at or under these mounts that a layer above the base holds, at
   * most `limit` of them. None, when the mounts are read-only as they should be.
   */
  async mountOverlays(mounts: readonly WorkspacePath[], limit: number): Promise<readonly WorkspacePath[]> {
    const reply = await this.request({ kind: 'MountOverlays', mounts, limit }, () => undefined);
    if (reply.kind === 'Overlays') return reply.paths;
    throw new Error(reply.kind === 'Fault' ? `workspace: ${reply.detail}` : `workspace: unexpected reply ${reply.kind}`);
  }

  hostReturn(execution: ExecRequest['execution'], index: number, order: number, result: HostCallResult): void {
    void this.request({ kind: 'HostReturn', execution, index, order, result }, () => undefined).catch(() => undefined);
  }

  kill(execution: ExecRequest['execution']): void {
    void this.request({ kind: 'Kill', execution }, () => undefined).catch(() => undefined);
  }

  /** Kills the realm process. There is no gentler way to stop it (K1). */
  async terminate(): Promise<void> {
    const realm = await this.realm.catch(() => undefined);
    if (realm === undefined || !realm.alive) return;
    // Resolves once the process has gone, so nothing sent afterwards can reach the one that is ending.
    await new Promise<void>((resolve) => {
      realm.child.once('exit', () => resolve());
      realm.child.kill('SIGKILL');
    });
  }
}
