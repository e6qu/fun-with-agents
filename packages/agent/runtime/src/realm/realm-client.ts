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
import type { EntryInfo, ExecRequest, FsReply, FsRequest, HostCallResult, LayerId, Option, TraceContext, WheelUnpackReply, WorkspacePath } from '@fwa/core';
import { correlation } from '../observability/observer.ts';
import type { Observer } from '../observability/observer.ts';
import { parseJson } from '@fwa/codec';
import type { GitReply, GitRequest } from '@fwa/git';
import type { NpmReply, NpmRequest } from '@fwa/npm/protocol';
import { realmMessage, realmReply, realmRequest } from '@fwa/ports';
import type { EnvironmentCopy, EnvironmentRanges, ExecWatch, HostCallRequest, KillMode, MountPiece, MountPlan, ProcessResult, RealmMessageBody, RealmRequestBody, ReplyPhase, WheelInstallRequest, Workspace } from '@fwa/ports';

/** What the client is told about one realm it started. */
export interface RealmLinkEvents {
  /** One encoded message from the realm. */
  readonly line: (line: string) => void;
  /** The realm has gone, however that came about. Called once. */
  readonly ended: (detail: string) => void;
}

/** One started realm, as the client holds it. */
export interface RealmLink {
  /** A named sandbox can reattach to an already-running realm. Its broker
   * can refuse one request without crashing the shared process. */
  readonly shared?: true;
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

export interface ShellEnvironment {
  readonly run: (client: RealmClient, request: ExecRequest, onHostCall: (call: HostCallRequest) => void, watch?: ExecWatch) => Promise<ProcessResult>;
  readonly answer: (execution: ExecRequest['execution'], index: number, result: HostCallResult) => boolean;
  readonly cancel: (execution: ExecRequest['execution']) => void;
  readonly stop: () => void | Promise<void>;
}

export interface RealmClientOptions {
  readonly shell?: ShellEnvironment;
  readonly start: StartRealm;
  /** Time for a new link to report Ready. Defaults to two minutes, including workspace restore. */
  readonly readyTimeoutMs?: number;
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
  phase: ReplyPhase;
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

// Fence the old link before calling the transport. A buffered success or
// host call can arrive synchronously from kill(), or before the close event.
function retire(realm: Realm, action: 'kill' | 'leave'): void {
  if (!realm.alive) return;
  realm.alive = false;
  realm.link[action]();
}

/** Before dispatch a stop is local. Afterwards only the receiving realm owns this run. */
interface Run {
  realm: Realm | undefined;
  readonly cancelWait: () => void;
  cancelled: boolean;
  started: boolean;
  hardStop: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export interface OpenedRealm {
  readonly workspace: RealmClient;
  /** Current layer for mount checks. The permanent pin is workspace.identity. */
  readonly root: LayerId;
  readonly database: 'Created' | 'Opened';
}

export class RealmClient implements Workspace {
  private readonly options: RealmClientOptions;
  private realm: Realm;
  /** Stable across depth merges, even when the current base layer changes. */
  readonly identity: LayerId;
  private waking: Promise<Realm> | undefined;
  private opening: Realm | undefined;
  private stops = 0;
  private nextId = 1;
  /** The runs asked for and not yet ended, by execution. */
  private readonly runs = new Map<string, Run>();

  private constructor(options: RealmClientOptions, realm: Realm, root: LayerId) {
    this.options = options;
    this.realm = realm;
    this.identity = root;
  }

  /** Starts the realm and waits until it reports that it is contained and ready. */
  static async open(options: RealmClientOptions): Promise<OpenedRealm> {
    // Awaited before anything is built on it: a realm that refuses to start is this call's one
    // failure, not also a second promise that nobody holds.
    if (options.readyTimeoutMs !== undefined &&
        (!Number.isSafeInteger(options.readyTimeoutMs) || options.readyTimeoutMs < 1 || options.readyTimeoutMs > 2_147_483_647)) {
      throw new Error('invalid realm readiness timeout');
    }
    const ready = await RealmClient.spawn(options);
    if (!ready.realm.alive) throw new Error('the workspace realm ended at startup');
    const workspace = new RealmClient(options, ready.realm, ready.root);
    return { workspace, root: ready.base.kind === 'Some' ? ready.base.value : ready.root, database: ready.database };
  }

  private static spawn(options: RealmClientOptions, expected?: LayerId, opening?: (realm: Realm) => void): Promise<{ readonly realm: Realm; readonly root: LayerId; readonly base: Option<LayerId>; readonly database: 'Created' | 'Opened' }> {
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
          retire(realm, 'leave');
        }, options.idleMs);
      };
      let failure: Error | undefined;
      const refuse = (detail: string) => {
        if (failure) return;
        failure = new Error(detail);
        const realm = held.realm;
        if (realm) retire(realm, 'leave');
      };
      const events: RealmLinkEvents = {
        line: (line) => {
          if (!held.realm?.alive) return;
          const message = parseJson(realmMessage, line);
          if (!message.ok) {
            return refuse(`the realm sent something that does not parse at ${message.error.path}`);
          }
          const { id, body } = message.value;
          if (!ready) {
            if (id === 0 && body.kind === 'Fault') return refuse(`the workspace realm refused to start: ${body.detail}`);
            if (id !== 0 || body.kind !== 'Ready') return refuse('unexpected realm startup reply');
            if (body.base.kind === 'Some' && (body.database !== 'Opened' || held.realm.link.shared)) {
              return refuse('unexpected replacement base layer');
            }
            if (expected !== undefined) {
              if (body.root !== expected) return refuse('workspace root changed during recovery');
              if (!held.realm.link.shared && body.database !== 'Opened') return refuse('the replacement realm created a new workspace');
            }
            ready = true;
            clearTimeout(startup);
            armIdle();
            resolve({ realm: held.realm, root: body.root, base: body.base, database: body.database });
            return;
          }
          const request = waiting.get(id);
          if (!request || realmReply(request.phase, body) === 'Invalid') return refuse('unexpected realm reply');
          if (body.kind === 'HostCall') {
            request.hostCall({ index: body.index, tool: body.tool, args: body.args });
            return;
          }
          if (body.kind === 'Started') {
            request.phase = 'Running';
            request.started();
            return;
          }
          waiting.delete(id);
          request.settle(body);
          // Ordinary command errors are typed replies. A Fault from a
          // private realm makes all remaining volatile state suspect.
          if (body.kind === 'Fault' && !held.realm.link.shared) return refuse(body.detail);
          armIdle();
        },
        ended: (detail) => {
          clearTimeout(startup);
          clearTimeout(idle);
          if (held.realm !== undefined) held.realm.alive = false;
          const cause = failure ?? new Error(`the workspace realm ended (${detail})`);
          if (!ready) reject(cause);
          for (const request of waiting.values()) request.fail(cause);
          waiting.clear();
          signalEnd();
        },
      };
      // A host can report readiness synchronously from start. Preserve the
      // order of these events until the link is available to their handlers.
      const early: (() => void)[] = [];
      const link = options.start({
        line: line => held.realm ? events.line(line) : early.push(() => events.line(line)),
        ended: detail => held.realm ? events.ended(detail) : early.push(() => events.ended(detail)),
      });
      const startup = setTimeout(() => refuse('timeout waiting for workspace realm readiness'), options.readyTimeoutMs ?? 120_000);
      held.realm = { link, waiting, ended, alive: true };
      opening?.(held.realm);
      for (const deliver of early) deliver();
    });
  }

  private async current(run?: Run): Promise<Realm> {
    const previous = this.realm;
    if (previous.alive) return previous;
    // The old process can still own the database and the last worker slot.
    const stops = this.stops;
    await previous.ended;
    if (stops !== this.stops) throw new Error('the workspace realm was stopped before restart');
    if (run?.cancelled) throw new Error('the run was stopped');
    if (this.realm !== previous) return this.realm;
    // Concurrent callers share one attempt. A replacement that dies at
    // Ready fails this request. Only a later request may try again.
    this.waking ??= RealmClient.spawn(this.options, this.identity, realm => { this.opening = realm; }).then(({ realm }) => {
      this.realm = realm;
      return realm;
    }).finally(() => {
      this.opening = undefined;
      this.waking = undefined;
    });
    return this.waking;
  }

  private async request(body: RealmRequestBody): Promise<RealmMessageBody> {
    return this.send(await this.current(), body);
  }

  private send(realm: Realm, body: RealmRequestBody, hostCall: Waiting['hostCall'] = () => undefined,
    started: Waiting['started'] = () => undefined, trace: Option<TraceContext> = none): Promise<RealmMessageBody> {
    const id = this.nextId++;
    return new Promise<RealmMessageBody>((resolve, reject) => {
      // A realm that ended since it was found alive has failed what waited in it already, and would answer nothing more.
      if (!realm.alive) {
        reject(new Error('the workspace realm ended before the request was sent'));
        return;
      }
      const line = realmRequest.encode({ id, body, trace: trace.kind === 'Some' ? some(formatTraceparent(trace.value)) : none });
      realm.waiting.set(id, { phase: body.kind, settle: resolve, fail: reject, hostCall, started });
      try {
        realm.link.send(line);
      } catch (cause) {
        // A broken send can leave the outcome unknown. Never replay it or
        // leave its waiter holding a capacity slot indefinitely.
        realm.waiting.delete(id);
        reject(cause);
        retire(realm, 'leave');
      }
    });
  }

  async finishSharedImport(tree: LayerId, id: string, action: 'Publish' | 'Discard'): Promise<Option<LayerId>> {
    const reply = await this.request({ kind: 'FinishSharedImport', tree, id, action });
    if (reply.kind === 'SharedImportDone') return reply.sealed;
    throw new Error(reply.kind === 'Fault' ? reply.detail : 'unexpected shared import reply');
  }

  async stageEnvironment(batch: string, action: 'Begin' | 'Append' | 'Discard', pieces: readonly MountPiece[]): Promise<FsReply> {
    const reply = await this.request({ kind: 'StageEnvironment', batch, action, pieces });
    if (reply.kind === 'FsDone') return reply.reply;
    throw new Error(reply.kind === 'Fault' ? reply.detail : 'unexpected environment staging reply');
  }

  async applyEnvironment(layer: LayerId, root: WorkspacePath, before: readonly EntryInfo[], edits: readonly FsRequest[], executables: readonly WorkspacePath[], batch: string, reuse: readonly WorkspacePath[] = [],
    ranges: readonly EnvironmentRanges[] = [], copies: readonly EnvironmentCopy[] = []): Promise<FsReply> {
    const publication = { batch, reuse, layer, root, before, edits, executables };
    // A separate tag keeps an older worker from treating packed bytes
    // as a complete replacement if it ignores extra fields.
    const reply = await this.request(copies.length
      ? { kind: 'ApplyEnvironmentCopies', ...publication, ranges, copies }
      : ranges.length
        ? { kind: 'ApplyEnvironmentRanges', ...publication, ranges }
        : { kind: 'ApplyEnvironment', ...publication });
    if (reply.kind === 'FsDone') return reply.reply;
    throw new Error(reply.kind === 'Fault' ? reply.detail : 'unexpected environment reply');
  }

  async fs(request: FsRequest): Promise<FsReply> {
    const reply = await this.request({ kind: 'Fs', request });
    if (reply.kind === 'FsDone') return reply.reply;
    throw new Error(reply.kind === 'Fault' ? `workspace: ${reply.detail}` : `workspace: unexpected reply ${reply.kind}`);
  }

  async exec(request: ExecRequest, onHostCall: (call: HostCallRequest) => void, watch?: ExecWatch): Promise<ProcessResult> {
    if (this.options.shell && !watch?.builtinShell && request.program.kind === 'Shell') return this.options.shell.run(this, request, onHostCall, watch);
    const empty = new Uint8Array(0);
    // The hard limit: kill the realm (7.1). It counts from when the program starts to run, not from
    // when it was asked for: programs run one at a time, and one that waits its turn is not running.
    let timer: ReturnType<typeof setTimeout> | undefined = undefined;
    const killed = (detail: string): ProcessResult => ({ end: { kind: 'Killed', detail }, stdout: empty, stderr: empty, value: none, changes: [] });
    if (this.runs.has(request.execution)) return killed('the execution is already active');
    let cancelWait: () => void = () => undefined;
    const cancelled = new Promise<undefined>(resolve => { cancelWait = () => resolve(undefined); });
    const run: Run = { realm: undefined, cancelWait, cancelled: false, started: false, hardStop: false, timer: undefined };
    this.runs.set(request.execution, run);
    const arm = (realm: Realm): void => {
      if (timer !== undefined) return;
      timer = setTimeout(() => retire(realm, 'kill'), request.limits.wallMs + this.options.hardKillGraceMs);
      run.started = true;
      if (run.hardStop) this.escalate(run);
      watch?.started();
    };
    try {
      // A slow wake can serve other callers too. Cancel only this wait and
      // check again before dispatch even if readiness won the promise race.
      const realm = await Promise.race([this.current(run), cancelled]);
      if (!realm || run.cancelled) return killed('the run was stopped');
      run.realm = realm;
      const reply = await this.send(realm, { kind: 'Exec', request, prelude: this.options.prelude() }, onHostCall, () => arm(realm), watch?.trace ?? none);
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
      return killed(detail);
    } catch (cause) {
      // The realm died under the program: a kill, reported as one. No file data is lost.
      return killed(cause instanceof Error ? cause.message : 'the workspace realm ended');
    } finally {
      clearTimeout(timer);
      clearTimeout(run.timer);
      if (this.runs.get(request.execution) === run) this.runs.delete(request.execution);
    }
  }

  async installWheel(request: WheelInstallRequest): Promise<WheelUnpackReply> {
    const reply = await this.request({ kind: 'InstallWheel', layer: request.layer, fileName: request.fileName, sha256: request.sha256, target: request.target, wheel: octetPayload(request.wheel), record: request.record });
    if (reply.kind === 'WheelDone') return reply.reply;
    throw new Error(reply.kind === 'Fault' ? `workspace: ${reply.detail}` : `workspace: unexpected reply ${reply.kind}`);
  }

  async git(request: GitRequest): Promise<GitReply> {
    const reply = await this.request({ kind: 'Git', request });
    if (reply.kind === 'GitDone') return reply.reply;
    throw new Error(reply.kind === 'Fault' ? `workspace: ${reply.detail}` : `workspace: unexpected reply ${reply.kind}`);
  }

  async npm(request: NpmRequest): Promise<NpmReply> {
    const reply = await this.request({ kind: 'Npm', request });
    if (reply.kind === 'NpmDone') return reply.reply;
    throw new Error(reply.kind === 'Fault' ? `workspace: ${reply.detail}` : `workspace: unexpected reply ${reply.kind}`);
  }

  // The four requests below are for the host that opens a session (design 16, X2). They are not part of the
  // `Workspace` port, so nothing an agent asks for can reach them.

  private async mountStep(body: RealmRequestBody): Promise<void> {
    const reply = await this.request(body);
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
    const reply = await this.request({ kind: 'MountOverlays', mounts, limit });
    if (reply.kind === 'Overlays') return reply.paths;
    throw new Error(reply.kind === 'Fault' ? `workspace: ${reply.detail}` : `workspace: unexpected reply ${reply.kind}`);
  }

  hostReturn(execution: ExecRequest['execution'], index: number, order: number, result: HostCallResult): void {
    if (this.options.shell?.answer(execution, index, result)) return;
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
    this.options.shell?.cancel(execution);
    const run = this.runs.get(execution);
    if (!run || run.cancelled || run.hardStop) return;
    if (!run.realm) {
      run.cancelled = true;
      run.cancelWait();
      return;
    }
    this.tellRunning({ kind: 'Kill', execution });
    if (mode === 'Ask') return;
    run.hardStop = true;
    if (run.started) this.escalate(run);
  }

  private escalate(run: Run): void {
    const realm = run.realm;
    if (realm === undefined || run.timer !== undefined) return;
    run.timer = setTimeout(() => {
      retire(realm, 'kill');
    }, this.options.hardKillGraceMs);
  }

  /**
   * Tells the realm about a program it runs. It never starts a realm: one that has ended, or never started,
   * runs no program, so there is no one to tell. Anything but `Done` is reported, as nobody waits for the answer.
   */
  private tellRunning(body: Extract<RealmRequestBody, { kind: 'HostReturn' | 'Kill' }>): void {
    const report = (detail: string): void => this.options.log.warn(`workspace: ${body.kind} for ${body.execution}: ${detail}`, correlation({ realmRun: body.execution }));
    const realm = this.runs.get(body.execution)?.realm;
    if (!realm?.alive) return;
    void this.send(realm, body).then(reply => {
      if (reply.kind !== 'Done') report(reply.kind === 'Fault' ? reply.detail : `unexpected reply ${reply.kind}`);
    }).catch((cause: unknown) => {
      if (realm.alive) report(cause instanceof Error ? cause.message : 'the request failed');
    });
  }

  /**
   * Kills the realm when it is the session's own; there is no gentler way to
   * stop it (K1). A named sandbox's realm is left running for the other
   * sessions in it, and only this session's link to it ends (section 28).
   */
  async terminate(): Promise<void> {
    // Cancel work waiting for the old slot as well as a replacement still
    // loading its files. A later request can explicitly wake the client.
    const stopping = this.options.shell?.stop();
    this.stops++;
    const waking = this.waking;
    const realm = this.opening ?? this.realm;
    retire(realm, 'leave');
    await Promise.all([realm.ended, stopping]);
    if (waking) await waking.catch(() => undefined);
  }
}
