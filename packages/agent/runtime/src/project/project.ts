// A local checkout and rewind (30.1, 30.4): the session's side of `fwa
// import`, `fwa diff`, `fwa export`, `fwa turns` and `fwa rewind`. The host
// reads and writes the user's directory; this module only ever asks the
// workspace realm, and moves the main agent's workspace while the agent is at
// rest. Each move is recorded before it starts and finished on recovery: its
// layer operations are idempotent under their keys (O4), and the message that
// tells the agent is committed in the same transaction that closes the record.

import { streamFile } from './window.ts';
import { REVIEW_PIECE_BYTES } from './line-pages.ts';
import { descriptor, readPair, reviewFile, sameVersions } from './review.ts';
export { sameVersions } from './review.ts';
import { Count, IMPORT_PIECE_BYTES, OCTET_STREAM, WorkspacePath, describeFsError, err, protectsPath, hashBytes, isNonEmpty, latestImport, listTurns, manifestDigest, nearestRewindable, ok } from '@fwa/core';
import type {
  AgentEvent,
  AgentMessage,
  AgentState,
  EventSeq,
  DiffFile,
  DiffReview,
  FileChange,
  FilePair,
  WorkspaceFileVersion,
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
import { boolean, fields, integer, list, oneOf, parseJson, string, tagged, wire } from '@fwa/codec';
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
      /** Staging uses a private fork in a shared tree. Started is the older in-place protocol. */
      readonly step: 'Started' | 'Staging' | 'Written' | 'Staged';
    }
  | { readonly kind: 'Rewind'; readonly id: string; readonly turn: number; readonly fromSeq: EventSeq; readonly to: LayerId; readonly layer: LayerId };

const moveIntent: Codec<MoveIntent> = tagged<MoveIntent, 'kind'>('kind', {
  None: {},
  Import: { id: string, source: string, digest: wire.sha256, files: integer, bytes: integer, layer: wire.layerId, step: oneOf(['Started', 'Staging', 'Written', 'Staged']) },
  Rewind: { id: string, turn: integer, fromSeq: wire.eventSeq, to: wire.layerId, layer: wire.layerId },
});

const manifestFields = { path: string, size: integer, hash: wire.sha256 };
const legacyManifest = list(fields<Omit<ManifestEntry, 'executable'>>(manifestFields));
const manifestCodec = list(fields<ManifestEntry & { executable: boolean }>({ ...manifestFields, executable: boolean }));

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
  readonly hidden?: readonly string[];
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
  /** Yield one file at a time. Iterators can keep a single piece in
   * memory. Existing callers can still return a complete byte array. */
  readonly read: (path: string, executable?: boolean) => Promise<Uint8Array | Iterable<Uint8Array> | AsyncIterable<Uint8Array>>;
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

export interface ExportVersion extends WorkspaceFileVersion {
  readonly layer: LayerId;
  readonly path: WorkspacePath;
}

export interface ExportFile {
  readonly path: string;
  readonly before: ExportVersion | undefined;
  readonly after: ExportVersion | undefined;
}

export class Project {
  private readonly host: ProjectHost;
  /** Set while a move runs in this process: a second one waits for no one, it is refused. */
  private moving = false;

  constructor(host: ProjectHost) {
    this.host = host;
  }

  /** The host's last unpublished checkout file. A retry in a different
   * directory must never act on this record. Only the host interprets it. */
  exportScratch(root: string): Option<string> {
    return this.host.store.getValue('export-scratch:' + root);
  }

  recordExportScratch(root: string, value: string): void {
    this.host.store.setValue('export-scratch:' + root, value);
  }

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
        const attempt = await this.seal(intent.id, intent.layer, 'before import');
        if (!attempt.ok) break;
        const { before, opened } = attempt.value;
        if (intent.step === 'Written') await this.closeImport(intent, before, opened);
        else if (intent.step === 'Staged') await this.publishShared(intent, before);
        else await this.abandon(intent, before, opened, 'the import was cut short before every file was in; run it again');
        break;
      }
      case 'Rewind':
        await this.finishRewind(intent, 'Recover');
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

  private async importing(input: ImportSource): Promise<Result<Extract<WorkspaceMove, { readonly kind: 'Imported' }>, ProjectError>> {
    // Capture the checked metadata before the first asynchronous host read.
    const source: ImportSource = { source: input.source, digest: input.digest, bytes: input.bytes,
      entries: input.entries.map(entry => ({ ...entry })), read: input.read.bind(input) };
    const names = new Set<string>();
    let total = 0;
    for (const entry of source.entries) {
      if (!WorkspacePath.is('/' + entry.path) || !entry.path || names.has(entry.path) ||
          !Number.isSafeInteger(entry.size) || entry.size < 0) return err(`invalid import entry: ${entry.path}`);
      names.add(entry.path);
      total += entry.size;
    }
    if (!Number.isSafeInteger(total) || total !== source.bytes || manifestDigest(source.entries) !== source.digest) {
      return err('import manifest does not match the scan');
    }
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
      step: 'Staging',
    };
    this.host.store.transaction(() => {
      this.host.store.setValue(manifestKey(id), manifestCodec.encode(source.entries.map(entry => ({ ...entry, executable: entry.executable ?? false }))));
      this.record(intent);
    });
    const attempt = await this.seal(id, intent.layer, 'before import');
    if (!attempt.ok) {
      this.done();
      return attempt;
    }
    const { before, opened } = attempt.value;
    const shared = opened === intent.layer;
    let destination = opened;
    if (shared) {
      const fork = await this.host.workspace.fs({ kind: 'Fork', base: before, label: 'staging shared import', key: `${id}:stage` });
      if (fork.kind === 'FsFailed') {
        const detail = describeFsError(fork.error);
        await this.abandon(intent, before, opened, detail);
        this.done();
        return err(`the import was dropped: ${detail}`);
      }
      if (fork.kind !== 'Forked' || fork.opened === opened) throw new Error('the workspace did not isolate the shared import');
      destination = fork.opened;
    }
    const written = await this.writeFiles(destination, source, id + (shared ? ':stage' : ':seal'));
    if (!written.ok) {
      await this.abandon(intent, before, opened, written.error);
      this.done();
      return err(`the import was dropped: ${written.error}`);
    }
    const done: typeof intent = { ...intent, step: shared ? 'Staged' : 'Written' };
    this.record(done);
    const result = shared ? await this.publishShared(done, before) : await this.closeImport(done, before, opened);
    this.done();
    return result;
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
    const result = await this.finishRewind(intent, 'Apply');
    this.done();
    return result;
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
  async turnDiff(turn: number, maxChars = Infinity): Promise<Result<string, ProjectError>> {
    const span = await this.turnComparison(turn);
    return span.ok ? this.unified(span.value.layer, span.value.against, maxChars) : span;
  }

  async turnComparison(turn: number): Promise<Result<{ layer: LayerId; against: LayerId }, ProjectError>> {
    const records = this.turnRecords();
    const record = records.find((candidate) => candidate.turn === turn);
    if (record === undefined) return err(`there is no turn ${turn}; \`fwa turns\` lists them`);
    const snapshot = snapshotOf(await this.snapshots(records), record);
    const span = this.turnSpan(record, snapshot);
    if (!span.ok) return err(`turn ${turn}: ${span.error}`);
    return span;
  }

  /** The latest import, and the layer the agent writes now: what `fwa diff` and `fwa export` compare. */
  importBase(): Result<{ readonly move: Extract<WorkspaceMove, { readonly kind: 'Imported' }>; readonly manifest: readonly ManifestEntry[]; readonly layer: LayerId }, ProjectError> {
    const found = latestImport(this.host.events());
    if (found.kind === 'None' || found.value.move.kind !== 'Imported') return err('nothing was imported into this session; `fwa import <dir>` imports a directory');
    const stored = this.host.store.getValue(manifestKey(found.value.move.id));
    if (stored.kind === 'None') throw new Error(`the list of files of import ${found.value.move.id} is not in the store`);
    const current = parseJson(manifestCodec, stored.value);
    const manifest = current.ok ? current : parseJson(legacyManifest, stored.value);
    if (!manifest.ok) throw new Error(`the list of files of import ${found.value.move.id} does not parse at ${manifest.error.path}`);
    return ok({ move: found.value.move, manifest: manifest.value, layer: this.host.state().layer });
  }

  /** The changes under the working directory between two layers, `against` an ancestor of `layer`. */
  async changes(layer: LayerId, against: LayerId): Promise<Result<readonly FileChange[], ProjectError>> {
    const reply = await this.host.workspace.fs({ kind: 'Diff', layer, against });
    if (reply.kind === 'FsFailed') return err(this.layerProblem(describeFsError(reply.error)));
    if (reply.kind !== 'Diffed') throw new Error(`the workspace answered a diff with ${reply.kind}`);
    return ok(reply.changes.filter(change => {
      const path = this.relative(change.path);
      return path !== undefined && !this.hidden(path);
    }));
  }

  /** One coherent list, including mode-only changes, without transferring file bodies. */
  async exportFiles(layer: LayerId, against: LayerId | undefined): Promise<Result<readonly ExportFile[], ProjectError>> {
    if (against === undefined) {
      // No import. List the tree in one request so a concurrent edit
      // cannot mix the paths of one version with the stats of another.
      const depth = Number.MAX_SAFE_INTEGER;
      if (!Count.is(depth)) throw new Error('invalid listing depth');
      const listed = await this.host.workspace.fs({ kind: 'List', layer, path: this.host.workingDirectory, depth });
      if (listed.kind === 'FsFailed') return err(this.layerProblem(describeFsError(listed.error)));
      if (listed.kind !== 'Listed') throw new Error(`the workspace answered a list with ${listed.kind}`);
      const files: ExportFile[] = [];
      const seen = new Set<string>();
      for (const entry of listed.entries) {
        if (entry.kind !== 'File') continue;
        const path = this.relative(entry.path);
        if (!path || seen.has(path) || entry.content.kind !== 'FileContent' || entry.size < 0) return err('invalid workspace listing');
        seen.add(path);
        files.push({ path, before: undefined, after: { layer, path: entry.path, hash: entry.content.hash, mode: entry.mode, size: entry.size } });
      }
      return ok(files);
    }
    const reply = await this.host.workspace.fs({ kind: 'DiffFiles', layer, against });
    if (reply.kind === 'FsFailed') return err(this.layerProblem(describeFsError(reply.error)));
    if (reply.kind !== 'FileVersions') throw new Error(`the workspace answered a file diff with ${reply.kind}`);
    const files: ExportFile[] = [];
    const seen = new Set<string>();
    for (const { path, before, after } of reply.files) {
      const relative = this.relative(path);
      if (relative === undefined) continue;
      if (seen.has(relative) || (before.kind === 'None' && after.kind === 'None') ||
          (before.kind === 'Some' && before.value.size < 0) || (after.kind === 'Some' && after.value.size < 0)) {
        return err(`invalid export entry for ${path}`);
      }
      seen.add(relative);
      files.push({
        path: relative,
        before: before.kind === 'Some' ? { ...before.value, path, layer: against } : undefined,
        after: after.kind === 'Some' ? { ...after.value, path, layer } : undefined,
      });
    }
    return ok(files);
  }

  /** Consume each piece before asking the realm for the next. A peer can
   * overwrite, remove or chmod the file between any two requests. */
  async readExportFile(file: ExportVersion, visit: (piece: Uint8Array) => void): Promise<Result<null, ProjectError>> {
    return this.readVersion(file, piece => {
      visit(piece);
      return true;
    }, 'export');
  }

  async readVersion(file: ExportVersion, visit: (piece: Uint8Array) => boolean, operation: 'diff' | 'export'): Promise<Result<null, ProjectError>> {
    return this.readSpan(file, 0, file.size, visit, operation);
  }

  async readSpan(file: ExportVersion, start: number, end: number, visit: (piece: Uint8Array) => boolean, operation: 'diff' | 'export' = 'diff'): Promise<Result<null, ProjectError>> {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end ||
        end > file.size || !Number.isSafeInteger(file.size) || this.relative(file.path) === undefined) return err('invalid file range');
    for (let offset = start; offset < end;) {
      const length = Math.min(REVIEW_PIECE_BYTES, end - offset);
      const piece = await this.readPiece(file, offset, length, operation);
      if (!piece.ok) return piece;
      if (!visit(piece.value)) break;
      offset += length;
    }
    return ok(null);
  }

  async readPiece(file: ExportVersion, offset: number, length: number, operation: 'diff' | 'export' = 'diff'): Promise<Result<Uint8Array, ProjectError>> {
    const { path, layer, size } = file;
    if (this.relative(path) === undefined || !Number.isSafeInteger(size) || !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(length) || offset < 0 || length < 1 || length > REVIEW_PIECE_BYTES || offset > size - length) return err('invalid file range');
    const reply = await this.host.workspace.fs({ kind: 'Read', layer, path, range: { kind: 'Slice', offset, length } });
    if (reply.kind !== 'ReadDone' || reply.info.path !== path || reply.info.kind !== 'File' ||
        reply.info.content.kind !== 'FileContent' || reply.info.content.hash !== file.hash ||
        reply.info.mode !== file.mode || reply.info.size !== size || reply.content.bytes.length !== length) {
      if (operation === 'diff') return err('workspace changed during diff, retry the comparison');
      const detail = reply.kind === 'FsFailed' ? ': ' + describeFsError(reply.error) : '';
      return err(`workspace changed during export at ${path}${detail}, nothing was written`);
    }
    return ok(reply.content.bytes);
  }

  /** Complete pairs for SDK callers and Git patch encoding. */
  readPair(file: ExportFile): Promise<Result<FilePair, ProjectError>> {
    return readPair(this, file, 'export');
  }

  async eachPair(layer: LayerId, against: LayerId | undefined, visit: (pair: FilePair) => Promise<void> | void): Promise<Result<number, ProjectError>> {
    const files = await this.exportFiles(layer, against);
    if (!files.ok) return files;
    for (const file of files.value) {
      const pair = await readPair(this, file, 'diff');
      if (!pair.ok) return pair;
      await visit(pair.value);
    }
    return ok(files.value.length);
  }

  /** Each file of the layer compared with the empty workspace. */
  eachFile(layer: LayerId, visit: (pair: FilePair) => Promise<void> | void): Promise<Result<number, ProjectError>> {
    return this.eachPair(layer, undefined, visit);
  }

  hidden(path: string): boolean {
    return this.host.hidden?.some(pattern => protectsPath(pattern, path)) ?? false;
  }

  /** Buffer the answer until success. A peer can change an earlier file
   * after its final piece, including a file that needed no reads. */
  async review(layer: LayerId, against: LayerId | undefined, review: DiffReview): Promise<Result<number, ProjectError>> {
    const files = await this.exportFiles(layer, against);
    if (!files.ok) return files;
    let count = 0;
    for (const file of files.value) {
      const limit = review.select(file.path);
      if (limit === undefined) continue;
      const result = await reviewFile(this, file, limit);
      if (!result.ok) return result;
      review.accept(descriptor(file), result.value);
      count++;
    }
    if (count) {
      const current = await this.exportFiles(layer, against);
      if (!current.ok) return current;
      if (!sameVersions(files.value, current.value)) return err('workspace changed during diff, retry the comparison');
    }
    return ok(count);
  }

  /** Stage Git text directly. A binary change needs a host-side literal. */
  async stagePatch(file: ExportFile, write: (piece: Uint8Array) => void): Promise<Result<DiffFile | undefined, ProjectError>> {
    const meta = descriptor(file);
    const reader = { readPiece: (version: ExportVersion, offset: number, length: number) => this.readPiece(version, offset, length, 'export') };
    const done = await streamFile(reader, meta, file.before, file.after, 'Git', write);
    if (!done.ok) return done;
    return ok(done.value === 'Binary' ? meta : undefined);
  }

  /** The sink must be private until the final version check succeeds. */
  async stageDiff(layer: LayerId, against: LayerId, write: (piece: Uint8Array) => void): Promise<Result<null, ProjectError>> {
    const files = await this.exportFiles(layer, against);
    if (!files.ok) return files;
    for (const file of files.value) {
      if (this.hidden(file.path)) continue;
      const done = await streamFile(this, descriptor(file), file.before, file.after, 'Review', write);
      if (!done.ok) return done;
    }
    const current = await this.exportFiles(layer, against);
    if (!current.ok) return current;
    return sameVersions(files.value, current.value) ? ok(null) : err('workspace changed during diff, retry the comparison');
  }

  /** The unified diff between two layers, binary files named but not shown. */
  async unified(layer: LayerId, against: LayerId, maxChars = Infinity): Promise<Result<string, ProjectError>> {
    let out = '';
    const done = await this.review(layer, against, {
      select: path => out.length >= maxChars || this.hidden(path) ? undefined : maxChars - out.length,
      accept: (_file, { text }) => { out += text; },
    });
    return done.ok ? ok(out) : done;
  }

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
  private async seal(id: string, layer: LayerId, label: string): Promise<Result<{ readonly before: LayerId; readonly opened: LayerId }, ProjectError>> {
    const reply = await this.host.workspace.fs({ kind: 'Snapshot', layer, label, key: `${id}:seal` });
    if (reply.kind === 'FsFailed') {
      // At the depth cap a fork point can prevent the initial snapshot.
      // Its transaction rolled back, so the agent still has its writable layer.
      if (reply.error.kind !== 'LayerHasChildren') throw new Error(`sealing the workspace failed: ${describeFsError(reply.error)}`);
      this.host.store.transaction(() => {
        if (id.startsWith('import-')) this.host.store.setValue(manifestKey(id), manifestCodec.encode([]));
        this.record({ kind: 'None' });
      });
      return err(`sealing the workspace failed: ${describeFsError(reply.error)}`);
    }
    if (reply.kind !== 'Snapshotted') throw new Error(`the workspace answered a snapshot with ${reply.kind}`);
    return ok({ before: reply.sealed, opened: reply.opened });
  }

  /**
   * Puts the agent on a new writable layer over `to`. A sandbox's shared
   * working tree (section 28), whose id a snapshot keeps, is rewound in
   * place and the other sessions in it are told; an own workspace forks a
   * layer from `to`, so nothing built on the layers it leaves is dropped.
   */
  private async moveTo(id: string, opened: LayerId, layer: LayerId, to: LayerId, before: LayerId,
    mode: 'Apply' | 'Recover'): Promise<Result<LayerId, ProjectError>> {
    if (opened === layer) {
      // A distinct wire tag prevents an older sandbox from silently
      // ignoring the guard and treating a lookup as a fresh rewind.
      const reply = await this.host.workspace.fs({ kind: 'RewindShared', layer: opened, to, before, mode, key: `${id}:back` });
      if (reply.kind === 'FsFailed') return err(describeFsError(reply.error));
      if (reply.kind !== 'Rewound') throw new Error(`the workspace answered a rewind with ${reply.kind}`);
      return ok(reply.opened);
    }
    const reply = await this.host.workspace.fs({ kind: 'Fork', base: to, label: 'after rewind', key: `${id}:back` });
    if (reply.kind === 'FsFailed') return err(describeFsError(reply.error));
    if (reply.kind !== 'Forked') throw new Error(`the workspace answered a fork with ${reply.kind}`);
    return ok(reply.opened);
  }

  private async finishRewind(intent: Extract<MoveIntent, { readonly kind: 'Rewind' }>, mode: 'Apply' | 'Recover'): Promise<Result<Extract<WorkspaceMove, { readonly kind: 'Rewound' }>, ProjectError>> {
    // The work being undone is sealed first, so the turns it ends can still be compared.
    const attempt = await this.seal(intent.id, intent.layer, 'before rewind');
    if (!attempt.ok) return attempt;
    const { before, opened } = attempt.value;
    const moved = await this.moveTo(intent.id, opened, intent.layer, intent.to, before, mode);
    if (!moved.ok) {
      // A missing target, a peer edit or an uncommitted shared rewind
      // leaves the conversation intact on the writable successor.
      this.tell({ kind: 'RewindAbandoned', id: intent.id, turn: intent.turn, detail: moved.error, before, sealed: before, layer: opened });
      return moved;
    }
    const move = { kind: 'Rewound' as const, id: intent.id, turn: intent.turn, fromSeq: intent.fromSeq, before, sealed: intent.to, layer: moved.value };
    this.tell(move);
    return ok(move);
  }

  private async writeFiles(layer: LayerId, source: ImportSource, key: string): Promise<Result<null, string>> {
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
      try {
        const input = await source.read(entry.path, entry.executable);
        if (input instanceof Uint8Array && input.length <= IMPORT_PIECE_BYTES) {
          if (input.length !== entry.size || hashBytes(input) !== entry.hash) return err(`${entry.path} changed while it was being imported`);
          const reply = await this.host.workspace.fs({ kind: 'Write', layer, path: path.value, content: { mediaType: OCTET_STREAM, bytes: input },
            mode: entry.executable ? 'ImportExecutable' : 'ImportRegular', protected: [], guard: { kind: 'Unguarded' } });
          if (reply.kind === 'FsFailed') return err(`${entry.path}: ${describeFsError(reply.error)}`);
          if (reply.kind !== 'Written') return err(`unexpected import reply ${reply.kind}`);
          continue;
        }
        let offset = 0;
        const send = async (bytes: Uint8Array): Promise<Result<null, string>> => {
          const reply = await this.host.workspace.fs({ kind: 'ImportPiece', key, layer, path: path.value, offset,
            hash: entry.hash, size: entry.size, executable: entry.executable ?? false, content: { mediaType: OCTET_STREAM, bytes } });
          if (reply.kind === 'FsFailed') return err(`${entry.path}: ${describeFsError(reply.error)}`);
          offset += bytes.length;
          if (reply.kind !== 'ImportProgress' || reply.received !== offset) return err('incomplete import acknowledgment');
          return ok(null);
        };
        // Await every acknowledgment before pulling more data. Even after
        // the final byte, exhaust the iterator so the host can recheck it.
        for await (const part of input instanceof Uint8Array ? [input] : input) {
          if (offset + part.length > entry.size) return err(`${entry.path} changed while it was being imported`);
          for (let at = 0; at < part.length; at += IMPORT_PIECE_BYTES) {
            const saved = await send(part.subarray(at, at + IMPORT_PIECE_BYTES));
            if (!saved.ok) return saved;
          }
        }
        if (offset !== entry.size) return err(`${entry.path} changed while it was being imported`);
        if (!offset) {
          const saved = await send(new Uint8Array());
          if (!saved.ok) return saved;
        }
      } catch (cause) {
        return err(`${entry.path} could not be read during import: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    }
    return ok(null);
  }

  private finishShared(tree: LayerId, id: string, action: 'Publish' | 'Discard'): Promise<Option<LayerId>> {
    const { workspace } = this.host;
    if (!workspace.finishSharedImport) throw new Error('this workspace cannot finish a shared import');
    return workspace.finishSharedImport(tree, id, action);
  }

  private async publishShared(
    intent: Extract<MoveIntent, { readonly kind: 'Import' }>,
    before: LayerId,
  ): Promise<Result<Extract<WorkspaceMove, { readonly kind: 'Imported' }>, ProjectError>> {
    const { id, source, digest, files, bytes, layer } = intent;
    const sealed = await this.finishShared(layer, id, 'Publish');
    if (sealed.kind === 'None') {
      const detail = 'the shared tree changed or could not retain the imported snapshot; run the import again';
      this.tell({ kind: 'ImportAbandoned', id, source, detail, before, sealed: before, layer });
      return err(`the import was dropped: ${detail}`);
    }
    const move = { kind: 'Imported' as const, id, source, digest, files, bytes, before, sealed: sealed.value, layer };
    this.tell(move);
    return ok(move);
  }

  private async closeImport(
    intent: Extract<MoveIntent, { readonly kind: 'Import' }>,
    before: LayerId,
    opened: LayerId,
  ): Promise<Result<Extract<WorkspaceMove, { readonly kind: 'Imported' }>, ProjectError>> {
    const reply = await this.host.workspace.fs({ kind: 'Snapshot', layer: opened, label: `import of ${intent.source}`, key: `${intent.id}:close` });
    if (reply.kind === 'FsFailed' && reply.error.kind === 'LayerHasChildren') {
      const detail = describeFsError(reply.error);
      await this.abandon(intent, before, opened, detail);
      return err(`the import was dropped: ${detail}`);
    }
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
    return ok(move);
  }

  private async abandon(intent: Extract<MoveIntent, { readonly kind: 'Import' }>, before: LayerId, opened: LayerId, detail: string): Promise<void> {
    let layer = opened;
    if (opened !== intent.layer) {
      // A private draft is the only layer above this snapshot. Remove
      // its partial files as we restore. A pre-upgrade restart can still
      // find a Forked receipt under this same key.
      const restored = await this.ask({ kind: 'Rewind', layer: opened, to: before, key: `${intent.id}:back` }, 'discarding the import');
      if (restored.kind !== 'Rewound' && restored.kind !== 'Forked') throw new Error('unexpected import rollback reply');
      layer = restored.opened;
    } else if (intent.step === 'Staging') await this.finishShared(opened, intent.id, 'Discard');
    else {
      // A legacy in-place import has no per-write provenance. A rewind
      // could destroy edits made by other members after the crash.
      detail += '. This older import wrote directly to the shared tree. Check it for partially copied files';
    }
    this.tell({ kind: 'ImportAbandoned', id: intent.id, source: intent.source, detail, before, sealed: before, layer });
  }

  /** The message that tells the agent, and the end of the record, in one transaction. */
  private tell(move: WorkspaceMove): void {
    this.host.store.transaction(() => {
      if (move.kind === 'ImportAbandoned') this.host.store.setValue(manifestKey(move.id), manifestCodec.encode([]));
      this.host.post({ kind: 'WorkspaceMoved', at: this.host.timers.now(), move });
      this.record({ kind: 'None' });
    });
  }

  private turnRecords(): readonly TurnRecord[] {
    return listTurns(this.host.events());
  }

  /** A kept turn and the snapshot it opened with, or why it cannot be `use` (30.4); `listed` says where turns are listed. */
  async heldTurn(turn: number, use: string, listed: string): Promise<Result<{ readonly record: TurnRecord; readonly start: LayerId }, ProjectError>> {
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

  private relative(path: WorkspacePath): string | undefined {
    const base = this.host.workingDirectory;
    const prefix = base === '/' ? '/' : `${base}/`;
    return path.startsWith(prefix) ? path.slice(prefix.length) : undefined;
  }

  private workspacePath(relative: string): Result<WorkspacePath, string> {
    const resolved = WorkspacePath.resolve(this.host.workingDirectory, relative);
    return resolved.ok ? ok(resolved.value) : err(`${relative} is not a path the workspace can hold: expected ${resolved.error.expected}`);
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
