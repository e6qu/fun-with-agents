// A local checkout and rewind (30.1, 30.4): the session's side of `fwa
// import`, `fwa diff`, `fwa export`, `fwa turns` and `fwa rewind`. The host
// reads and writes the user's directory; this module only ever asks the
// workspace realm, and moves the main agent's workspace while the agent is at
// rest. Each move is recorded before it starts and finished on recovery: its
// layer operations are idempotent under their keys (O4), and the message that
// tells the agent is committed in the same transaction that closes the record.

import { OCTET_STREAM, WorkspacePath, describeFsError, err, hashBytes, isNonEmpty, latestImport, listTurns, nearestRewindable, none, ok, some, unifiedFile } from '@fwa/core';
import type {
  AgentEvent,
  AgentMessage,
  AgentState,
  EventSeq,
  FileChange,
  FilePair,
  FsReply,
  FsRequest,
  LayerId,
  ManifestEntry,
  Option,
  Result,
  Sha256,
  SignalAttribute,
  SnapshotState,
  TurnRecord,
  WorkspaceMove,
} from '@fwa/core';
import { fields, integer, list, oneOf, parseJson, string, tagged, wire } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import type { Store, Timers, Workspace } from '@fwa/ports';
import type { Observer } from '../observability/observer.ts';

/** The store key of a move under way. Its value is `None` when no move is. */
const MOVE_KEY = 'workspace-move';

type MoveIntent =
  | { readonly kind: 'None' }
  | {
      readonly kind: 'Import';
      readonly id: string;
      readonly source: string;
      readonly digest: Sha256;
      readonly files: number;
      readonly bytes: number;
      /** The agent's writable layer as the import began. */
      readonly layer: LayerId;
      /** `Written` once every file is in: from then on recovery finishes the import, before it drops it. */
      readonly step: 'Started' | 'Written';
    }
  | { readonly kind: 'Rewind'; readonly id: string; readonly turn: number; readonly fromSeq: EventSeq; readonly to: LayerId; readonly layer: LayerId };

const moveIntent: Codec<MoveIntent> = tagged<MoveIntent, 'kind'>('kind', {
  None: {},
  Import: { id: string, source: string, digest: wire.sha256, files: integer, bytes: integer, layer: wire.layerId, step: oneOf(['Started', 'Written']) },
  Rewind: { id: string, turn: integer, fromSeq: wire.eventSeq, to: wire.layerId, layer: wire.layerId },
});

const manifestCodec: Codec<readonly ManifestEntry[]> = list(fields<ManifestEntry>({ path: string, size: integer, hash: wire.sha256 }));

/** The store key of an import's list of files, kept for `fwa export --to` (30.1). */
function manifestKey(id: string): string {
  return `import-manifest:${id}`;
}

/** What the project needs of its session. */
export interface ProjectHost {
  readonly store: Store;
  readonly workspace: Workspace;
  readonly timers: Timers;
  readonly workingDirectory: WorkspacePath;
  /** The main agent's state, as its runner has it now. */
  readonly state: () => AgentState;
  /** The main agent's whole log. */
  readonly events: () => readonly AgentEvent[];
  /** Commits a message to the main agent's mailbox, inside the caller's transaction, without waking it. */
  readonly post: (message: AgentMessage) => void;
  readonly hold: () => void;
  readonly release: () => void;
  /** Where an import or a rewind is written as a span (31), in the main agent's place. */
  readonly observe: () => Observer;
}

/** A file an import copies in: what the host found, and how to read it now. */
export interface ImportSource {
  /** The host directory, as the user named it. */
  readonly source: string;
  readonly entries: readonly ManifestEntry[];
  readonly digest: Sha256;
  readonly bytes: number;
  /** The file's bytes, read again now; the import checks them against the hash the scan found. */
  readonly read: (path: string) => Promise<Uint8Array>;
}

/** A turn's snapshot: none taken as it opened, or what became of the one that was (6.3). */
export type TurnSnapshotView = { readonly kind: 'None' } | SnapshotState;

/** A turn, its snapshot, and what it changed when its layers are still there to compare. */
export interface TurnView extends TurnRecord {
  readonly snapshot: TurnSnapshotView;
  readonly changes: Result<readonly FileChange[], string>;
}

/** What a rewind or an import that was refused or failed says. */
export type ProjectError = string;

export class Project {
  private readonly host: ProjectHost;
  /** Set while a move runs in this process: a second one waits for no one, it is refused. */
  private moving = false;

  constructor(host: ProjectHost) {
    this.host = host;
  }

  // --- moves ---------------------------------------------------------------------------

  /** Whether a move was recorded and not finished: the session finishes it before its main agent takes a message. */
  unfinished(): boolean {
    return this.intent().kind !== 'None';
  }

  /** Finishes a move a crash cut short (K2). The main agent is held until it is done. */
  async recover(): Promise<void> {
    const intent = this.intent();
    if (intent.kind === 'None') return;
    // A move that fails here leaves the agent held: it is finished on the next start, never skipped (K2).
    this.moving = true;
    switch (intent.kind) {
      case 'Import': {
        const { before, opened } = await this.seal(intent.id, intent.layer, 'before import');
        if (intent.step === 'Started') await this.abandon(intent, before, opened, 'the import was cut short before every file was in; run it again');
        else await this.closeImport(intent, before, opened);
        break;
      }
      case 'Rewind':
        await this.finishRewind(intent);
        break;
    }
    this.done();
  }

  /**
   * Copies files the host read into a new layer of the main agent's workspace
   * (30.1). The files go under the working directory, and what was imported
   * is sealed: `fwa diff` and `fwa export` compare against that layer.
   */
  importFiles(source: ImportSource): Promise<Result<Extract<WorkspaceMove, { readonly kind: 'Imported' }>, ProjectError>> {
    return this.traced('import', [['fwa.import.files', source.entries.length], ['fwa.import.bytes', source.bytes]], () => this.importing(source));
  }

  private async importing(source: ImportSource): Promise<Result<Extract<WorkspaceMove, { readonly kind: 'Imported' }>, ProjectError>> {
    const started = this.begin();
    if (!started.ok) return started;
    const id = `import-${this.nextSeq()}`;
    const intent: Extract<MoveIntent, { readonly kind: 'Import' }> = {
      kind: 'Import',
      id,
      source: source.source,
      digest: source.digest,
      files: source.entries.length,
      bytes: source.bytes,
      layer: this.host.state().layer,
      step: 'Started',
    };
    this.host.store.transaction(() => {
      this.host.store.setValue(manifestKey(id), manifestCodec.encode(source.entries));
      this.record(intent);
    });
    const { before, opened } = await this.seal(id, intent.layer, 'before import');
    const written = await this.writeFiles(opened, source);
    if (!written.ok) {
      await this.abandon(intent, before, opened, written.error);
      this.done();
      return err(`the import was dropped: ${written.error}`);
    }
    const done = { ...intent, step: 'Written' as const };
    this.record(done);
    const move = await this.closeImport(done, before, opened);
    this.done();
    return ok(move);
  }

  /** Rewinds the session to the start of turn `turn` (30.4): its files as they were, and the conversation cut there. */
  rewind(turn: number): Promise<Result<Extract<WorkspaceMove, { readonly kind: 'Rewound' }>, ProjectError>> {
    return this.traced('rewind', [['fwa.rewind.turn', turn]], () => this.rewinding(turn));
  }

  private async rewinding(turn: number): Promise<Result<Extract<WorkspaceMove, { readonly kind: 'Rewound' }>, ProjectError>> {
    // Asked before anything moves: only a snapshot the workspace still holds can be gone back to (6.3).
    const found = await this.heldTurn(turn, 'gone back to', '`fwa turns` lists them');
    if (!found.ok) return found;
    const started = this.begin();
    if (!started.ok) return started;
    const intent: Extract<MoveIntent, { readonly kind: 'Rewind' }> = {
      kind: 'Rewind',
      id: `rewind-${this.nextSeq()}`,
      turn,
      fromSeq: found.value.record.fromSeq,
      to: found.value.start,
      layer: this.host.state().layer,
    };
    this.record(intent);
    const move = await this.finishRewind(intent);
    this.done();
    return ok(move);
  }

  /**
   * A move as a span of the session (31). A refusal is an error with its reason, so a
   * trace shows why the workspace did not move; one that throws ends the span before it goes on.
   */
  private async traced<T>(name: string, attributes: readonly SignalAttribute[], move: () => Promise<Result<T, ProjectError>>): Promise<Result<T, ProjectError>> {
    const span = this.host.observe().start(name, 'Internal', attributes);
    try {
      const result = await move();
      span.end(result.ok ? { kind: 'Ok' } : { kind: 'Error', message: result.error });
      return result;
    } catch (cause) {
      span.end({ kind: 'Error', message: cause instanceof Error ? cause.message : String(cause) });
      throw cause;
    }
  }

  // --- reading ---------------------------------------------------------------------------

  /** The turns of the main agent, each with what it changed (30.4). */
  async turns(): Promise<readonly TurnView[]> {
    const records = this.turnRecords();
    const snapshots = await this.snapshots(records);
    const views: TurnView[] = [];
    for (const record of records) {
      const snapshot = snapshotOf(snapshots, record);
      views.push({ ...record, snapshot, changes: await this.turnChanges(record, snapshot) });
    }
    return views;
  }

  /** The unified diff of one turn's changes, as `fwa turns <n>` shows it. */
  async turnDiff(turn: number): Promise<Result<string, ProjectError>> {
    const records = this.turnRecords();
    const record = records.find((candidate) => candidate.turn === turn);
    if (record === undefined) return err(`there is no turn ${turn}; \`fwa turns\` lists them`);
    const snapshot = snapshotOf(await this.snapshots(records), record);
    const span = this.turnSpan(record, snapshot);
    if (!span.ok) return err(`turn ${turn}: ${span.error}`);
    return this.unified(span.value.layer, span.value.against);
  }

  /** The latest import, and the layer the agent writes now: what `fwa diff` and `fwa export` compare. */
  importBase(): Result<{ readonly move: Extract<WorkspaceMove, { readonly kind: 'Imported' }>; readonly manifest: readonly ManifestEntry[]; readonly layer: LayerId }, ProjectError> {
    const found = latestImport(this.host.events());
    if (found.kind === 'None' || found.value.move.kind !== 'Imported') return err('nothing was imported into this session; `fwa import <dir>` imports a directory');
    const stored = this.host.store.getValue(manifestKey(found.value.move.id));
    if (stored.kind === 'None') throw new Error(`the list of files of import ${found.value.move.id} is not in the store`);
    const manifest = parseJson(manifestCodec, stored.value);
    if (!manifest.ok) throw new Error(`the list of files of import ${found.value.move.id} does not parse at ${manifest.error.path}`);
    return ok({ move: found.value.move, manifest: manifest.value, layer: this.host.state().layer });
  }

  /** The changes under the working directory between two layers, `against` an ancestor of `layer`. */
  async changes(layer: LayerId, against: LayerId): Promise<Result<readonly FileChange[], ProjectError>> {
    const reply = await this.host.workspace.fs({ kind: 'Diff', layer, against });
    if (reply.kind === 'FsFailed') return err(this.layerProblem(describeFsError(reply.error)));
    if (reply.kind !== 'Diffed') throw new Error(`the workspace answered a diff with ${reply.kind}`);
    return ok(reply.changes.filter((change) => this.relative(change.path) !== undefined));
  }

  /** Each changed file in turn, with both sides read from the workspace one file at a time. */
  async eachPair(layer: LayerId, against: LayerId, visit: (pair: FilePair) => Promise<void> | void): Promise<Result<number, ProjectError>> {
    const changes = await this.changes(layer, against);
    if (!changes.ok) return changes;
    let count = 0;
    for (const change of changes.value) {
      const path = this.relative(change.path);
      if (path === undefined) continue;
      switch (change.kind) {
        case 'Added':
          await visit({ path, change: 'Added', before: none, after: some(await this.readAll(layer, change.path)) });
          break;
        case 'Modified':
          await visit({ path, change: 'Modified', before: some(await this.readAll(against, change.path)), after: some(await this.readAll(layer, change.path)) });
          break;
        case 'Removed':
          await visit({ path, change: 'Removed', before: some(await this.readAll(against, change.path)), after: none });
          break;
        case 'DirectoryAdded':
        case 'DirectoryRemoved':
          // Git keeps no directories, so neither does a patch.
          continue;
      }
      count++;
    }
    return ok(count);
  }

  /**
   * Each file under the working directory of `layer`, as added: the layer
   * against the empty workspace, which no layer holds to compare against.
   */
  async eachFile(layer: LayerId, visit: (pair: FilePair) => Promise<void> | void): Promise<Result<number, ProjectError>> {
    const listed = await this.host.workspace.fs({ kind: 'Glob', layer, base: this.host.workingDirectory, pattern: '**' });
    if (listed.kind === 'FsFailed') return err(this.layerProblem(describeFsError(listed.error)));
    if (listed.kind !== 'Globbed') throw new Error(`the workspace answered a glob with ${listed.kind}`);
    let count = 0;
    for (const path of listed.paths) {
      const relative = this.relative(path);
      if (relative === undefined) continue;
      const info = await this.ask({ kind: 'Stat', layer, path }, `reading ${path}`);
      if (info.kind !== 'Statted') throw new Error(`the workspace answered a stat with ${info.kind}`);
      if (info.info.kind !== 'File') continue;
      await visit({ path: relative, change: 'Added', before: none, after: some(await this.readAll(layer, path)) });
      count++;
    }
    return ok(count);
  }

  /** The unified diff between two layers, binary files named but not shown. */
  async unified(layer: LayerId, against: LayerId): Promise<Result<string, ProjectError>> {
    let out = '';
    const done = await this.eachPair(layer, against, (pair) => {
      out += unifiedFile(pair);
    });
    return done.ok ? ok(out) : done;
  }

  // --- the steps of a move -------------------------------------------------------------------

  private intent(): MoveIntent {
    const stored = this.host.store.getValue(MOVE_KEY);
    if (stored.kind === 'None') return { kind: 'None' };
    const parsed = parseJson(moveIntent, stored.value);
    if (!parsed.ok) throw new Error(`the record of a workspace move does not parse at ${parsed.error.path}`);
    return parsed.value;
  }

  private record(intent: MoveIntent): void {
    this.host.store.setValue(MOVE_KEY, moveIntent.encode(intent));
  }

  /** A move needs the main agent at rest, with nothing of it running, and holds it until the move is told. */
  private begin(): Result<null, ProjectError> {
    if (this.moving) return err('another import or rewind of this session is under way');
    if (this.intent().kind !== 'None') return err('an import or rewind of this session was cut short and is being finished; try again');
    const state = this.host.state();
    if (state.phase.kind !== 'Idle' && state.phase.kind !== 'Stopped') return err('the session is in the middle of a turn; stop it or wait for it to end');
    if (state.hold.kind !== 'NoHold') return err('the session is waiting for a hook; wait for it');
    const running = state.children.filter((child) => child.status.kind === 'Running' || child.status.kind === 'Cancelling').map((child) => child.id);
    if (isNonEmpty(running)) {
      return err(`subagents or workflows of this session are still running: ${running.join(', ')}; wait for them, or stop the session, and ask again`);
    }
    this.moving = true;
    this.host.hold();
    return ok(null);
  }

  /**
   * The move is told: the agent takes its messages again. A move that throws
   * never gets here, and leaves the agent held and the move recorded, so the
   * next start finishes it (K2); the agent never writes to a layer the move
   * sealed under it.
   */
  private done(): void {
    this.moving = false;
    this.host.release();
  }

  /** A fresh name for a move's keys: where the main log ends, which every move moves on. */
  private nextSeq(): number {
    const events = this.host.events();
    const last = events[events.length - 1];
    return last === undefined ? 0 : last.seq + 1;
  }

  private async ask(request: FsRequest, what: string): Promise<FsReply> {
    const reply = await this.host.workspace.fs(request);
    if (reply.kind === 'FsFailed') throw new Error(`${what} failed: ${describeFsError(reply.error)}`);
    return reply;
  }

  /** Seals the agent's layer: what it held before the move. A shared working tree keeps its id; an own layer gives way to a new one. */
  private async seal(id: string, layer: LayerId, label: string): Promise<{ readonly before: LayerId; readonly opened: LayerId }> {
    const reply = await this.ask({ kind: 'Snapshot', layer, label, key: `${id}:seal` }, 'sealing the workspace');
    if (reply.kind !== 'Snapshotted') throw new Error(`the workspace answered a snapshot with ${reply.kind}`);
    return { before: reply.sealed, opened: reply.opened };
  }

  /**
   * Puts the agent on a new writable layer over `to`. A sandbox's shared
   * working tree (section 28), whose id a snapshot keeps, is rewound in
   * place and the other sessions in it are told; an own workspace forks a
   * layer from `to`, so nothing built on the layers it leaves is dropped.
   */
  private async moveTo(id: string, opened: LayerId, layer: LayerId, to: LayerId): Promise<LayerId> {
    if (opened === layer) {
      const reply = await this.ask({ kind: 'Rewind', layer: opened, to, key: `${id}:back` }, 'rewinding the working tree');
      if (reply.kind !== 'Rewound') throw new Error(`the workspace answered a rewind with ${reply.kind}`);
      return reply.opened;
    }
    const reply = await this.ask({ kind: 'Fork', base: to, label: 'after rewind', key: `${id}:back` }, 'opening a layer');
    if (reply.kind !== 'Forked') throw new Error(`the workspace answered a fork with ${reply.kind}`);
    return reply.opened;
  }

  private async finishRewind(intent: Extract<MoveIntent, { readonly kind: 'Rewind' }>): Promise<Extract<WorkspaceMove, { readonly kind: 'Rewound' }>> {
    // The work being undone is sealed first, so the turns it ends can still be compared.
    const { before, opened } = await this.seal(intent.id, intent.layer, 'before rewind');
    const layer = await this.moveTo(intent.id, opened, intent.layer, intent.to);
    const move = { kind: 'Rewound' as const, id: intent.id, turn: intent.turn, fromSeq: intent.fromSeq, before, sealed: intent.to, layer };
    this.tell(move);
    return move;
  }

  private async writeFiles(layer: LayerId, source: ImportSource): Promise<Result<null, string>> {
    const base = this.host.workingDirectory;
    const directories = new Set<string>();
    for (const entry of source.entries) {
      const parts = entry.path.split('/');
      for (let depth = 1; depth < parts.length; depth++) directories.add(parts.slice(0, depth).join('/'));
    }
    const made = await this.host.workspace.fs({ kind: 'MakeDirectory', layer, path: base });
    if (made.kind === 'FsFailed' && made.error.kind !== 'AlreadyExists') return err(`${base}: ${describeFsError(made.error)}`);
    for (const directory of [...directories].sort((a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : 1))) {
      const path = this.workspacePath(directory);
      if (!path.ok) return path;
      const reply = await this.host.workspace.fs({ kind: 'MakeDirectory', layer, path: path.value });
      if (reply.kind === 'FsFailed' && reply.error.kind !== 'AlreadyExists') return err(`${directory}: ${describeFsError(reply.error)}`);
    }
    for (const entry of source.entries) {
      const path = this.workspacePath(entry.path);
      if (!path.ok) return path;
      const bytes = await source.read(entry.path);
      // The host directory is the user's and may change under the import: what goes in is what was listed.
      const hash = hashBytes(bytes);
      if (hash !== entry.hash) return err(`${entry.path} changed while it was being imported`);
      const reply = await this.host.workspace.fs({ kind: 'Write', layer, path: path.value, content: { mediaType: OCTET_STREAM, bytes }, mode: 'CreateOrOverwrite', protected: [], guard: { kind: 'Unguarded' } });
      if (reply.kind === 'FsFailed') return err(`${entry.path}: ${describeFsError(reply.error)}`);
    }
    return ok(null);
  }

  private async closeImport(
    intent: Extract<MoveIntent, { readonly kind: 'Import' }>,
    before: LayerId,
    opened: LayerId,
  ): Promise<Extract<WorkspaceMove, { readonly kind: 'Imported' }>> {
    const reply = await this.ask({ kind: 'Snapshot', layer: opened, label: `import of ${intent.source}`, key: `${intent.id}:close` }, 'sealing the import');
    if (reply.kind !== 'Snapshotted') throw new Error(`the workspace answered a snapshot with ${reply.kind}`);
    // A layer that another is built on is never squashed away (6.2): this one keeps the import to compare against.
    await this.ask({ kind: 'Fork', base: reply.sealed, label: 'kept as the base of fwa diff', key: `${intent.id}:keep` }, 'keeping the import');
    const move = {
      kind: 'Imported' as const,
      id: intent.id,
      source: intent.source,
      digest: intent.digest,
      files: intent.files,
      bytes: intent.bytes,
      before,
      sealed: reply.sealed,
      layer: reply.opened,
    };
    this.tell(move);
    return move;
  }

  private async abandon(intent: Extract<MoveIntent, { readonly kind: 'Import' }>, before: LayerId, opened: LayerId, detail: string): Promise<void> {
    const layer = await this.moveTo(intent.id, opened, intent.layer, before);
    this.tell({ kind: 'ImportAbandoned', id: intent.id, source: intent.source, detail, before, sealed: before, layer });
  }

  /** The message that tells the agent, and the end of the record, in one transaction. */
  private tell(move: WorkspaceMove): void {
    this.host.store.transaction(() => {
      this.host.post({ kind: 'WorkspaceMoved', at: this.host.timers.now(), move });
      this.record({ kind: 'None' });
    });
  }

  // --- turns ---------------------------------------------------------------------------

  private turnRecords(): readonly TurnRecord[] {
    return listTurns(this.host.events());
  }

  /**
   * A turn that is kept and whose snapshot the workspace still holds, with that
   * snapshot; or why it has none, naming the nearest turns that have one (30.4).
   * `use` says what the snapshot is wanted for, `listed` where the turns are listed.
   */
  private async heldTurn(turn: number, use: string, listed: string): Promise<Result<{ readonly record: TurnRecord; readonly start: LayerId }, ProjectError>> {
    const records = this.turnRecords();
    const target = records.find((record) => record.turn === turn);
    if (target === undefined) return err(`there is no turn ${turn}; ${listed}`);
    if (target.state === 'Undone') return err(`turn ${turn} was undone by an earlier rewind`);
    const snapshots = await this.snapshots(records);
    const held = (record: TurnRecord): boolean => snapshotOf(snapshots, record).kind === 'Held';
    if (target.start.kind === 'None' || !held(target)) {
      const why = unheld(snapshotOf(snapshots, target));
      return err(`turn ${turn} cannot be ${use}: ${why}; ${nearest(nearestRewindable(records, turn, held))}`);
    }
    return ok({ record: target, start: target.start.value });
  }

  /** The main agent's workspace as turn `turn` opened: the snapshot the `diff` tool compares against, refused as a rewind to it would be. */
  async turnStart(turn: number): Promise<Result<LayerId, ProjectError>> {
    const found = await this.heldTurn(turn, 'compared against', 'turns are counted from 1, one for each message that started your work');
    return found.ok ? ok(found.value.start) : found;
  }

  /** What became of each turn's snapshot, asked of the workspace in one request. */
  private async snapshots(records: readonly TurnRecord[]): Promise<ReadonlyMap<LayerId, SnapshotState>> {
    const layers = records.flatMap((record) => (record.start.kind === 'Some' ? [record.start.value] : []));
    if (layers.length === 0) return new Map();
    const reply = await this.ask({ kind: 'DescribeSnapshots', layers }, 'describing the snapshots');
    if (reply.kind !== 'SnapshotsDescribed') throw new Error(`the workspace answered a description of its snapshots with ${reply.kind}`);
    return new Map(reply.snapshots.map((snapshot) => [snapshot.layer, snapshot.state]));
  }

  /**
   * The layers a turn's changes lie between. A turn with no snapshot of its
   * own is counted in with the snapshotted turn before it (30.4), and a turn
   * whose snapshot was merged away is known only together with its neighbour.
   */
  private turnSpan(record: TurnRecord, snapshot: TurnSnapshotView): Result<{ readonly layer: LayerId; readonly against: LayerId }, ProjectError> {
    if (record.start.kind === 'None') return err(`no snapshot was taken as it opened (project.turnSnapshots), so its changes are counted with the snapshotted turn before it`);
    if (snapshot.kind !== 'Held') return err(unheld(snapshot));
    switch (record.end.kind) {
      case 'Sealed':
        return ok({ layer: record.end.layer, against: record.start.value });
      case 'Current':
        return ok({ layer: this.host.state().layer, against: record.start.value });
      case 'Unknown':
        return err(record.end.reason);
    }
  }

  private async turnChanges(record: TurnRecord, snapshot: TurnSnapshotView): Promise<Result<readonly FileChange[], string>> {
    const span = this.turnSpan(record, snapshot);
    if (!span.ok) return span;
    return this.changes(span.value.layer, span.value.against);
  }

  private layerProblem(detail: string): string {
    if (detail.includes('not found') || detail.includes('NotFound')) {
      return `${detail}: the workspace no longer keeps that layer (a newer snapshot was compacted under project.retention, or merged under filesystem.maxLayerDepth)`;
    }
    return detail;
  }

  // --- paths ---------------------------------------------------------------------------

  private relative(path: WorkspacePath): string | undefined {
    const base = this.host.workingDirectory;
    const prefix = base === '/' ? '/' : `${base}/`;
    return path.startsWith(prefix) ? path.slice(prefix.length) : undefined;
  }

  private workspacePath(relative: string): Result<WorkspacePath, string> {
    const resolved = WorkspacePath.resolve(this.host.workingDirectory, relative);
    return resolved.ok ? ok(resolved.value) : err(`${relative} is not a path the workspace can hold: expected ${resolved.error.expected}`);
  }

  private async readAll(layer: LayerId, path: WorkspacePath): Promise<Uint8Array> {
    const reply = await this.ask({ kind: 'Read', layer, path, range: { kind: 'Whole' } }, `reading ${path}`);
    if (reply.kind !== 'ReadDone') throw new Error(`the workspace answered a read with ${reply.kind}`);
    return reply.content.bytes;
  }
}

/** The state of a turn's snapshot; `None` when no snapshot was taken as it opened. */
function snapshotOf(snapshots: ReadonlyMap<LayerId, SnapshotState>, record: TurnRecord): TurnSnapshotView {
  if (record.start.kind === 'None') return { kind: 'None' };
  const state = snapshots.get(record.start.value);
  if (state === undefined) throw new Error(`the workspace did not describe the snapshot ${record.start.value} of turn ${record.turn}`);
  return state;
}

/** Why a turn's snapshot cannot be gone back to or compared from. */
function unheld(snapshot: TurnSnapshotView): string {
  switch (snapshot.kind) {
    case 'None':
      return 'no snapshot was taken as it opened (project.turnSnapshots)';
    case 'Compacted':
      return 'its snapshot was compacted (project.retention merged it into the snapshot after it)';
    case 'Merged':
      return 'its snapshot was merged into the snapshot after it (the chain of layers is capped at filesystem.maxLayerDepth)';
    case 'Gone':
      return 'the workspace no longer holds its snapshot';
    case 'Held':
      return 'its snapshot is held';
  }
}

/** Names the turns nearest a refused one that can be gone back to. */
function nearest(found: { readonly before: Option<number>; readonly after: Option<number> }): string {
  const named = [...(found.before.kind === 'Some' ? [found.before.value] : []), ...(found.after.kind === 'Some' ? [found.after.value] : [])];
  if (named.length === 0) return 'no turn of this session has a snapshot to go back to';
  return named.length === 1 ? `the nearest turn with a snapshot is ${named.join('')}` : `the nearest turns with a snapshot are ${named.join(' and ')}`;
}
