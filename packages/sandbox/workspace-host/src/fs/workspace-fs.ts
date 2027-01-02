// The workspace filesystem (design section 6): copy-on-write layers of
// entries over content-addressed chunks, all in SQLite behind a BlockStore.
//
// This is the imperative shell. It runs the queries and executes what the
// pure functions in workspace-core decide: which row a lookup resolves to,
// which chunks a write touches, what a diff or a merge consists of.
//
// Memory holds a bounded page cache and nothing else (S1). Bytes written
// through `SyncFs` wait, counted against that cache, until it fills, a
// commit, or the next operation that needs the stored chunk list; then the
// files they belong to are chunked again around them.

import {
  absurd,
  applyHunks,
  concatBytes,
  err,
  patchExistingPaths,
  hashBytes,
  IMPORT_PIECE_BYTES,
  sha256Stream,
  toHex,
  none,
  OCTET_STREAM,
  ok,
  LayerId,
  protectedChange,
  some,
  TEXT_PLAIN,
  WorkspacePath,
} from '@fwa/core';
import type {
  EntryInfo,
  FileChange,
  WorkspaceFileVersion,
  WorkspaceFileDelta,
  Retention,
  SnapshotState,
  FilePatch,
  FsError,
  FsReply,
  FsRequest,
  GrepMatch,
  Hunk,
  PathGuard,
  WriteGuard,
  Millis,
  Option,
  ProtectedZone,
  WorkspaceReadRange,
  Result,
  Sha256,
  SyncFs,
  SyncFsResult,
} from '@fwa/core';
import {
  applyEdit,
  MOUNT_PIECE_BYTES,
  chunkLengths,
  commonAncestor,
  compileGrep,
  computeDiff,
  contentHash,
  fileChanges,
  foldListing,
  globAccepts,
  globCanDescend,
  globStart,
  globStep,
  joinSpans,
  nextBySize,
  nextThinning,
  grepEnd,
  grepFeed,
  grepStart,
  lineScanStart,
  lineTotal,
  matchGlob,
  owningLayer,
  parseChunking,
  parseGlob,
  planMerge,
  planRead,
  planRemoval,
  planReplace,
  planRewind,
  planSharedRewind,
  planSquash,
  rechunk,
  rebasePath,
  relativePath,
  resolveEntry,
  sameChunking,
  scanLines,
  singleChunkHash,
  comparePaths,
} from '@fwa/workspace-core';
import type {
  ChunkRow,
  Chunking,
  Glob,
  GlobProgress,
  GrepSettings,
  LayerKey,
  LayerShape,
  Node,
  PathChange,
  PathState,
  ReplacePlan,
  Resolved,
  SnapshotPoint,
  Span,
  StoredState,
  VisibleEntry,
} from '@fwa/workspace-core';

import type { EnvironmentCopy, EnvironmentRanges } from '@fwa/ports';
import { packedRanges } from './environment-ranges.ts';
import type { BlockStore, Statement } from './block-store.ts';
import { ChunkStore } from './chunk-store.ts';
import { PageCache } from './page-cache.ts';
import type { PageCacheStats } from './page-cache.ts';
import { overlay, PendingWrites, runSpans } from './pending-writes.ts';
import type { Run } from './pending-writes.ts';
import {
  CHUNK_ROW_COLUMNS,
  chunkRowAt,
  ENTRY_COLUMNS,
  hashAt,
  intAt,
  LAYER_COLUMNS,
  metaFor,
  parseEntry,
  parseLayer,
  pathAt,
  SCHEMA,
  textAt,
} from './rows.ts';
import { storedChunking, upgradeStore } from './upgrade.ts';
import type { LayerRow, Stored, StoredHash } from './rows.ts';

/** Every option is required: nothing about a workspace is defaulted (principle 3). */
export interface WorkspaceFsOptions {
  readonly store: BlockStore;
  readonly now: () => Millis;
  readonly newLayerId: () => LayerId;
  /** Upper bound on workspace data held in memory. At least four of the largest chunks. */
  readonly pageCacheBytes: number;
  readonly maxFileBytes: number;
  /** Layers in a chain, the writable one included, before the oldest are squashed. At least 2. */
  readonly maxLayerDepth: number;
  /** How content is cut into chunks (6.2). A store chunked otherwise is chunked again when opened. */
  readonly chunking: Chunking;
}

/**
 * What a snapshot or a rewind of a sandbox's shared working tree answers
 * (section 28): the reply its session sees, and, for a rewind, the paths it
 * changed back, at most `SHARED_UNDONE_SHOWN` of them, and how many there were.
 */
export interface SharedTreeReply {
  readonly reply: FsReply;
  readonly undone: { readonly paths: readonly WorkspacePath[]; readonly total: number };
}

/** How many of the paths a rewind of a shared tree changed back are named to the sessions that share it. */
export const SHARED_UNDONE_SHOWN = 50;

const IMPORT_PIN = 'kept as the base of fwa diff';

/** A public id no layer can have (it is not a `LayerId`), held for an instant while two layers trade ids. */
const TRADING = '~';

export interface LayerInfo {
  readonly id: LayerId;
  readonly parent: Option<LayerId>;
  readonly sealed: boolean;
  readonly label: string;
  readonly createdAt: Millis;
}

/** A mount that is to be replaced: see `WorkspaceFs.stageMounts`. */
export interface MountPlan {
  /** The directory that is replaced. Its parent must exist. */
  readonly path: WorkspacePath;
  /** Directories to make that hold no file. The directories of a file are made as they are needed. */
  readonly directories: readonly WorkspacePath[];
}

/** A run of the bytes of one file of a mount that is being replaced: see `WorkspaceFs.stageFiles`. */
export interface MountPiece {
  readonly path: WorkspacePath;
  /** Where in the file the bytes start. */
  readonly offset: number;
  readonly bytes: Uint8Array;
  /** Whether the file ends with these bytes. */
  readonly end: 'More' | 'Last';
}

/**
 * Where the rows of a mount that is being replaced wait. Layer keys are
 * assigned by SQLite from 1, so no layer has this one and no chain names it.
 */
const STAGING = 0;
// A second non-layer key keeps native changes independent of mount imports.
const ENVIRONMENT = -1;
type Scratch = typeof STAGING | typeof ENVIRONMENT;
class InvalidPiece extends Error {}

const FILE_MODE = 0o644;
const DIRECTORY_MODE = 0o755;
const PAGE_ROWS = 512;

type FsResult<T> = Result<T, FsError>;
type Found = Resolved<StoredHash>;
type FileNode<H> = Extract<Node<H>, { readonly kind: 'File' }>;

/** A layer and its ancestors, top first, with the SQL fragments its lookups use. */
interface Chain {
  readonly id: LayerId;
  readonly top: LayerKey;
  readonly sealed: boolean;
  readonly keys: readonly LayerKey[];
  readonly rowsSql: string;
  readonly childrenSql: string;
}

interface PreviousFile {
  readonly layer: LayerKey;
  readonly mode: number;
  readonly hash: Sha256;
}

type ReplaceTarget = 'Refuse' | 'Replace';

function corrupt(what: string): Error {
  return new Error(`workspace database is corrupt: ${what}`);
}

function isCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function entryInfo(path: WorkspacePath, node: Node<Sha256>): EntryInfo {
  return node.kind === 'File'
    ? {
        path,
        kind: 'File',
        size: node.size,
        mode: node.mode,
        mtime: node.mtime,
        content: { kind: 'FileContent', hash: node.hash },
      }
    : { path, kind: 'Directory', size: 0, mode: node.mode, mtime: node.mtime, content: { kind: 'NoContent' } };
}

function newDecoder() {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
}

/** Tells whether bytes that arrive piece by piece are UTF-8 text. */
class Utf8Check {
  private readonly decoder = newDecoder();
  private valid = true;

  feed(bytes: Uint8Array): void {
    if (!this.valid) return;
    try {
      this.decoder.decode(bytes, { stream: true });
    } catch {
      this.valid = false;
    }
  }

  end(): boolean {
    if (!this.valid) return false;
    try {
      this.decoder.decode();
    } catch {
      this.valid = false;
    }
    return this.valid;
  }
}

function decodeText(bytes: Uint8Array): Option<string> {
  try {
    return some(newDecoder().decode(bytes));
  } catch {
    return none;
  }
}

type GrepFileResult =
  | { readonly kind: 'NotText' }
  | { readonly kind: 'Scanned'; readonly matches: readonly GrepMatch[]; readonly room: 'Left' | 'Full' };

export class WorkspaceFs {
  private readonly store: BlockStore;
  private readonly now: () => Millis;
  private readonly newLayerId: () => LayerId;
  private readonly maxFileBytes: number;
  private readonly maxLayerDepth: number;
  private readonly chunking: Chunking;
  /** How many bytes written through `SyncFs` may wait to be chunked. */
  private readonly pendingBudget: number;
  private readonly cache: PageCache;
  private readonly chunks: ChunkStore;
  private readonly statements = new Map<string, Statement>();
  private readonly chains = new Map<LayerId, Chain>();
  private readonly pending = new PendingWrites();
  /** How many bytes of what waits are counted against the page cache. */
  private pinned = 0;
  private environmentBatch: string | undefined;
  /** The mounts being replaced, while a replacement is under way. */
  private staged: Option<readonly WorkspacePath[]> = none;

  private constructor(options: WorkspaceFsOptions) {
    const { minBytes, averageBytes, maxBytes } = options.chunking;
    const chunking = parseChunking(minBytes, averageBytes, maxBytes);
    if (!chunking.ok) throw new Error(chunking.error);
    // Re-chunking holds a window of one chunk and reads the stored chunks it spans; the rest is for what waits.
    if (!Number.isSafeInteger(options.pageCacheBytes) || options.pageCacheBytes < 4 * maxBytes) {
      throw new Error(`pageCacheBytes must be at least ${4 * maxBytes} (four of the largest chunks), got ${options.pageCacheBytes}`);
    }
    if (!isCount(options.maxFileBytes)) {
      throw new Error(`maxFileBytes must be a non-negative integer, got ${options.maxFileBytes}`);
    }
    if (!Number.isSafeInteger(options.maxLayerDepth) || options.maxLayerDepth < 2) {
      throw new Error(`maxLayerDepth must be at least 2, got ${options.maxLayerDepth}`);
    }
    this.store = options.store;
    this.now = options.now;
    this.newLayerId = options.newLayerId;
    this.maxFileBytes = options.maxFileBytes;
    this.maxLayerDepth = options.maxLayerDepth;
    this.chunking = chunking.value;
    this.cache = new PageCache(options.pageCacheBytes);
    this.chunks = new ChunkStore((text) => this.sql(text), this.cache);
    // Two of the largest chunks always stay free for reading while a file is chunked again.
    this.pendingBudget = options.pageCacheBytes - 2 * maxBytes;
  }

  /** Creates a workspace in an empty database and returns its root layer, which is writable. */
  static create(options: WorkspaceFsOptions): { readonly fs: WorkspaceFs; readonly root: LayerId } {
    const fs = new WorkspaceFs(options);
    if (fs.tableExists('layers') || fs.tableExists('meta')) {
      throw new Error('the database already holds a workspace: open it instead of creating one');
    }
    for (const statement of SCHEMA) fs.store.exec(statement);
    for (const [key, value] of metaFor(fs.chunking)) fs.sql('INSERT INTO meta (key, value) VALUES (?, ?)').run([key, value]);
    const root = fs.newLayerId();
    const key = fs.insertLayer(root, none, 'root');
    fs.rememberBase(root, root);
    fs.sql("INSERT INTO meta VALUES ('import_pins_indexed', '1')").run([]);
    fs.putEntry(key, WorkspacePath.root, { kind: 'Directory', mode: DIRECTORY_MODE, mtime: fs.now() });
    fs.store.commit();
    return { fs, root };
  }

  /** Opens the workspace an earlier `create` left in the database. */
  static open(options: WorkspaceFsOptions): WorkspaceFs {
    const fs = new WorkspaceFs(options);
    if (!fs.tableExists('meta') || !fs.tableExists('layers')) {
      throw new Error('the database holds no workspace: create one first');
    }
    const stored = storedChunking(fs.store);
    if (stored.kind !== 'Current' || !sameChunking(stored.chunking, fs.chunking)) {
      // An older layout, or other chunk sizes: every file is chunked again, in one transaction, before anything reads.
      fs.store.transaction<true>(() => {
        upgradeStore(fs.store, stored, fs.chunking, fs.chunks);
        return { kind: 'Commit', value: true };
      });
      fs.store.commit();
      fs.statements.clear();
    }
    if (fs.layers().length === 0) throw corrupt('it has no layers');
    // A replacement of the mounts that was cut short left rows no layer shows. They are of no use to anyone now.
    fs.store.transaction<true>(() => {
      fs.clearStaging();
      fs.clearStaging(ENVIRONMENT);
      fs.indexLegacyPins();
      return { kind: 'Commit', value: true };
    });
    fs.store.commit();
    return fs;
  }

  /** Performs one request as one transaction and makes it durable. A failed request changes nothing. */
  handle(request: FsRequest): FsReply {
    const reply = this.once(request, () => this.perform(request));
    if (request.kind === 'SnapshotRetained' && reply.kind === 'Snapshotted') {
      this.compact(`${request.key}:compact`, reply.opened, request.retention);
    }
    return reply;
  }

  /**
   * A snapshot or a rewind of the working tree a sandbox's sessions share
   * (section 28), done so that the tree keeps its layer id and no session's
   * view of it moves. A snapshot seals what the tree holds under a new id and
   * the tree goes on, empty, above it. A rewind puts the tree back on `to`
   * whatever another session forked from in between: what nothing is built on
   * is dropped, and the rest stays in the database off the tree's chain. Any
   * other request is not one of these and throws.
   */
  handleShared(request: FsRequest): SharedTreeReply {
    const reply = this.once(request, () => {
      switch (request.kind) {
        case 'Snapshot':
        case 'SnapshotRetained':
          return this.snapshotShared(request.layer, request.label);
        case 'RewindShared':
        case 'Rewind': {
          // once() already checked the durable reply in this transaction.
          // An interrupted session must never dispatch a missing rewind.
          if (request.kind === 'RewindShared') {
            if (request.mode === 'Recover') {
              return err({ kind: 'RewindRefused', detail: 'the interrupted shared rewind did not commit, files and conversation kept' });
            }
            const live = this.layerById(request.layer);
            const base = this.layerById(request.before);
            if (live.kind === 'None' || base.kind === 'None' || !base.value.sealed ||
                !this.emptySuccessor(live.value, base.value.key)) {
              return err({ kind: 'RewindRefused', detail: 'the shared tree changed during rewind, review the changes before retrying' });
            }
          }
          const done = this.rewindShared(request.layer, request.to);
          if (!done.ok) return done;
          // Kept in the transaction that does the rewind, as its reply is.
          this.rememberUndone(request.key, done.value.undone);
          return ok(done.value.reply);
        }
        default:
          throw new Error(`${request.kind} is not an operation on a shared working tree`);
      }
    });
    if (request.kind === 'SnapshotRetained' && reply.kind === 'Snapshotted') {
      this.compact(`${request.key}:compact`, reply.opened, request.retention);
    }
    // Read back whether the rewind was done now or asked again: either way it is what the rewind changed.
    const undone = (request.kind === 'Rewind' || request.kind === 'RewindShared') && reply.kind === 'Rewound' ? this.undoneBy(request.key) : { paths: [], total: 0 };
    return { reply, undone };
  }

  // Snapshotting a shared tree leaves exactly one empty writable child.
  // A different parent catches even a peer snapshot with no local entries.
  private emptySuccessor(live: LayerRow, parent: LayerKey): boolean {
    return !live.sealed && live.parent.kind === 'Some' && live.parent.value === parent &&
      this.sql('SELECT 1 FROM entries WHERE layer_id = ? LIMIT 1').get([live.key]).kind === 'None';
  }

  /**
   * Shared imports write only to their own fork. The live tree must still
   * be the empty child of the same snapshot at publication. This includes
   * changes from another member during a host read or after a crash.
   */
  finishSharedImport(tree: LayerId, id: string, action: 'Publish' | 'Discard'): Option<LayerId> {
    this.flushPending();
    const published = `${id}:published`;
    const saved = this.repliedTo(published);
    if (saved.kind === 'Some') {
      if (saved.value.kind !== 'Snapshotted' || saved.value.opened !== tree) throw corrupt('invalid import receipt');
      return some(saved.value.sealed);
    }
    const fork = this.repliedTo(`${id}:stage`);
    if (fork.kind === 'None') return none;
    const start = this.repliedTo(`${id}:seal`);
    if (start.kind === 'None' || start.value.kind !== 'Snapshotted' || start.value.opened !== tree ||
        fork.value.kind !== 'Forked' || fork.value.opened === tree) throw corrupt('invalid shared import fork');
    const stage = this.layerById(fork.value.opened);
    if (stage.kind === 'None') return none; // Already discarded.
    const row = stage.value;
    if (row.sealed || row.label !== 'staging shared import' || row.parent.kind === 'None' ||
        this.layerByKey(row.parent.value).id !== start.value.sealed) throw corrupt('invalid shared import parent');
    const current = this.layerById(tree);
    if (current.kind === 'None' || current.value.sealed) throw corrupt('missing shared working tree');
    const live = current.value;
    if (action === 'Publish' && !this.incompleteImport(row.key) && this.emptySuccessor(live, row.parent.value)) {
      // The staged layer becomes the sealed import. Recreate the empty
      // writable tree above it, keeping the tree id and pinning the import
      // for diff/export. The receipt belongs to this same transaction.
      const done = this.store.transaction<boolean>(() => {
        this.dropLayer(live.key);
        this.seal(row.key);
        const opened = this.openLayer(row.key, live.label);
        if (!opened.ok) return { kind: 'Rollback', value: false };
        this.renameLayer(opened.value, tree);
        const sealed = this.layerById(row.id);
        if (sealed.kind === 'None') throw corrupt('missing sealed import');
        const kept = this.openLayer(sealed.value.key, IMPORT_PIN);
        if (!kept.ok) return { kind: 'Rollback', value: false };
        this.replaceImportPin(id, kept.value);
        this.remember(published, { kind: 'Snapshotted', sealed: row.id, opened: tree });
        return { kind: 'Commit', value: true };
      });
      this.chains.clear();
      if (done) {
        this.store.commit();
        return some(row.id);
      }
    }
    this.store.transaction(() => {
      this.dropLayer(row.key);
      return { kind: 'Commit', value: true };
    });
    this.store.commit();
    return none;
  }

  /** Before per-member pin tracking, every import kept a fork. Recover
   * ownership only from paired receipts and a single matching child.
   * Committed import keys use that member's increasing event sequence.
   */
  private indexLegacyPins(): void {
    if (this.sql("SELECT 1 FROM meta WHERE key = 'import_pins_indexed'").get([]).kind === 'Some') return;
    const rows = this.sql(`SELECT r.key, r.sealed, p.public_id
      FROM replies r JOIN layers b ON b.public_id = r.sealed JOIN layers p ON p.parent_id = b.id
      WHERE r.kind = 'Snapshotted' AND b.sealed = 1 AND p.sealed = 0 AND p.label = ?
        AND (r.key LIKE '%:close' OR r.key LIKE '%:published')`).all([IMPORT_PIN]);
    const candidates = new Map<string, { id: string; seq: number; pin: LayerId } | undefined>();
    for (const row of rows) {
      const match = /^((?:s[0-9]+-)?import-([0-9]+)):(close|published)$/.exec(textAt(row, 0));
      if (!match) continue;
      const [, id, number, method] = match;
      const pin = textAt(row, 2);
      const seq = Number(number);
      if (!id || !Number.isSafeInteger(seq) || !LayerId.is(pin)) continue;
      const fork = this.repliedTo(id + (method === 'close' ? ':keep' : ':stage'));
      if (fork.kind !== 'Some' || fork.value.kind !== 'Forked' ||
          fork.value.opened !== (method === 'close' ? pin : textAt(row, 1))) continue;
      candidates.set(id, candidates.has(id) ? undefined : { id, seq, pin });
    }
    const ordered = [...candidates.values()].filter(item => item !== undefined).sort((a, b) => a.seq - b.seq);
    for (const { id, pin } of ordered) this.replaceImportPin(id, pin);
    this.sql("INSERT INTO meta VALUES ('import_pins_indexed', '1')").run([]);
  }

  /** One comparison base per session, exchanged in the new pin's transaction.
   * Replays return the original receipt before reaching this point. Only
   * an empty, unused retention fork can go. The snapshot itself stays.
   */
  private replaceImportPin(id: string, pin: LayerId): void {
    const owner = /^(?:(s[0-9]+)-)?import-[0-9]+$/.exec(id);
    if (!owner) return;
    const key = `import_pin:${owner[1] ?? 'private'}`;
    const old = this.sql('SELECT value FROM meta WHERE key = ?').get([key]);
    if (old.kind === 'Some') {
      const previous = textAt(old.value, 0);
      if (!LayerId.is(previous)) throw corrupt('invalid import pin');
      const fork = this.layerById(previous);
      if (fork.kind === 'Some' && previous !== pin && fork.value.label === IMPORT_PIN &&
          !fork.value.sealed && fork.value.parent.kind === 'Some' &&
          this.sql('SELECT 1 FROM entries WHERE layer_id = ? LIMIT 1').get([fork.value.key]).kind === 'None' &&
          this.sql('SELECT 1 FROM layers WHERE parent_id = ? LIMIT 1').get([fork.value.key]).kind === 'None') {
        this.dropLayer(fork.value.key);
      }
    }
    this.sql('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run([key, pin]);
  }

  /** Only one native upload is live per realm. A new one supersedes a
   * disconnected writer. A late piece, commit or discard cannot affect it.
   * The token lives only in this process, so restart cannot publish a prefix. */
  stageEnvironment(batch: string, action: 'Begin' | 'Append' | 'Discard', pieces: readonly MountPiece[]): FsReply {
    const invalid = (detail: string): FsReply => ({ kind: 'FsFailed', error: { kind: 'InvalidRange', detail } });
    if (!batch) return invalid('missing environment batch');
    if (action !== 'Begin' && this.environmentBatch !== batch) {
      return action === 'Discard' ? { kind: 'Patched', changes: [] } : invalid('environment upload superseded');
    }
    const answer = this.once(undefined, () => {
      if (action !== 'Append') this.clearStaging(ENVIRONMENT);
      if (action !== 'Discard') {
        if (pieces.reduce((n, p) => n + p.bytes.length, 0) > MOUNT_PIECE_BYTES) {
          return err({ kind: 'InvalidRange', detail: 'environment upload exceeds piece limit' });
        }
        try {
          for (const piece of pieces) this.stagePiece([], piece, ENVIRONMENT);
        } catch (error) {
          if (!(error instanceof InvalidPiece)) throw error;
          return err({ kind: 'InvalidRange', detail: error.message });
        }
      }
      return ok({ kind: 'Patched', changes: [] });
    });
    if (answer.kind === 'Patched') {
      this.environmentBatch = action === 'Discard' ? undefined : batch;
    } else if (this.environmentBatch === batch) {
      // A malformed suffix must invalidate the entire upload.
      this.environmentBatch = undefined;
      this.once(undefined, () => {
        this.clearStaging(ENVIRONMENT);
        return ok({ kind: 'Patched', changes: [] });
      });
    }
    return answer;
  }

  /** Compare and apply in one transaction. Never drop a directory
   * recursively, and never let this path perform layer operations. */
  applyEnvironment(layer: LayerId, root: WorkspacePath, before: readonly EntryInfo[], edits: readonly FsRequest[], executables: readonly WorkspacePath[], batch: string,
    reuse: readonly WorkspacePath[] = [], ranges: readonly EnvironmentRanges[] = [], copies: readonly EnvironmentCopy[] = []): FsReply {
    const patches = new Map(ranges.map(file => [file.path, file]));
    const retained = new Set(reuse);
    const targets = new Set<WorkspacePath>();
    for (const edit of edits) {
      if (edit.kind !== 'Write') continue;
      if (targets.has(edit.path)) return { kind: 'FsFailed', error: { kind: 'InvalidRange', detail: 'duplicate environment write' } };
      targets.add(edit.path);
    }
    if (retained.size !== reuse.length || reuse.some(path => !targets.has(path))) {
      return { kind: 'FsFailed', error: { kind: 'InvalidRange', detail: 'invalid environment file references' } };
    }
    if (patches.size !== ranges.length || ranges.some(file => !targets.has(file.path) || retained.has(file.path))) {
      return { kind: 'FsFailed', error: { kind: 'InvalidRange', detail: 'invalid environment range targets' } };
    }
    const cloned = new Set(copies.map(copy => copy.path));
    if (cloned.size !== copies.length || copies.some(copy => !targets.has(copy.path) || copy.path === copy.from ||
        retained.has(copy.path) || patches.has(copy.path) || !WorkspacePath.within(copy.from, root))) {
      return { kind: 'FsFailed', error: { kind: 'InvalidRange', detail: 'invalid environment copy targets' } };
    }
    const writes = targets.size > retained.size;
    if (writes && (!batch || this.environmentBatch !== batch)) {
      return { kind: 'FsFailed', error: { kind: 'InvalidRange', detail: 'environment upload superseded' } };
    }
    const result = this.once(undefined, () => {
      const chain = this.writableChain(layer);
      if (!chain.ok) return chain;
      const directory = this.directoryAt(chain.value, root);
      if (!directory.ok) return directory;
      const current: EntryInfo[] = [];
      this.collect(chain.value, root, Number.MAX_SAFE_INTEGER, current);
      if (current.length !== before.length || current.some((now, i) => {
        const old = before[i];
        return !old || old.path !== now.path || old.kind !== now.kind || old.mode !== now.mode ||
          old.mtime !== now.mtime || old.size !== now.size || old.content.kind !== now.content.kind ||
          (now.content.kind === 'FileContent' && old.content.kind === 'FileContent' && now.content.hash !== old.content.hash);
      })) return err({ kind: 'MergeConflict', paths: [root] });
      // Pin the original chunks before any removal or overwrite. A swap,
      // a copy followed by a rewrite and a rename all read the same tree.
      // Scratch references and destination writes roll back together.
      for (const { path, from, hash } of copies) {
        const source = this.fileAt(chain.value, from);
        if (!source.ok) return source;
        const { layer: owner, node } = source.value;
        if (node.hash !== hash || node.size > this.maxFileBytes || this.stagedKind(path, ENVIRONMENT).kind === 'Some' ||
            this.lastChunkRow(ENVIRONMENT, path).kind === 'Some') {
          return err({ kind: 'InvalidRange', detail: 'invalid environment copy source or staged destination' });
        }
        for (const row of this.chunkRows(owner, from)) {
          this.chunks.retain(row.hash);
          this.insertChunkRow(ENVIRONMENT, path, row);
        }
        this.putEntry(ENVIRONMENT, path, { ...node, hash: some(hash) });
      }
      const changes: FileChange[] = [];
      const runnable = new Set(executables);
      for (const edit of edits) {
        if ((edit.kind !== 'Write' && edit.kind !== 'MakeDirectory' && edit.kind !== 'Remove') ||
            edit.layer !== layer || edit.path === root || !WorkspacePath.within(edit.path, root) ||
            (edit.kind === 'Remove' && edit.recursive)) {
          return err({ kind: 'InvalidRange', detail: 'invalid environment edit' });
        }
        if (edit.kind === 'Write' && cloned.has(edit.path) &&
            !((edit.mode === 'Create' && edit.guard.kind === 'Unread') || (edit.mode === 'Overwrite' && edit.guard.kind === 'ReadAs'))) {
          return err({ kind: 'InvalidRange', detail: 'invalid environment copy guard' });
        }
        const retain = edit.kind === 'Write' && retained.has(edit.path);
        const done = this.perform(edit, retain ? 'Reuse' : patches.get(edit.path) ?? 'Staged');
        if (!done.ok) return done;
        const reply = done.value;
        if (reply.kind === 'Removed') changes.push(...reply.changes);
        else if (reply.kind === 'Written') {
          // A write always puts this file in the writable layer. Only
          // propagate executable status, never ownership or special bits.
          this.sql('UPDATE entries SET mode = ? WHERE layer_id = ? AND path = ?')
            .run([runnable.has(edit.path) ? 0o755 : FILE_MODE, chain.value.top, edit.path]);
          changes.push(reply.change);
        } else if (reply.kind === 'DirectoryMade') changes.push(reply.change);
        else throw new Error('unexpected environment edit reply');
      }
      if (writes) this.clearStaging(ENVIRONMENT);
      return ok({ kind: 'Patched', changes });
    });
    if (writes && result.kind === 'Patched') this.environmentBatch = undefined;
    return result;
  }

  private once(request: FsRequest | undefined, perform: () => FsResult<FsReply>): FsReply {
    this.flushPending();
    let reply: FsReply;
    try {
      reply = this.store.transaction<FsReply>(() => {
        // A keyed operation asked again is answered as it was the first time, and not done again (O4).
        const key =
          request?.kind === 'Snapshot' || request?.kind === 'SnapshotRetained' || request?.kind === 'Rewind' || request?.kind === 'RewindShared' || request?.kind === 'Fork'
            ? some(request.key)
            : none;
        if (key.kind === 'Some') {
          const before = this.repliedTo(key.value);
          if (before.kind === 'Some') return { kind: 'Commit', value: before.value };
        }
        const result = perform();
        if (!result.ok) return { kind: 'Rollback', value: { kind: 'FsFailed', error: result.error } };
        // The answer is stored in the transaction that does the work: both happen or neither does.
        if (key.kind === 'Some') this.remember(key.value, result.value);
        return { kind: 'Commit', value: result.value };
      });
    } catch (cause) {
      this.chains.clear();
      throw cause;
    }
    if (reply.kind === 'FsFailed') this.chains.clear();
    this.store.commit();
    return reply;
  }

  /** The synchronous view of one layer that executors use. Its writes are durable after `commit`. */
  view(layer: LayerId): SyncFs {
    return {
      stat: (path) => this.syncStat(layer, path),
      list: (path) => this.syncList(layer, path),
      read: (path, offset, length) => this.syncRead(layer, path, offset, length),
      create: (path, mode) => this.syncCreate(layer, path, mode),
      write: (path, offset, data) => this.syncWrite(layer, path, offset, data),
      truncate: (path, size) => this.syncTruncate(layer, path, size),
      makeDirectory: (path, mode) => this.syncMakeDirectory(layer, path, mode),
      remove: (path) => this.syncRemove(layer, path),
      rename: (from, to) => this.syncRename(layer, from, to),
      setMode: (path, mode) => this.syncSetMode(layer, path, mode),
      commit: () => this.commit(),
    };
  }

  /** Makes everything written so far durable. */
  commit(): void {
    this.flushPending();
    this.store.commit();
  }

  /** Every layer, in storage order: a layer always comes after its parent. */
  layers(): readonly LayerInfo[] {
    const rows = this.sql(`SELECT ${LAYER_COLUMNS} FROM layers ORDER BY id`).all([]).map(parseLayer);
    const ids = new Map<LayerKey, LayerId>();
    for (const row of rows) ids.set(row.key, row.id);
    return rows.map((row) => {
      let parent: Option<LayerId> = none;
      if (row.parent.kind === 'Some') {
        const id = ids.get(row.parent.value);
        if (id === undefined) throw corrupt(`layer ${row.id} has a parent that does not exist`);
        parent = some(id);
      }
      return { id: row.id, parent, sealed: row.sealed, label: row.label, createdAt: row.createdAt };
    });
  }

  /**
   * The original root identifies a private workspace. Its public layer id
   * can disappear at the depth cap. Mount reads still need a live layer.
   */
  privateRoot(expected?: string): { readonly root: LayerId; readonly base: Option<LayerId> } {
    const current = this.baseChain().id;
    const meta = (key: string) => this.sql('SELECT value FROM meta WHERE key = ?').get([key]);
    const original = meta('workspace_origin');
    const base = meta('workspace_base');
    if (original.kind !== base.kind) throw corrupt('incomplete workspace identity');
    if (base.kind === 'Some' && textAt(base.value, 0) !== current) throw corrupt('workspace base changed');
    const root = original.kind === 'Some' ? textAt(original.value, 0) : expected ?? current;
    if (!LayerId.is(root) || (expected !== undefined && expected !== root)) throw new Error('workspace root changed');
    if (root === current) return { root, base: none };
    // Older databases only recorded which snapshots were merged. Adopt a
    // prior session pin only with evidence of a depth merge in this store.
    if (this.sql("SELECT 1 FROM merged_layers WHERE public_id = ? AND cause = 'Depth'").get([root]).kind === 'None') {
      throw new Error('workspace root changed');
    }
    if (original.kind === 'None') {
      this.store.transaction(() => {
        this.rememberBase(root, current);
        return { kind: 'Commit', value: true };
      });
      this.store.commit();
    }
    return { root, base: some(current) };
  }

  private rememberBase(previous: LayerId, current: LayerId): void {
    this.sql("INSERT OR IGNORE INTO meta VALUES ('workspace_origin', ?)").run([previous]);
    this.sql("INSERT OR REPLACE INTO meta VALUES ('workspace_base', ?)").run([current]);
  }

  cacheStats(): PageCacheStats {
    return this.cache.stats();
  }

  /**
   * Starts a replacement of what the base layer holds at each of these mounts
   * (design 16, X2). The content follows in `stageFiles`, a bounded amount in
   * each call, and `commitMounts` puts all of it in place at once: after a
   * crash every mount is as it was, or every one is new.
   *
   * Until then the new trees are rows under `STAGING`, the key of no layer, so
   * no layer shows them. Each call is one transaction, durable when it
   * returns; what a replacement that was never committed left behind is
   * dropped here and when the workspace is next opened.
   *
   * For the host that opens the workspace. No request of an agent leads here.
   */
  stageMounts(mounts: readonly MountPlan[]): void {
    this.staging(() => {
      this.clearStaging();
      const roots: WorkspacePath[] = [];
      for (const mount of mounts) {
        const root = mount.path;
        if (root === '/') throw new Error('the root of the workspace is not a mount');
        for (const other of roots) {
          if (other === root || WorkspacePath.within(root, other) || WorkspacePath.within(other, root)) {
            throw new Error(`the mounts ${other} and ${root} are not apart`);
          }
        }
        roots.push(root);
        this.putEntry(STAGING, root, { kind: 'Directory', mode: DIRECTORY_MODE, mtime: this.now() });
        for (const directory of mount.directories) this.stageDirectory(roots, directory);
      }
      return some(roots);
    });
  }

  /**
   * Adds content to the mounts being replaced: at most `MOUNT_PIECE_BYTES` in
   * one call. A file comes whole, or as pieces in order, each but the last
   * holding whole chunks. A piece that does not fit throws, and with it the
   * replacement is over: nothing of it can be committed.
   */
  stageFiles(pieces: readonly MountPiece[]): void {
    const total = pieces.reduce((sum, piece) => sum + piece.bytes.length, 0);
    this.staging((mounts) => {
      const roots = mounts();
      if (total > MOUNT_PIECE_BYTES) throw new Error(`${total} bytes were given at once; a request may bring ${MOUNT_PIECE_BYTES} to a mount`);
      for (const piece of pieces) this.stagePiece(roots, piece);
      return some(roots);
    });
  }

  /**
   * Puts what was staged in place of what the base layer holds at the mounts,
   * in one transaction that is durable when this returns.
   *
   * The base layer is the one every other layer is built on, so every layer
   * shows the new trees. It is written whether or not it is sealed: such a
   * mount holds what the running build brings, which is no part of what a
   * snapshot keeps. No layer above the base may hold anything under it; the
   * policy that makes a mount read-only sees to that, and this refuses when
   * one does.
   */
  commitMounts(): void {
    this.staging((mounts) => {
      const roots = mounts();
      const unfinished = this.sql(
        `SELECT path FROM file_chunks AS c WHERE layer_id = ? AND start = 0
         AND NOT EXISTS (SELECT 1 FROM entries AS e WHERE e.layer_id = c.layer_id AND e.path = c.path) LIMIT 1`,
      ).get([STAGING]);
      if (unfinished.kind === 'Some') throw new Error(`${textAt(unfinished.value, 0)} was not given to its end`);
      const base = this.baseChain();
      for (const root of roots) {
        const [above] = this.mountOverlays([root], 1);
        if (above !== undefined) throw new Error(`a layer above the base holds ${above}: the mount ${root} cannot be replaced beneath it`);
        if (this.find(base, root).kind === 'Present') {
          const removed = this.remove(base, root, true);
          if (!removed.ok) throw new Error(`could not clear ${root}: ${removed.error.kind}`);
        }
        const parent = this.parentDirectory(base, root);
        if (!parent.ok) throw new Error(`the mount ${root} has no directory to be in: ${parent.error.kind}`);
      }
      // The staged rows become the base layer's. A chunk's count of references does not change: its row only moves.
      this.sql('UPDATE entries SET layer_id = ? WHERE layer_id = ?').run([base.top, STAGING]);
      this.sql('UPDATE file_chunks SET layer_id = ? WHERE layer_id = ?').run([base.top, STAGING]);
      return none;
    });
  }

  /**
   * The paths at or under these mounts that a layer other than the base holds
   * an entry for, in order, at most `limit` of them. A read-only mount has
   * none: what an agent sees there is then exactly what the base holds.
   */
  mountOverlays(mounts: readonly WorkspacePath[], limit: number): readonly WorkspacePath[] {
    const base = this.baseChain();
    const found = new Set<WorkspacePath>();
    for (const mount of mounts) {
      // Every path beneath the mount sorts between "<mount>/" and "<mount>0": "0" is the character after "/".
      const rows = this.sql(
        'SELECT DISTINCT path FROM entries WHERE layer_id NOT IN (?, ?) AND (path = ? OR (path >= ? AND path < ?)) ORDER BY path LIMIT ?',
      ).all([base.top, STAGING, mount, `${mount}/`, `${mount}0`, limit]);
      for (const row of rows) {
        const path = textAt(row, 0);
        if (!WorkspacePath.is(path)) throw corrupt(`an entry is at "${path}", which is not a path`);
        found.add(path);
      }
    }
    // In the order SQL gives (code point), not the UTF-16 order of a plain sort.
    return [...found].sort(comparePaths).slice(0, limit);
  }

  private baseChain(): Chain {
    const rows = this.sql(`SELECT ${LAYER_COLUMNS} FROM layers WHERE parent_id IS NULL`).all([]).map(parseLayer);
    const [base] = rows;
    if (base === undefined || rows.length !== 1) throw corrupt(`it has ${rows.length} layers without a parent`);
    const chain = this.chainOf(base.id);
    if (!chain.ok) throw corrupt('its base layer cannot be read');
    return chain.value;
  }

  /**
   * Runs one step of a replacement as one transaction and makes it durable.
   * A step that throws ends the replacement: what is staged stays where no
   * layer shows it, and no later step can commit it.
   */
  private staging(step: (mounts: () => readonly WorkspacePath[]) => Option<readonly WorkspacePath[]>): void {
    this.flushPending();
    const before = this.staged;
    this.staged = none;
    const mounts = (): readonly WorkspacePath[] => {
      if (before.kind === 'Some') return before.value;
      throw new Error('no replacement of the mounts is under way: it was not started, or a step of it failed');
    };
    const after = this.store.transaction<Option<readonly WorkspacePath[]>>(() => ({ kind: 'Commit', value: step(mounts) }));
    this.store.commit();
    this.staged = after;
  }

  /** Drops everything staged, releasing its chunks. */
  private clearStaging(target: Scratch = STAGING): void {
    for (;;) {
      const rows = this.sql('SELECT path, start, hash FROM file_chunks WHERE layer_id = ? ORDER BY path, start LIMIT ?').all([target, PAGE_ROWS]);
      for (const row of rows) {
        this.chunks.release(hashAt(row, 2));
        this.sql('DELETE FROM file_chunks WHERE layer_id = ? AND path = ? AND start = ?').run([target, textAt(row, 0), intAt(row, 1)]);
      }
      if (rows.length < PAGE_ROWS) break;
    }
    this.sql('DELETE FROM entries WHERE layer_id = ?').run([target]);
  }

  private stagedKind(path: WorkspacePath, target: Scratch = STAGING): Option<'File' | 'Directory'> {
    const row = this.sql('SELECT kind FROM entries WHERE layer_id = ? AND path = ?').get([target, path]);
    if (row.kind === 'None') return none;
    return some(textAt(row.value, 0) === 'Directory' ? 'Directory' : 'File');
  }

  /** Stages a directory of a mount being replaced, and those above it up to the mount. */
  private stageDirectory(roots: readonly WorkspacePath[], directory: WorkspacePath): void {
    const kind = this.stagedKind(directory);
    if (kind.kind === 'Some') {
      if (kind.value === 'File') throw new Error(`${directory} is given as a file and as a directory`);
      return;
    }
    if (!roots.some((root) => WorkspacePath.within(directory, root))) throw new Error(`${directory} is not inside a mount that is being replaced`);
    this.stageDirectory(roots, WorkspacePath.parent(directory));
    this.putEntry(STAGING, directory, { kind: 'Directory', mode: DIRECTORY_MODE, mtime: this.now() });
  }

  private stagePiece(roots: readonly WorkspacePath[], piece: MountPiece, target: Scratch = STAGING): void {
    const { path, offset, bytes } = piece;
    if (target === STAGING && !roots.some((root) => WorkspacePath.within(path, root))) throw new InvalidPiece(`${path} is not inside a mount that is being replaced`);
    if (this.stagedKind(path, target).kind === 'Some') throw new InvalidPiece(`${path} is given twice, or is also a directory`);
    const last = this.lastChunkRow(target, path);
    const given = last.kind === 'Some' ? last.value.start + last.value.length : 0;
    if (offset !== given) throw new InvalidPiece(`a piece of ${path} starts at ${offset}, and ${given} bytes of it were given`);
    if (piece.end === 'More' && bytes.length === 0) throw new InvalidPiece(`a piece of ${path} that is not its last holds no bytes`);
    const size = offset + bytes.length;
    if (size > this.maxFileBytes) throw new InvalidPiece(`${path} holds at least ${size} bytes; a file may hold ${this.maxFileBytes}`);
    if (target === STAGING && last.kind === 'None') this.stageDirectory(roots, WorkspacePath.parent(path));
    this.appendChunks(target, path, last, bytes);
    if (piece.end === 'Last') {
      const hash = contentHash(this.chunkHashes(target, path));
      this.putEntry(target, path, { kind: 'File', mode: FILE_MODE, size, mtime: this.now(), hash: some(hash) });
    }
  }

  private appendChunks(target: LayerKey | Scratch, path: WorkspacePath, last: Option<ChunkRow>, bytes: Uint8Array): void {
    // Every chunk but the last was cut by its content; the last was cut where the piece ended, so it is cut again with what follows.
    let start = 0;
    let content = bytes;
    if (last.kind === 'Some') {
      start = last.value.start;
      content = concatBytes([this.chunks.load(last.value.hash), bytes]);
      this.dropChunkRow(target, path, last.value);
    }
    for (const length of chunkLengths(this.chunking, content)) {
      this.insertChunk(target, path, start, content.subarray(0, length));
      content = content.subarray(length);
      start += length;
    }
  }

  private incompleteImport(top: LayerKey): string | undefined {
    const row = this.sql('SELECT value FROM meta WHERE key = ?').get(['import_piece:' + top]);
    return row.kind === 'Some' ? textAt(row.value, 0) : undefined;
  }

  // One file at a time per draft. A partial write survives a worker restart
  // with its marker. It may be continued or discarded, never published.
  private importPiece(request: Extract<FsRequest, { kind: 'ImportPiece' }>): FsResult<FsReply> {
    const { path, layer, key, size, hash, offset, content } = request;
    const invalid = (detail: string): FsResult<FsReply> => err({ kind: 'InvalidRange', detail });
    const opened = this.repliedTo(key);
    if (opened.kind !== 'Some' ||
        !((/^import-[0-9]+:seal$/.test(key) && opened.value.kind === 'Snapshotted') ||
          (/^s[0-9]+-import-[0-9]+:stage$/.test(key) && opened.value.kind === 'Forked')) ||
        opened.value.opened !== layer) return invalid('invalid import draft');
    const writable = this.writableChain(layer);
    if (!writable.ok) return writable;
    const chain = writable.value;
    const { top } = chain;
    const bytes = content.bytes;
    if (!isCount(size) || !isCount(offset) || bytes.length > IMPORT_PIECE_BYTES ||
        offset + bytes.length > size || (bytes.length === 0 && size !== 0)) return invalid('invalid import piece');
    if (size > this.maxFileBytes) return err({ kind: 'TooLarge', path, size, limit: this.maxFileBytes });
    const mode = request.executable ? 0o755 : FILE_MODE;
    const marker = (n: number) => `${key}:${n}:${size}:${mode}:${hash}:${path}`;
    const partial = this.incompleteImport(top);
    const found = this.find(chain, path);
    if (offset === 0) {
      if (partial !== undefined) return invalid('unfinished import file');
      if (found.kind === 'Present' && found.node.kind !== 'File') return err({ kind: 'NotAFile', path });
      const parent = this.parentDirectory(chain, path);
      if (!parent.ok) return parent;
      this.clearTopFile(top, path, this.rowsAt(chain, path));
    } else if (partial !== marker(offset) || found.kind !== 'Present' || found.layer !== top ||
               found.node.kind !== 'File' || found.node.size !== offset || found.node.mode !== mode) {
      return invalid('import piece does not continue the staged file');
    }
    const last = this.lastChunkRow(top, path);
    if ((last.kind === 'Some' ? last.value.start + last.value.length : 0) !== offset) return invalid('invalid import offset');
    this.appendChunks(top, path, last, bytes);
    const received = offset + bytes.length;
    const record = 'import_piece:' + top;
    if (received < size) {
      this.sql('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run([record, marker(received)]);
    } else {
      // The manifest is a raw byte digest, independent of COW chunk cuts.
      const digest = sha256Stream();
      this.eachChunk(top, path, size, chunk => {
        digest.update(chunk);
        return 'Continue';
      });
      if (toHex(digest.digest()) !== hash) return invalid(`${path} changed while it was being imported`);
      this.sql('DELETE FROM meta WHERE key = ?').run([record]);
    }
    this.putEntry(top, path, { kind: 'File', mode, size: received, mtime: this.now(), hash: none });
    return ok({ kind: 'ImportProgress', received });
  }

  private repliedTo(key: string): Option<FsReply> {
    const row = this.sql('SELECT kind, sealed, opened, dropped FROM replies WHERE key = ?').get([key]);
    if (row.kind === 'None') return none;
    const layer = (text: string): LayerId => {
      if (LayerId.is(text)) return text;
      throw corrupt(`the stored reply to "${key}" names "${text}", which is not a layer id`);
    };
    const kind = textAt(row.value, 0);
    const opened = layer(textAt(row.value, 2));
    switch (kind) {
      case 'Snapshotted':
        return some({ kind: 'Snapshotted', sealed: layer(textAt(row.value, 1)), opened });
      case 'Forked':
        return some({ kind: 'Forked', opened });
      case 'Rewound': {
        const dropped = textAt(row.value, 3);
        return some({ kind: 'Rewound', opened, dropped: dropped === '' ? [] : dropped.split(' ').map(layer) });
      }
      default:
        throw corrupt(`the stored reply to "${key}" has kind "${kind}"`);
    }
  }

  private rememberUndone(key: string, undone: SharedTreeReply['undone']): void {
    this.sql('INSERT INTO shared_rewinds (key, total) VALUES (?, ?)').run([key, undone.total]);
    const insert = this.sql('INSERT INTO shared_rewind_paths (key, seq, path) VALUES (?, ?, ?)');
    undone.paths.forEach((path, seq) => insert.run([key, seq, path]));
  }

  /** Startup must never execute a rewind whose dispatch may have been lost. */
  lookupSharedRewind(key: string): Option<SharedTreeReply['undone']> {
    // A reply under the same key for another operation is not evidence
    // of a shared rewind. Only this record is written by rewindShared.
    if (this.sql('SELECT total FROM shared_rewinds WHERE key = ?').get([key]).kind === 'None') return none;
    const saved = this.repliedTo(key);
    if (saved.kind === 'None' || saved.value.kind !== 'Rewound') throw corrupt('missing reply to a shared rewind');
    return some(this.undoneBy(key));
  }

  private undoneBy(key: string): SharedTreeReply['undone'] {
    const row = this.sql('SELECT total FROM shared_rewinds WHERE key = ?').get([key]);
    if (row.kind === 'None') throw new Error(`the rewind under key "${key}" was not one of a shared working tree`);
    const total = intAt(row.value, 0);
    const paths = this.sql('SELECT path FROM shared_rewind_paths WHERE key = ? ORDER BY seq')
      .all([key])
      .map((path) => pathAt(path, 0));
    return { paths, total };
  }

  private remember(key: string, reply: FsReply): void {
    const insert = this.sql('INSERT INTO replies (key, kind, sealed, opened, dropped) VALUES (?, ?, ?, ?, ?)');
    switch (reply.kind) {
      case 'Snapshotted':
        insert.run([key, reply.kind, reply.sealed, reply.opened, '']);
        return;
      case 'Forked':
        insert.run([key, reply.kind, null, reply.opened, '']);
        return;
      case 'Rewound':
        insert.run([key, reply.kind, null, reply.opened, reply.dropped.join(' ')]);
        return;
      default:
        throw new Error(`a keyed layer operation answered ${reply.kind}`);
    }
  }

  private perform(request: FsRequest, source: 'Inline' | 'Staged' | 'Reuse' | EnvironmentRanges = 'Inline'): FsResult<FsReply> {
    switch (request.kind) {
      case 'Read':
        return this.read(request.layer, request.path, request.range);
      case 'ImportPiece':
        return this.importPiece(request);
      case 'Write': {
        const chain = this.writableChain(request.layer);
        if (!chain.ok) return chain;
        const { path, mode } = request;
        const bytes = request.content.bytes;
        const guarded = this.guarded(chain.value, path, request.guard);
        if (!guarded.ok) return guarded;
        const found = this.find(chain.value, path);
        // 18.4, 30.1: where a zone lets the agent only add files, one that is there is not written.
        const zoned = protectedChange(request.protected, path, found.kind === 'Present' ? 'File' : 'NewFile');
        if (zoned.kind === 'Some') return err({ kind: 'ProtectedPath', ...zoned.value });
        let previous: Option<PreviousFile> = none;
        if (found.kind === 'Present') {
          if (found.node.kind === 'Directory') return err({ kind: 'NotAFile', path });
          if (mode === 'Create') return err({ kind: 'AlreadyExists', path });
          const hash = this.knownHash(found.layer, path, found.node.hash);
          previous = some({ layer: found.layer, mode: found.node.mode, hash });
        } else {
          if (mode === 'Overwrite') return err({ kind: 'NotFound', path });
          const parent = this.parentDirectory(chain.value, path);
          if (!parent.ok) return parent;
        }
        if (source === 'Reuse') {
          // A permission change may only retain this path's existing bytes.
          // An inherited file needs its own references before updating mode.
          if (bytes.length || mode !== 'Overwrite' || request.guard.kind !== 'ReadAs' ||
              found.kind !== 'Present' || found.node.kind !== 'File' || previous.kind !== 'Some') {
            return err({ kind: 'InvalidRange', detail: 'invalid environment file reference' });
          }
          const hash = previous.value.hash;
          const node = { ...found.node, mtime: this.now(), hash: some(hash) };
          if (found.layer === chain.value.top) this.putEntry(chain.value.top, path, node);
          else this.placeFile(chain.value, path, this.rowsAt(chain.value, path), found.layer, path, node);
          return ok({ kind: 'Written', change: { kind: 'Modified', path, before: hash, after: hash } });
        }
        if (source !== 'Inline') {
          const file = this.sql('SELECT size, hash FROM entries WHERE layer_id = ? AND path = ?').get([ENVIRONMENT, path]);
          if (bytes.length || file.kind === 'None') return err({ kind: 'InvalidRange', detail: 'missing or incomplete environment file' });
          const size = intAt(file.value, 0);
          const top = chain.value.top;
          if (source !== 'Staged') {
            if (mode !== 'Overwrite' || request.guard.kind !== 'ReadAs' || found.kind !== 'Present' ||
                found.node.kind !== 'File' || previous.kind !== 'Some' || source.size > this.maxFileBytes) {
              return err({ kind: 'InvalidRange', detail: 'invalid environment range write' });
            }
            const packed = packedRanges(found.node.size, size, source);
            if (!packed) return err({ kind: 'InvalidRange', detail: 'invalid or incomplete environment ranges' });
            // Keep untouched chunks, including those inherited from a
            // sealed layer. No pending in-memory writes survive rollback.
            this.copyUp(chain.value, path, found);
            if (source.size < found.node.size) this.shrinkChunks(top, path, source.size);
            this.touchFile(top, path, source.size, none);
            this.rechunkFile(top, path, source.size, packed.spans, (position, length) => {
              const data = this.composeBytes(top, path, [], position, length);
              packed.overlay(position, data, (offset, count) => this.composeBytes(ENVIRONMENT, path, [], offset, count));
              return data;
            });
            const after = this.knownHash(top, path, none);
            return ok({ kind: 'Written', change: { kind: 'Modified', path, before: previous.value.hash, after } });
          }
          const hash = hashAt(file.value, 1);
          if (previous.kind === 'Some' && previous.value.layer === top) this.releaseFileChunks(top, path);
          // Move references without reloading the bytes or touching their refcounts.
          this.sql('UPDATE file_chunks SET layer_id = ? WHERE layer_id = ? AND path = ?').run([top, ENVIRONMENT, path]);
          this.sql('DELETE FROM entries WHERE layer_id = ? AND path = ?').run([ENVIRONMENT, path]);
          this.putEntry(top, path, { kind: 'File', mode: FILE_MODE, size, mtime: this.now(), hash: some(hash) });
          return ok({ kind: 'Written', change: previous.kind === 'Some'
            ? { kind: 'Modified', path, before: previous.value.hash, after: hash }
            : { kind: 'Added', path, hash } });
        }
        if (bytes.length > this.maxFileBytes) {
          return err({ kind: 'TooLarge', path, size: bytes.length, limit: this.maxFileBytes });
        }
        const permissions = mode === 'ImportExecutable' ? 0o755 : mode === 'ImportRegular' ? FILE_MODE : undefined;
        return ok({ kind: 'Written', change: this.replaceContent(chain.value, path, previous, bytes, permissions) });
      }
      case 'Edit': {
        const chain = this.writableChain(request.layer);
        if (!chain.ok) return chain;
        const { path } = request;
        const file = this.fileAt(chain.value, path);
        if (!file.ok) return file;
        const guarded = this.guarded(chain.value, path, request.guard);
        if (!guarded.ok) return guarded;
        const { layer, node } = file.value;
        const text = decodeText(this.readBytes(layer, path, node.size, 0, node.size));
        if (text.kind === 'None') return err({ kind: 'NotText', path });
        const outcome = applyEdit(text.value, request.find, request.replace, request.occurrence);
        switch (outcome.kind) {
          case 'EmptyFind':
            return err({ kind: 'InvalidPattern', pattern: request.find, detail: 'the text to find is empty' });
          case 'NoMatch':
            return err({ kind: 'EditNoMatch', path });
          case 'Ambiguous':
            return err({ kind: 'EditAmbiguous', path, matches: outcome.matches });
          case 'Edited': {
            const bytes = new TextEncoder().encode(outcome.text);
            if (bytes.length > this.maxFileBytes) {
              return err({ kind: 'TooLarge', path, size: bytes.length, limit: this.maxFileBytes });
            }
            const previous = some({ layer, mode: node.mode, hash: node.hash });
            const change = this.replaceContent(chain.value, path, previous, bytes);
            return ok({ kind: 'Edited', change, replacements: outcome.replacements });
          }
          default:
            return absurd(outcome);
        }
      }
      case 'Patch':
        return this.patch(request.layer, request.files, request.guards);
      case 'List': {
        const chain = this.chainOf(request.layer);
        if (!chain.ok) return chain;
        const directory = this.directoryAt(chain.value, request.path);
        if (!directory.ok) return directory;
        const entries: EntryInfo[] = [];
        this.collect(chain.value, request.path, request.depth, entries);
        return ok({ kind: 'Listed', entries });
      }
      case 'Glob': {
        const chain = this.chainOf(request.layer);
        if (!chain.ok) return chain;
        const directory = this.directoryAt(chain.value, request.base);
        if (!directory.ok) return directory;
        const glob = parseGlob(request.pattern);
        if (!glob.ok) return err({ kind: 'InvalidPattern', pattern: request.pattern, detail: glob.error.detail });
        const paths: WorkspacePath[] = [];
        this.globInto(chain.value, request.base, glob.value, globStart(glob.value), paths);
        return ok({ kind: 'Globbed', paths });
      }
      case 'Grep':
        return this.grep(request);
      case 'Stat': {
        const chain = this.chainOf(request.layer);
        if (!chain.ok) return chain;
        const info = this.infoAt(chain.value, request.path);
        return info.ok ? ok({ kind: 'Statted', info: info.value }) : info;
      }
      case 'MakeDirectory': {
        const chain = this.writableChain(request.layer);
        if (!chain.ok) return chain;
        const made = this.makeDirectory(chain.value, request.path, DIRECTORY_MODE);
        if (!made.ok) return made;
        return ok({ kind: 'DirectoryMade', change: { kind: 'DirectoryAdded', path: request.path } });
      }
      case 'Remove': {
        const chain = this.writableChain(request.layer);
        if (!chain.ok) return chain;
        const guarded = this.outsideZones(chain.value, request.protected, request.path, request.path);
        if (!guarded.ok) return guarded;
        const changes = this.remove(chain.value, request.path, request.recursive);
        return changes.ok ? ok({ kind: 'Removed', changes: changes.value }) : changes;
      }
      case 'Move': {
        const chain = this.writableChain(request.layer);
        if (!chain.ok) return chain;
        const guarded = this.outsideZones(chain.value, request.protected, request.from, request.to);
        if (!guarded.ok) return guarded;
        const changes = this.move(chain.value, request.from, request.to, 'Refuse');
        return changes.ok ? ok({ kind: 'Moved', changes: changes.value }) : changes;
      }
      case 'Snapshot':
      case 'SnapshotRetained': {
        const chain = this.writableChain(request.layer);
        if (!chain.ok) return chain;
        if (this.incompleteImport(chain.value.top)) return err({ kind: 'InvalidRange', detail: 'unfinished import file' });
        this.seal(chain.value.top);
        const opened = this.openLayer(chain.value.top, request.label);
        return opened.ok ? ok({ kind: 'Snapshotted', sealed: request.layer, opened: opened.value }) : opened;
      }
      case 'RewindShared':
        return err({ kind: 'RewindRefused', detail: 'a shared rewind requires the shared working tree' });
      case 'Rewind': {
        const chain = this.chainOf(request.layer);
        if (!chain.ok) return chain;
        const to = this.layerById(request.to);
        if (to.kind === 'None') return err({ kind: 'LayerNotFound', layer: request.to });
        const plan = planRewind(this.shapes(chain.value), to.value.key);
        switch (plan.kind) {
          case 'NotAnAncestor':
            return err({ kind: 'NotAnAncestor', layer: request.to, of: request.layer });
          case 'HasChildren':
            return err({ kind: 'LayerHasChildren', layer: this.layerByKey(plan.layer).id });
          case 'Drop': {
            const dropped = plan.layers.map((key) => this.layerByKey(key).id);
            // The new layer takes the place of the one rewound from, and its label.
            const label = this.layerByKey(chain.value.top).label;
            for (const key of plan.layers) this.dropLayer(key);
            const opened = this.openLayer(to.value.key, label);
            return opened.ok ? ok({ kind: 'Rewound', opened: opened.value, dropped }) : opened;
          }
          default:
            return absurd(plan);
        }
      }
      case 'Fork': {
        const base = this.chainOf(request.base);
        if (!base.ok) return base;
        if (!base.value.sealed) return err({ kind: 'LayerNotSealed', layer: request.base });
        const opened = this.openLayer(base.value.top, request.label);
        if (!opened.ok) return opened;
        if (request.label === IMPORT_PIN && request.key.endsWith(':keep')) {
          const id = request.key.slice(0, -':keep'.length);
          const close = this.repliedTo(`${id}:close`);
          if (close.kind === 'Some' && close.value.kind === 'Snapshotted' && close.value.sealed === request.base) {
            this.replaceImportPin(id, opened.value);
          }
        }
        return ok({ kind: 'Forked', opened: opened.value });
      }
      case 'DiffFiles':
      case 'Diff': {
        const chain = this.chainOf(request.layer);
        if (!chain.ok) return chain;
        const against = this.layerById(request.against);
        if (against.kind === 'None') return err({ kind: 'LayerNotFound', layer: request.against });
        if (!chain.value.keys.includes(against.value.key)) {
          return err({ kind: 'NotAnAncestor', layer: request.against, of: request.layer });
        }
        const changes = this.changesSince(chain.value, against.value.key);
        if (request.kind === 'DiffFiles') {
          const version = (state: PathState): Option<WorkspaceFileVersion> => {
            if (state.kind === 'Absent' || state.node.kind !== 'File') return none;
            const { hash, size, mode } = state.node;
            return some({ hash, size, mode });
          };
          const files: WorkspaceFileDelta[] = [];
          for (const change of changes) {
            const before = version(change.before);
            const after = version(change.after);
            if (before.kind === 'Some' || after.kind === 'Some') files.push({ path: change.path, before, after });
          }
          return ok({ kind: 'FileVersions', files });
        }
        return ok({ kind: 'Diffed', changes: changes.flatMap(fileChanges) });
      }
      case 'Merge':
        return this.merge(request.child, request.into);
      case 'Seal': {
        const chain = this.chainOf(request.layer);
        if (!chain.ok) return chain;
        if (this.incompleteImport(chain.value.top)) return err({ kind: 'InvalidRange', detail: 'unfinished import file' });
        this.seal(chain.value.top);
        return ok({ kind: 'Sealed', layer: request.layer });
      }
      case 'DescribeSnapshots':
        return ok({
          kind: 'SnapshotsDescribed',
          snapshots: request.layers.map((layer) => ({ layer, state: this.snapshotState(layer) })),
        });
      default:
        return absurd(request);
    }
  }

  /**
   * Read before write (PJ5): an existing file is changed only if the agent's last sight of it, which the core
   * decided from its log, is the file as it is now. Checked in the transaction that writes, so nothing comes between.
   */
  private guarded(chain: Chain, path: WorkspacePath, guard: WriteGuard): FsResult<true> {
    if (guard.kind === 'Unguarded') return ok(true);
    const found = this.find(chain, path);
    // A path with no file is created, not changed; a directory is refused by the write itself.
    if (found.kind === 'Absent' || found.node.kind === 'Directory') return ok(true);
    const current = this.knownHash(found.layer, path, found.node.hash);
    if (guard.kind === 'Unread') return err({ kind: 'NotReadBeforeWrite', path });
    return guard.hash === current ? ok(true) : err({ kind: 'ChangedSinceRead', path, read: guard.hash, current });
  }

  /**
   * `apply_patch` (PJ4): every file of the patch, or none. The transaction `once` runs this in is rolled back
   * when any file fails, so a hunk that does not apply leaves the layer as it was.
   */
  private patch(layer: LayerId, files: readonly FilePatch[], guards: readonly PathGuard[]): FsResult<FsReply> {
    const chain = this.writableChain(layer);
    if (!chain.ok) return chain;
    for (const path of files.flatMap(patchExistingPaths)) {
      const given = guards.find((entry) => entry.path === path);
      const guarded = this.guarded(chain.value, path, given === undefined ? { kind: 'Unread' } : given.guard);
      if (!guarded.ok) return guarded;
    }
    const changes: FileChange[] = [];
    for (const file of files) {
      const applied = this.patchFile(chain.value, file);
      if (!applied.ok) return applied;
      changes.push(...applied.value);
    }
    return ok({ kind: 'Patched', changes });
  }

  private patchFile(chain: Chain, file: FilePatch): FsResult<readonly FileChange[]> {
    switch (file.kind) {
      case 'Create': {
        if (this.find(chain, file.path).kind === 'Present') return err({ kind: 'AlreadyExists', path: file.path });
        const bytes = this.patchedBytes(file.path, '', file.hunks);
        if (!bytes.ok) return bytes;
        const parents = this.makeParents(chain, file.path);
        if (!parents.ok) return parents;
        return ok([...parents.value, this.replaceContent(chain, file.path, none, bytes.value)]);
      }
      case 'Modify': {
        const current = this.textFile(chain, file.path);
        if (!current.ok) return current;
        const bytes = this.patchedBytes(file.path, current.value.text, file.hunks);
        if (!bytes.ok) return bytes;
        const { layer, node } = current.value;
        return ok([this.replaceContent(chain, file.path, some({ layer, mode: node.mode, hash: node.hash }), bytes.value)]);
      }
      case 'Delete': {
        const current = this.textFile(chain, file.path);
        if (!current.ok) return current;
        const bytes = this.patchedBytes(file.path, current.value.text, file.hunks);
        if (!bytes.ok) return bytes;
        if (bytes.value.length > 0) {
          const detail = 'the file still has lines once the patch removes its own, so the patch does not match it';
          return err({ kind: 'PatchFailed', path: file.path, hunk: file.hunks.length, detail });
        }
        return this.remove(chain, file.path, false);
      }
      case 'Rename': {
        if (this.find(chain, file.to).kind === 'Present') return err({ kind: 'AlreadyExists', path: file.to });
        const parents = this.makeParents(chain, file.to);
        if (!parents.ok) return parents;
        if (file.hunks.length === 0) {
          const moved = this.move(chain, file.from, file.to, 'Refuse');
          return moved.ok ? ok([...parents.value, ...moved.value]) : moved;
        }
        const current = this.textFile(chain, file.from);
        if (!current.ok) return current;
        const bytes = this.patchedBytes(file.from, current.value.text, file.hunks);
        if (!bytes.ok) return bytes;
        const moved = this.move(chain, file.from, file.to, 'Refuse');
        if (!moved.ok) return moved;
        const { node } = current.value;
        const change = this.replaceContent(chain, file.to, some({ layer: chain.top, mode: node.mode, hash: node.hash }), bytes.value);
        const after = change.kind === 'Modified' ? change.after : node.hash;
        // One change per path: the file at the new path is reported with the content the patch left in it.
        const renamed = moved.value.map((each): FileChange => (each.kind === 'Added' && each.path === file.to ? { ...each, hash: after } : each));
        return ok([...parents.value, ...renamed]);
      }
      default:
        return absurd(file);
    }
  }

  private textFile(
    chain: Chain,
    path: WorkspacePath,
  ): FsResult<{ readonly layer: LayerKey; readonly node: FileNode<Sha256>; readonly text: string }> {
    const file = this.fileAt(chain, path);
    if (!file.ok) return file;
    const { layer, node } = file.value;
    const text = decodeText(this.readBytes(layer, path, node.size, 0, node.size));
    if (text.kind === 'None') return err({ kind: 'NotText', path });
    return ok({ layer, node, text: text.value });
  }

  private patchedBytes(path: WorkspacePath, text: string, hunks: readonly Hunk[]): FsResult<Uint8Array> {
    const applied = applyHunks(text, hunks);
    if (!applied.ok) return err({ kind: 'PatchFailed', path, hunk: applied.error.hunk, detail: applied.error.detail });
    const bytes = new TextEncoder().encode(applied.value);
    if (bytes.length > this.maxFileBytes) return err({ kind: 'TooLarge', path, size: bytes.length, limit: this.maxFileBytes });
    return ok(bytes);
  }

  /** The directories a created file needs. A patch has no way to say "make this directory", so applying it makes them. */
  private makeParents(chain: Chain, path: WorkspacePath): FsResult<readonly FileChange[]> {
    const missing: WorkspacePath[] = [];
    for (let parent = WorkspacePath.parent(path); parent !== '/'; parent = WorkspacePath.parent(parent)) {
      const found = this.find(chain, parent);
      if (found.kind === 'Present') {
        if (found.node.kind === 'File') return err({ kind: 'NotADirectory', path: parent });
        break;
      }
      missing.unshift(parent);
    }
    const changes: FileChange[] = [];
    for (const directory of missing) {
      const made = this.makeDirectory(chain, directory, DIRECTORY_MODE);
      if (!made.ok) return made;
      changes.push({ kind: 'DirectoryAdded', path: directory });
    }
    return ok(changes);
  }

  private read(layerId: LayerId, path: WorkspacePath, range: WorkspaceReadRange): FsResult<FsReply> {
    const chain = this.chainOf(layerId);
    if (!chain.ok) return chain;
    const file = this.fileAt(chain.value, path);
    if (!file.ok) return file;
    const { layer, node } = file.value;
    const info = entryInfo(path, node);
    switch (range.kind) {
      case 'Whole': {
        const bytes = new Uint8Array(node.size);
        const check = new Utf8Check();
        this.eachChunk(layer, path, node.size, (chunk, start) => {
          bytes.set(chunk, start);
          check.feed(chunk);
          return 'Continue';
        });
        const mediaType = check.end() ? TEXT_PLAIN : OCTET_STREAM;
        return ok({ kind: 'ReadDone', info, content: { mediaType, bytes }, coverage: { kind: 'Whole' } });
      }
      case 'Slice':
      case 'Bytes': {
        if (!isCount(range.offset) || !isCount(range.length)) {
          return err({ kind: 'InvalidRange', detail: 'offset and length must be non-negative integers' });
        }
        const bytes = this.readBytes(layer, path, node.size, range.offset, range.length);
        const whole = range.offset === 0 && range.length >= node.size;
        return ok({
          kind: 'ReadDone',
          info,
          content: { mediaType: OCTET_STREAM, bytes },
          coverage: whole ? { kind: 'Whole' } : range.kind === 'Slice' ? { kind: 'PartialBytes' }
            : { kind: 'Partial', totalLines: this.counted?.hash === node.hash ? this.counted.lines : this.countLines(layer, path, node.size, node.hash) },
        });
      }
      case 'Lines': {
        if (!Number.isSafeInteger(range.from) || range.from < 1 || !isCount(range.count)) {
          return err({ kind: 'InvalidRange', detail: 'lines are numbered from 1 and count must be a non-negative integer' });
        }
        let scan = lineScanStart;
        const check = new Utf8Check();
        this.eachChunk(layer, path, node.size, (chunk) => {
          check.feed(chunk);
          scan = scanLines(scan, chunk, range.from, range.count);
          return 'Continue';
        });
        if (!check.end()) return err({ kind: 'NotText', path });
        const totalLines = lineTotal(scan);
        const whole = range.from === 1 && range.count >= totalLines;
        return ok({
          kind: 'ReadDone',
          info,
          content: { mediaType: TEXT_PLAIN, bytes: concatBytes(scan.parts) },
          coverage: whole ? { kind: 'Whole' } : { kind: 'Partial', totalLines },
        });
      }
      default:
        return absurd(range);
    }
  }

  private grep(request: Extract<FsRequest, { readonly kind: 'Grep' }>): FsResult<FsReply> {
    const chain = this.chainOf(request.layer);
    if (!chain.ok) return chain;
    const { base } = request;
    const found = this.find(chain.value, base);
    if (found.kind === 'Absent') return err({ kind: 'NotFound', path: base });
    const matcher = compileGrep(request.pattern, request.caseSensitive);
    if (!matcher.ok) return err({ kind: 'InvalidPattern', pattern: request.pattern, detail: matcher.error.detail });
    let filter: Option<Glob> = none;
    if (request.glob.kind === 'Matching') {
      const glob = parseGlob(request.glob.pattern);
      if (!glob.ok) return err({ kind: 'InvalidPattern', pattern: request.glob.pattern, detail: glob.error.detail });
      filter = some(glob.value);
    }
    const { maxMatches, maxLineLength } = request.limits;
    const matches: GrepMatch[] = [];
    const scan = (layer: LayerKey, path: WorkspacePath, size: number): GrepFileResult => {
      const settings: GrepSettings = { matcher: matcher.value, path, maxLineLength };
      const result = this.grepFile(layer, path, size, settings, maxMatches - matches.length);
      if (result.kind === 'Scanned') matches.push(...result.matches);
      return result;
    };

    if (found.node.kind === 'File') {
      // A single file is what was asked for, so its not being text is an error.
      const result = scan(found.layer, base, found.node.size);
      if (result.kind === 'NotText') return err({ kind: 'NotText', path: base });
      return ok({ kind: 'Grepped', matches, completeness: result.room === 'Full' ? 'Truncated' : 'Complete' });
    }
    for (const entry of this.walk(chain.value, base)) {
      if (entry.node.kind !== 'File') continue;
      if (filter.kind === 'Some') {
        const relative = relativePath(base, entry.path);
        if (relative.kind === 'None' || !matchGlob(filter.value, relative.value)) continue;
      }
      // Beneath a directory, files that are not text are passed over, as binary files are by grep.
      const result = scan(entry.layer, entry.path, entry.node.size);
      if (result.kind === 'Scanned' && result.room === 'Full') {
        return ok({ kind: 'Grepped', matches, completeness: 'Truncated' });
      }
    }
    return ok({ kind: 'Grepped', matches, completeness: 'Complete' });
  }

  private grepFile(
    layer: LayerKey,
    path: WorkspacePath,
    size: number,
    settings: GrepSettings,
    room: number,
  ): GrepFileResult {
    const decoder = newDecoder();
    const matches: GrepMatch[] = [];
    let progress = grepStart;
    let text = true;
    let full = false;
    this.eachChunk(layer, path, size, (chunk) => {
      let piece: string;
      try {
        piece = decoder.decode(chunk, { stream: true });
      } catch {
        text = false;
        return 'Stop';
      }
      const step = grepFeed(settings, progress, piece, room - matches.length);
      progress = step.progress;
      matches.push(...step.matches);
      if (step.room === 'Left') return 'Continue';
      full = true;
      return 'Stop';
    });
    if (!text) return { kind: 'NotText' };
    if (full) return { kind: 'Scanned', matches, room: 'Full' };
    try {
      decoder.decode();
    } catch {
      return { kind: 'NotText' };
    }
    const last = grepEnd(settings, progress, room - matches.length);
    matches.push(...last.matches);
    return { kind: 'Scanned', matches, room: last.room };
  }

  private merge(childId: LayerId, intoId: LayerId): FsResult<FsReply> {
    const child = this.chainOf(childId);
    if (!child.ok) return child;
    const into = this.chainOf(intoId);
    if (!into.ok) return into;
    if (!child.value.sealed) return err({ kind: 'LayerNotSealed', layer: childId });
    if (into.value.sealed) return err({ kind: 'LayerSealed', layer: intoId });
    const fork = commonAncestor(child.value.keys, into.value.keys);
    if (fork.kind === 'None') throw corrupt(`layers ${childId} and ${intoId} share no ancestor`);
    const plan = planMerge(
      this.changesSince(child.value, fork.value),
      this.changesSince(into.value, fork.value),
    );
    if (plan.kind === 'Conflict') return err({ kind: 'MergeConflict', paths: plan.paths });
    const top = into.value.top;
    for (const step of plan.steps) {
      const rows = this.rowsAt(into.value, step.path);
      switch (step.kind) {
        case 'PutFile': {
          const source = this.entryIn(step.from, step.path);
          if (source.kind === 'None' || source.value.state.kind !== 'File') {
            throw corrupt(`layer ${step.from} has no file at ${step.path}`);
          }
          this.placeFile(into.value, step.path, rows, step.from, step.path, source.value.state);
          break;
        }
        case 'PutDirectory':
          this.clearTopFile(top, step.path, rows);
          this.putEntry(top, step.path, { kind: 'Directory', mode: step.mode, mtime: step.mtime });
          break;
        case 'Remove':
          this.hide(into.value, step.path, rows);
          break;
        default:
          return absurd(step);
      }
    }
    return ok({ kind: 'Merged', changes: plan.changes });
  }

  private syncStat(layer: LayerId, path: WorkspacePath): SyncFsResult<EntryInfo> {
    this.flushPending();
    const chain = this.chainOf(layer);
    return chain.ok ? this.infoAt(chain.value, path) : chain;
  }

  private syncList(layer: LayerId, path: WorkspacePath): SyncFsResult<readonly EntryInfo[]> {
    this.flushPending();
    const chain = this.chainOf(layer);
    if (!chain.ok) return chain;
    const directory = this.directoryAt(chain.value, path);
    if (!directory.ok) return directory;
    const entries: EntryInfo[] = [];
    this.collect(chain.value, path, 1, entries);
    return ok(entries);
  }

  private syncRead(layer: LayerId, path: WorkspacePath, offset: number, length: number): SyncFsResult<Uint8Array> {
    if (!isCount(offset) || !isCount(length)) {
      return err({ kind: 'InvalidRange', detail: 'offset and length must be non-negative integers' });
    }
    const chain = this.chainOf(layer);
    if (!chain.ok) return chain;
    const found = this.find(chain.value, path);
    if (found.kind === 'Absent') return err({ kind: 'NotFound', path });
    if (found.node.kind === 'Directory') return err({ kind: 'NotAFile', path });
    return ok(this.readBytes(found.layer, path, found.node.size, offset, length));
  }

  private syncCreate(layer: LayerId, path: WorkspacePath, mode: number): SyncFsResult<EntryInfo> {
    this.flushPending();
    return this.unit(() => {
      if (!isCount(mode)) return err({ kind: 'InvalidRange', detail: 'mode must be a non-negative integer' });
      const chain = this.writableChain(layer);
      if (!chain.ok) return chain;
      if (this.find(chain.value, path).kind === 'Present') return err({ kind: 'AlreadyExists', path });
      const parent = this.parentDirectory(chain.value, path);
      if (!parent.ok) return parent;
      const hash = contentHash([]);
      const mtime = this.now();
      this.putEntry(chain.value.top, path, { kind: 'File', mode, size: 0, mtime, hash: some(hash) });
      return ok(entryInfo(path, { kind: 'File', mode, size: 0, mtime, hash }));
    });
  }

  /**
   * Not wrapped in a transaction: everything is checked before anything is
   * changed, and the bytes it holds live in memory, which a rollback would
   * not undo.
   */
  private syncWrite(layer: LayerId, path: WorkspacePath, offset: number, data: Uint8Array): SyncFsResult<number> {
    if (!isCount(offset)) return err({ kind: 'InvalidRange', detail: 'offset must be a non-negative integer' });
    const chain = this.writableChain(layer);
    if (!chain.ok) return chain;
    const found = this.find(chain.value, path);
    if (found.kind === 'Absent') return err({ kind: 'NotFound', path });
    if (found.node.kind === 'Directory') return err({ kind: 'NotAFile', path });
    const size = found.node.size;
    const newSize = data.length === 0 ? size : Math.max(size, offset + data.length);
    if (newSize > this.maxFileBytes) return err({ kind: 'TooLarge', path, size: newSize, limit: this.maxFileBytes });
    if (data.length === 0) return ok(newSize);
    const top = chain.value.top;
    this.copyUp(chain.value, path, found);
    if (offset === 0 && data.length >= size && this.pending.get(top, path) === undefined) {
      // The data is the whole file: it is chunked now, and its content hash is known at once.
      const plan = planReplace(this.chunking, this.chunkRows(top, path), data);
      this.applyReplace(top, path, plan);
      this.touchFile(top, path, plan.size, some(plan.hash));
      return ok(newSize);
    }
    // The size goes first: chunking what waits takes the file's length from it.
    this.touchFile(top, path, newSize, none);
    this.hold(top, path, offset, data);
    return ok(newSize);
  }

  private syncTruncate(layer: LayerId, path: WorkspacePath, size: number): SyncFsResult<number> {
    this.flushPending();
    if (!isCount(size)) return err({ kind: 'InvalidRange', detail: 'size must be a non-negative integer' });
    const chain = this.writableChain(layer);
    if (!chain.ok) return chain;
    const found = this.find(chain.value, path);
    if (found.kind === 'Absent') return err({ kind: 'NotFound', path });
    if (found.node.kind === 'Directory') return err({ kind: 'NotAFile', path });
    if (size > this.maxFileBytes) return err({ kind: 'TooLarge', path, size, limit: this.maxFileBytes });
    if (size === found.node.size) return ok(size);
    const top = chain.value.top;
    this.copyUp(chain.value, path, found);
    this.touchFile(top, path, size, size === 0 ? some(contentHash([])) : none);
    // A file that shrinks is cut now; one that grows is chunked with the zeros it gained when what waits is.
    if (size < found.node.size) this.shrinkChunks(top, path, size);
    else this.pending.touch(top, path);
    return ok(size);
  }

  private syncMakeDirectory(layer: LayerId, path: WorkspacePath, mode: number): SyncFsResult<EntryInfo> {
    this.flushPending();
    return this.unit(() => {
      if (!isCount(mode)) return err({ kind: 'InvalidRange', detail: 'mode must be a non-negative integer' });
      const chain = this.writableChain(layer);
      return chain.ok ? this.makeDirectory(chain.value, path, mode) : chain;
    });
  }

  private syncRemove(layer: LayerId, path: WorkspacePath): SyncFsResult<true> {
    this.flushPending();
    return this.unit(() => {
      const chain = this.writableChain(layer);
      if (!chain.ok) return chain;
      const removed = this.remove(chain.value, path, false);
      return removed.ok ? ok(true) : removed;
    });
  }

  private syncRename(layer: LayerId, from: WorkspacePath, to: WorkspacePath): SyncFsResult<true> {
    this.flushPending();
    return this.unit(() => {
      const chain = this.writableChain(layer);
      if (!chain.ok) return chain;
      const moved = this.move(chain.value, from, to, 'Replace');
      return moved.ok ? ok(true) : moved;
    });
  }

  private syncSetMode(layer: LayerId, path: WorkspacePath, mode: number): SyncFsResult<true> {
    this.flushPending();
    return this.unit(() => {
      if (!isCount(mode)) return err({ kind: 'InvalidRange', detail: 'mode must be a non-negative integer' });
      const chain = this.writableChain(layer);
      if (!chain.ok) return chain;
      const found = this.find(chain.value, path);
      if (found.kind === 'Absent') return err({ kind: 'NotFound', path });
      this.copyUp(chain.value, path, found);
      this.sql('UPDATE entries SET mode = ? WHERE layer_id = ? AND path = ?').run([mode, chain.value.top, path]);
      return ok(true);
    });
  }

  /** Runs one executor operation as a unit: if it fails, it has changed nothing. */
  private unit<T>(fn: () => FsResult<T>): FsResult<T> {
    return this.store.transaction<FsResult<T>>(() => {
      const result = fn();
      return result.ok ? { kind: 'Commit', value: result } : { kind: 'Rollback', value: result };
    });
  }

  private makeDirectory(chain: Chain, path: WorkspacePath, mode: number): FsResult<EntryInfo> {
    if (this.find(chain, path).kind === 'Present') return err({ kind: 'AlreadyExists', path });
    const parent = this.parentDirectory(chain, path);
    if (!parent.ok) return parent;
    const node: Node<Sha256> = { kind: 'Directory', mode, mtime: this.now() };
    this.putEntry(chain.top, path, node);
    return ok(entryInfo(path, node));
  }

  private remove(chain: Chain, path: WorkspacePath, recursive: boolean): FsResult<readonly FileChange[]> {
    if (path === '/') return err({ kind: 'ReadOnlyMount', path });
    const rows = this.rowsAt(chain, path);
    const found = resolveEntry(chain.keys, rows);
    if (found.kind === 'Absent') return err({ kind: 'NotFound', path });
    const changes: FileChange[] = [];
    if (found.node.kind === 'File') {
      changes.push({ kind: 'Removed', path, before: this.knownHash(found.layer, path, found.node.hash) });
    } else {
      if (!recursive && this.hasChildren(chain, path)) return err({ kind: 'DirectoryNotEmpty', path });
      changes.push({ kind: 'DirectoryRemoved', path });
      // Each entry beneath gets its own tombstone, so a path resolves by its own rows alone.
      for (const entry of this.walk(chain, path)) {
        changes.push(
          entry.node.kind === 'File'
            ? { kind: 'Removed', path: entry.path, before: this.knownHash(entry.layer, entry.path, entry.node.hash) }
            : { kind: 'DirectoryRemoved', path: entry.path },
        );
        this.hide(chain, entry.path, this.rowsAt(chain, entry.path));
      }
    }
    this.hide(chain, path, rows);
    return ok(changes);
  }

  private move(
    chain: Chain,
    from: WorkspacePath,
    to: WorkspacePath,
    replace: ReplaceTarget,
  ): FsResult<readonly FileChange[]> {
    if (from === '/') return err({ kind: 'ReadOnlyMount', path: from });
    const fromRows = this.rowsAt(chain, from);
    const source = resolveEntry(chain.keys, fromRows);
    if (source.kind === 'Absent') return err({ kind: 'NotFound', path: from });
    if (to === from) return ok([]);
    if (WorkspacePath.within(to, from)) {
      return err({ kind: 'InvalidRange', detail: `cannot move ${from} to ${to}, which is inside it` });
    }
    const parent = this.parentDirectory(chain, to);
    if (!parent.ok) return parent;
    const toRows = this.rowsAt(chain, to);
    const target = resolveEntry(chain.keys, toRows);
    const changes: FileChange[] = [];
    if (target.kind === 'Present') {
      if (replace === 'Refuse') return err({ kind: 'AlreadyExists', path: to });
      if (source.node.kind === 'File') {
        if (target.node.kind === 'Directory') return err({ kind: 'NotAFile', path: to });
        changes.push({ kind: 'Removed', path: to, before: this.knownHash(target.layer, to, target.node.hash) });
      } else {
        if (target.node.kind === 'File') return err({ kind: 'NotADirectory', path: to });
        if (this.hasChildren(chain, to)) return err({ kind: 'DirectoryNotEmpty', path: to });
        changes.push({ kind: 'DirectoryRemoved', path: to });
      }
    }
    if (source.node.kind === 'File') {
      const hash = this.knownHash(source.layer, from, source.node.hash);
      this.placeFile(chain, to, toRows, source.layer, from, { ...source.node, hash: some(hash) });
      changes.push({ kind: 'Removed', path: from, before: hash }, { kind: 'Added', path: to, hash });
    } else {
      this.clearTopFile(chain.top, to, toRows);
      this.putEntry(chain.top, to, source.node);
      changes.push({ kind: 'DirectoryRemoved', path: from }, { kind: 'DirectoryAdded', path: to });
      for (const entry of this.walk(chain, from)) {
        const destination = rebasePath(entry.path, from, to);
        if (destination.kind === 'None') {
          return err({ kind: 'InvalidRange', detail: `moving ${entry.path} under ${to} makes its path too long` });
        }
        const path = destination.value;
        if (entry.node.kind === 'File') {
          const hash = this.knownHash(entry.layer, entry.path, entry.node.hash);
          const node: FileNode<StoredHash> = { ...entry.node, hash: some(hash) };
          this.placeFile(chain, path, this.rowsAt(chain, path), entry.layer, entry.path, node);
          changes.push({ kind: 'Removed', path: entry.path, before: hash }, { kind: 'Added', path, hash });
        } else {
          this.putEntry(chain.top, path, entry.node);
          changes.push({ kind: 'DirectoryRemoved', path: entry.path }, { kind: 'DirectoryAdded', path });
        }
        this.hide(chain, entry.path, this.rowsAt(chain, entry.path));
      }
    }
    this.hide(chain, from, fromRows);
    return ok(changes);
  }

  /** Replaces a file's content, or creates the file. Unchanged chunks are not rewritten. */
  private replaceContent(
    chain: Chain,
    path: WorkspacePath,
    previous: Option<PreviousFile>,
    bytes: Uint8Array,
    permissions?: number,
  ): FileChange {
    const top = chain.top;
    const existing = previous.kind === 'Some' && previous.value.layer === top ? this.chunkRows(top, path) : [];
    const plan = planReplace(this.chunking, existing, bytes);
    this.applyReplace(top, path, plan);
    const mode = permissions ?? (previous.kind === 'Some' ? previous.value.mode : FILE_MODE);
    this.putEntry(top, path, { kind: 'File', mode, size: plan.size, mtime: this.now(), hash: some(plan.hash) });
    return previous.kind === 'Some'
      ? { kind: 'Modified', path, before: previous.value.hash, after: plan.hash }
      : { kind: 'Added', path, hash: plan.hash };
  }

  /** Gives `path` in the top layer the file that `sourceLayer` holds at `sourcePath`. */
  private placeFile(
    chain: Chain,
    path: WorkspacePath,
    rows: readonly Stored[],
    sourceLayer: LayerKey,
    sourcePath: WorkspacePath,
    node: FileNode<StoredHash>,
  ): void {
    this.clearTopFile(chain.top, path, rows);
    for (const row of this.chunkRows(sourceLayer, sourcePath)) {
      this.chunks.retain(row.hash);
      this.insertChunkRow(chain.top, path, row);
    }
    this.putEntry(chain.top, path, node);
  }

  /** Makes a visible path absent in the top layer. */
  private hide(chain: Chain, path: WorkspacePath, rows: readonly Stored[]): void {
    this.clearTopFile(chain.top, path, rows);
    const step = planRemoval(chain.keys, rows);
    switch (step.kind) {
      case 'DeleteRow':
        this.sql('DELETE FROM entries WHERE layer_id = ? AND path = ?').run([chain.top, path]);
        return;
      case 'WriteTombstone':
        this.putEntry(chain.top, path, { kind: 'Tombstone' });
        return;
      default:
        absurd(step);
    }
  }

  /** Copy-on-write: brings a lower layer's entry into the top layer so it can be changed there. */
  private copyUp(chain: Chain, path: WorkspacePath, found: Extract<Found, { readonly kind: 'Present' }>): void {
    if (found.layer === chain.top) return;
    if (found.node.kind === 'File') this.placeFile(chain, path, [], found.layer, path, found.node);
    else this.putEntry(chain.top, path, found.node);
  }

  private clearTopFile(top: LayerKey, path: WorkspacePath, rows: readonly Stored[]): void {
    if (rows.some((row) => row.layer === top && row.state.kind === 'File')) this.releaseFileChunks(top, path);
  }

  private putEntry(layer: LayerKey | Scratch, path: WorkspacePath, state: StoredState<StoredHash>): void {
    const parent = path === '/' ? '' : WorkspacePath.parent(path);
    const kind = state.kind === 'Directory' ? 'Directory' : 'File';
    const mode = state.kind === 'Tombstone' ? 0 : state.mode;
    const size = state.kind === 'File' ? state.size : 0;
    const mtime = state.kind === 'Tombstone' ? this.now() : state.mtime;
    const deleted = state.kind === 'Tombstone' ? 1 : 0;
    const hash = state.kind === 'File' && state.hash.kind === 'Some' ? state.hash.value : null;
    this.sql(
      `INSERT INTO entries (layer_id, path, parent, kind, mode, size, mtime, deleted, hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (layer_id, path) DO UPDATE SET
         kind = excluded.kind, mode = excluded.mode, size = excluded.size,
         mtime = excluded.mtime, deleted = excluded.deleted, hash = excluded.hash`,
    ).run([layer, path, parent, kind, mode, size, mtime, deleted, hash]);
  }

  /** Records a file's new size. Without a hash, the content hash is computed when next asked for. */
  private touchFile(layer: LayerKey, path: WorkspacePath, size: number, hash: StoredHash): void {
    const changed = this.sql(
      'UPDATE entries SET size = ?, mtime = ?, hash = ? WHERE layer_id = ? AND path = ? AND deleted = 0',
    ).run([size, this.now(), hash.kind === 'Some' ? hash.value : null, layer, path]);
    if (changed !== 1) throw new Error(`no file row for ${path} to resize`);
  }

  private rowsAt(chain: Chain, path: WorkspacePath): readonly Stored[] {
    return this.sql(chain.rowsSql)
      .all([path, ...chain.keys])
      .map(parseEntry);
  }

  private find(chain: Chain, path: WorkspacePath): Found {
    return resolveEntry(chain.keys, this.rowsAt(chain, path));
  }

  private entryIn(layer: LayerKey, path: WorkspacePath): Option<Stored> {
    const row = this.sql(`SELECT ${ENTRY_COLUMNS} FROM entries WHERE layer_id = ? AND path = ?`).get([layer, path]);
    return row.kind === 'Some' ? some(parseEntry(row.value)) : none;
  }

  private fileAt(
    chain: Chain,
    path: WorkspacePath,
  ): FsResult<{ readonly layer: LayerKey; readonly node: FileNode<Sha256> }> {
    const found = this.find(chain, path);
    if (found.kind === 'Absent') return err({ kind: 'NotFound', path });
    if (found.node.kind === 'Directory') return err({ kind: 'NotAFile', path });
    const hash = this.knownHash(found.layer, path, found.node.hash);
    return ok({ layer: found.layer, node: { ...found.node, hash } });
  }

  private directoryAt(chain: Chain, path: WorkspacePath): FsResult<true> {
    const found = this.find(chain, path);
    if (found.kind === 'Absent') return err({ kind: 'NotFound', path });
    if (found.node.kind === 'File') return err({ kind: 'NotADirectory', path });
    return ok(true);
  }

  /** Parents are never created implicitly: a missing one is `NotFound`. */
  private parentDirectory(chain: Chain, path: WorkspacePath): FsResult<true> {
    return this.directoryAt(chain, WorkspacePath.parent(path));
  }

  private infoAt(chain: Chain, path: WorkspacePath): FsResult<EntryInfo> {
    const found = this.find(chain, path);
    if (found.kind === 'Absent') return err({ kind: 'NotFound', path });
    return ok(entryInfo(path, this.knownNode(found.layer, path, found.node)));
  }

  private knownNode(layer: LayerKey, path: WorkspacePath, node: Node<StoredHash>): Node<Sha256> {
    return node.kind === 'File' ? { ...node, hash: this.knownHash(layer, path, node.hash) } : node;
  }

  private knownState(path: WorkspacePath, found: Found): PathState {
    if (found.kind === 'Absent') return found;
    return { kind: 'Present', layer: found.layer, node: this.knownNode(found.layer, path, found.node) };
  }

  /** A file's content hash, computed from its chunk list and stored if it was not yet. */
  private knownHash(layer: LayerKey, path: WorkspacePath, stored: StoredHash): Sha256 {
    if (stored.kind === 'Some') return stored.value;
    if (this.pending.size > 0) throw new Error('content hash asked for while writes wait to be chunked');
    const hash = contentHash(this.chunkHashes(layer, path));
    this.sql('UPDATE entries SET hash = ? WHERE layer_id = ? AND path = ?').run([hash, layer, path]);
    return hash;
  }

  /** Direct children of a directory as the chain shows them, in path order, read a page at a time. */
  private *children(chain: Chain, directory: WorkspacePath): Generator<VisibleEntry<StoredHash>> {
    const limit = Math.max(PAGE_ROWS, chain.keys.length + 1);
    let after = '';
    for (;;) {
      const rows = this.sql(chain.childrenSql)
        .all([directory, after, ...chain.keys, limit])
        .map(parseEntry);
      const page = foldListing(chain.keys, rows, limit);
      yield* page.visible;
      if (page.next.kind === 'Done') return;
      after = page.next.after;
    }
  }

  /**
   * Whether removing or moving `from` (to `to`; the same path for a removal)
   * leaves every read-only zone alone (18.4, 30.1): no file there, or beneath it
   * when it is a directory, is in a zone, where it is or where it would go.
   */
  private outsideZones(chain: Chain, zones: readonly ProtectedZone[], from: WorkspacePath, to: WorkspacePath): FsResult<true> {
    if (zones.length === 0) return ok(true);
    const found = this.find(chain, from);
    const files: WorkspacePath[] = [];
    if (found.kind === 'Absent' || found.node.kind === 'File') files.push(from);
    else for (const entry of this.walk(chain, from)) if (entry.node.kind === 'File') files.push(entry.path);
    for (const file of files) {
      const left = protectedChange(zones, file, 'File');
      if (left.kind === 'Some') return err({ kind: 'ProtectedPath', ...left.value });
      // A move never replaces a file (it is refused when one is at `to`), so where a file goes no file is.
      const moved = rebasePath(file, from, to);
      if (moved.kind === 'Some' && moved.value !== file) {
        const arrived = protectedChange(zones, moved.value, this.find(chain, moved.value).kind === 'Present' ? 'File' : 'NewFile');
        if (arrived.kind === 'Some') return err({ kind: 'ProtectedPath', ...arrived.value });
      }
    }
    return ok(true);
  }

  /** Everything beneath a directory, each directory before its contents. */
  private *walk(chain: Chain, directory: WorkspacePath): Generator<VisibleEntry<StoredHash>> {
    for (const child of this.children(chain, directory)) {
      yield child;
      if (child.node.kind === 'Directory') yield* this.walk(chain, child.path);
    }
  }

  private hasChildren(chain: Chain, directory: WorkspacePath): boolean {
    return this.children(chain, directory).next().done !== true;
  }

  private collect(chain: Chain, directory: WorkspacePath, depth: number, out: EntryInfo[]): void {
    if (depth < 1) return;
    for (const child of this.children(chain, directory)) {
      out.push(entryInfo(child.path, this.knownNode(child.layer, child.path, child.node)));
      if (child.node.kind === 'Directory') this.collect(chain, child.path, depth - 1, out);
    }
  }

  private globInto(
    chain: Chain,
    directory: WorkspacePath,
    glob: Glob,
    progress: GlobProgress,
    out: WorkspacePath[],
  ): void {
    for (const child of this.children(chain, directory)) {
      const next = globStep(glob, progress, WorkspacePath.base(child.path));
      if (globAccepts(glob, next)) out.push(child.path);
      if (child.node.kind === 'Directory' && globCanDescend(glob, next)) {
        this.globInto(chain, child.path, glob, next, out);
      }
    }
  }

  /** A file's chunk rows, in order. */
  private chunkRows(layer: LayerKey | Scratch, path: WorkspacePath): readonly ChunkRow[] {
    return this.sql(`SELECT ${CHUNK_ROW_COLUMNS} FROM file_chunks WHERE layer_id = ? AND path = ? ORDER BY start`)
      .all([layer, path])
      .map((row) => chunkRowAt(row, 0));
  }

  private chunkHashes(layer: LayerKey | Scratch, path: WorkspacePath): readonly Sha256[] {
    return this.chunkRows(layer, path).map((row) => row.hash);
  }

  /** The row that holds byte `position`, or the last before it when no row does. */
  private chunkRowBefore(layer: LayerKey | Scratch, path: WorkspacePath, position: number): Option<ChunkRow> {
    const row = this.sql(
      `SELECT ${CHUNK_ROW_COLUMNS} FROM file_chunks WHERE layer_id = ? AND path = ? AND start <= ? ORDER BY start DESC LIMIT 1`,
    ).get([layer, path, position]);
    return row.kind === 'Some' ? some(chunkRowAt(row.value, 0)) : none;
  }

  private lastChunkRow(layer: LayerKey | Scratch, path: WorkspacePath): Option<ChunkRow> {
    return this.chunkRowBefore(layer, path, Number.MAX_SAFE_INTEGER);
  }

  private insertChunkRow(layer: LayerKey | Scratch, path: WorkspacePath, row: ChunkRow): void {
    this.sql('INSERT INTO file_chunks (layer_id, path, start, length, hash) VALUES (?, ?, ?, ?, ?)').run([
      layer,
      path,
      row.start,
      row.length,
      row.hash,
    ]);
  }

  /** Stores `data` as the chunk of a file that starts at `start`, where no row is. */
  private insertChunk(layer: LayerKey | Scratch, path: WorkspacePath, start: number, data: Uint8Array): void {
    const hash = hashBytes(data);
    this.chunks.put(hash, data);
    this.insertChunkRow(layer, path, { start, length: data.length, hash });
  }

  private dropChunkRow(layer: LayerKey | Scratch, path: WorkspacePath, row: ChunkRow): void {
    this.chunks.release(row.hash);
    this.sql('DELETE FROM file_chunks WHERE layer_id = ? AND path = ? AND start = ?').run([layer, path, row.start]);
  }

  /** Releases and deletes the rows of a file that start in `[from, to)`, a page at a time. */
  private dropChunkRows(layer: LayerKey | Scratch, path: WorkspacePath, from: number, to: number): void {
    for (;;) {
      const rows = this.sql(
        `SELECT ${CHUNK_ROW_COLUMNS} FROM file_chunks WHERE layer_id = ? AND path = ? AND start >= ? AND start < ? ORDER BY start LIMIT ?`,
      )
        .all([layer, path, from, to, PAGE_ROWS])
        .map((row) => chunkRowAt(row, 0));
      for (const row of rows) this.dropChunkRow(layer, path, row);
      if (rows.length < PAGE_ROWS) return;
    }
  }

  private releaseFileChunks(layer: LayerKey, path: WorkspacePath): void {
    this.dropChunkRows(layer, path, 0, Number.MAX_SAFE_INTEGER);
  }

  /** Gives a file the chunks `plan` makes of its new content. */
  private applyReplace(layer: LayerKey, path: WorkspacePath, plan: ReplacePlan): void {
    // New chunks are referenced before old ones are released, so a chunk in both is never deleted and stored again.
    for (const put of plan.put) this.chunks.put(put.row.hash, put.data);
    for (const row of plan.drop) this.dropChunkRow(layer, path, row);
    for (const put of plan.put) this.insertChunkRow(layer, path, put.row);
  }

  /**
   * Bytes `[offset, offset + length)` of a file as written: its stored chunks,
   * zeros where none is, and over them `runs`, the bytes waiting to be chunked.
   */
  private composeBytes(layer: LayerKey | Scratch, path: WorkspacePath, runs: readonly Run[], offset: number, length: number): Uint8Array {
    const out = new Uint8Array(length);
    if (length === 0) return out;
    // No chunk is longer than the maximum, so the one that holds `offset` starts after `offset - maxBytes`.
    const rows = this.sql(
      `SELECT ${CHUNK_ROW_COLUMNS} FROM file_chunks WHERE layer_id = ? AND path = ? AND start > ? AND start < ? ORDER BY start`,
    )
      .all([layer, path, offset - this.chunking.maxBytes, offset + length])
      .map((row) => chunkRowAt(row, 0));
    for (const segment of planRead(rows, offset, length)) {
      const data = this.chunks.load(segment.row.hash);
      if (data.length !== segment.row.length) throw corrupt(`a chunk of ${path} is not as long as its row says`);
      out.set(data.subarray(segment.chunkOffset, segment.chunkOffset + segment.length), segment.outOffset);
    }
    overlay(runs, offset, out);
    return out;
  }

  private readBytes(layer: LayerKey, path: WorkspacePath, size: number, offset: number, length: number): Uint8Array {
    const from = Math.min(offset, size);
    const waiting = this.pending.get(layer, path);
    return this.composeBytes(layer, path, waiting === undefined ? [] : waiting.runs, from, Math.min(length, size - from));
  }

  /** Streams a file's stored chunks in order. Only for use when nothing waits to be chunked. */
  private eachChunk(
    layer: LayerKey,
    path: WorkspacePath,
    size: number,
    visit: (chunk: Uint8Array, start: number) => 'Continue' | 'Stop',
  ): void {
    if (this.pending.size > 0) throw new Error('stored chunks streamed while writes wait to be chunked');
    let expected = 0;
    for (;;) {
      const rows = this.sql(
        `SELECT ${CHUNK_ROW_COLUMNS} FROM file_chunks WHERE layer_id = ? AND path = ? AND start >= ? ORDER BY start LIMIT ?`,
      )
        .all([layer, path, expected, PAGE_ROWS])
        .map((row) => chunkRowAt(row, 0));
      for (const row of rows) {
        if (row.start !== expected) throw corrupt(`${path} has no chunk at ${expected}`);
        const data = this.chunks.load(row.hash);
        if (data.length !== row.length) throw corrupt(`the chunk of ${path} at ${row.start} is not as long as its row says`);
        if (visit(data, row.start) === 'Stop') return;
        expected += row.length;
      }
      if (rows.length < PAGE_ROWS) break;
    }
    if (expected !== size) throw corrupt(`${path} has chunks for ${expected} bytes and holds ${size}`);
  }

  // Sequential byte-range reads of the same version share one line scan.
  private counted: { hash: string; lines: number } | undefined;

  private countLines(layer: LayerKey, path: WorkspacePath, size: number, hash: string): number {
    let scan = lineScanStart;
    this.eachChunk(layer, path, size, (chunk) => {
      scan = scanLines(scan, chunk, 1, 0);
      return 'Continue';
    });
    this.counted = { hash, lines: lineTotal(scan) };
    return this.counted.lines;
  }

  /**
   * Cuts a file's chunks at `size`, which is less than it holds. What is left
   * of the chunk the cut falls in is one chunk: a cut depends only on the
   * bytes before it, and none fell inside that chunk.
   */
  private shrinkChunks(layer: LayerKey, path: WorkspacePath, size: number): void {
    const cut = size === 0 ? none : this.chunkRowBefore(layer, path, size - 1);
    this.dropChunkRows(layer, path, size, Number.MAX_SAFE_INTEGER);
    if (cut.kind === 'None' || cut.value.start + cut.value.length <= size) return;
    const row = cut.value;
    const kept = this.chunks.load(row.hash).slice(0, size - row.start);
    const hash = hashBytes(kept);
    this.chunks.put(hash, kept);
    this.dropChunkRow(layer, path, row);
    this.insertChunkRow(layer, path, { start: row.start, length: kept.length, hash });
  }

  /** Holds bytes written at `offset` until they are chunked with the rest of what waits. */
  private hold(layer: LayerKey, path: WorkspacePath, offset: number, data: Uint8Array): void {
    if (data.length > this.pendingBudget / 2) {
      // Too large to wait: what waits goes first, then this, chunked from the caller's bytes.
      this.flushPending();
      this.flushFile(layer, path, [{ start: offset, length: data.length, buffer: data }]);
      return;
    }
    this.pending.add(layer, path, offset, data);
    if (this.pending.bytes > this.pendingBudget) this.flushPending();
    else this.repin();
  }

  /** Counts what waits against the page cache's limit. */
  private repin(): void {
    const held = this.pending.bytes;
    if (held > this.pinned) this.cache.pin(held - this.pinned);
    else this.cache.unpin(this.pinned - held);
    this.pinned = held;
  }

  /**
   * Chunks a file again around `runs`, the bytes written to it in place, and
   * whatever it grew by. Rows are changed only once the new chunks are known.
   */
  private flushFile(layer: LayerKey, path: WorkspacePath, runs: readonly Run[]): void {
    const row = this.sql(`SELECT size FROM entries WHERE layer_id = ? AND path = ? AND deleted = 0 AND kind = 'File'`).get([
      layer,
      path,
    ]);
    if (row.kind === 'None') throw new Error(`writes to ${path} wait to be chunked but the file is gone`);
    const size = intAt(row.value, 0);
    this.rechunkFile(layer, path, size, runSpans(runs), (position, length) => this.composeBytes(layer, path, runs, position, length));
  }

  private rechunkFile(layer: LayerKey, path: WorkspacePath, size: number, changed: readonly Span[],
    bytes: (position: number, length: number) => Uint8Array): void {
    const last = this.lastChunkRow(layer, path);
    const covered = last.kind === 'Some' ? last.value.start + last.value.length : 0;
    if (covered > size) throw new Error(`${path} has chunks past its end`);
    const dirty = joinSpans([...changed, { start: covered, end: size }]);
    const emitted: ChunkRow[] = [];
    const replaced: readonly Span[] = rechunk(this.chunking, size, dirty, {
      chunkStart: (position) => {
        const found = this.chunkRowBefore(layer, path, position);
        return found.kind === 'Some' ? found.value.start : 0;
      },
      isChunkStart: (position) =>
        this.sql('SELECT 1 FROM file_chunks WHERE layer_id = ? AND path = ? AND start = ?').get([layer, path, position]).kind === 'Some',
      bytes,
      emit: (start, data) => {
        const hash = hashBytes(data);
        this.chunks.put(hash, data);
        emitted.push({ start, length: data.length, hash });
      },
    });
    for (const span of replaced) this.dropChunkRows(layer, path, span.start, span.end);
    for (const chunk of emitted) this.insertChunkRow(layer, path, chunk);
  }

  /** Chunks everything that waits, so the stored chunk lists are complete. */
  private flushPending(): void {
    if (this.pending.size === 0) return;
    for (const file of this.pending.all()) {
      const taken = this.pending.take(file.layer, file.path);
      if (taken.file !== undefined) this.flushFile(file.layer, file.path, taken.file.runs);
    }
    this.repin();
  }

  private snapshotShared(tree: LayerId, label: string): FsResult<FsReply> {
    const chain = this.writableChain(tree);
    if (!chain.ok) return chain;
    if (this.incompleteImport(chain.value.top)) return err({ kind: 'InvalidRange', detail: 'unfinished import file' });
    this.seal(chain.value.top);
    const opened = this.openLayer(chain.value.top, label);
    if (!opened.ok) return opened;
    // The layer that holds what was sealed answers to the new id, and the new writable one to the tree's.
    this.renameLayer(tree, TRADING);
    this.renameLayer(opened.value, tree);
    this.renameLayer(TRADING, opened.value);
    return ok({ kind: 'Snapshotted', sealed: opened.value, opened: tree });
  }

  private rewindShared(tree: LayerId, toId: LayerId): FsResult<SharedTreeReply> {
    const chain = this.writableChain(tree);
    if (!chain.ok) return chain;
    const to = this.layerById(toId);
    if (to.kind === 'None') return err({ kind: 'LayerNotFound', layer: toId });
    const plan = planSharedRewind(this.shapes(chain.value), to.value.key);
    if (plan.kind === 'NotAnAncestor') return err({ kind: 'NotAnAncestor', layer: toId, of: tree });
    // A writable layer has no children, so the tree's own layer is always the first to go.
    if (plan.dropped[0] !== chain.value.top) return err({ kind: 'LayerHasChildren', layer: tree });
    const changed = this.changesSince(chain.value, to.value.key)
      .flatMap(fileChanges)
      .map((change) => change.path);
    const label = this.layerByKey(chain.value.top).label;
    const dropped = plan.dropped.map((key) => this.layerByKey(key).id).filter((id) => id !== tree);
    for (const key of plan.dropped) this.dropLayer(key);
    const opened = this.openLayer(to.value.key, label);
    if (!opened.ok) return opened;
    this.renameLayer(opened.value, tree);
    return ok({ reply: { kind: 'Rewound', opened: tree, dropped }, undone: { paths: changed.slice(0, SHARED_UNDONE_SHOWN), total: changed.length } });
  }

  private renameLayer(from: string, to: string): void {
    this.sql('UPDATE layers SET public_id = ? WHERE public_id = ?').run([to, from]);
    this.chains.clear();
  }

  /**
   * Merges away the snapshots of `layer`'s chain that `retention` no longer
   * keeps (6.3), as one transaction recorded under `key`: asked again, after
   * a crash or not, it is done once (O4). A crash before it commits leaves
   * the snapshot taken and nothing merged, and asking again does the merging.
   */
  private compact(key: string, layer: LayerId, retention: Retention): void {
    this.flushPending();
    try {
      this.store.transaction<true>(() => {
        if (this.sql('SELECT 1 FROM compactions WHERE key = ?').get([key]).kind === 'Some') return { kind: 'Commit', value: true };
        let merged = 0;
        for (;;) {
          const chain = this.chainOf(layer);
          if (!chain.ok) throw new Error(`the layer ${layer} that was just snapshotted is gone`);
          const points = this.snapshotPoints(chain.value);
          let next = nextThinning(points, retention);
          if (next.kind === 'None') next = nextBySize(points, this.heldByPoints(chain.value), retention);
          if (next.kind === 'None') break;
          const index = chain.value.keys.indexOf(next.value.key);
          const child = chain.value.keys[index - 1];
          if (index < 1 || child === undefined) throw new Error('a snapshot to merge has no layer above it');
          this.squash(child, next.value.key, 'Retention');
          merged++;
        }
        this.sql('INSERT INTO compactions (key, merged) VALUES (?, ?)').run([key, merged]);
        return { kind: 'Commit', value: true };
      });
    } finally {
      this.chains.clear();
    }
    this.store.commit();
  }

  /** The snapshots of a chain, oldest first: its sealed layers below the top, the base excepted. */
  private snapshotPoints(chain: Chain): readonly SnapshotPoint[] {
    const points: SnapshotPoint[] = [];
    for (let index = chain.keys.length - 2; index >= 1; index--) {
      const key = chain.keys[index];
      const child = chain.keys[index - 1];
      if (key === undefined || child === undefined) continue;
      const above = this.layerByKey(child);
      const children = this.sql('SELECT COUNT(*) FROM layers WHERE parent_id = ?').get([key]);
      const only = children.kind === 'Some' && intAt(children.value, 0) === 1;
      points.push({ key, takenAt: above.createdAt, mergeable: only && above.sealed });
    }
    return points;
  }

  /** What the snapshots of a chain hold together beyond the base. */
  private heldByPoints(chain: Chain): number {
    let total = 0;
    for (let index = chain.keys.length - 2; index >= 1; index--) total += this.heldBeyond(chain.keys.slice(index));
    return total;
  }

  /**
   * The bytes of the distinct chunks that the first of `keys` refers to and
   * none of the rest, its ancestors, does: what keeping that layer costs.
   */
  private heldBeyond(keys: readonly LayerKey[]): number {
    const [layer, ...ancestors] = keys;
    if (layer === undefined) return 0;
    const below = ancestors.length === 0 ? '' : `AND NOT EXISTS (SELECT 1 FROM file_chunks AS a WHERE a.hash = f.hash AND a.layer_id IN (${ancestors.map(() => '?').join(', ')}))`;
    const row = this.sql(
      `SELECT COALESCE(SUM(length), 0) FROM (SELECT DISTINCT f.hash, f.length FROM file_chunks AS f WHERE f.layer_id = ? ${below})`,
    ).get([layer, ...ancestors]);
    return row.kind === 'Some' ? intAt(row.value, 0) : 0;
  }

  private snapshotState(id: LayerId): SnapshotState {
    const chain = this.chainOf(id);
    if (chain.ok) return { kind: 'Held', bytes: this.heldBeyond(chain.value.keys) };
    const merged = this.sql('SELECT cause FROM merged_layers WHERE public_id = ?').get([id]);
    if (merged.kind === 'None') return { kind: 'Gone' };
    return textAt(merged.value, 0) === 'Retention' ? { kind: 'Compacted' } : { kind: 'Merged' };
  }

  private layerById(id: LayerId): Option<LayerRow> {
    const row = this.sql(`SELECT ${LAYER_COLUMNS} FROM layers WHERE public_id = ?`).get([id]);
    return row.kind === 'Some' ? some(parseLayer(row.value)) : none;
  }

  private layerByKey(key: LayerKey): LayerRow {
    const row = this.sql(`SELECT ${LAYER_COLUMNS} FROM layers WHERE id = ?`).get([key]);
    if (row.kind === 'None') throw corrupt(`layer ${key} is referenced but missing`);
    return parseLayer(row.value);
  }

  private chainOf(id: LayerId): FsResult<Chain> {
    const cached = this.chains.get(id);
    if (cached !== undefined) return ok(cached);
    const top = this.layerById(id);
    if (top.kind === 'None') return err({ kind: 'LayerNotFound', layer: id });
    const keys: LayerKey[] = [top.value.key];
    let parent = top.value.parent;
    while (parent.kind === 'Some') {
      if (keys.includes(parent.value)) throw corrupt(`layer ${id} is its own ancestor`);
      keys.push(parent.value);
      parent = this.layerByKey(parent.value).parent;
    }
    const marks = keys.map(() => '?').join(', ');
    const chain: Chain = {
      id,
      top: top.value.key,
      sealed: top.value.sealed,
      keys,
      rowsSql: `SELECT ${ENTRY_COLUMNS} FROM entries WHERE path = ? AND layer_id IN (${marks})`,
      childrenSql: `SELECT ${ENTRY_COLUMNS} FROM entries INDEXED BY entries_by_parent
                    WHERE parent = ? AND path > ? AND layer_id IN (${marks}) ORDER BY path LIMIT ?`,
    };
    this.chains.set(id, chain);
    return ok(chain);
  }

  private writableChain(id: LayerId): FsResult<Chain> {
    const chain = this.chainOf(id);
    if (!chain.ok) return chain;
    return chain.value.sealed ? err({ kind: 'LayerSealed', layer: id }) : chain;
  }

  private shapes(chain: Chain): readonly LayerShape[] {
    return chain.keys.map((key) => {
      const row = this.sql('SELECT COUNT(*) FROM layers WHERE parent_id = ?').get([key]);
      const children = row.kind === 'Some' ? intAt(row.value, 0) : 0;
      return { key, sealed: this.layerByKey(key).sealed, children };
    });
  }

  private insertLayer(id: LayerId, parent: Option<LayerKey>, label: string): LayerKey {
    if (this.layerById(id).kind === 'Some') throw new Error(`newLayerId returned ${id}, which is already a layer`);
    this.sql('INSERT INTO layers (public_id, parent_id, sealed, label, created_at) VALUES (?, ?, 0, ?, ?)').run([
      id,
      parent.kind === 'Some' ? parent.value : null,
      label,
      this.now(),
    ]);
    this.chains.clear();
    const row = this.layerById(id);
    if (row.kind === 'None') throw new Error(`layer ${id} was not stored`);
    return row.value.key;
  }

  private seal(key: LayerKey): void {
    this.sql('UPDATE layers SET sealed = 1 WHERE id = ?').run([key]);
    this.chains.clear();
  }

  /** Opens a writable layer on a sealed one, squashing the chain if it has become too long. */
  private openLayer(parent: LayerKey, label: string): FsResult<LayerId> {
    const id = this.newLayerId();
    this.insertLayer(id, some(parent), label);
    const chain = this.chainOf(id);
    if (!chain.ok) return chain;
    const plan = planSquash(this.shapes(chain.value), this.maxLayerDepth);
    switch (plan.kind) {
      case 'Fits':
        return ok(id);
      case 'Squash':
        for (const merge of plan.merges) this.squash(merge.upper, merge.lower, 'Depth');
        return ok(id);
      case 'Blocked':
        // Every layer that could be merged away is one that other layers fork from.
        return err({ kind: 'LayerHasChildren', layer: this.layerByKey(plan.by).id });
      default:
        return absurd(plan);
    }
  }

  /**
   * Merges layer `upper` into its parent `lower`. The rows of `upper` move
   * down, which costs what `upper` changed and not what `lower` holds (S5);
   * the merged layer then answers to the id of `upper`, whose content it has.
   */
  private squash(upper: LayerKey, lower: LayerKey, cause: 'Retention' | 'Depth'): void {
    const upperRow = this.layerByKey(upper);
    // The id of `lower` is no more: a turn whose snapshot it was says why it cannot be gone back to.
    const lowerRow = this.layerByKey(lower);
    this.sql('INSERT OR REPLACE INTO merged_layers (public_id, cause) VALUES (?, ?)').run([lowerRow.id, cause]);
    const lowerIsRoot = lowerRow.parent.kind === 'None';
    if (lowerIsRoot) this.rememberBase(lowerRow.id, upperRow.id);
    for (;;) {
      const rows = this.sql(`SELECT ${ENTRY_COLUMNS} FROM entries WHERE layer_id = ? ORDER BY path LIMIT ?`)
        .all([upper, PAGE_ROWS])
        .map(parseEntry);
      for (const row of rows) {
        const below = this.entryIn(lower, row.path);
        if (below.kind === 'Some' && below.value.state.kind === 'File') this.releaseFileChunks(lower, row.path);
        this.sql('DELETE FROM entries WHERE layer_id = ? AND path = ?').run([lower, row.path]);
        if (row.state.kind === 'Tombstone' && lowerIsRoot) {
          // Nothing lies beneath the root for a tombstone to hide.
          this.sql('DELETE FROM entries WHERE layer_id = ? AND path = ?').run([upper, row.path]);
        } else {
          this.sql('UPDATE entries SET layer_id = ? WHERE layer_id = ? AND path = ?').run([lower, upper, row.path]);
          this.sql('UPDATE file_chunks SET layer_id = ? WHERE layer_id = ? AND path = ?').run([
            lower,
            upper,
            row.path,
          ]);
        }
      }
      if (rows.length < PAGE_ROWS) break;
    }
    this.sql('DELETE FROM layers WHERE id = ?').run([upper]);
    this.sql('UPDATE layers SET public_id = ?, label = ?, created_at = ? WHERE id = ?').run([
      upperRow.id,
      upperRow.label,
      upperRow.createdAt,
      lower,
    ]);
    this.sql('UPDATE layers SET parent_id = ? WHERE parent_id = ?').run([lower, upper]);
    this.chains.clear();
  }

  private dropLayer(key: LayerKey): void {
    this.sql('DELETE FROM meta WHERE key = ?').run(['import_piece:' + key]);
    let afterPath = '';
    let afterStart = -1;
    for (;;) {
      const rows = this.sql(
        `SELECT path, start, hash FROM file_chunks
         WHERE layer_id = ? AND (path, start) > (?, ?) ORDER BY path, start LIMIT ?`,
      ).all([key, afterPath, afterStart, PAGE_ROWS]);
      for (const row of rows) {
        this.chunks.release(hashAt(row, 2));
        afterPath = textAt(row, 0);
        afterStart = intAt(row, 1);
      }
      if (rows.length < PAGE_ROWS) break;
    }
    this.sql('DELETE FROM file_chunks WHERE layer_id = ?').run([key]);
    this.sql('DELETE FROM entries WHERE layer_id = ?').run([key]);
    this.sql('DELETE FROM layers WHERE id = ?').run([key]);
    this.chains.clear();
  }

  /** What `chain` shows differently from its ancestor `base`, found from the rows of the layers between. */
  private changesSince(chain: Chain, base: LayerKey): readonly PathChange[] {
    const index = chain.keys.indexOf(base);
    if (index < 0) throw new Error('diff base is not in the chain');
    const baseChain = chain.keys.slice(index);
    const candidates: PathChange[] = [];
    for (const layer of chain.keys.slice(0, index)) {
      let after = '';
      for (;;) {
        const rows = this.sql('SELECT path FROM entries WHERE layer_id = ? AND path > ? ORDER BY path LIMIT ?').all([
          layer,
          after,
          PAGE_ROWS,
        ]);
        for (const row of rows) {
          const path = pathAt(row, 0);
          after = path;
          const all = this.rowsAt(chain, path);
          // A path that a layer above also records is that layer's to report.
          const owner = owningLayer(chain.keys, all);
          if (owner.kind === 'None' || owner.value !== layer) continue;
          candidates.push({
            path,
            before: this.knownState(path, resolveEntry(baseChain, all)),
            after: this.knownState(path, resolveEntry(chain.keys, all)),
          });
        }
        if (rows.length < PAGE_ROWS) break;
      }
    }
    return computeDiff(candidates);
  }

  private sql(text: string): Statement {
    const prepared = this.statements.get(text);
    if (prepared !== undefined) return prepared;
    const statement = this.store.prepare(text);
    this.statements.set(text, statement);
    return statement;
  }

  private tableExists(name: string): boolean {
    return this.store.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get([name]).kind === 'Some';
  }
}
