// A named sandbox's process (section 28): long-lived, started by the command
// line and no child of any session. It owns the sandbox's realm, started
// confined exactly as a session starts its own (section 11), and listens on a
// Unix-domain socket in the sandbox's directory, which only its user can
// enter. Sessions connect to it, join, and send the realm protocol of every
// host; the process parses each request (19.2), keeps each session's program
// ids and keyed requests apart under its member id, gives the realm one
// program at a time taking the sessions in turn, does a snapshot or a rewind
// of the shared working tree so the tree keeps its id, and tells the other
// sessions of a rewind.
//
// Crash-only (section 23): it is stopped by being killed. Its records and the
// realm's database are where it starts from again.

import { chmodSync, existsSync, rmSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import type { Socket } from 'node:net';
import process from 'node:process';
import { EffectId, formatTraceparent, none, octetPayload, parseTraceparent, some } from '@fwa/core';
import type { ExecRequest, FsRequest, LayerId, Option, Signal } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import { realmMessage, realmReply, realmRequest } from '@fwa/ports';
import type { RealmMessageBody, RealmRequestBody, ReplyPhase, Telemetry } from '@fwa/ports';
import type { HandedOutToken } from '@fwa/egress';
import { correlation, discardTelemetry } from '@fwa/runtime';
import type { OpenSpan } from '@fwa/runtime';
import { buildVersion, openProcessSignals, sampleMemoryEvery } from '../observability/process-signals.ts';
import { onLines } from '../realm/lines.ts';
import { realmOptionsFor } from '../realm/realm-files.ts';
import { startRealmProcess } from '../realm/node-workspace.ts';
import type { RealmProcess } from '../realm/node-workspace.ts';
import type { RuntimeHost } from '../hosts/runtime-host.ts';
import { nextTurn } from './pure/turns.ts';
import type { Waiting } from './pure/turns.ts';
import { settingsDifferences } from './pure/sandbox-rules.ts';
import { REALM_LINE, SANDBOX_LINE, SANDBOX_PROTOCOL, fromSandbox, toSandbox } from './sandbox-protocol.ts';
import type { FromSandbox, SandboxPaths, SandboxStatus, ToSandbox } from './sandbox-protocol.ts';
import { takeProcessLock } from './process-lock.ts';
import { openSandboxRecords } from './sandbox-records.ts';
import { sandboxDirectoryProblem } from './sandbox-ownership.ts';
import type { Member } from './sandbox-records.ts';

/** One connection: a session once it has joined, or the command line asking for status or a stop. */
interface Connection {
  readonly socket: Socket;
  member: Option<Member>;
  /** Whether frames may still be sent to it. */
  open: boolean;
  /** Whether what the session held has been let go: its programs stopped, its turn at the mounts given up. Once. */
  left: boolean;
}

/** A request the realm has not answered yet, and whom the answer is for. */
interface Pending {
  phase: ReplyPhase;
  readonly connection: Connection;
  readonly member: Member;
  /** The id the session gave the request. */
  readonly id: number;
  readonly kind: 'Program' | 'Nested' | 'CommitMounts' | 'Other';
  /** A program's time limit, for the hard kill (7.1). */
  readonly wallMs: number;
  readonly execution: Option<string>;
  /** The member-scoped journal key of a shared rewind. */
  readonly rewind: Option<EffectId>;
  /** A program's span in this process (OB2), ended when the realm has answered it. */
  readonly span: Option<OpenSpan>;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/** A request held until it may go to the realm: a program waiting for its turn, or a mount step for its holder. */
interface Held {
  readonly connection: Connection;
  readonly member: Member;
  readonly id: number;
  readonly body: RealmRequestBody;
  /** The traceparent the session sent with the request, if any. */
  readonly trace: Option<string>;
}

interface Realm {
  retired: boolean;
  readonly process: RealmProcess;
  readonly pending: Map<number, Pending>;
  readonly database: 'Created' | 'Opened';
}

type RealmState =
  | { readonly kind: 'Stopped' }
  | { readonly kind: 'Starting'; readonly ready: Promise<Realm> }
  | { readonly kind: 'Running'; readonly realm: Realm };

/**
 * What the process's log file (`sandbox.log`) shows of its signals: each log
 * line. A start that fails shows the end of that file.
 */
function logFile(write: (text: string) => void): Telemetry {
  return {
    emit: (signal: Signal) => {
      if (signal.kind === 'Log') write(`${new Date(signal.timeMs).toISOString()} ${signal.level} ${signal.message}\n`);
    },
    read: (query) => discardTelemetry.read(query),
  };
}

/** Runs a named sandbox's process. `paths` is where the sandbox is; its records were written when it was made. */
export async function runSandboxProcess(host: RuntimeHost, paths: SandboxPaths, sandboxes: string): Promise<void> {
  // A process serving a directory other users can reach would hand them its socket (C1).
  const unsafe = sandboxDirectoryProblem(paths.directory);
  if (unsafe.kind === 'Some') throw new Error(unsafe.value);
  const records = openSandboxRecords(paths.records);
  const settings = records.settings;
  const realmOptions = realmOptionsFor(paths.database, settings);
  // The signals are under the sandbox's directory, beside its records, outside the one directory the realm may
  // write. The sandbox holds no secret (every request out goes through each session's egress proxy), so there is
  // nothing for a redaction to take out: a test checks a session's bound secret never appears here (OB5).
  const signals = openProcessSignals({
    settings: records.observability,
    base: paths.directory,
    role: 'sandbox',
    redact: (text) => text,
    also: logFile((text) => process.stderr.write(text)),
    version: buildVersion(host),
    attributes: [['fwa.sandbox', records.name]],
    now: Date.now,
  });
  const observe = signals.observer('sandbox');
  const log = (text: string): void => observe.info(text);
  sampleMemoryEvery(signals.observer('host'));

  // Taken before the socket is probed and replaced: with a probe alone, two processes started together could
  // both find nothing there, and the second would unlink the first's socket and serve the same database beside it.
  const lock = takeProcessLock(paths.lock);
  if (lock.kind === 'None') throw new Error(`sandbox "${records.name}" already has a process: it holds ${paths.lock}`);
  // Held until the process ends; the reference keeps the connection, and with it the lock, from being collected.
  process.once('exit', () => lock.value.close());
  if (await answers(paths.socket)) throw new Error(`sandbox "${records.name}" already has a process: its socket answers`);
  // A socket file with nothing behind it is what a killed process leaves; it is in the way of listening.
  rmSync(paths.socket, { force: true });

  const connections = new Set<Connection>();
  let state: RealmState = { kind: 'Stopped' };
  let nextRealmId = 1;
  let programs: Waiting<Held>[] = [];
  let running: Option<number> = none;
  let lastServed: Option<string> = none;
  let mountHolder: Connection | undefined;
  let committing = false;
  let mountWaiting: Held[] = [];

  const send = (connection: Connection, frame: FromSandbox): void => {
    if (connection.open) connection.socket.write(`${SANDBOX_LINE}${fromSandbox.encode(frame)}\n`);
  };
  const reply = (connection: Connection, id: number, body: RealmMessageBody): void => {
    if (connection.open) connection.socket.write(`${REALM_LINE}${realmMessage.encode({ id, body })}\n`);
  };
  const close = (connection: Connection): void => {
    if (!connection.open) return;
    connection.open = false;
    connection.socket.end();
    connection.socket.destroy();
  };
  const joined = (): readonly Connection[] => [...connections].filter((connection) => connection.open && connection.member.kind === 'Some');

  // The idle stop: the process was started detached and outlives every command and session, so a sandbox nobody
  // joins would otherwise run, with its realm, until someone stops it. It runs while no session is joined, from
  // when the process listens and from when the last session leaves; a session joining ends it. A connection that
  // only asks the status does not join, and so does not keep the sandbox running.
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const stopIdle = (): void => {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    idleTimer = undefined;
  };
  const startIdle = (): void => {
    stopIdle();
    idleTimer = setTimeout(() => {
      log(`no session has been joined for ${records.idleStopMs} ms; the process ends`);
      if (state.kind === 'Running') state.realm.process.kill();
      // Crash-only (K1), as a stop is: nothing is flushed that was not already committed.
      process.exit(0);
    }, records.idleStopMs);
  };

  const tree = (): LayerId => {
    const value = records.tree();
    if (value.kind === 'None') throw new Error('the sandbox has no working tree yet');
    return value.value;
  };

  const forward = (realm: Realm, held: Held, kind: Pending['kind'], extra: { readonly wallMs: number; readonly execution: Option<string>; readonly rewind: Option<EffectId> }): number => {
    const realmId = nextRealmId++;
    // A program is a span here, in the trace of the session's span that ran it (OB2): the time it waited for its turn
    // and ran, in the realm the sessions share.
    const parent = held.trace.kind === 'Some' ? parseTraceparent(held.trace.value) : none;
    const span =
      held.body.kind === 'Exec'
        ? some(
            observe
              .within(parent)
              .with([...correlation({ session: held.member.session, realmRun: held.body.request.execution }), ['fwa.sandbox.member', held.member.id]])
              .start(`execute_code ${held.body.request.program.kind}`, 'Server'),
          )
        : none;
    realm.pending.set(realmId, { phase: held.body.kind, connection: held.connection, member: held.member, id: held.id, kind, ...extra, span, timer: undefined });
    const trace = span.kind === 'Some' ? some(formatTraceparent(span.value.context)) : held.trace;
    realm.process.send(realmRequest.encode({ id: realmId, body: held.body, trace }));
    return realmId;
  };

  const dispatch = (): void => {
    if (state.kind !== 'Running' || state.realm.retired || running.kind === 'Some') return;
    const realm = state.realm;
    const ring = records.members().map((member) => member.id);
    for (;;) {
      const turn = nextTurn(programs, ring, lastServed);
      if (turn.kind === 'None') return;
      programs = [...turn.value.rest];
      const held = turn.value.chosen.item;
      // A session that has left takes its waiting programs with it.
      if (!held.connection.open || held.body.kind !== 'Exec') continue;
      lastServed = some(held.member.id);
      running = some(forward(realm, held, 'Program', { wallMs: held.body.request.limits.wallMs, execution: some(held.body.request.execution), rewind: none }));
      return;
    }
  };

  const takeMounts = (): void => {
    if (state.kind !== 'Running' || state.realm.retired || committing) return;
    const realm = state.realm;
    for (;;) {
      mountWaiting = mountWaiting.filter((held) => held.connection.open);
      const index = mountHolder ? mountWaiting.findIndex((held) => held.connection === mountHolder) : 0;
      const next = mountWaiting[index];
      if (!next) return;
      mountWaiting.splice(index, 1);
      if (next.body.kind === 'StageMounts') mountHolder = next.connection;
      else if (mountHolder !== next.connection) {
        // A reconnect has the same member id, but owns no staged data.
        reply(next.connection, next.id, { kind: 'Fault', detail: 'start a new mount replacement on this connection' });
        continue;
      }
      committing = next.body.kind === 'CommitMounts';
      forward(realm, next, committing ? 'CommitMounts' : 'Other', { wallMs: 0, execution: none, rewind: none });
      if (committing) return;
    }
  };

  const releaseMounts = (connection: Connection): void => {
    if (mountHolder !== connection) return;
    mountHolder = undefined;
    committing = false;
    takeMounts();
  };

  const killRealm = (why: string): void => {
    if (state.kind !== 'Running' || state.realm.retired) return;
    state.realm.retired = true;
    log(`killing the realm: ${why}`);
    state.realm.process.kill();
  };

  const settleRewind = (key: EffectId, undone: Option<{ readonly paths: readonly string[]; readonly total: number }>): void => {
    const notices = records.finishRewind(key, undone);
    if (!notices.length) return;
    const recipients = new Map(notices.map(notice => [notice.member, notice]));
    for (const connection of joined()) {
      if (connection.member.kind === 'None') continue;
      const notice = recipients.get(connection.member.value.id);
      if (notice) send(connection, { kind: 'Notice', seq: notice.seq, text: notice.text });
    }
    log(`shared rewind ${key} committed with ${notices.length} notices`);
  };

  const onRealmMessage = (realm: Realm, line: string): void => {
    if (realm.retired) return;
    const message = parseJson(realmMessage, line);
    if (!message.ok) {
      killRealm(`the realm sent something that does not parse at ${message.error.path}`);
      return;
    }
    const { id, body } = message.value;
    if (id === 0) {
      killRealm('the realm sent an uncorrelated reply');
      return;
    }
    const pending = realm.pending.get(id);
    if (pending === undefined) return;
    if (realmReply(pending.phase, body) === 'Invalid') return killRealm('unexpected realm reply');
    if (body.kind === 'Fault') {
      killRealm(body.detail);
      reply(pending.connection, pending.id, body);
      return;
    }
    if (body.kind === 'Started') {
      pending.phase = 'Running';
      // The hard limit (7.1), kept here as well as in the session: a program whose session has gone still ends.
      pending.timer = setTimeout(() => killRealm(`a program of ${pending.member.id} passed its time limit and the grace period`), pending.wallMs + settings.processKillGraceMs);
      reply(pending.connection, pending.id, body);
      return;
    }
    if (body.kind === 'HostCall') {
      reply(pending.connection, pending.id, body);
      return;
    }
    realm.pending.delete(id);
    clearTimeout(pending.timer);
    if (pending.span.kind === 'Some') {
      const end = body.kind === 'ProcessDone' ? body.end : undefined;
      pending.span.value.end(
        end !== undefined && end.kind === 'Exited' && end.code === 0 ? { kind: 'Ok' } : { kind: 'Error', message: end === undefined ? body.kind : end.kind === 'Exited' ? `exit code ${end.code}` : end.kind },
      );
    }
    if (body.kind === 'SharedTreeDone') {
      if (pending.rewind.kind === 'Some') {
        if (body.reply.kind !== 'Rewound' && body.reply.kind !== 'FsFailed') return killRealm('unexpected shared rewind result');
        settleRewind(pending.rewind.value, body.reply.kind === 'Rewound' ? some(body.undone) : none);
      }
      reply(pending.connection, pending.id, { kind: 'FsDone', reply: body.reply });
    } else {
      reply(pending.connection, pending.id, body);
    }
    if (pending.kind === 'CommitMounts') releaseMounts(pending.connection);
    if (running.kind === 'Some' && running.value === id) {
      running = none;
      dispatch();
    }
  };

  const onRealmEnded = (detail: string): void => {
    observe.warn(`the realm ended (${detail})`);
    if (state.kind === 'Running') {
      for (const pending of state.realm.pending.values()) {
        clearTimeout(pending.timer);
        if (pending.span.kind === 'Some') pending.span.value.end({ kind: 'Error', message: `the realm ended (${detail})` });
      }
    }
    state = { kind: 'Stopped' };
    programs = [];
    running = none;
    mountHolder = undefined;
    committing = false;
    mountWaiting = [];
    // Every session's link to that realm ends with it: each sees its program killed, and joins again at its
    // next request, which starts a new realm on the same database (S4).
    for (const connection of joined()) close(connection);
  };

  const startRealm = (): Promise<Realm> =>
    new Promise<Realm>((resolve, reject) => {
      let realm: Realm | undefined;
      let ready = false;
      let failure: Error | undefined;
      const tree = records.tree();
      if (tree.kind === 'None' && records.members().length) throw new Error('the shared workspace has lost its root record');
      // A killed broker may have sent a rewind without observing the result.
      // Resolve each intent from the workspace before accepting any member.
      const unresolved = records.unfinishedRewinds();
      let index = 0;
      let lookup = 0;
      const child = startRealmProcess(
        host,
        realmOptions,
        {
          line: (line) => {
            if (failure) return;
            try {
              if (ready && realm) return onRealmMessage(realm, line);
              const message = parseJson(realmMessage, line);
              if (!message.ok) throw new Error('invalid realm startup reply');
              const { id, body } = message.value;
              if (body.kind === 'Fault') throw new Error(`the realm refused to start: ${body.detail}`);
              if (!realm) {
                if (id !== 0 || body.kind !== 'Ready') throw new Error('unexpected realm startup reply');
                if (tree.kind === 'None') records.setTree(body.root);
                else if (body.database !== 'Opened' || tree.value !== body.root) throw new Error('workspace root changed');
                realm = { process: child, pending: new Map(), database: body.database, retired: false };
              } else {
                const key = unresolved[index];
                if (!key || id !== lookup || body.kind !== 'SharedRewindStatus') throw new Error('unexpected rewind recovery reply');
                settleRewind(key, body.undone);
                index++;
              }
              const key = unresolved[index];
              if (key) {
                lookup = nextRealmId++;
                child.send(realmRequest.encode({ id: lookup, body: { kind: 'LookupSharedRewind', key }, trace: none }));
                return;
              }
              clearTimeout(deadline);
              ready = true;
              resolve(realm);
            } catch (cause) {
              failure = cause instanceof Error ? cause : new Error('the workspace could not be opened');
              if (ready) killRealm(failure.message);
              else child.kill();
            }
          },
          ended: (detail) => {
            clearTimeout(deadline);
            if (realm) realm.retired = true;
            if (!ready) reject(failure ?? new Error(`the realm ended before it was ready (${detail})`));
            else onRealmEnded(detail);
          },
        },
        observe.as('realm'),
        tree.kind === 'Some' ? { kind: 'Shared', root: tree.value } : undefined,
      );
      const deadline = setTimeout(() => {
        failure = new Error('timeout recovering the shared workspace');
        child.kill();
      }, 120_000);
    });

  const realmNow = async (): Promise<Realm> => {
    if (state.kind === 'Running') {
      if (state.realm.retired) throw new Error('the workspace realm is stopping');
      return state.realm;
    }
    if (state.kind === 'Starting') return state.ready;
    log('starting the realm');
    const ready = startRealm();
    state = { kind: 'Starting', ready };
    try {
      const realm = await ready;
      if (realm.retired) throw new Error('the shared workspace ended during startup');
      state = { kind: 'Running', realm };
      log(`the realm is ready; the working tree is ${tree()}`);
      return realm;
    } catch (cause) {
      state = { kind: 'Stopped' };
      throw cause;
    }
  };

  /** Puts a session's id in front of a program id or a key, so that no two sessions' can be the same. */
  const own = (member: Member, id: string): Option<EffectId> => {
    const text = `${member.id}-${id}`;
    return EffectId.is(text) ? some(text) : none;
  };

  const ownedFs = (member: Member, request: FsRequest): Option<FsRequest> => {
    if (request.kind !== 'Snapshot' && request.kind !== 'SnapshotRetained' && request.kind !== 'Rewind' && request.kind !== 'RewindShared' && request.kind !== 'Fork' && request.kind !== 'ImportPiece') return some(request);
    const key = own(member, request.key);
    return key.kind === 'Some' ? some({ ...request, key: key.value }) : none;
  };

  const ownedExec = (member: Member, request: ExecRequest): Option<ExecRequest> => {
    const execution = own(member, request.execution);
    if (execution.kind === 'None') return none;
    const program = request.program;
    if (program.kind === 'Index' && program.within.kind === 'Some') {
      const within = own(member, program.within.value);
      if (within.kind === 'None') return none;
      return some({ ...request, execution: execution.value, program: { ...program, within: some(within.value) } });
    }
    return some({ ...request, execution: execution.value });
  };

  const onRequest = async (connection: Connection, member: Member, line: string): Promise<void> => {
    const parsed = parseJson(realmRequest, line);
    if (!parsed.ok) {
      observe.warn(`${member.id} sent a request that does not parse at ${parsed.error.path}; its connection is closed`);
      close(connection);
      return;
    }
    const { id, body, trace } = parsed.value;
    const refuse = (detail: string): void => reply(connection, id, { kind: 'Fault', detail });
    let realm: Realm;
    try {
      realm = await realmNow();
    } catch (cause) {
      refuse(cause instanceof Error ? cause.message : 'the realm could not be started');
      return;
    }
    if (!connection.open || realm.retired || state.kind !== 'Running' || state.realm !== realm) return;
    const plain = { wallMs: 0, execution: none, rewind: none };
    switch (body.kind) {
      case 'Fs': {
        const request = ownedFs(member, body.request);
        if (request.kind === 'None') return refuse('the key of the request is too long');
        const value = request.value;
        const shared = tree();
        if (value.kind === 'ImportPiece' && value.layer === shared) return refuse('an import needs a private staging fork');
        if (value.kind === 'Seal' && value.layer === shared) return refuse('the working tree a sandbox\'s sessions share is never sealed');
        if ((value.kind === 'Snapshot' || value.kind === 'SnapshotRetained' || value.kind === 'Rewind' || value.kind === 'RewindShared') && value.layer === shared) {
          let rewind: Option<EffectId> = none;
          if (value.kind === 'Rewind' || value.kind === 'RewindShared') {
            if (!EffectId.is(value.key)) return refuse('invalid rewind key');
            rewind = some(value.key);
            if ([...realm.pending.values()].some(p => p.rewind.kind === 'Some' && p.rewind.value === value.key)) {
              return refuse('this shared rewind is already running');
            }
            if (!records.beginRewind(value.key, member.id, value.to)) return refuse('this rewind key names another snapshot');
          }
          forward(realm, { connection, member, id, body: { kind: 'SharedTree', request: value }, trace }, 'Other', {
            ...plain,
            rewind,
          });
          return;
        }
        forward(realm, { connection, member, id, body: { kind: 'Fs', request: value }, trace }, 'Other', plain);
        return;
      }
      case 'Exec': {
        const request = ownedExec(member, body.request);
        if (request.kind === 'None') return refuse('the program id is too long');
        const held: Held = { connection, member, id, body: { ...body, request: request.value }, trace };
        // An indexer asked for by a running program goes straight in: that program waits for it (22.7).
        if (request.value.program.kind === 'Index' && request.value.program.within.kind === 'Some') {
          forward(realm, held, 'Nested', { wallMs: request.value.limits.wallMs, execution: some(request.value.execution), rewind: none });
          return;
        }
        programs = [...programs, { member: member.id, item: held }];
        dispatch();
        return;
      }
      case 'HostReturn':
      case 'Kill': {
        const execution = own(member, body.execution);
        if (execution.kind === 'None') return refuse('the program id is too long');
        if (body.kind === 'Kill') {
          // A program still waiting here is unknown to the realm. Removing it
          // consumes no turn and must finish both the execution and the kill.
          const index = programs.findIndex(({ item }) => item.connection === connection &&
            item.body.kind === 'Exec' && item.body.request.execution === execution.value);
          if (index >= 0) {
            const [cancelled] = programs.splice(index, 1);
            const empty = octetPayload(new Uint8Array(0));
            reply(connection, cancelled!.item.id, {
              kind: 'ProcessDone', end: { kind: 'Killed', detail: 'the run was stopped' },
              stdout: empty, stderr: empty, value: { kind: 'NoValue' }, changes: [],
            });
            reply(connection, id, { kind: 'Done' });
            return;
          }
        }
        forward(realm, { connection, member, id, body: { ...body, execution: execution.value }, trace }, 'Other', plain);
        return;
      }
      case 'StageMounts':
      case 'StageFiles':
      case 'CommitMounts':
        // One session at a time replaces the build's mounts (16): from its first step to its commit, the others wait.
        if (body.kind !== 'StageMounts' && mountHolder !== connection &&
            !mountWaiting.some(held => held.connection === connection && held.body.kind === 'StageMounts')) {
          return refuse('start a new mount replacement on this connection');
        }
        mountWaiting = [...mountWaiting, { connection, member, id, body, trace }];
        takeMounts();
        return;
      case 'InstallWheel':
      case 'Git':
      case 'Npm':
      case 'StageEnvironment':
      case 'ApplyEnvironmentCopies':
      case 'ApplyEnvironmentRanges':
      case 'ApplyEnvironment':
      case 'MountOverlays':
        forward(realm, { connection, member, id, body, trace }, 'Other', plain);
        return;
      case 'FinishSharedImport': {
        if (body.tree !== tree() || !/^import-[0-9]+$/.test(body.id)) return refuse('invalid shared import');
        const idForMember = own(member, body.id);
        if (idForMember.kind === 'None') return refuse('the import id is too long');
        forward(realm, { connection, member, id, body: { ...body, id: idForMember.value }, trace }, 'Other', plain);
        return;
      }
      case 'LookupSharedRewind':
      case 'SharedTree':
        return refuse('a session does not send that request; the sandbox process does');
    }
  };

  const status = (): SandboxStatus => {
    const connected = new Set(joined().flatMap((connection) => (connection.member.kind === 'Some' ? [connection.member.value.id] : [])));
    const shared = records.tree();
    return {
      name: records.name,
      id: records.id,
      tree: shared.kind === 'Some' ? shared.value : '',
      realm: state.kind === 'Running' ? 'Running' : state.kind,
      members: records.members().map((member) => ({ member: member.id, directory: member.directory, session: member.session, connected: connected.has(member.id) ? 'Connected' : 'Away' })),
      waiting: programs.length,
    };
  };

  // Called when the socket closes, whoever closed it: a connection the process closed itself (a request that
  // does not parse, a second Join) still lets go of its programs and its turn at the mounts here.
  const leave = (connection: Connection): void => {
    if (connection.left) return;
    connection.left = true;
    connection.open = false;
    connections.delete(connection);
    if (connection.member.kind === 'None') return;
    const member = connection.member.value;
    log(`${member.id} left`);
    // A program of a session that has gone is stopped; what it was waiting to run is dropped.
    programs = programs.filter((entry) => entry.item.connection !== connection);
    if (state.kind === 'Running' && !state.realm.retired) {
      const realm = state.realm;
      for (const pending of realm.pending.values()) {
        if (pending.connection === connection && (pending.kind === 'Program' || pending.kind === 'Nested') && pending.execution.kind === 'Some' && EffectId.is(pending.execution.value)) {
          realm.process.send(realmRequest.encode({ id: nextRealmId++, body: { kind: 'Kill', execution: pending.execution.value }, trace: none }));
        }
      }
    }
    mountWaiting = mountWaiting.filter((held) => held.connection !== connection);
    releaseMounts(connection);
    if (joined().length === 0) startIdle();
  };

  const onJoin = async (connection: Connection, frame: Extract<ToSandbox, { readonly kind: 'Join' }>): Promise<void> => {
    const refuse = (detail: string): void => {
      send(connection, { kind: 'Refused', detail });
      close(connection);
    };
    if (frame.protocol !== SANDBOX_PROTOCOL) return refuse(`this sandbox speaks version ${SANDBOX_PROTOCOL} of the sandbox protocol, not ${frame.protocol}`);
    const differences = settingsDifferences(settings, frame.settings);
    if (differences.length > 0) return refuse(`the configuration of this session does not fit sandbox "${records.name}": ${differences.join('; ')}`);
    let realm: Realm;
    try {
      realm = await realmNow();
    } catch (cause) {
      return refuse(cause instanceof Error ? cause.message : 'the realm could not be started');
    }
    if (!connection.open) return;
    if (realm.retired || state.kind !== 'Running' || state.realm !== realm) return refuse('the shared workspace ended during startup');
    // Only now, with nothing awaited from here to the Joined frame: another connection of the same session may have
    // joined while the realm started. A new member and its notice commit together.
    const { member } = records.member(frame.directory, frame.session);
    if (joined().some((other) => other.member.kind === 'Some' && other.member.value.id === member.id)) {
      return refuse(`session "${frame.session}" in ${frame.directory} is already connected to sandbox "${records.name}"`);
    }
    connection.member = some(member);
    stopIdle();
    log(`${member.id} joined: session "${member.session}" in ${member.directory}`);
    send(connection, { kind: 'Joined', sandbox: records.id, name: records.name, member: member.id, tree: tree(), database: realm.database });
    for (const notice of records.pending(member.id)) send(connection, { kind: 'Notice', seq: notice.seq, text: notice.text });
    // The tokens other sessions' agents were handed, which a program of theirs may have left in the tree (E4.2).
    const tokens = records.handedOut(Date.now());
    if (tokens.length > 0) send(connection, { kind: 'HandedOut', tokens });
  };

  /** Tokens a session's agents were handed: kept until they expire, and passed to every other session joined now. */
  const passOn = (from: Member, tokens: readonly HandedOutToken[]): void => {
    const added = records.addHandedOut(tokens, Date.now());
    if (added.length === 0) return;
    for (const connection of joined()) {
      if (connection.member.kind === 'Some' && connection.member.value.id !== from.id) send(connection, { kind: 'HandedOut', tokens: added });
    }
  };

  const onConnection = (socket: Socket): void => {
    const connection: Connection = { socket, member: none, open: true, left: false };
    connections.add(connection);
    // Requests of one session are taken in the order they came, each once the one before it has been handed on.
    let queue: Promise<void> = Promise.resolve();
    let joinRequested = false;
    const later = (work: () => Promise<void>): void => {
      queue = queue.then(() => connection.open ? work() : undefined).catch((cause: unknown) => {
        observe.error(`a request failed: ${cause instanceof Error ? cause.message : String(cause)}`);
        close(connection);
      });
    };
    socket.on('error', () => undefined);
    socket.on('close', () => leave(connection));
    onLines(
      socket,
      (line) => {
        if (!connection.open) return;
        const member = connection.member;
        if (line.startsWith(REALM_LINE) && member.kind === 'Some') {
          const text = line.slice(REALM_LINE.length);
          later(() => onRequest(connection, member.value, text));
          return;
        }
        const frame = line.startsWith(SANDBOX_LINE) ? parseJson(toSandbox, line.slice(SANDBOX_LINE.length)) : undefined;
        if (frame === undefined || !frame.ok) {
          observe.warn('a connection sent what is not a frame of the sandbox protocol; it is closed');
          close(connection);
          return;
        }
        const value = frame.value;
        switch (value.kind) {
          case 'Join':
            // Reserve the connection before the asynchronous join. Two
            // frames in one read otherwise both see an unbound connection.
            if (joinRequested) return close(connection);
            joinRequested = true;
            later(() => onJoin(connection, value));
            return;
          case 'Ack':
            if (member.kind === 'Some') records.ack(member.value.id, value.notice);
            return;
          case 'KillRealm':
            if (member.kind === 'Some') killRealm(`${member.value.id} asked, a program of its having passed its time limit`);
            return;
          case 'HandedOut':
            if (member.kind === 'Some') passOn(member.value, value.tokens);
            return;
          case 'Status':
            send(connection, { kind: 'Status', status: status() });
            close(connection);
            return;
          case 'Stop':
            log('asked to stop');
            send(connection, { kind: 'Stopping' });
            close(connection);
            if (state.kind === 'Running') state.realm.process.kill();
            // Crash-only (K1): nothing is flushed that was not already committed.
            setTimeout(() => process.exit(0), 50);
            return;
        }
      },
      () => leave(connection),
    );
  };

  const server = createServer(onConnection);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(paths.socket, () => resolve());
  });
  // Only this user may connect (section 28): the directory is theirs alone, and so is the socket.
  chmodSync(paths.socket, 0o600);
  log(`sandbox "${records.name}" listening at ${paths.socket} (sandboxes in ${sandboxes}); it stops after ${records.idleStopMs} ms with no session joined`);
  // A sandbox whose directory was removed has nothing left to serve: its process ends rather than linger.
  const watch = setInterval(() => {
    if (existsSync(paths.records)) return;
    clearInterval(watch);
    log('the sandbox\'s records are gone; the process ends');
    if (state.kind === 'Running') state.realm.process.kill();
    process.exit(0);
  }, 5_000);
  // The realm is started now, so the first session does not wait for it, and a realm that cannot start says so at once.
  try {
    await realmNow();
  } catch (cause) {
    observe.error(cause instanceof Error ? cause.message : 'the realm could not be started');
  }
  // Counted from here, not from listening: a slow realm start is not idle time, and the command that started
  // the process waits for the realm before it returns.
  if (joined().length === 0) startIdle();
}

export function answers(socket: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect(socket);
    probe.once('connect', () => {
      probe.destroy();
      resolve(true);
    });
    probe.once('error', () => resolve(false));
  });
}
