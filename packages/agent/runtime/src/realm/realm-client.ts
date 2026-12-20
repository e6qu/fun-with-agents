// The Workspace port over a channel to a workspace realm: the agent's side,
// the same on every host. A host supplies the channel (`StartRealm`): a child
// process and its pipes on Node and Deno, a Worker on the sandbox origin and a
// message port in the browser. Every message received is parsed as untrusted
// input.
//
// The hard time limit is here (7.1): a program that outlives its limit by the
// grace period gets the whole realm killed. Nothing committed is lost (S4);
// the next request starts a fresh realm on the same database.

import { formatTraceparent, none, octetPayload, some } from '@fwa/core';
import type { ExecRequest, FsReply, FsRequest, HostCallResult, LayerId, Option, TraceContext, WheelUnpackReply, WorkspacePath } from '@fwa/core';
import { correlation } from '../observability/observer.ts';
import type { Observer } from '../observability/observer.ts';
import { parseJson } from '@fwa/codec';
import type { GitReply, GitRequest } from '@fwa/git';
import type { NpmReply, NpmRequest } from '@fwa/npm/protocol';
import { realmMessage, realmRequest } from '@fwa/ports';
import type { ExecWatch, HostCallRequest, KillMode, MountPiece, MountPlan, ProcessResult, RealmMessageBody, RealmRequestBody, WheelInstallRequest, Workspace } from '@fwa/ports';

/** What the client is told about one realm it started. */
export interface RealmLinkEvents {
  /** One encoded message from the realm. */
  readonly line: (line: string) => void;
  /** The realm has gone, however that came about. Called once. */
  readonly ended: (detail: string) => void;
}

/** One started realm, as the client holds it. */
export interface RealmLink {
  /** Sends one encoded request. */
  readonly send: (line: string) => void;
  /** Ends the realm at once, whatever it is doing. `ended` follows. */
  readonly kill: () => void;
  /**
   * Ends this client's link to the realm. Where the realm is the session's
   * own, that is ending the realm, as `kill`; where it is a named sandbox's,
   * other sessions use (section 28), the realm stays. `ended` follows.
   */
  readonly leave: () => void;
}

/** Starts a realm, confined as section 11 requires on this host. */
export type StartRealm = (events: RealmLinkEvents) => RealmLink;

export interface RealmClientOptions {
  readonly start: StartRealm;
  /** Private realms can release compute between requests. Their database outlives the link. */
  readonly idleMs?: number;
  /** Returns the script that defines a program's `tools` object (section 10). */
  readonly prelude: () => string;
  /** How long past its time limit a program may run before the realm is killed. */
  readonly hardKillGraceMs: number;
  /** Where what goes wrong with no request to fail is logged: a fault the realm reports, a message that does not parse. */
  readonly log: Observer;
}

interface Waiting {
  readonly settle: (body: RealmMessageBody) => void;
  readonly fail: (cause: Error) => void;
  readonly hostCall: (call: HostCallRequest) => void;
  readonly started: () => void;
}

interface Realm {
  readonly link: RealmLink;
  readonly waiting: Map<number, Waiting>;
  readonly ended: Promise<void>;
  alive: boolean;
}

/** One run this client waits for: the realm it started in, once it has, and whether a kill was asked for. */
interface Run {
  realm: Realm | undefined;
  killed: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export interface OpenedRealm {
  readonly workspace: RealmClient;
  readonly root: LayerId;
  readonly database: 'Created' | 'Opened';
}

export class RealmClient implements Workspace {
  private readonly options: RealmClientOptions;
  private realm: Promise<Realm>;
  /** The last start failed: the next request starts one again, rather than every later one failing as it did. */
  private retry = false;
  private nextId = 1;
  /** The runs asked for and not yet ended, by execution. */
  private readonly runs = new Map<string, Run>();

  private constructor(options: RealmClientOptions, realm: Promise<Realm>) {
    this.options = options;
    this.realm = realm;
  }

  /** Starts the realm and waits until it reports that it is contained and ready. */
  static async open(options: RealmClientOptions): Promise<OpenedRealm> {
    // Awaited before anything is built on it: a realm that refuses to start is this call's one
    // failure, not also a second promise that nobody holds.
    const ready = await RealmClient.spawn(options);
    const workspace = new RealmClient(options, Promise.resolve(ready.realm));
    return { workspace, root: ready.root, database: ready.database };
  }

  private static spawn(options: RealmClientOptions): Promise<{ readonly realm: Realm; readonly root: LayerId; readonly database: 'Created' | 'Opened' }> {
    return new Promise((resolve, reject) => {
      let ready = false;
      const waiting = new Map<number, Waiting>();
      let signalEnd: () => void;
      const ended = new Promise<void>(resolve => { signalEnd = resolve; });
      const held: { realm: Realm | undefined } = { realm: undefined };
      let idle: ReturnType<typeof setTimeout> | undefined;
      const armIdle = (): void => {
        if (options.idleMs === undefined || waiting.size) return;
        clearTimeout(idle);
        idle = setTimeout(() => {
          const realm = held.realm;
          if (!realm?.alive || waiting.size) return;
          // Stop routing requests before asking the transport to disconnect.
          realm.alive = false;
          realm.link.leave();
        }, options.idleMs);
      };
      const link = options.start({
        line: (line) => {
          const message = parseJson(realmMessage, line);
          if (!message.ok) {
            options.log.error(`the realm sent something that does not parse at ${message.error.path}`);
            return;
          }
          const { id, body } = message.value;
          if (id === 0) {
            if (body.kind === 'Ready' && !ready && held.realm !== undefined) {
              ready = true;
              armIdle();
              resolve({ realm: held.realm, root: body.root, database: body.database });
            } else if (body.kind === 'Fault') {
              if (!ready) reject(new Error(`the workspace realm refused to start: ${body.detail}`));
              else options.log.error(`realm fault: ${body.detail}`);
            }
            return;
          }
          const request = waiting.get(id);
          if (request === undefined) return;
          if (body.kind === 'HostCall') {
            request.hostCall({ index: body.index, tool: body.tool, args: body.args });
            return;
          }
          if (body.kind === 'Started') {
            request.started();
            return;
          }
          waiting.delete(id);
          request.settle(body);
          armIdle();
        },
        ended: (detail) => {
          clearTimeout(idle);
          if (held.realm !== undefined) held.realm.alive = false;
          const cause = new Error(`the workspace realm ended (${detail})`);
          if (!ready) reject(cause);
          for (const request of waiting.values()) request.fail(cause);
          waiting.clear();
          signalEnd();
        },
      });
      held.realm = { link, waiting, ended, alive: true };
    });
  }

  private async current(): Promise<Realm> {
    for (;;) {
      if (this.retry) {
        this.retry = false;
        this.realm = RealmClient.spawn(this.options).then((ready) => ready.realm);
      }
      const pending = this.realm;
      let realm: Realm;
      try {
        realm = await pending;
      } catch (cause) {
        // A realm that could not be started fails this request. A named sandbox's process can be started
        // again by its user (section 28), so the next request tries again instead of failing as this one did.
        if (this.realm === pending) this.retry = true;
        throw cause;
      }
      if (realm.alive) return realm;
      // Idle release and terminate stop routing immediately. The old process
      // can still hold the database lock and the last worker slot until close.
      await realm.ended;
      // Recovery of the realm is reopening its database (23.1). Several requests can find it dead at
      // once: only the first starts a new one, and the rest wait for that one.
      if (this.realm === pending) this.realm = RealmClient.spawn(this.options).then((ready) => ready.realm);
    }
  }

  private async request(body: RealmRequestBody, hostCall: (call: HostCallRequest) => void, started: (realm: Realm) => void = () => undefined, trace: Option<TraceContext> = none): Promise<RealmMessageBody> {
    const realm = await this.current();
    const id = this.nextId++;
    return new Promise<RealmMessageBody>((resolve, reject) => {
      // A realm that ended since it was found alive has failed what waited in it already, and would answer nothing more.
      if (!realm.alive) {
        reject(new Error('the workspace realm ended before the request was sent'));
        return;
      }
      realm.waiting.set(id, { settle: resolve, fail: reject, hostCall, started: () => started(realm) });
      realm.link.send(realmRequest.encode({ id, body, trace: trace.kind === 'Some' ? some(formatTraceparent(trace.value)) : none }));
    });
  }

  async fs(request: FsRequest): Promise<FsReply> {
    const reply = await this.request({ kind: 'Fs', request }, () => undefined);
    if (reply.kind === 'FsDone') return reply.reply;
    throw new Error(reply.kind === 'Fault' ? `workspace: ${reply.detail}` : `workspace: unexpected reply ${reply.kind}`);
  }

  async exec(request: ExecRequest, onHostCall: (call: HostCallRequest) => void, watch?: ExecWatch): Promise<ProcessResult> {
    const empty = new Uint8Array(0);
    // The hard limit: kill the realm (7.1). It counts from when the program starts to run, not from
    // when it was asked for: programs run one at a time, and one that waits its turn is not running.
    let timer: ReturnType<typeof setTimeout> | undefined = undefined;
    const run: Run = { realm: undefined, killed: false, timer: undefined };
    this.runs.set(request.execution, run);
    const arm = (realm: Realm): void => {
      if (timer !== undefined) return;
      timer = setTimeout(() => realm.link.kill(), request.limits.wallMs + this.options.hardKillGraceMs);
      run.realm = realm;
      if (run.killed) this.escalate(run);
      watch?.started();
    };
    try {
      const reply = await this.request({ kind: 'Exec', request, prelude: this.options.prelude() }, onHostCall, arm, watch?.trace ?? none);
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
      clearTimeout(run.timer);
      if (this.runs.get(request.execution) === run) this.runs.delete(request.execution);
    }
  }

  async installWheel(request: WheelInstallRequest): Promise<WheelUnpackReply> {
    const reply = await this.request({ kind: 'InstallWheel', layer: request.layer, fileName: request.fileName, sha256: request.sha256, target: request.target, wheel: octetPayload(request.wheel), record: request.record }, () => undefined);
    if (reply.kind === 'WheelDone') return reply.reply;
    throw new Error(reply.kind === 'Fault' ? `workspace: ${reply.detail}` : `workspace: unexpected reply ${reply.kind}`);
  }

  async git(request: GitRequest): Promise<GitReply> {
    const reply = await this.request({ kind: 'Git', request }, () => undefined);
    if (reply.kind === 'GitDone') return reply.reply;
    // A git request that faulted may have written part of a directory without committing it. The realm ends
    // itself where it can; it is killed from here as well, so that on every host the next request finds a
    // fresh realm on what was committed (K1).
    await this.terminate();
    throw new Error(reply.kind === 'Fault' ? `workspace: ${reply.detail}` : `workspace: unexpected reply ${reply.kind}`);
  }

  async npm(request: NpmRequest): Promise<NpmReply> {
    const reply = await this.request({ kind: 'Npm', request }, () => undefined);
    if (reply.kind === 'NpmDone') return reply.reply;
    // As for git: a request that faulted may have written part of a package without committing it (K1).
    await this.terminate();
    throw new Error(reply.kind === 'Fault' ? `workspace: ${reply.detail}` : `workspace: unexpected reply ${reply.kind}`);
  }

  // The four requests below are for the host that opens a session (design 16, X2). They are not part of the
  // `Workspace` port, so nothing an agent asks for can reach them.

  private async mountStep(body: RealmRequestBody): Promise<void> {
    const reply = await this.request(body, () => undefined);
    if (reply.kind === 'Done') return;
    throw new Error(reply.kind === 'Fault' ? `workspace: ${reply.detail}` : `workspace: unexpected reply ${reply.kind}`);
  }

  /** Starts a replacement of these mounts. What an earlier one staged and did not commit is dropped. */
  stageMounts(mounts: readonly MountPlan[]): Promise<void> {
    return this.mountStep({ kind: 'StageMounts', mounts });
  }

  /** Brings content for the mounts being replaced, at most `MOUNT_PIECE_BYTES` of it. No layer shows it yet. */
  stageFiles(pieces: readonly MountPiece[]): Promise<void> {
    return this.mountStep({ kind: 'StageFiles', pieces });
  }

  /** Puts everything staged in place of what the base layer holds at the mounts, all of it or none. */
  commitMounts(): Promise<void> {
    return this.mountStep({ kind: 'CommitMounts' });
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
    this.tellRunning({ kind: 'HostReturn', execution, index, order, result });
  }

  /**
   * Asks the realm to end a run. A program that waits its turn ends before it
   * starts. One that runs and does not hear the kill (the shell and the WASI
   * tools; off Node, Python, the indexers, type checks and test runs too) runs
   * on to its hard limit (7.1), unless the mode is `EndRealm`, a user's
   * Ctrl+C (32.5): then the realm is killed once the grace period has passed,
   * as at the hard limit, and programs waiting in it fail as they do then.
   */
  kill(execution: ExecRequest['execution'], mode: KillMode): void {
    this.tellRunning({ kind: 'Kill', execution });
    const run = this.runs.get(execution);
    if (run === undefined || run.killed || mode === 'Ask') return;
    run.killed = true;
    if (run.realm !== undefined) this.escalate(run);
  }

  private escalate(run: Run): void {
    const realm = run.realm;
    if (realm === undefined || run.timer !== undefined) return;
    run.timer = setTimeout(() => {
      if (realm.alive) realm.link.kill();
    }, this.options.hardKillGraceMs);
  }

  /**
   * Tells the realm about a program it runs. It never starts a realm: one that has ended, or never started,
   * runs no program, so there is no one to tell. Anything but `Done` is reported, as nobody waits for the answer.
   */
  private tellRunning(body: Extract<RealmRequestBody, { kind: 'HostReturn' | 'Kill' }>): void {
    const report = (detail: string): void => this.options.log.warn(`workspace: ${body.kind} for ${body.execution}: ${detail}`, correlation({ realmRun: body.execution }));
    this.realm
      .then(
        async (realm) => {
          if (!realm.alive) return;
          const id = this.nextId++;
          try {
            const reply = await new Promise<RealmMessageBody>((resolve, reject) => {
              realm.waiting.set(id, { settle: resolve, fail: reject, hostCall: () => undefined, started: () => undefined });
              realm.link.send(realmRequest.encode({ id, body, trace: none }));
            });
            if (reply.kind !== 'Done') report(reply.kind === 'Fault' ? reply.detail : `unexpected reply ${reply.kind}`);
          } catch (cause) {
            // The realm ended before it answered: the program ended with it.
            if (realm.alive) report(cause instanceof Error ? cause.message : 'the request failed');
          }
        },
        () => undefined,
      )
      .catch((cause: unknown) => report(cause instanceof Error ? cause.message : 'the request failed'));
  }

  /**
   * Kills the realm when it is the session's own; there is no gentler way to
   * stop it (K1). A named sandbox's realm is left running for the other
   * sessions in it, and only this session's link to it ends (section 28).
   */
  async terminate(): Promise<void> {
    const realm = await this.realm.catch(() => undefined);
    if (realm === undefined) return;
    if (realm.alive) {
      realm.alive = false;
      realm.link.leave();
    }
    await realm.ended;
  }
}
