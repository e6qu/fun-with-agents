// The conformance suite for the workspace filesystem. It is host-neutral: it
// takes a way to make a BlockStore and returns cases to run, so the same
// behaviour is checked on Node, in the browser and on Cloudflare.
//
// Each case creates its own database. A failed expectation throws.

import {
  Count,
  err,
  hashBytes,
  LayerId,
  Millis,
  OCTET_STREAM,
  ok,
  parseUnifiedDiff,
  TEXT_PLAIN,
  textPayload,
  utf8Decode,
  utf8Encode,
  WorkspacePath,
} from '@fwa/core';
import type {
  EntryInfo,
  FileChange,
  FilePatch,
  FsError,
  FsReply,
  NonEmptyArray,
  PathGuard,
  Payload,
  WorkspaceReadRange,
  Retention,
  Sha256,
  SnapshotState,
  SyncFsResult,
  WriteGuard,
  WriteMode,
} from '@fwa/core';
import { chunkLengths, contentHash, hashContent, subtreeFs } from '@fwa/workspace-core';
import type { Chunking } from '@fwa/workspace-core';

import type { BlockStore } from './block-store.ts';
import { WorkspaceFs } from './workspace-fs.ts';
import type { WorkspaceFsOptions } from './workspace-fs.ts';

/** Each layer operation is asked under a key of its own; asked again under the same key it is answered as before. */
let keyCount = 0;
function nextKey(): string {
  keyCount += 1;
  return `key-${keyCount}`;
}

export interface ConformanceStore {
  /** A connection to a new, empty database. */
  readonly store: BlockStore;
  /** A second, independent connection to the same database, as a restarted process would open. */
  readonly reopen: () => BlockStore;
}

export interface ConformanceCase {
  readonly name: string;
  readonly run: () => void;
}

function fail(message: string): never {
  throw new Error(message);
}

function check(condition: boolean, what: string): void {
  if (!condition) fail(`expected: ${what}`);
}

function show(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item instanceof Uint8Array ? `bytes(${item.length})` : item,
  );
}

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    return a.length === b.length && a.every((byte, index) => byte === b[index]);
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => same(item, b[index]));
  }
  if (typeof a === 'object' && typeof b === 'object' && a !== null && b !== null) {
    const left = Object.entries(a);
    const right = new Map<string, unknown>(Object.entries(b));
    return left.length === right.size && left.every(([key, value]) => right.has(key) && same(value, right.get(key)));
  }
  return false;
}

function equal(actual: unknown, expected: unknown, what: string): void {
  if (!same(actual, expected)) fail(`${what}: expected ${show(expected)}, got ${show(actual)}`);
}

function isKind<K extends FsReply['kind']>(reply: FsReply, kind: K): reply is Extract<FsReply, { readonly kind: K }> {
  return reply.kind === kind;
}

function expectReply<K extends FsReply['kind']>(reply: FsReply, kind: K): Extract<FsReply, { readonly kind: K }> {
  if (!isKind(reply, kind)) fail(`expected reply ${kind}, got ${show(reply)}`);
  return reply;
}

function isError<K extends FsError['kind']>(error: FsError, kind: K): error is Extract<FsError, { readonly kind: K }> {
  return error.kind === kind;
}

function expectError<K extends FsError['kind']>(reply: FsReply, kind: K): Extract<FsError, { readonly kind: K }> {
  const failed = expectReply(reply, 'FsFailed');
  if (!isError(failed.error, kind)) fail(`expected error ${kind}, got ${show(failed.error)}`);
  return failed.error;
}

function value<T>(result: SyncFsResult<T>): T {
  if (!result.ok) fail(`expected success, got ${show(result.error)}`);
  return result.value;
}

function syncError<T>(result: SyncFsResult<T>, kind: FsError['kind']): void {
  if (result.ok) fail(`expected error ${kind}, got success`);
  if (result.error.kind !== kind) fail(`expected error ${kind}, got ${show(result.error)}`);
}

function p(text: string): WorkspacePath {
  if (WorkspacePath.is(text)) return text;
  return fail(`not a workspace path: ${text}`);
}

function layerId(text: string): LayerId {
  if (LayerId.is(text)) return text;
  return fail(`not a layer id: ${text}`);
}

function count(value: number): Count {
  if (Count.is(value)) return value;
  return fail(`not a count: ${value}`);
}

function text(bytes: Uint8Array): string {
  const decoded = utf8Decode(bytes);
  if (decoded.kind === 'NotUtf8') fail('content is not UTF-8');
  return decoded.text;
}

function binaryPayload(bytes: Uint8Array): Payload {
  return { mediaType: OCTET_STREAM, bytes };
}

/** Deterministic bytes that do not repeat from chunk to chunk. */
function pattern(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  let state = seed >>> 0;
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = state >>> 24;
  }
  return out;
}

/** Small chunks, so that files of a few dozen KiB already have many. */
const CHUNKING: Chunking = { minBytes: 1024, averageBytes: 4096, maxBytes: 16_384 };
const MAX_CHUNK = CHUNKING.maxBytes;

/** The content hash as the contract defines it, computed from the bytes alone. */
function expectedHash(bytes: Uint8Array, chunking: Chunking = CHUNKING): Sha256 {
  return hashContent(chunking, bytes);
}

/** How many distinct chunks hold all of these contents, cut with `chunking`. */
function distinctChunksWith(chunking: Chunking, contents: readonly Uint8Array[]): number {
  const hashes = new Set<Sha256>();
  for (const content of contents) {
    let start = 0;
    for (const length of chunkLengths(chunking, content)) {
      hashes.add(hashBytes(content.subarray(start, start + length)));
      start += length;
    }
  }
  return hashes.size;
}

function distinctChunks(...contents: readonly Uint8Array[]): number {
  return distinctChunksWith(CHUNKING, contents);
}

interface Limits {
  readonly pageCacheBytes: number;
  readonly maxFileBytes: number;
  readonly maxLayerDepth: number;
  readonly chunking: Chunking;
}

const MIB = 1024 * 1024;
const ROOMY: Limits = { pageCacheBytes: 8 * MIB, maxFileBytes: 64 * MIB, maxLayerDepth: 16, chunking: CHUNKING };

interface Fixture {
  readonly fs: WorkspaceFs;
  readonly root: LayerId;
  readonly store: BlockStore;
  /** Options for another `WorkspaceFs` over `store`, sharing this fixture's clock and ids. */
  readonly optionsFor: (store: BlockStore) => WorkspaceFsOptions;
  readonly reopen: () => BlockStore;
}

function start(makeStore: () => ConformanceStore, limits: Limits): Fixture {
  const backing = makeStore();
  let layers = 0;
  let clock = 1_700_000_000_000;
  const optionsFor = (store: BlockStore): WorkspaceFsOptions => ({
    store,
    now: () => {
      clock += 1;
      return Millis.is(clock) ? clock : fail('clock out of range');
    },
    newLayerId: () => {
      layers += 1;
      return layerId(`L${layers}`);
    },
    ...limits,
  });
  const { fs, root } = WorkspaceFs.create(optionsFor(backing.store));
  return { fs, root, store: backing.store, optionsFor, reopen: backing.reopen };
}

function write(fs: WorkspaceFs, layer: LayerId, path: string, content: string, mode: WriteMode = 'CreateOrOverwrite'): FsReply {
  return fs.handle({ kind: 'Write', layer, path: p(path), content: textPayload(content), mode, protected: [], guard: { kind: 'Unguarded' } });
}

function put(fs: WorkspaceFs, layer: LayerId, path: string, content: string): FileChange {
  return expectReply(write(fs, layer, path, content), 'Written').change;
}

function mkdir(fs: WorkspaceFs, layer: LayerId, path: string): void {
  expectReply(fs.handle({ kind: 'MakeDirectory', layer, path: p(path) }), 'DirectoryMade');
}

function read(fs: WorkspaceFs, layer: LayerId, path: string, range: WorkspaceReadRange = { kind: 'Whole' }): FsReply {
  return fs.handle({ kind: 'Read', layer, path: p(path), range });
}

function readText(fs: WorkspaceFs, layer: LayerId, path: string): string {
  return text(expectReply(read(fs, layer, path), 'ReadDone').content.bytes);
}

function stat(fs: WorkspaceFs, layer: LayerId, path: string): EntryInfo {
  return expectReply(fs.handle({ kind: 'Stat', layer, path: p(path) }), 'Statted').info;
}

function exists(fs: WorkspaceFs, layer: LayerId, path: string): boolean {
  return fs.handle({ kind: 'Stat', layer, path: p(path) }).kind === 'Statted';
}

function listPaths(fs: WorkspaceFs, layer: LayerId, path: string, depth: number): readonly string[] {
  const reply = fs.handle({ kind: 'List', layer, path: p(path), depth: count(depth) });
  return expectReply(reply, 'Listed').entries.map((entry) => entry.path);
}

function snapshot(fs: WorkspaceFs, layer: LayerId, label: string): { readonly sealed: LayerId; readonly opened: LayerId } {
  return expectReply(fs.handle({ kind: 'Snapshot', layer, label, key: nextKey() }), 'Snapshotted');
}

function retained(
  fs: WorkspaceFs,
  layer: LayerId,
  retention: Retention,
  key: string = nextKey(),
): { readonly sealed: LayerId; readonly opened: LayerId } {
  return expectReply(fs.handle({ kind: 'SnapshotRetained', layer, label: 'turn', key, retention }), 'Snapshotted');
}

function describe(fs: WorkspaceFs, layers: readonly LayerId[]): readonly SnapshotState[] {
  const reply = expectReply(fs.handle({ kind: 'DescribeSnapshots', layers }), 'SnapshotsDescribed');
  equal(reply.snapshots.map((snapshot_) => snapshot_.layer), layers, 'described layers');
  return reply.snapshots.map((snapshot_) => snapshot_.state);
}

const HELD: SnapshotState['kind'] = 'Held';

function fork(fs: WorkspaceFs, base: LayerId, label: string): LayerId {
  return expectReply(fs.handle({ kind: 'Fork', base, label, key: nextKey() }), 'Forked').opened;
}

function seal(fs: WorkspaceFs, layer: LayerId): void {
  expectReply(fs.handle({ kind: 'Seal', layer }), 'Sealed');
}

function diff(fs: WorkspaceFs, layer: LayerId, against: LayerId): readonly FileChange[] {
  return expectReply(fs.handle({ kind: 'Diff', layer, against }), 'Diffed').changes;
}

function glob(fs: WorkspaceFs, layer: LayerId, base: string, pattern_: string): readonly string[] {
  return expectReply(fs.handle({ kind: 'Glob', layer, base: p(base), pattern: pattern_ }), 'Globbed').paths;
}

interface GrepOptions {
  readonly base: string;
  readonly pattern: string;
  readonly caseSensitive?: boolean;
  readonly glob?: string;
  readonly maxMatches?: number;
  readonly maxLineLength?: number;
}

function grep(fs: WorkspaceFs, layer: LayerId, options: GrepOptions): FsReply {
  return fs.handle({
    kind: 'Grep',
    layer,
    base: p(options.base),
    pattern: options.pattern,
    caseSensitive: options.caseSensitive ?? true,
    glob: options.glob === undefined ? { kind: 'AllFiles' } : { kind: 'Matching', pattern: options.glob },
    limits: { maxMatches: count(options.maxMatches ?? 100), maxLineLength: count(options.maxLineLength ?? 200) },
  });
}

function scalar(store: BlockStore, sql: string): number {
  const row = store.prepare(sql).get([]);
  const first = row.kind === 'Some' ? row.value[0] : undefined;
  return typeof first === 'number' ? first : fail(`${sql} returned no number`);
}

function chunkRows(store: BlockStore): number {
  return scalar(store, 'SELECT COUNT(*) FROM chunks');
}

function metaNumber(store: BlockStore, key: string): number {
  return scalar(store, `SELECT CAST(value AS INTEGER) FROM meta WHERE key = '${key}'`);
}

/** The tables of layout 3 (design 6.1 before content-defined chunks), to build an old store by hand. */
const VERSION_3_SCHEMA: readonly string[] = [
  `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID`,
  `CREATE TABLE layers (id INTEGER PRIMARY KEY, public_id TEXT NOT NULL UNIQUE, parent_id INTEGER,
     sealed INTEGER NOT NULL CHECK (sealed IN (0, 1)), label TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE INDEX layers_by_parent ON layers(parent_id)`,
  `CREATE TABLE entries (layer_id INTEGER NOT NULL, path TEXT NOT NULL, parent TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('File', 'Directory')), mode INTEGER NOT NULL, size INTEGER NOT NULL,
     mtime INTEGER NOT NULL, deleted INTEGER NOT NULL CHECK (deleted IN (0, 1)), hash TEXT,
     PRIMARY KEY (layer_id, path)) WITHOUT ROWID`,
  `CREATE INDEX entries_by_parent ON entries(parent, path, layer_id)`,
  `CREATE TABLE entry_chunks (layer_id INTEGER NOT NULL, path TEXT NOT NULL, seq INTEGER NOT NULL,
     hash TEXT NOT NULL, PRIMARY KEY (layer_id, path, seq)) WITHOUT ROWID`,
  `CREATE TABLE chunks (hash TEXT PRIMARY KEY, data BLOB NOT NULL, refcount INTEGER NOT NULL)`,
  `CREATE TABLE replies (key TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('Snapshotted', 'Rewound', 'Forked')),
     sealed TEXT, opened TEXT NOT NULL, dropped TEXT NOT NULL) WITHOUT ROWID`,
  `CREATE TABLE shared_rewinds (key TEXT PRIMARY KEY, total INTEGER NOT NULL) WITHOUT ROWID`,
  `CREATE TABLE shared_rewind_paths (key TEXT NOT NULL, seq INTEGER NOT NULL, path TEXT NOT NULL,
     PRIMARY KEY (key, seq)) WITHOUT ROWID`,
];

const VERSION_3_CHUNK = 256 * 1024;

/** Writes a file into a layout-3 store as that layout kept it: fixed 256 KiB chunks by number. */
function putVersion3File(store: BlockStore, layer: number, path: string, bytes: Uint8Array, hash: 'Known' | 'Unknown'): void {
  const hashes: Sha256[] = [];
  for (let seq = 0; seq * VERSION_3_CHUNK < bytes.length; seq++) {
    const data = bytes.subarray(seq * VERSION_3_CHUNK, Math.min(bytes.length, (seq + 1) * VERSION_3_CHUNK));
    const chunk = hashBytes(data);
    hashes.push(chunk);
    if (store.prepare('UPDATE chunks SET refcount = refcount + 1 WHERE hash = ?').run([chunk]) === 0) {
      store.prepare('INSERT INTO chunks (hash, data, refcount) VALUES (?, ?, 1)').run([chunk, data]);
    }
    store.prepare('INSERT INTO entry_chunks (layer_id, path, seq, hash) VALUES (?, ?, ?, ?)').run([layer, path, seq, chunk]);
  }
  store
    .prepare('INSERT INTO entries (layer_id, path, parent, kind, mode, size, mtime, deleted, hash) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)')
    .run([layer, path, '/', 'File', 0o644, bytes.length, 1_700_000_000_000, hash === 'Known' ? contentHash(hashes) : null]);
}

function checkRefcounts(store: BlockStore): void {
  const wrong = scalar(
    store,
    `SELECT COUNT(*) FROM chunks
     WHERE refcount <> (SELECT COUNT(*) FROM file_chunks WHERE file_chunks.hash = chunks.hash)`,
  );
  equal(wrong, 0, 'chunks whose refcount differs from their references');
  equal(scalar(store, 'SELECT COUNT(*) FROM chunks WHERE refcount < 1'), 0, 'unreferenced chunks');
  const dangling = scalar(
    store,
    'SELECT COUNT(*) FROM file_chunks WHERE hash NOT IN (SELECT hash FROM chunks)',
  );
  equal(dangling, 0, 'chunk references without a chunk');
}

export function conformanceCases(makeStore: () => ConformanceStore): readonly ConformanceCase[] {
  const cases: ConformanceCase[] = [];
  const add = (name: string, run: () => void): void => {
    cases.push({ name, run });
  };

  add('Write then Read returns the content, its metadata and its hash', () => {
    const { fs, root } = start(makeStore, ROOMY);
    const written = expectReply(write(fs, root, '/a.txt', 'hello\n', 'Create'), 'Written');
    const hash = expectedHash(utf8Encode('hello\n'));
    equal(written.change, { kind: 'Added', path: '/a.txt', hash }, 'change');
    const done = expectReply(read(fs, root, '/a.txt'), 'ReadDone');
    equal(text(done.content.bytes), 'hello\n', 'content');
    equal(done.content.mediaType, TEXT_PLAIN, 'media type');
    equal(done.coverage, { kind: 'Whole' }, 'coverage');
    equal(done.info.kind, 'File', 'kind');
    equal(done.info.size, 6, 'size');
    equal(done.info.content, { kind: 'FileContent', hash }, 'hash');
    const again = expectReply(write(fs, root, '/a.txt', 'bye\n', 'Overwrite'), 'Written');
    equal(again.change, { kind: 'Modified', path: '/a.txt', before: hash, after: expectedHash(utf8Encode('bye\n')) }, 'change');
    equal(readText(fs, root, '/a.txt'), 'bye\n', 'content after overwrite');
  });

  add('an empty file hashes the empty input', () => {
    const { fs, root } = start(makeStore, ROOMY);
    put(fs, root, '/empty', '');
    const info = stat(fs, root, '/empty');
    equal(info.size, 0, 'size');
    equal(info.content, { kind: 'FileContent', hash: hashBytes(new Uint8Array(0)) }, 'hash');
    equal(readText(fs, root, '/empty'), '', 'content');
  });

  add('Write fails on mode, kind, parent and size', () => {
    const { fs, root } = start(makeStore, { ...ROOMY, maxFileBytes: 10 });
    put(fs, root, '/a', 'x');
    mkdir(fs, root, '/d');
    equal(expectError(write(fs, root, '/a', 'y', 'Create'), 'AlreadyExists').path, '/a', 'Create on a file');
    equal(expectError(write(fs, root, '/b', 'y', 'Overwrite'), 'NotFound').path, '/b', 'Overwrite of nothing');
    equal(expectError(write(fs, root, '/d', 'y'), 'NotAFile').path, '/d', 'write to a directory');
    equal(expectError(write(fs, root, '/', 'y'), 'NotAFile').path, '/', 'write to the root');
    equal(expectError(write(fs, root, '/no/b', 'y'), 'NotFound').path, '/no', 'missing parent');
    equal(expectError(write(fs, root, '/a/b', 'y'), 'NotADirectory').path, '/a', 'parent is a file');
    const large = expectError(write(fs, root, '/big', '12345678901'), 'TooLarge');
    equal([large.size, large.limit], [11, 10], 'size and limit');
    check(!exists(fs, root, '/big') && !exists(fs, root, '/no'), 'failed writes left nothing behind');
    equal(readText(fs, root, '/a'), 'x', 'content untouched');
  });

  add('Read by lines and by bytes', () => {
    const { fs, root } = start(makeStore, ROOMY);
    put(fs, root, '/t', 'one\ntwo\nthree\nfour');
    const lines = expectReply(read(fs, root, '/t', { kind: 'Lines', from: 2, count: 2 }), 'ReadDone');
    equal(text(lines.content.bytes), 'two\nthree\n', 'lines 2 to 3');
    equal(lines.coverage, { kind: 'Partial', totalLines: 4 }, 'coverage');
    const all = expectReply(read(fs, root, '/t', { kind: 'Lines', from: 1, count: 100 }), 'ReadDone');
    equal(text(all.content.bytes), 'one\ntwo\nthree\nfour', 'all lines');
    equal(all.coverage, { kind: 'Whole' }, 'coverage of all lines');
    const last = expectReply(read(fs, root, '/t', { kind: 'Lines', from: 4, count: 5 }), 'ReadDone');
    equal(text(last.content.bytes), 'four', 'last line');
    const past = expectReply(read(fs, root, '/t', { kind: 'Lines', from: 9, count: 1 }), 'ReadDone');
    equal(text(past.content.bytes), '', 'past the end');
    equal(past.coverage, { kind: 'Partial', totalLines: 4 }, 'coverage past the end');
    const bytes = expectReply(read(fs, root, '/t', { kind: 'Bytes', offset: 4, length: 3 }), 'ReadDone');
    equal(text(bytes.content.bytes), 'two', 'byte range');
    equal(bytes.coverage, { kind: 'Partial', totalLines: 4 }, 'coverage of a byte range');
    const piece = expectReply(read(fs, root, '/t', { kind: 'Slice', offset: 4, length: 3 }), 'ReadDone');
    equal(text(piece.content.bytes), 'two', 'slice');
    equal(piece.coverage, { kind: 'PartialBytes' }, 'partial without counting lines');
    const end = expectReply(read(fs, root, '/t', { kind: 'Slice', offset: 99, length: 5 }), 'ReadDone');
    equal(end.content.bytes.length, 0, 'slice beyond EOF');
    equal(end.coverage, { kind: 'PartialBytes' }, 'beyond EOF is not whole');
    const entire = expectReply(read(fs, root, '/t', { kind: 'Slice', offset: 0, length: 100 }), 'ReadDone');
    equal(entire.coverage, { kind: 'Whole' }, 'slice covering the file');
    expectError(read(fs, root, '/t', { kind: 'Slice', offset: -1, length: 1 }), 'InvalidRange');
    const tail = expectReply(read(fs, root, '/t', { kind: 'Bytes', offset: 14, length: 100 }), 'ReadDone');
    equal(text(tail.content.bytes), 'four', 'byte range clipped at the end');
    const whole = expectReply(read(fs, root, '/t', { kind: 'Bytes', offset: 0, length: 100 }), 'ReadDone');
    equal(whole.coverage, { kind: 'Whole' }, 'byte range over everything');
  });

  add('Read fails on bad ranges, kinds and non-text', () => {
    const { fs, root } = start(makeStore, ROOMY);
    put(fs, root, '/t', 'one\n');
    mkdir(fs, root, '/d');
    expectReply(
      fs.handle({ kind: 'Write', layer: root, path: p('/bin'), content: binaryPayload(Uint8Array.of(0xff, 0xfe, 10, 0x80)), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } }),
      'Written',
    );
    expectError(read(fs, root, '/t', { kind: 'Lines', from: 0, count: 1 }), 'InvalidRange');
    expectError(read(fs, root, '/t', { kind: 'Lines', from: 1, count: -1 }), 'InvalidRange');
    expectError(read(fs, root, '/t', { kind: 'Bytes', offset: -1, length: 1 }), 'InvalidRange');
    expectError(read(fs, root, '/t', { kind: 'Bytes', offset: 0.5, length: 1 }), 'InvalidRange');
    equal(expectError(read(fs, root, '/nope'), 'NotFound').path, '/nope', 'missing file');
    equal(expectError(read(fs, root, '/d'), 'NotAFile').path, '/d', 'directory');
    equal(expectError(read(fs, root, '/bin', { kind: 'Lines', from: 1, count: 1 }), 'NotText').path, '/bin', 'lines of binary');
    const raw = expectReply(read(fs, root, '/bin'), 'ReadDone');
    equal(raw.content.mediaType, OCTET_STREAM, 'binary media type');
    equal(raw.content.bytes, Uint8Array.of(0xff, 0xfe, 10, 0x80), 'binary content');
  });

  add('Edit replaces exactly one or all occurrences', () => {
    const { fs, root } = start(makeStore, ROOMY);
    const before = put(fs, root, '/e', 'a b a\n');
    const one = expectReply(
      fs.handle({ kind: 'Edit', layer: root, path: p('/e'), find: 'b', replace: 'B$&', occurrence: 'ExactlyOne', guard: { kind: 'Unguarded' } }),
      'Edited',
    );
    equal(one.replacements, 1, 'replacements');
    equal(readText(fs, root, '/e'), 'a B$& a\n', 'replacement text is literal');
    equal(one.change.kind, 'Modified', 'change kind');
    if (one.change.kind === 'Modified' && before.kind === 'Added') equal(one.change.before, before.hash, 'hash before');
    const all = expectReply(
      fs.handle({ kind: 'Edit', layer: root, path: p('/e'), find: 'a', replace: 'xy', occurrence: 'All', guard: { kind: 'Unguarded' } }),
      'Edited',
    );
    equal(all.replacements, 2, 'replacements');
    equal(readText(fs, root, '/e'), 'xy B$& xy\n', 'all replaced');
  });

  add('Edit fails on no match, ambiguity, empty find and non-text', () => {
    const { fs, root } = start(makeStore, ROOMY);
    put(fs, root, '/e', 'a b a\n');
    fs.handle({ kind: 'Write', layer: root, path: p('/bin'), content: binaryPayload(Uint8Array.of(0xc0, 0x20)), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } });
    const edit = (path: string, find: string, occurrence: 'ExactlyOne' | 'All'): FsReply =>
      fs.handle({ kind: 'Edit', layer: root, path: p(path), find, replace: 'z', occurrence, guard: { kind: 'Unguarded' } });
    equal(expectError(edit('/e', 'q', 'All'), 'EditNoMatch').path, '/e', 'no match');
    equal(expectError(edit('/e', 'a', 'ExactlyOne'), 'EditAmbiguous').matches, 2, 'ambiguous');
    expectError(edit('/e', '', 'All'), 'InvalidPattern');
    equal(expectError(edit('/bin', 'a', 'All'), 'NotText').path, '/bin', 'binary');
    equal(expectError(edit('/nope', 'a', 'All'), 'NotFound').path, '/nope', 'missing');
    equal(readText(fs, root, '/e'), 'a b a\n', 'failed edits changed nothing');
  });

  add('a guarded write or edit of an existing file needs the hash the agent read; a new file needs none', () => {
    const { fs, root } = start(makeStore, ROOMY);
    put(fs, root, '/g', 'one\n');
    const read = expectedHash(utf8Encode('one\n'));
    const guarded = (guard: WriteGuard, path = '/g'): FsReply =>
      fs.handle({ kind: 'Write', layer: root, path: p(path), content: textPayload('two\n'), mode: 'CreateOrOverwrite', protected: [], guard });
    equal(expectError(guarded({ kind: 'Unread' }), 'NotReadBeforeWrite').path, '/g', 'not read');
    expectReply(guarded({ kind: 'Unread' }, '/new'), 'Written');
    const stale = expectError(guarded({ kind: 'ReadAs', hash: expectedHash(utf8Encode('zero\n')) }), 'ChangedSinceRead');
    equal([stale.path, stale.current], ['/g', read], 'the refusal names the file and its hash now');
    const edit = (guard: WriteGuard): FsReply =>
      fs.handle({ kind: 'Edit', layer: root, path: p('/g'), find: 'one', replace: 'uno', occurrence: 'ExactlyOne', guard });
    expectError(edit({ kind: 'Unread' }), 'NotReadBeforeWrite');
    equal(readText(fs, root, '/g'), 'one\n', 'refused writes changed nothing');
    expectReply(edit({ kind: 'ReadAs', hash: read }), 'Edited');
    equal(readText(fs, root, '/g'), 'uno\n', 'the edit with the right hash applied');
  });

  const patchOf = (diff: string): NonEmptyArray<FilePatch> => {
    const parsed = parseUnifiedDiff(diff, (path) => (WorkspacePath.is(`/${path}`) ? ok(p(`/${path}`)) : err(`bad path ${path}`)));
    if (!parsed.ok) fail(parsed.error);
    return parsed.value;
  };
  const applyPatch = (fs: WorkspaceFs, layer: LayerId, diff: string, guards: readonly PathGuard[]): FsReply => {
    const files = patchOf(diff);
    return fs.handle({ kind: 'Patch', layer, files, guards });
  };
  const fresh = (path: string, content: string): PathGuard => ({ path: p(path), guard: { kind: 'ReadAs', hash: expectedHash(utf8Encode(content)) } });

  add('a patch creates, deletes, renames and modifies files in one request', () => {
    const { fs, root } = start(makeStore, ROOMY);
    put(fs, root, '/m.txt', 'a\nb\nc\n');
    put(fs, root, '/gone.txt', 'bye\n');
    put(fs, root, '/old.txt', 'x\ny\n');
    const diff = [
      '--- a/m.txt', '+++ b/m.txt', '@@ -1,3 +1,3 @@', ' a', '-b', '+B', ' c',
      '--- /dev/null', '+++ b/dir/new.txt', '@@ -0,0 +1 @@', '+fresh',
      '--- a/gone.txt', '+++ /dev/null', '@@ -1 +0,0 @@', '-bye',
      'diff --git a/old.txt b/moved/old.txt', 'rename from old.txt', 'rename to moved/old.txt',
      '--- a/old.txt', '+++ b/moved/old.txt', '@@ -1,2 +1,2 @@', ' x', '-y', '+why',
    ].join('\n');
    const guards = [fresh('/m.txt', 'a\nb\nc\n'), fresh('/gone.txt', 'bye\n'), fresh('/old.txt', 'x\ny\n')];
    const patched = expectReply(applyPatch(fs, root, diff, guards), 'Patched');
    equal(readText(fs, root, '/m.txt'), 'a\nB\nc\n', 'modified');
    equal(readText(fs, root, '/dir/new.txt'), 'fresh\n', 'created, with its directory');
    check(!exists(fs, root, '/gone.txt') && !exists(fs, root, '/old.txt'), 'deleted and renamed away');
    equal(readText(fs, root, '/moved/old.txt'), 'x\nwhy\n', 'renamed and changed');
    const moved = patched.changes.find((change) => change.path === '/moved/old.txt');
    equal(moved, { kind: 'Added', path: '/moved/old.txt', hash: expectedHash(utf8Encode('x\nwhy\n')) }, 'the renamed file is reported with its new content');
    equal(patched.changes.map((change) => `${change.kind} ${change.path}`).sort(), [
      'Added /dir/new.txt', 'Added /moved/old.txt', 'DirectoryAdded /dir', 'DirectoryAdded /moved', 'Modified /m.txt', 'Removed /gone.txt', 'Removed /old.txt',
    ], 'changes');
  });

  add('a patch with a hunk that does not apply, or a file not read, changes nothing', () => {
    const { fs, root } = start(makeStore, ROOMY);
    put(fs, root, '/one.txt', '1\n2\n');
    put(fs, root, '/two.txt', 'a\nb\n');
    const diff = [
      '--- /dev/null', '+++ b/made/new.txt', '@@ -0,0 +1 @@', '+n',
      '--- a/one.txt', '+++ b/one.txt', '@@ -1,2 +1,2 @@', ' 1', '-2', '+two',
      '--- a/two.txt', '+++ b/two.txt', '@@ -1 +1 @@', '-a', '+A', '@@ -5 +5 @@', '-q', '+Q',
    ].join('\n');
    const guards = [fresh('/one.txt', '1\n2\n'), fresh('/two.txt', 'a\nb\n')];
    const failed = expectError(applyPatch(fs, root, diff, guards), 'PatchFailed');
    equal([failed.path, failed.hunk], ['/two.txt', 2], 'the failure names the file and the hunk');
    equal(readText(fs, root, '/one.txt'), '1\n2\n', 'the file before it is unchanged');
    check(!exists(fs, root, '/made'), 'nothing was created');
    const unread = expectError(applyPatch(fs, root, diff, [fresh('/one.txt', '1\n2\n')]), 'NotReadBeforeWrite');
    equal(unread.path, '/two.txt', 'a file with no guard counts as not read');
    expectError(applyPatch(fs, root, ['--- /dev/null', '+++ b/one.txt', '@@ -0,0 +1 @@', '+x'].join('\n'), []), 'AlreadyExists');
    const deleting = ['--- a/one.txt', '+++ /dev/null', '@@ -1 +0,0 @@', '-1'].join('\n');
    equal(expectError(applyPatch(fs, root, deleting, guards), 'PatchFailed').path, '/one.txt', 'a delete that leaves lines');
    check(exists(fs, root, '/one.txt'), 'and the file is still there');
  });

  add('List walks to the asked depth in path order', () => {
    const { fs, root } = start(makeStore, ROOMY);
    mkdir(fs, root, '/b');
    mkdir(fs, root, '/b/c');
    put(fs, root, '/b/c/deep', '1');
    put(fs, root, '/b/x', '22');
    put(fs, root, '/a', '333');
    equal(listPaths(fs, root, '/', 1), ['/a', '/b'], 'depth 1');
    equal(listPaths(fs, root, '/', 2), ['/a', '/b', '/b/c', '/b/x'], 'depth 2');
    equal(listPaths(fs, root, '/', 9), ['/a', '/b', '/b/c', '/b/c/deep', '/b/x'], 'all');
    equal(listPaths(fs, root, '/b', 1), ['/b/c', '/b/x'], 'subdirectory');
    equal(listPaths(fs, root, '/', 0), [], 'depth 0');
    const entries = expectReply(fs.handle({ kind: 'List', layer: root, path: p('/b'), depth: count(1) }), 'Listed').entries;
    equal(entries.map((entry) => [entry.kind, entry.size]), [['Directory', 0], ['File', 2]], 'kinds and sizes');
    expectError(fs.handle({ kind: 'List', layer: root, path: p('/a'), depth: count(1) }), 'NotADirectory');
    expectError(fs.handle({ kind: 'List', layer: root, path: p('/zz'), depth: count(1) }), 'NotFound');
  });

  add('List pages through a directory larger than one page', () => {
    const { fs, root } = start(makeStore, ROOMY);
    const view = fs.view(root);
    const names: string[] = [];
    for (let i = 0; i < 1300; i++) {
      const name = `/f${String(i).padStart(5, '0')}`;
      names.push(name);
      value(view.create(p(name), 0o644));
    }
    view.commit();
    const { opened } = snapshot(fs, root, 's');
    expectReply(fs.handle({ kind: 'Remove', layer: opened, path: p('/f00700'), recursive: false, protected: [] }), 'Removed');
    put(fs, opened, '/f00511', 'changed');
    const expected = names.filter((name) => name !== '/f00700');
    equal(listPaths(fs, opened, '/', 1), expected, 'listing across pages and layers');
  });

  add('Glob matches *, **, ?, [...] and {a,b}', () => {
    const { fs, root } = start(makeStore, ROOMY);
    mkdir(fs, root, '/src');
    mkdir(fs, root, '/src/lib');
    mkdir(fs, root, '/test');
    put(fs, root, '/src/a.ts', '');
    put(fs, root, '/src/b.js', '');
    put(fs, root, '/src/lib/c.ts', '');
    put(fs, root, '/test/a.test.ts', '');
    put(fs, root, '/readme.md', '');
    equal(glob(fs, root, '/', '*'), ['/readme.md', '/src', '/test'], '*');
    equal(glob(fs, root, '/', '**/*.ts'), ['/src/a.ts', '/src/lib/c.ts', '/test/a.test.ts'], '**/*.ts');
    equal(glob(fs, root, '/', 'src/*.ts'), ['/src/a.ts'], 'src/*.ts');
    equal(glob(fs, root, '/src', '?.{ts,js}'), ['/src/a.ts', '/src/b.js'], '?.{ts,js}');
    equal(glob(fs, root, '/', '{src,test}/**/[a-b].*'), ['/src/a.ts', '/src/b.js', '/test/a.test.ts'], 'braces and class');
    equal(glob(fs, root, '/', 'src/**'), ['/src', '/src/a.ts', '/src/b.js', '/src/lib', '/src/lib/c.ts'], 'src/**');
    equal(glob(fs, root, '/', '**/[!a]*.ts'), ['/src/lib/c.ts'], 'negated class');
    equal(glob(fs, root, '/', 'nothing/*'), [], 'no match');
    expectError(fs.handle({ kind: 'Glob', layer: root, base: p('/'), pattern: 'a[b' }), 'InvalidPattern');
    expectError(fs.handle({ kind: 'Glob', layer: root, base: p('/'), pattern: '{a,b' }), 'InvalidPattern');
    expectError(fs.handle({ kind: 'Glob', layer: root, base: p('/readme.md'), pattern: '*' }), 'NotADirectory');
    expectError(fs.handle({ kind: 'Glob', layer: root, base: p('/zz'), pattern: '*' }), 'NotFound');
  });

  add('Grep finds lines, honours case, glob and limits', () => {
    const { fs, root } = start(makeStore, ROOMY);
    mkdir(fs, root, '/src');
    put(fs, root, '/src/a.ts', 'const one = 1;\nconst TWO = 2;\r\nlet three = 3;');
    put(fs, root, '/src/b.md', 'one more\n');
    put(fs, root, '/top.ts', 'const top = one;\n');
    fs.handle({ kind: 'Write', layer: root, path: p('/src/bin'), content: binaryPayload(Uint8Array.of(111, 110, 101, 10, 0xff)), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } });

    const found = expectReply(grep(fs, root, { base: '/', pattern: 'const \\w+ =' }), 'Grepped');
    equal(
      found.matches,
      [
        { path: '/src/a.ts', line: 1, text: 'const one = 1;' },
        { path: '/src/a.ts', line: 2, text: 'const TWO = 2;' },
        { path: '/top.ts', line: 1, text: 'const top = one;' },
      ],
      'matches',
    );
    equal(found.completeness, 'Complete', 'completeness');

    const insensitive = expectReply(grep(fs, root, { base: '/', pattern: 'two', caseSensitive: false }), 'Grepped');
    equal(insensitive.matches.map((match) => match.line), [2], 'case-insensitive match');
    equal(expectReply(grep(fs, root, { base: '/', pattern: 'two' }), 'Grepped').matches, [], 'case-sensitive miss');

    const filtered = expectReply(grep(fs, root, { base: '/', pattern: 'one', glob: '**/*.md' }), 'Grepped');
    equal(filtered.matches.map((match) => match.path), ['/src/b.md'], 'glob filter');

    const lastLine = expectReply(grep(fs, root, { base: '/src', pattern: 'three = 3;$' }), 'Grepped');
    equal(lastLine.matches, [{ path: '/src/a.ts', line: 3, text: 'let three = 3;' }], 'last line without a line break');

    const limited = expectReply(grep(fs, root, { base: '/', pattern: 'one', maxMatches: 2, maxLineLength: 5 }), 'Grepped');
    equal(limited.completeness, 'Truncated', 'truncated');
    equal(limited.matches.map((match) => match.text), ['const', 'one m'], 'two matches, cut to five characters');
    const exact = expectReply(grep(fs, root, { base: '/', pattern: 'one', maxMatches: 3 }), 'Grepped');
    equal([exact.matches.length, exact.completeness], [3, 'Complete'], 'exactly at the limit is complete');

    const single = expectReply(grep(fs, root, { base: '/top.ts', pattern: 'top' }), 'Grepped');
    equal(single.matches.length, 1, 'a file as base');
    equal(expectError(grep(fs, root, { base: '/src/bin', pattern: 'one' }), 'NotText').path, '/src/bin', 'binary file as base');
    equal(expectError(grep(fs, root, { base: '/', pattern: '(' }), 'InvalidPattern').pattern, '(', 'bad pattern');
    expectError(grep(fs, root, { base: '/', pattern: 'x', glob: '[' }), 'InvalidPattern');
    expectError(grep(fs, root, { base: '/zz', pattern: 'x' }), 'NotFound');
  });

  add('Stat and MakeDirectory', () => {
    const { fs, root } = start(makeStore, ROOMY);
    const made = expectReply(fs.handle({ kind: 'MakeDirectory', layer: root, path: p('/d') }), 'DirectoryMade');
    equal(made.change, { kind: 'DirectoryAdded', path: '/d' }, 'change');
    const info = stat(fs, root, '/d');
    equal([info.kind, info.size, info.content], ['Directory', 0, { kind: 'NoContent' }], 'directory info');
    equal(stat(fs, root, '/').kind, 'Directory', 'the root');
    expectError(fs.handle({ kind: 'MakeDirectory', layer: root, path: p('/d') }), 'AlreadyExists');
    expectError(fs.handle({ kind: 'MakeDirectory', layer: root, path: p('/') }), 'AlreadyExists');
    equal(expectError(fs.handle({ kind: 'MakeDirectory', layer: root, path: p('/x/y') }), 'NotFound').path, '/x', 'missing parent');
    expectError(fs.handle({ kind: 'Stat', layer: root, path: p('/x') }), 'NotFound');
  });

  add('Remove deletes files and directories', () => {
    const { fs, root, store } = start(makeStore, ROOMY);
    mkdir(fs, root, '/d');
    mkdir(fs, root, '/d/e');
    const inner = put(fs, root, '/d/e/f', 'inner');
    const outer = put(fs, root, '/g', 'outer');
    equal(expectError(fs.handle({ kind: 'Remove', layer: root, path: p('/d'), recursive: false, protected: [] }), 'DirectoryNotEmpty').path, '/d', 'not empty');
    expectError(fs.handle({ kind: 'Remove', layer: root, path: p('/zz'), recursive: true, protected: [] }), 'NotFound');
    expectError(fs.handle({ kind: 'Remove', layer: root, path: p('/'), recursive: true, protected: [] }), 'ReadOnlyMount');
    const file = expectReply(fs.handle({ kind: 'Remove', layer: root, path: p('/g'), recursive: false, protected: [] }), 'Removed');
    equal(file.changes, [{ kind: 'Removed', path: '/g', before: outer.kind === 'Added' ? outer.hash : '' }], 'file change');
    const tree = expectReply(fs.handle({ kind: 'Remove', layer: root, path: p('/d'), recursive: true, protected: [] }), 'Removed');
    equal(
      tree.changes,
      [
        { kind: 'DirectoryRemoved', path: '/d' },
        { kind: 'DirectoryRemoved', path: '/d/e' },
        { kind: 'Removed', path: '/d/e/f', before: inner.kind === 'Added' ? inner.hash : '' },
      ],
      'tree changes',
    );
    equal(listPaths(fs, root, '/', 9), [], 'nothing left');
    equal(chunkRows(store), 0, 'chunks left');
  });

  add('Move renames files and whole directories', () => {
    const { fs, root, store } = start(makeStore, ROOMY);
    mkdir(fs, root, '/d');
    mkdir(fs, root, '/d/e');
    put(fs, root, '/d/e/f', 'inner');
    put(fs, root, '/g', 'outer');
    const { opened } = snapshot(fs, root, 's');
    const hash = expectedHash(utf8Encode('outer'));
    const moved = expectReply(fs.handle({ kind: 'Move', layer: opened, from: p('/g'), to: p('/d/g2'), protected: [] }), 'Moved');
    equal(moved.changes, [{ kind: 'Removed', path: '/g', before: hash }, { kind: 'Added', path: '/d/g2', hash }], 'file move');
    expectReply(fs.handle({ kind: 'Move', layer: opened, from: p('/d'), to: p('/k'), protected: [] }), 'Moved');
    equal(listPaths(fs, opened, '/', 9), ['/k', '/k/e', '/k/e/f', '/k/g2'], 'tree after moves');
    equal(readText(fs, opened, '/k/e/f'), 'inner', 'moved content');
    equal(readText(fs, opened, '/k/g2'), 'outer', 'moved content');
    equal(listPaths(fs, root, '/', 9), ['/d', '/d/e', '/d/e/f', '/g'], 'the snapshot is unchanged');
    put(fs, opened, '/other', 'x');
    equal(expectError(fs.handle({ kind: 'Move', layer: opened, from: p('/other'), to: p('/k/g2'), protected: [] }), 'AlreadyExists').path, '/k/g2', 'target exists');
    equal(expectError(fs.handle({ kind: 'Move', layer: opened, from: p('/zz'), to: p('/y'), protected: [] }), 'NotFound').path, '/zz', 'missing source');
    equal(expectError(fs.handle({ kind: 'Move', layer: opened, from: p('/other'), to: p('/no/y'), protected: [] }), 'NotFound').path, '/no', 'missing target parent');
    expectError(fs.handle({ kind: 'Move', layer: opened, from: p('/k'), to: p('/k/e/k'), protected: [] }), 'InvalidRange');
    expectError(fs.handle({ kind: 'Move', layer: opened, from: p('/'), to: p('/k/r'), protected: [] }), 'ReadOnlyMount');
    checkRefcounts(store);
  });

  add('every request on an unknown layer fails with LayerNotFound', () => {
    const { fs, root } = start(makeStore, ROOMY);
    const ghost = layerId('ghost');
    const path = p('/a');
    const requests: readonly FsReply[] = [
      read(fs, ghost, '/a'),
      write(fs, ghost, '/a', 'x'),
      fs.handle({ kind: 'Edit', layer: ghost, path, find: 'a', replace: 'b', occurrence: 'All', guard: { kind: 'Unguarded' } }),
      fs.handle({ kind: 'List', layer: ghost, path, depth: count(1) }),
      fs.handle({ kind: 'Glob', layer: ghost, base: path, pattern: '*' }),
      grep(fs, ghost, { base: '/', pattern: 'x' }),
      fs.handle({ kind: 'Stat', layer: ghost, path }),
      fs.handle({ kind: 'MakeDirectory', layer: ghost, path }),
      fs.handle({ kind: 'Remove', layer: ghost, path, recursive: true, protected: [] }),
      fs.handle({ kind: 'Move', layer: ghost, from: path, to: p('/b'), protected: [] }),
      fs.handle({ kind: 'Snapshot', layer: ghost, label: 's', key: nextKey() }),
      fs.handle({ kind: 'Rewind', layer: ghost, to: root, key: nextKey() }),
      fs.handle({ kind: 'Rewind', layer: root, to: ghost, key: nextKey() }),
      fs.handle({ kind: 'Fork', base: ghost, label: 'f', key: nextKey() }),
      fs.handle({ kind: 'Diff', layer: ghost, against: root }),
      fs.handle({ kind: 'Diff', layer: root, against: ghost }),
      fs.handle({ kind: 'Merge', child: ghost, into: root }),
      fs.handle({ kind: 'Merge', child: root, into: ghost }),
      fs.handle({ kind: 'Seal', layer: ghost }),
    ];
    for (const reply of requests) equal(expectError(reply, 'LayerNotFound').layer, ghost, 'layer');
    syncError(fs.view(ghost).stat(path), 'LayerNotFound');
    syncError(fs.view(ghost).create(path, 0o644), 'LayerNotFound');
  });

  add('a sealed layer rejects every write', () => {
    const { fs, root } = start(makeStore, ROOMY);
    put(fs, root, '/a', 'x');
    mkdir(fs, root, '/d');
    seal(fs, root);
    seal(fs, root);
    const replies: readonly FsReply[] = [
      write(fs, root, '/b', 'x'),
      fs.handle({ kind: 'Edit', layer: root, path: p('/a'), find: 'x', replace: 'y', occurrence: 'All', guard: { kind: 'Unguarded' } }),
      fs.handle({ kind: 'MakeDirectory', layer: root, path: p('/e') }),
      fs.handle({ kind: 'Remove', layer: root, path: p('/a'), recursive: false, protected: [] }),
      fs.handle({ kind: 'Move', layer: root, from: p('/a'), to: p('/b'), protected: [] }),
      fs.handle({ kind: 'Snapshot', layer: root, label: 's', key: nextKey() }),
    ];
    for (const reply of replies) equal(expectError(reply, 'LayerSealed').layer, root, 'layer');
    const view = fs.view(root);
    syncError(view.create(p('/b'), 0o644), 'LayerSealed');
    syncError(view.write(p('/a'), 0, Uint8Array.of(1)), 'LayerSealed');
    syncError(view.truncate(p('/a'), 0), 'LayerSealed');
    syncError(view.makeDirectory(p('/e'), 0o755), 'LayerSealed');
    syncError(view.remove(p('/a')), 'LayerSealed');
    syncError(view.rename(p('/a'), p('/b')), 'LayerSealed');
    syncError(view.setMode(p('/a'), 0o600), 'LayerSealed');
    equal(readText(fs, root, '/a'), 'x', 'a sealed layer can still be read');
    equal(listPaths(fs, root, '/', 9), ['/a', '/d'], 'and is unchanged');
  });

  add('Snapshot seals the layer and opens a copy-on-write layer on it', () => {
    const { fs, root, store } = start(makeStore, ROOMY);
    put(fs, root, '/a', 'one');
    put(fs, root, '/keep', 'same');
    const taken = snapshot(fs, root, 'first');
    equal(taken.sealed, root, 'sealed layer');
    const top = taken.opened;
    equal(readText(fs, top, '/a'), 'one', 'the new layer shows what was there');
    put(fs, top, '/a', 'two');
    put(fs, top, '/new', 'n');
    equal(readText(fs, top, '/a'), 'two', 'changed above');
    equal(readText(fs, root, '/a'), 'one', 'unchanged below');
    check(!exists(fs, root, '/new'), 'new file is not in the snapshot');
    equal(scalar(store, `SELECT COUNT(*) FROM entries WHERE path = '/keep'`), 1, 'rows for an untouched file');
    const layers = fs.layers();
    equal(layers.map((layer) => [layer.id, layer.sealed, layer.label]), [[root, true, 'root'], [top, false, 'first']], 'layers');
  });

  add('a layer operation asked for twice under one key is done once and answered the same', () => {
    const { fs, root } = start(makeStore, ROOMY);
    put(fs, root, '/a', 'one');
    const first = expectReply(fs.handle({ kind: 'Snapshot', layer: root, label: 's', key: 'main#4:fs' }), 'Snapshotted');
    put(fs, first.opened, '/a', 'two');
    // The answer was lost and the request is sent again: the layer is not sealed a second time.
    const again = expectReply(fs.handle({ kind: 'Snapshot', layer: root, label: 's', key: 'main#4:fs' }), 'Snapshotted');
    equal(again, first, 'the same answer');
    equal(fs.layers().length, 2, 'no further layer was opened');
    equal(readText(fs, first.opened, '/a'), 'two', 'and what was written since is untouched');

    const forked = expectReply(fs.handle({ kind: 'Fork', base: root, label: 'f', key: 'main#9:fork' }), 'Forked');
    equal(expectReply(fs.handle({ kind: 'Fork', base: root, label: 'f', key: 'main#9:fork' }), 'Forked'), forked, 'a fork is answered the same');
    equal(fs.layers().length, 3, 'one fork');

    const taken = snapshot(fs, first.opened, 'later');
    put(fs, taken.opened, '/b', 'x');
    const rewound = expectReply(fs.handle({ kind: 'Rewind', layer: taken.opened, to: first.opened, key: 'main#20:fs' }), 'Rewound');
    put(fs, rewound.opened, '/c', 'after');
    equal(expectReply(fs.handle({ kind: 'Rewind', layer: taken.opened, to: first.opened, key: 'main#20:fs' }), 'Rewound'), rewound, 'a rewind is answered the same');
    equal(readText(fs, rewound.opened, '/c'), 'after', 'and does not discard what followed it');
    // A different key is a different request.
    const other = expectReply(fs.handle({ kind: 'Fork', base: root, label: 'f', key: 'main#11:fork' }), 'Forked');
    check(other.opened !== forked.opened, 'another key opens another layer');
  });

  add('tombstones hide lower entries without touching them', () => {
    const { fs, root } = start(makeStore, ROOMY);
    mkdir(fs, root, '/d');
    put(fs, root, '/d/x', 'x');
    put(fs, root, '/d/y', 'y');
    put(fs, root, '/f', 'f');
    const top = snapshot(fs, root, 's').opened;
    expectReply(fs.handle({ kind: 'Remove', layer: top, path: p('/f'), recursive: false, protected: [] }), 'Removed');
    expectReply(fs.handle({ kind: 'Remove', layer: top, path: p('/d'), recursive: true, protected: [] }), 'Removed');
    equal(listPaths(fs, top, '/', 9), [], 'everything is hidden above');
    equal(listPaths(fs, root, '/', 9), ['/d', '/d/x', '/d/y', '/f'], 'and still there below');
    expectError(read(fs, top, '/d/x'), 'NotFound');
    mkdir(fs, top, '/d');
    equal(listPaths(fs, top, '/', 9), ['/d'], 'a recreated directory does not bring its old content back');
    put(fs, top, '/d/x', 'new');
    equal(readText(fs, top, '/d/x'), 'new', 'a recreated file has its new content');
    equal(readText(fs, root, '/d/x'), 'x', 'the old one is untouched');
    const next = snapshot(fs, top, 's2').opened;
    equal(listPaths(fs, next, '/', 9), ['/d', '/d/x'], 'tombstones hold through further layers');
  });

  add('Rewind drops layers and restores the earlier state', () => {
    const { fs, root, store } = start(makeStore, ROOMY);
    put(fs, root, '/a', 'one');
    const first = snapshot(fs, root, 'first').opened;
    put(fs, first, '/a', 'two');
    put(fs, first, '/b', pattern(300_000, 1).join(',').slice(0, 300_000));
    const second = snapshot(fs, first, 'second').opened;
    put(fs, second, '/c', 'three');
    const before = chunkRows(store);
    const rewound = expectReply(fs.handle({ kind: 'Rewind', layer: second, to: root, key: nextKey() }), 'Rewound');
    equal(rewound.dropped, [second, first], 'dropped layers');
    const top = rewound.opened;
    equal(listPaths(fs, top, '/', 9), ['/a'], 'files after rewind');
    equal(readText(fs, top, '/a'), 'one', 'content after rewind');
    expectError(read(fs, first, '/a'), 'LayerNotFound');
    expectError(read(fs, second, '/a'), 'LayerNotFound');
    check(chunkRows(store) < before, 'chunks of dropped layers are deleted');
    equal(chunkRows(store), 1, 'only the surviving file keeps a chunk');
    checkRefcounts(store);
    put(fs, top, '/a', 'again');
    equal(readText(fs, top, '/a'), 'again', 'the new layer is writable');
  });

  add('Rewind fails when the target is not an ancestor or layers are in use', () => {
    const { fs, root } = start(makeStore, ROOMY);
    const first = snapshot(fs, root, 'first').opened;
    const second = snapshot(fs, first, 'second').opened;
    const side = fork(fs, first, 'side');
    const notAncestor = expectError(fs.handle({ kind: 'Rewind', layer: second, to: side, key: nextKey() }), 'NotAnAncestor');
    equal([notAncestor.layer, notAncestor.of], [side, second], 'not an ancestor');
    expectError(fs.handle({ kind: 'Rewind', layer: second, to: second, key: nextKey() }), 'NotAnAncestor');
    equal(expectError(fs.handle({ kind: 'Rewind', layer: second, to: root, key: nextKey() }), 'LayerHasChildren').layer, first, 'a fork hangs off a dropped layer');
    equal(expectError(fs.handle({ kind: 'Rewind', layer: first, to: root, key: nextKey() }), 'LayerHasChildren').layer, first, 'the layer has children');
    equal(fs.layers().length, 4, 'failed rewinds dropped nothing');
    const ok = expectReply(fs.handle({ kind: 'Rewind', layer: second, to: first, key: nextKey() }), 'Rewound');
    equal(ok.dropped, [second], 'rewinding to the direct parent');
  });

  add('Fork opens an isolated layer on a sealed one', () => {
    const { fs, root } = start(makeStore, ROOMY);
    put(fs, root, '/a', 'base');
    equal(expectError(fs.handle({ kind: 'Fork', base: root, label: 'f', key: nextKey() }), 'LayerNotSealed').layer, root, 'unsealed base');
    seal(fs, root);
    const left = fork(fs, root, 'left');
    const right = fork(fs, root, 'right');
    put(fs, left, '/a', 'left');
    put(fs, right, '/b', 'right');
    equal(readText(fs, left, '/a'), 'left', 'left sees its change');
    equal(readText(fs, right, '/a'), 'base', 'right does not');
    check(!exists(fs, left, '/b'), 'left does not see what right added');
    equal(readText(fs, root, '/a'), 'base', 'the base is unchanged');
  });

  add('Diff reports what a layer changed since an ancestor', () => {
    const { fs, root } = start(makeStore, ROOMY);
    mkdir(fs, root, '/old');
    put(fs, root, '/old/f', 'gone');
    put(fs, root, '/mod', 'before');
    put(fs, root, '/same', 'same');
    put(fs, root, '/swap', 'file');
    const first = snapshot(fs, root, 'first').opened;
    put(fs, first, '/mod', 'between');
    put(fs, first, '/temp', 'temporary');
    const second = snapshot(fs, first, 'second').opened;
    put(fs, second, '/mod', 'after');
    put(fs, second, '/same', 'same');
    expectReply(fs.handle({ kind: 'Remove', layer: second, path: p('/temp'), recursive: false, protected: [] }), 'Removed');
    expectReply(fs.handle({ kind: 'Remove', layer: second, path: p('/old'), recursive: true, protected: [] }), 'Removed');
    expectReply(fs.handle({ kind: 'Remove', layer: second, path: p('/swap'), recursive: false, protected: [] }), 'Removed');
    mkdir(fs, second, '/swap');
    mkdir(fs, second, '/new');
    put(fs, second, '/new/f', 'added');
    const h = (content: string): Sha256 => expectedHash(utf8Encode(content));
    equal(
      diff(fs, second, root),
      [
        { kind: 'Modified', path: '/mod', before: h('before'), after: h('after') },
        { kind: 'DirectoryAdded', path: '/new' },
        { kind: 'Added', path: '/new/f', hash: h('added') },
        { kind: 'DirectoryRemoved', path: '/old' },
        { kind: 'Removed', path: '/old/f', before: h('gone') },
        { kind: 'Removed', path: '/swap', before: h('file') },
        { kind: 'DirectoryAdded', path: '/swap' },
      ],
      'diff against the root',
    );
    equal(
      diff(fs, first, root),
      [
        { kind: 'Modified', path: '/mod', before: h('before'), after: h('between') },
        { kind: 'Added', path: '/temp', hash: h('temporary') },
      ],
      'diff of the middle layer',
    );
    equal(diff(fs, second, second), [], 'diff against itself');
    const wrong = expectError(fs.handle({ kind: 'Diff', layer: root, against: second }), 'NotAnAncestor');
    equal([wrong.layer, wrong.of], [second, root], 'not an ancestor');
  });

  add('Merge applies the child\'s changes to the parent', () => {
    const { fs, root, store } = start(makeStore, ROOMY);
    mkdir(fs, root, '/d');
    put(fs, root, '/d/old', 'old');
    put(fs, root, '/keep', 'keep');
    put(fs, root, '/edit', 'v1');
    const main = snapshot(fs, root, 'main').opened;
    const child = fork(fs, root, 'child');
    put(fs, child, '/edit', 'v2');
    expectReply(fs.handle({ kind: 'Remove', layer: child, path: p('/d'), recursive: true, protected: [] }), 'Removed');
    mkdir(fs, child, '/out');
    put(fs, child, '/out/big', pattern(600_000, 7).join(',').slice(0, 600_000));
    const childTop = snapshot(fs, child, 'more').opened;
    put(fs, childTop, '/out/late', 'late');
    put(fs, main, '/mine', 'mine');
    mkdir(fs, main, '/out');
    equal(expectError(fs.handle({ kind: 'Merge', child: childTop, into: main }), 'LayerNotSealed').layer, childTop, 'unsealed child');
    seal(fs, childTop);
    const merged = expectReply(fs.handle({ kind: 'Merge', child: childTop, into: main }), 'Merged');
    equal(
      merged.changes.map((change) => [change.kind, change.path]),
      [
        ['DirectoryRemoved', '/d'],
        ['Removed', '/d/old'],
        ['Modified', '/edit'],
        ['Added', '/out/big'],
        ['Added', '/out/late'],
      ],
      'merged changes',
    );
    equal(listPaths(fs, main, '/', 9), ['/edit', '/keep', '/mine', '/out', '/out/big', '/out/late'], 'tree after merge');
    equal(readText(fs, main, '/edit'), 'v2', 'merged content');
    equal(stat(fs, main, '/out/big').content, stat(fs, childTop, '/out/big').content, 'merged large file');
    equal(readText(fs, childTop, '/edit'), 'v2', 'the child is still readable');
    equal(expectError(fs.handle({ kind: 'Merge', child: childTop, into: root }), 'LayerSealed').layer, root, 'sealed target');
    checkRefcounts(store);
    equal(diff(fs, main, root).length, 7, 'the target now carries both sides\' changes');
  });

  add('a Merge conflict fails the whole merge and merges nothing', () => {
    const { fs, root } = start(makeStore, ROOMY);
    put(fs, root, '/both', 'base');
    put(fs, root, '/gone', 'base');
    mkdir(fs, root, '/dir');
    const main = snapshot(fs, root, 'main').opened;
    const child = fork(fs, root, 'child');
    put(fs, child, '/both', 'child');
    put(fs, child, '/only-child', 'c');
    put(fs, child, '/gone', 'child edit');
    put(fs, child, '/dir/inside', 'c');
    put(fs, child, '/same', 'identical');
    seal(fs, child);
    put(fs, main, '/both', 'main');
    put(fs, main, '/same', 'identical');
    expectReply(fs.handle({ kind: 'Remove', layer: main, path: p('/gone'), recursive: false, protected: [] }), 'Removed');
    expectReply(fs.handle({ kind: 'Remove', layer: main, path: p('/dir'), recursive: true, protected: [] }), 'Removed');
    const before = listPaths(fs, main, '/', 9);
    const conflict = expectError(fs.handle({ kind: 'Merge', child, into: main }), 'MergeConflict');
    equal(conflict.paths, ['/both', '/dir/inside', '/gone'], 'conflicting paths');
    equal(listPaths(fs, main, '/', 9), before, 'nothing was merged');
    check(!exists(fs, main, '/only-child'), 'not even the paths without a conflict');
    equal(readText(fs, main, '/both'), 'main', 'the target keeps its content');
  });

  add('Merge accepts a change both sides made identically', () => {
    const { fs, root } = start(makeStore, ROOMY);
    const main = snapshot(fs, root, 'main').opened;
    const child = fork(fs, root, 'child');
    mkdir(fs, child, '/out');
    put(fs, child, '/out/c', 'c');
    put(fs, child, '/same', 'identical');
    seal(fs, child);
    mkdir(fs, main, '/out');
    put(fs, main, '/out/m', 'm');
    put(fs, main, '/same', 'identical');
    const merged = expectReply(fs.handle({ kind: 'Merge', child, into: main }), 'Merged');
    equal(merged.changes.map((change) => [change.kind, change.path]), [['Added', '/out/c']], 'only the child\'s own change');
    equal(listPaths(fs, main, '/', 9), ['/out', '/out/c', '/out/m', '/same'], 'tree after merge');
  });

  add('a chain longer than maxLayerDepth is squashed, preserving content', () => {
    const { fs, root, store } = start(makeStore, { ...ROOMY, maxLayerDepth: 3 });
    put(fs, root, '/base', 'base');
    put(fs, root, '/doomed', 'doomed');
    mkdir(fs, root, '/d');
    let top = root;
    const ids: LayerId[] = [root];
    for (let i = 1; i <= 6; i++) {
      top = snapshot(fs, top, `s${i}`).opened;
      ids.push(top);
      put(fs, top, `/d/file${i}`, `content ${i}`);
      put(fs, top, '/counter', String(i));
      if (i === 2) expectReply(fs.handle({ kind: 'Remove', layer: top, path: p('/doomed'), recursive: false, protected: [] }), 'Removed');
    }
    equal(fs.layers().length, 3, 'layers after squashing');
    equal(
      listPaths(fs, top, '/', 9),
      ['/base', '/counter', '/d', '/d/file1', '/d/file2', '/d/file3', '/d/file4', '/d/file5', '/d/file6'],
      'visible tree',
    );
    equal(readText(fs, top, '/counter'), '6', 'latest content');
    equal(readText(fs, top, '/d/file1'), 'content 1', 'oldest content');
    const previous = ids[5] ?? root;
    equal(readText(fs, previous, '/counter'), '5', 'the most recent snapshot is still distinct');
    check(!exists(fs, previous, '/d/file6'), 'and does not show later files');
    const older = ids[4] ?? root;
    equal(readText(fs, older, '/counter'), '4', 'the squashed layer answers to the newest id merged into it');
    expectError(read(fs, root, '/base'), 'LayerNotFound');
    expectError(read(fs, ids[1] ?? root, '/base'), 'LayerNotFound');
    equal(scalar(store, 'SELECT COUNT(*) FROM entries WHERE deleted = 1'), 0, 'tombstones squashed into the root are gone');
    equal(scalar(store, `SELECT COUNT(*) FROM entries WHERE path = '/counter'`), 3, 'one row per remaining layer');
    checkRefcounts(store);
    const rewound = expectReply(fs.handle({ kind: 'Rewind', layer: top, to: older, key: nextKey() }), 'Rewound');
    equal(readText(fs, rewound.opened, '/counter'), '4', 'rewinding to a squashed layer');
  });

  add('squashing never merges a layer that others fork from', () => {
    const { fs, root } = start(makeStore, { ...ROOMY, maxLayerDepth: 3 });
    put(fs, root, '/a', 'root');
    const first = snapshot(fs, root, 's1').opened;
    put(fs, first, '/a', 'first');
    const second = snapshot(fs, first, 's2').opened;
    const side = fork(fs, first, 'side');
    put(fs, side, '/side', 'side');
    put(fs, second, '/a', 'second');
    // root <- first <- second (and side on first): root and first can merge, first cannot go further.
    const third = snapshot(fs, second, 's3').opened;
    equal(readText(fs, side, '/a'), 'first', 'the fork still sees its base');
    equal(readText(fs, first, '/a'), 'first', 'the fork point survives');
    expectError(read(fs, root, '/a'), 'LayerNotFound');
    equal(readText(fs, third, '/a'), 'second', 'the main line is intact');
    // first has two children and stays; second has one, so it merges into third's snapshot.
    put(fs, third, '/a', 'third');
    const fourth = snapshot(fs, third, 's4').opened;
    expectError(read(fs, second, '/a'), 'LayerNotFound');
    equal(readText(fs, third, '/a'), 'third', 'the newer id of the merged pair survives');
    equal(readText(fs, side, '/a'), 'first', 'the fork is still untouched');
    // Now every sealed layer on the main line is a fork point: nothing may be squashed.
    const other = fork(fs, third, 'other');
    put(fs, fourth, '/a', 'fourth');
    const blocked = expectError(fs.handle({ kind: 'Snapshot', layer: fourth, label: 's5', key: nextKey() }), 'LayerHasChildren');
    equal(blocked.layer, first, 'a fork point blocks the squash');
    equal(readText(fs, fourth, '/a'), 'fourth', 'the refused snapshot changed nothing');
    put(fs, fourth, '/still-writable', 'yes');
    equal(readText(fs, other, '/a'), 'third', 'the second fork sees its base');
    equal(fs.layers().map((layer) => layer.id), [first, third, side, fourth, other], 'layers');
  });

  add('identical content is stored once and released when unreferenced', () => {
    const { fs, root, store } = start(makeStore, ROOMY);
    const body = pattern(5 * MAX_CHUNK, 3);
    const writeBinary = (path: string, bytes: Uint8Array): void => {
      expectReply(fs.handle({ kind: 'Write', layer: root, path: p(path), content: binaryPayload(bytes), mode: 'CreateOrOverwrite', protected: [], guard: { kind: 'Unguarded' } }), 'Written');
    };
    writeBinary('/one', body);
    const chunks = distinctChunks(body);
    check(chunks > 2, `the file is cut into chunks (${chunks})`);
    equal(chunkRows(store), chunks, 'chunks for one file');
    writeBinary('/two', body);
    equal(chunkRows(store), chunks, 'a second copy adds no chunk');
    equal(scalar(store, 'SELECT MIN(refcount) FROM chunks'), 2, 'every chunk is referenced twice');
    const changed = body.slice();
    changed[body.length - 5] = (changed[body.length - 5] ?? 0) ^ 1;
    writeBinary('/two', changed);
    equal(chunkRows(store), distinctChunks(body, changed), 'changing the tail adds only the chunks around it');
    check(distinctChunks(body, changed) - chunks <= 2, 'at most two new chunks');
    equal(scalar(store, 'SELECT MAX(refcount) FROM chunks'), 2, 'the shared chunks stay shared');
    checkRefcounts(store);
    expectReply(fs.handle({ kind: 'Remove', layer: root, path: p('/one'), recursive: false, protected: [] }), 'Removed');
    equal(chunkRows(store), distinctChunks(changed), 'chunks after removing one file');
    writeBinary('/two', Uint8Array.of(1, 2, 3));
    equal(chunkRows(store), 1, 'overwriting releases the old chunks');
    expectReply(fs.handle({ kind: 'Remove', layer: root, path: p('/two'), recursive: false, protected: [] }), 'Removed');
    equal(chunkRows(store), 0, 'no file, no chunk');
    equal(scalar(store, 'SELECT COUNT(*) FROM file_chunks'), 0, 'no chunk list rows either');
  });

  add('a copy-on-write change to a large file stores only the chunks around the change', () => {
    const { fs, root, store } = start(makeStore, ROOMY);
    const view = fs.view(root);
    const body = pattern(8 * MAX_CHUNK, 11);
    value(view.create(p('/big'), 0o644));
    value(view.write(p('/big'), 0, body));
    view.commit();
    equal(chunkRows(store), distinctChunks(body), 'chunks');
    const top = snapshot(fs, root, 's').opened;
    const at = 4 * MAX_CHUNK + 10;
    value(fs.view(top).write(p('/big'), at, Uint8Array.of(9, 9, 9)));
    fs.view(top).commit();
    const expected = body.slice();
    expected.set([9, 9, 9], at);
    equal(chunkRows(store), distinctChunks(body, expected), 'only the new chunks are added');
    check(chunkRows(store) - distinctChunks(body) <= 2, 'one or two chunks for a three-byte change');
    equal(stat(fs, top, '/big').content, { kind: 'FileContent', hash: expectedHash(expected) }, 'changed hash');
    equal(stat(fs, root, '/big').content, { kind: 'FileContent', hash: expectedHash(body) }, 'snapshot hash');
    equal(value(fs.view(root).read(p('/big'), at - 2, 6)), body.subarray(at - 2, at + 4), 'snapshot bytes');
    checkRefcounts(store);
  });

  add('inserting a line moves the bytes after it but stores only the chunks around it', () => {
    const { fs, root, store } = start(makeStore, ROOMY);
    const lines: string[] = [];
    for (let i = 0; i < 4000; i++) lines.push(`line ${i}: ${'abcdefghij'.slice(0, i % 10)} ${i * 7919}`);
    const before = lines.join('\n');
    put(fs, root, '/text', before);
    const chunksBefore = chunkRows(store);
    const top = snapshot(fs, root, 's').opened;
    lines.splice(2000, 0, 'an inserted line');
    const after = lines.join('\n');
    put(fs, top, '/text', after);
    equal(chunkRows(store), distinctChunks(utf8Encode(before), utf8Encode(after)), 'chunks of both versions');
    check(chunkRows(store) - chunksBefore <= 3, `${chunkRows(store) - chunksBefore} new chunks for one inserted line`);
    checkRefcounts(store);
  });

  add('SyncFs writes and reads a 5 MB file at offsets within the cache limit', () => {
    const limit = MIB;
    const { fs, root, store } = start(makeStore, { ...ROOMY, pageCacheBytes: limit });
    const view = fs.view(root);
    const size = 5 * MIB + 12345;
    const body = pattern(size, 42);
    const path = p('/big.bin');
    equal(value(view.create(path, 0o600)).size, 0, 'created empty');
    // Written in pieces that do not line up with chunks.
    const piece = 70_001;
    for (let offset = 0; offset < size; offset += piece) {
      const end = Math.min(size, offset + piece);
      equal(value(view.write(path, offset, body.subarray(offset, end))), end, 'size after a write');
    }
    // Read back before anything is committed: unwritten pages must be visible.
    equal(value(view.read(path, size - 100, 1000)), body.subarray(size - 100), 'tail before commit');
    view.commit();
    const info = value(view.stat(path));
    equal([info.size, info.mode], [size, 0o600], 'size and mode');
    equal(info.content, { kind: 'FileContent', hash: expectedHash(body) }, 'content hash');
    for (const [offset, length] of [[0, 10], [MAX_CHUNK - 3, 7], [3 * MAX_CHUNK + 17, 2 * MAX_CHUNK], [size - 5, 5], [size - 5, 500], [size, 10], [size + 10, 10]]) {
      const from = offset ?? 0;
      const want = body.subarray(from, Math.min(size, from + (length ?? 0)));
      equal(value(view.read(path, from, length ?? 0)), want, `read ${length} at ${offset}`);
    }
    // Overwrite a small run, and a run as long as the largest chunk, in place.
    const patch = pattern(1000, 5);
    value(view.write(path, 2 * MAX_CHUNK - 400, patch));
    body.set(patch, 2 * MAX_CHUNK - 400);
    const chunk = pattern(MAX_CHUNK, 6);
    value(view.write(path, 7 * MAX_CHUNK, chunk));
    body.set(chunk, 7 * MAX_CHUNK);
    equal(value(view.read(path, 2 * MAX_CHUNK - 500, 1200)), body.subarray(2 * MAX_CHUNK - 500, 2 * MAX_CHUNK + 700), 'patched bytes');
    equal(value(view.stat(path)).content, { kind: 'FileContent', hash: expectedHash(body) }, 'hash after patches');
    // The same bytes through the typed request.
    const whole = expectReply(read(fs, root, '/big.bin'), 'ReadDone');
    equal(whole.content.bytes, body, 'whole content');
    const stats = fs.cacheStats();
    check(stats.highWaterBytes <= limit, `cache high-water ${stats.highWaterBytes} within ${limit}`);
    check(stats.highWaterBytes > 0, 'the cache was used');
    checkRefcounts(store);
    value(view.remove(path));
    view.commit();
    equal(chunkRows(store), 0, 'chunks after removal');
  });

  add('SyncFs writes past the end fill with zeros and truncate resizes', () => {
    const { fs, root, store } = start(makeStore, { ...ROOMY, pageCacheBytes: 4 * MAX_CHUNK });
    const view = fs.view(root);
    const path = p('/sparse');
    value(view.create(path, 0o644));
    value(view.write(path, 0, Uint8Array.of(1, 2, 3)));
    const far = 3 * MAX_CHUNK + 100;
    equal(value(view.write(path, far, Uint8Array.of(7, 8))), far + 2, 'size after a write past the end');
    const expected = new Uint8Array(far + 2);
    expected.set([1, 2, 3], 0);
    expected.set([7, 8], far);
    equal(value(view.read(path, 0, far + 2)), expected, 'gap reads as zeros');
    equal(value(view.stat(path)).content, { kind: 'FileContent', hash: expectedHash(expected) }, 'hash of the sparse file');
    equal(chunkRows(store), distinctChunks(expected), 'the chunks of the zeros in the gap are stored once');
    check(chunkRows(store) < chunkLengths(CHUNKING, expected).length, 'zeros cut at the maximum make equal chunks');

    equal(value(view.truncate(path, MAX_CHUNK + 10)), MAX_CHUNK + 10, 'shrunk');
    equal(value(view.read(path, 0, far)), expected.subarray(0, MAX_CHUNK + 10), 'content after shrinking');
    equal(value(view.truncate(path, 2 * MAX_CHUNK + 5)), 2 * MAX_CHUNK + 5, 'grown');
    const grown = new Uint8Array(2 * MAX_CHUNK + 5);
    grown.set([1, 2, 3], 0);
    equal(value(view.read(path, 0, far)), grown, 'content after growing');
    equal(value(view.stat(path)).content, { kind: 'FileContent', hash: expectedHash(grown) }, 'hash after resizing');
    equal(value(view.truncate(path, 2)), 2, 'shrunk into the first chunk');
    equal(value(view.write(path, 5, Uint8Array.of(9))), 6, 'write after shrinking');
    equal(value(view.read(path, 0, 100)), Uint8Array.of(1, 2, 0, 0, 0, 9), 'the cut-off bytes do not come back');
    equal(value(view.truncate(path, 0)), 0, 'emptied');
    view.commit();
    equal(chunkRows(store), 0, 'chunks of an empty file');
    equal(value(view.write(path, 0, new Uint8Array(0))), 0, 'an empty write changes nothing');
    checkRefcounts(store);
  });

  add('random SyncFs writes, truncates and snapshots agree with a model', () => {
    const { fs, root, store } = start(makeStore, { ...ROOMY, pageCacheBytes: 4 * MAX_CHUNK });
    let state = 20240601;
    const random = (below: number): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return Math.floor((state / 0x100000000) * below);
    };
    const names = ['/r0', '/r1', '/r2'];
    const model = new Map<string, Uint8Array>();
    let layer = root;
    for (const name of names) {
      value(fs.view(layer).create(p(name), 0o644));
      model.set(name, new Uint8Array(0));
    }
    const maxSize = 5 * MAX_CHUNK;
    // Offsets and sizes cluster around multiples of the largest chunk and the minimum past them, where the mistakes would be.
    const near = (): number =>
      Math.max(0, random(5) * MAX_CHUNK + (random(2) === 0 ? CHUNKING.minBytes : 0) + random(7) - 3 + (random(3) === 0 ? random(MAX_CHUNK) : 0));
    for (let step = 0; step < 160; step++) {
      const name = names[random(names.length)] ?? '/r0';
      const path = p(name);
      const view = fs.view(layer);
      const current = model.get(name) ?? new Uint8Array(0);
      const action = random(10);
      if (action < 5) {
        const offset = Math.min(near(), maxSize - 1);
        const length = Math.min(maxSize - offset, random(4) === 0 ? random(2 * MAX_CHUNK) : random(5000));
        const data = pattern(length, step + 1);
        const expectedSize = length === 0 ? current.length : Math.max(current.length, offset + length);
        equal(value(view.write(path, offset, data)), expectedSize, `step ${step}: size after write`);
        const next = new Uint8Array(expectedSize);
        next.set(current);
        next.set(data, offset);
        model.set(name, next);
      } else if (action < 7) {
        const size = Math.min(near(), maxSize);
        equal(value(view.truncate(path, size)), size, `step ${step}: size after truncate`);
        const next = new Uint8Array(size);
        next.set(current.subarray(0, Math.min(size, current.length)));
        model.set(name, next);
      } else if (action < 8) {
        const offset = near();
        const length = random(MAX_CHUNK + 100);
        const want = current.subarray(Math.min(offset, current.length), Math.min(current.length, offset + length));
        equal(value(view.read(path, offset, length)), want, `step ${step}: read ${length} at ${offset}`);
      } else if (action < 9) {
        const info = value(view.stat(path));
        equal(info.size, current.length, `step ${step}: size`);
        equal(info.content, { kind: 'FileContent', hash: expectedHash(current) }, `step ${step}: hash`);
      } else if (random(3) === 0) {
        layer = snapshot(fs, layer, `step-${step}`).opened;
      } else {
        view.commit();
      }
    }
    fs.commit();
    for (const name of names) {
      const want = model.get(name) ?? new Uint8Array(0);
      equal(expectReply(read(fs, layer, name), 'ReadDone').content.bytes, want, `final content of ${name}`);
      equal(stat(fs, layer, name).content, { kind: 'FileContent', hash: expectedHash(want) }, `final hash of ${name}`);
    }
    check(fs.cacheStats().highWaterBytes <= 4 * MAX_CHUNK, 'the cache stayed within its limit');
    checkRefcounts(store);
  });

  add('SyncFs entry operations', () => {
    const { fs, root } = start(makeStore, { ...ROOMY, maxFileBytes: 1000 });
    const view = fs.view(root);
    const dir = value(view.makeDirectory(p('/d'), 0o700));
    equal([dir.kind, dir.mode], ['Directory', 0o700], 'made directory');
    value(view.create(p('/d/b'), 0o644));
    value(view.create(p('/d/a'), 0o644));
    value(view.write(p('/d/a'), 0, utf8Encode('hello')));
    equal(value(view.list(p('/d'))).map((entry) => [entry.path, entry.size]), [['/d/a', 5], ['/d/b', 0]], 'list');
    syncError(view.create(p('/d/a'), 0o644), 'AlreadyExists');
    syncError(view.create(p('/nope/a'), 0o644), 'NotFound');
    syncError(view.makeDirectory(p('/d'), 0o755), 'AlreadyExists');
    syncError(view.write(p('/nope'), 0, Uint8Array.of(1)), 'NotFound');
    syncError(view.write(p('/d'), 0, Uint8Array.of(1)), 'NotAFile');
    syncError(view.write(p('/d/a'), 999, Uint8Array.of(1, 2)), 'TooLarge');
    syncError(view.truncate(p('/d/a'), 1001), 'TooLarge');
    syncError(view.read(p('/d/a'), -1, 1), 'InvalidRange');
    syncError(view.read(p('/d'), 0, 1), 'NotAFile');
    syncError(view.list(p('/d/a')), 'NotADirectory');
    syncError(view.stat(p('/zz')), 'NotFound');
    syncError(view.remove(p('/d')), 'DirectoryNotEmpty');
    syncError(view.remove(p('/zz')), 'NotFound');
    value(view.setMode(p('/d/a'), 0o755));
    equal(value(view.stat(p('/d/a'))).mode, 0o755, 'mode');
    syncError(view.setMode(p('/zz'), 0o755), 'NotFound');
    // Rename replaces a file, as executors expect of a filesystem.
    value(view.rename(p('/d/a'), p('/d/b')));
    equal(value(view.list(p('/d'))).map((entry) => entry.path), ['/d/b'], 'after rename over a file');
    equal(text(value(view.read(p('/d/b'), 0, 100))), 'hello', 'renamed content');
    value(view.makeDirectory(p('/e'), 0o755));
    syncError(view.rename(p('/d/b'), p('/e')), 'NotAFile');
    syncError(view.rename(p('/e'), p('/d/b')), 'NotADirectory');
    syncError(view.rename(p('/e'), p('/d')), 'DirectoryNotEmpty');
    value(view.rename(p('/d'), p('/e')));
    equal(value(view.list(p('/'))).map((entry) => entry.path), ['/e'], 'after rename over an empty directory');
    equal(text(value(view.read(p('/e/b'), 0, 100))), 'hello', 'content moved with its directory');
    value(view.remove(p('/e/b')));
    value(view.remove(p('/e')));
    equal(value(view.list(p('/'))), [], 'all removed');
    view.commit();
  });

  add('a subtree view names paths from its own root, and a missing parent above that root as its root (7.2)', () => {
    const { fs, root } = start(makeStore, ROOMY);
    const view = subtreeFs(fs.view(root), p('/a/b'));
    // `/a` is missing: the error is about a path above the view, which it may not show.
    const missing = view.makeDirectory(p('/'), 0o755);
    if (missing.ok) fail('made a directory whose parent is missing');
    equal(missing.error, { kind: 'NotFound', path: '/' }, 'the error about the parent above the root');
    for (const directory of ['/a', '/a/b', '/a/b/c']) mkdir(fs, root, directory);
    put(fs, root, '/a/b/c/d', 'inside');
    equal(value(view.stat(p('/c/d'))).path, '/c/d', 'a stat');
    equal(value(view.list(p('/c'))).map((entry) => entry.path), ['/c/d'], 'a listing');
    equal(value(view.stat(p('/'))).path, '/', 'the root');
    const absent = view.stat(p('/c/e'));
    if (absent.ok) fail('found a missing file');
    equal(absent.error, { kind: 'NotFound', path: '/c/e' }, 'an error beneath the root');
  });

  add('the typed requests and SyncFs see each other\'s writes', () => {
    const { fs, root } = start(makeStore, ROOMY);
    const view = fs.view(root);
    put(fs, root, '/a', 'typed');
    equal(text(value(view.read(p('/a'), 0, 100))), 'typed', 'SyncFs reads a typed write');
    value(view.write(p('/a'), 5, utf8Encode(' and sync')));
    // No commit in between: the request must still see the pages being written.
    equal(readText(fs, root, '/a'), 'typed and sync', 'a request reads a SyncFs write');
    const lines = expectReply(grep(fs, root, { base: '/', pattern: 'sync$' }), 'Grepped');
    equal(lines.matches.length, 1, 'and greps it');
  });

  add('S4: committed data is there for a second connection that opens the same database', () => {
    const fixture = start(makeStore, ROOMY);
    const { fs, root } = fixture;
    const body = pattern(MIB + 77, 9);
    mkdir(fs, root, '/d');
    put(fs, root, '/d/typed', 'typed');
    const view = fs.view(root);
    value(view.create(p('/d/sync'), 0o644));
    for (let offset = 0; offset < body.length; offset += 50_000) {
      value(view.write(p('/d/sync'), offset, body.subarray(offset, Math.min(body.length, offset + 50_000))));
    }
    view.commit();
    const top = snapshot(fs, root, 'kept').opened;
    put(fs, top, '/d/later', 'later');
    // The first connection is abandoned here, as a killed process leaves it: never closed.
    const second = fixture.reopen();
    const reopened = WorkspaceFs.open(fixture.optionsFor(second));
    equal(reopened.layers().map((layer) => [layer.id, layer.sealed]), [[root, true], [top, false]], 'layers');
    equal(listPaths(reopened, top, '/', 9), ['/d', '/d/later', '/d/sync', '/d/typed'], 'tree');
    equal(readText(reopened, top, '/d/typed'), 'typed', 'typed write');
    equal(readText(reopened, top, '/d/later'), 'later', 'write after the snapshot');
    equal(value(reopened.view(top).read(p('/d/sync'), 0, body.length + 10)), body, 'SyncFs write');
    equal(stat(reopened, top, '/d/sync').content, { kind: 'FileContent', hash: expectedHash(body) }, 'hash');
    checkRefcounts(second);
    put(reopened, top, '/d/after-restart', 'ok');
    equal(readText(reopened, top, '/d/after-restart'), 'ok', 'the reopened workspace is writable');
  });

  add('create refuses a database that already holds a workspace; open refuses one that does not', () => {
    const backing = makeStore();
    const fixture = start(() => backing, ROOMY);
    let createFailed = false;
    try {
      WorkspaceFs.create(fixture.optionsFor(backing.store));
    } catch {
      createFailed = true;
    }
    check(createFailed, 'create on an existing workspace throws');
    equal(fixture.fs.layers().length, 1, 'and leaves it as it was');
    const empty = makeStore();
    let openFailed = false;
    try {
      WorkspaceFs.open(fixture.optionsFor(empty.store));
    } catch {
      openFailed = true;
    }
    check(openFailed, 'open on an empty database throws');
  });

  add('a retained snapshot thins the older snapshots, keeps the newest, and is done once under its key', () => {
    const { fs, root, store } = start(makeStore, ROOMY);
    // Every snapshot is within the stretch of the one kept before it, so thinning keeps only the oldest older one.
    const retention: Retention = { keepRecent: 2, olderEveryMs: 1_000_000_000, maxBytes: 1_000_000_000 };
    let layer = root;
    const sealed: LayerId[] = [];
    const keys: string[] = [];
    for (let turn = 0; turn < 7; turn++) {
      put(fs, layer, `/f${turn}`, `v${turn}`);
      keys.push(nextKey());
      const reply = retained(fs, layer, retention, keys[turn]);
      sealed.push(reply.sealed);
      layer = reply.opened;
    }
    // The first sealed layer is the base, which is no snapshot to merge.
    equal(
      describe(fs, sealed).map((state) => state.kind),
      [HELD, HELD, 'Compacted', 'Compacted', 'Compacted', HELD, HELD],
      'the oldest older snapshot and the two newest are kept',
    );
    for (let turn = 0; turn < 7; turn++) equal(readText(fs, layer, `/f${turn}`), `v${turn}`, `/f${turn} at the top`);
    const kept = sealed[1] ?? fail('no snapshot');
    equal([exists(fs, kept, '/f1'), exists(fs, kept, '/f2')], [true, false], 'a kept snapshot shows what it held');
    const before = fs.layers().length;
    const again = retained(fs, sealed[6] ?? fail('no snapshot'), retention, keys[6]);
    equal(again, { kind: 'Snapshotted', sealed: sealed[6], opened: layer }, 'asked again, the same answer');
    equal(fs.layers().length, before, 'and nothing more is done');
    equal(scalar(store, 'SELECT COUNT(*) FROM compactions'), 7, 'one compaction recorded for each snapshot');
    equal(scalar(store, 'SELECT SUM(merged) FROM compactions'), 3, 'three snapshots merged in all');
    const rewound = expectReply(fs.handle({ kind: 'Rewind', layer, to: kept, key: nextKey() }), 'Rewound');
    equal([exists(fs, rewound.opened, '/f1'), exists(fs, rewound.opened, '/f2')], [true, false], 'a kept snapshot can be rewound to');
    checkRefcounts(store);
  });

  add('the size bound merges the oldest snapshots and frees the chunks only they held', () => {
    const { fs, root, store } = start(makeStore, ROOMY);
    const size = 4 * MAX_CHUNK;
    const retention: Retention = { keepRecent: 1, olderEveryMs: 0, maxBytes: Math.floor(2.5 * size) };
    let layer = root;
    const sealed: LayerId[] = [];
    const versions: Uint8Array[] = [];
    for (let turn = 0; turn < 7; turn++) {
      const body = pattern(size, 100 + turn);
      versions.push(body);
      expectReply(fs.handle({ kind: 'Write', layer, path: p('/big'), content: binaryPayload(body), mode: 'CreateOrOverwrite', protected: [], guard: { kind: 'Unguarded' } }), 'Written');
      const reply = retained(fs, layer, retention);
      sealed.push(reply.sealed);
      layer = reply.opened;
    }
    const states = describe(fs, sealed);
    equal(
      states.map((state) => state.kind),
      [HELD, 'Compacted', 'Compacted', 'Compacted', 'Compacted', HELD, HELD],
      'the oldest go until what is held fits',
    );
    equal(states[5], { kind: 'Held', bytes: size }, 'a kept snapshot holds its own version');
    equal(
      chunkRows(store),
      distinctChunksWith(CHUNKING, [versions[0] ?? fail('v0'), versions[5] ?? fail('v5'), versions[6] ?? fail('v6')]),
      'only the chunks of the base and the kept snapshots remain',
    );
    equal(value(fs.view(layer).read(p('/big'), 0, size)), versions[6], 'the top shows the newest');
    checkRefcounts(store);
  });

  add('a snapshot another layer forks from is not merged, and each snapshot says what became of it', () => {
    const { fs, root } = start(makeStore, ROOMY);
    const thinAll: Retention = { keepRecent: 1, olderEveryMs: 1_000_000_000, maxBytes: 1_000_000_000 };
    let layer = root;
    const sealed: LayerId[] = [];
    for (let turn = 0; turn < 4; turn++) {
      put(fs, layer, `/f${turn}`, `v${turn}`);
      const reply = retained(fs, layer, thinAll);
      sealed.push(reply.sealed);
      layer = reply.opened;
      if (turn === 2) fork(fs, reply.sealed, 'side');
    }
    // Without the fork, thinning would merge the third snapshot into the fourth.
    equal(describe(fs, sealed).map((state) => state.kind), [HELD, HELD, HELD, HELD], 'the forked-from snapshot stays');
    expectReply(fs.handle({ kind: 'Rewind', layer, to: sealed[2] ?? fail('no snapshot'), key: nextKey() }), 'Rewound');
    equal(describe(fs, [sealed[3] ?? fail('no snapshot')]), [{ kind: 'Gone' }], 'a snapshot a rewind dropped is gone');
    // Past the depth cap, plain snapshots are squashed: that is not retention, and says so.
    const capped = start(makeStore, { ...ROOMY, maxLayerDepth: 3 });
    let top = capped.root;
    const plain: LayerId[] = [];
    for (let turn = 0; turn < 4; turn++) {
      put(capped.fs, top, `/g${turn}`, `w${turn}`);
      const reply = snapshot(capped.fs, top, `plain-${turn}`);
      plain.push(reply.sealed);
      top = reply.opened;
    }
    check(describe(capped.fs, plain).some((state) => state.kind === 'Merged'), 'a layer squashed by the depth cap is merged');
  });

  add('a store chunked with other lengths is chunked again when it is opened', () => {
    const fixture = start(makeStore, ROOMY);
    const { fs, root } = fixture;
    const body = pattern(6 * MAX_CHUNK + 123, 21);
    expectReply(fs.handle({ kind: 'Write', layer: root, path: p('/big'), content: binaryPayload(body), mode: 'Create', protected: [], guard: { kind: 'Unguarded' } }), 'Written');
    put(fs, root, '/small', 'small');
    const top = snapshot(fs, root, 's').opened;
    const changed = body.slice();
    changed[100] = 7;
    expectReply(fs.handle({ kind: 'Write', layer: top, path: p('/big'), content: binaryPayload(changed), mode: 'Overwrite', protected: [], guard: { kind: 'Unguarded' } }), 'Written');
    const other: Chunking = { minBytes: 2048, averageBytes: 8192, maxBytes: 32_768 };
    const second = fixture.reopen();
    const reopened = WorkspaceFs.open({ ...fixture.optionsFor(second), chunking: other });
    equal(value(reopened.view(root).read(p('/big'), 0, body.length)), body, 'the old version');
    equal(value(reopened.view(top).read(p('/big'), 0, body.length)), changed, 'the new version');
    equal(stat(reopened, root, '/big').content, { kind: 'FileContent', hash: expectedHash(body, other) }, 'hash under the new lengths');
    equal(stat(reopened, top, '/big').content, { kind: 'FileContent', hash: expectedHash(changed, other) }, 'hash of the change');
    equal(readText(reopened, top, '/small'), 'small', 'a file of one chunk');
    equal(chunkRows(second), distinctChunksWith(other, [body, changed, utf8Encode('small')]), 'the chunks of the new lengths, shared');
    equal([metaNumber(second, 'chunk_min_bytes'), metaNumber(second, 'chunk_average_bytes'), metaNumber(second, 'chunk_max_bytes')], [2048, 8192, 32_768], 'meta');
    checkRefcounts(second);
  });

  add('a store of layout 3 opens: every file is chunked again and its content hash recomputed', () => {
    const fixture = start(makeStore, ROOMY);
    const old = makeStore();
    const store = old.store;
    for (const statement of VERSION_3_SCHEMA) store.exec(statement);
    store.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', '3'), ('chunk_size', '262144')").run([]);
    store.prepare("INSERT INTO layers (id, public_id, parent_id, sealed, label, created_at) VALUES (1, 'old-root', NULL, 1, 'root', 1)").run([]);
    store.prepare("INSERT INTO layers (id, public_id, parent_id, sealed, label, created_at) VALUES (2, 'old-top', 1, 0, 'top', 2)").run([]);
    store
      .prepare("INSERT INTO entries (layer_id, path, parent, kind, mode, size, mtime, deleted, hash) VALUES (1, '/', '', 'Directory', 493, 0, 1, 0, NULL)")
      .run([]);
    const body = pattern(2 * VERSION_3_CHUNK + 5000, 31);
    const changed = body.slice();
    changed[VERSION_3_CHUNK + 10] = (changed[VERSION_3_CHUNK + 10] ?? 0) ^ 1;
    putVersion3File(store, 1, '/data', body, 'Known');
    putVersion3File(store, 2, '/data', changed, 'Unknown');
    putVersion3File(store, 2, '/note', utf8Encode('a note'), 'Known');
    store.commit();
    const opened = WorkspaceFs.open(fixture.optionsFor(old.reopen()));
    const oldRoot = layerId('old-root');
    const oldTop = layerId('old-top');
    equal(opened.layers().map((layer) => [layer.id, layer.sealed]), [[oldRoot, true], [oldTop, false]], 'layers');
    equal(value(opened.view(oldRoot).read(p('/data'), 0, body.length)), body, 'the old version');
    equal(value(opened.view(oldTop).read(p('/data'), 0, body.length)), changed, 'the new version');
    equal(stat(opened, oldRoot, '/data').content, { kind: 'FileContent', hash: expectedHash(body) }, 'hash recomputed');
    equal(stat(opened, oldTop, '/data').content, { kind: 'FileContent', hash: expectedHash(changed) }, 'hash computed');
    equal(readText(opened, oldTop, '/note'), 'a note', 'a small file');
    put(opened, oldTop, '/after', 'ok');
    const next = snapshot(opened, oldTop, 'after the upgrade');
    equal(readText(opened, next.opened, '/after'), 'ok', 'the upgraded store works');
    // Read back through a connection of its own only once every write is done: on OPFS a second open connection
    // can hold the file's lock, and a write through the first would then be refused as busy.
    const reread = old.reopen();
    equal(chunkRows(reread), distinctChunks(body, changed, utf8Encode('a note'), utf8Encode('ok')), 'the chunks of the new layout, shared');
    equal(scalar(reread, 'SELECT COUNT(*) FROM entry_chunks'), 0, 'nothing is left in the old chunk list');
    equal(metaNumber(reread, 'schema_version'), 4, 'the layout version is raised');
    checkRefcounts(reread);
  });

  add('options are checked when the workspace is made', () => {
    const attempt = (limits: Limits): boolean => {
      try {
        start(makeStore, limits);
      } catch {
        return false;
      }
      return true;
    };
    check(!attempt({ ...ROOMY, pageCacheBytes: 4 * MAX_CHUNK - 1 }), 'a cache smaller than four of the largest chunks is refused');
    check(!attempt({ ...ROOMY, maxLayerDepth: 1 }), 'a layer depth below 2 is refused');
    check(!attempt({ ...ROOMY, maxFileBytes: -1 }), 'a negative file limit is refused');
    check(!attempt({ ...ROOMY, chunking: { ...CHUNKING, averageBytes: 3000 } }), 'an average chunk that is not a power of two is refused');
    check(!attempt({ ...ROOMY, chunking: { ...CHUNKING, minBytes: CHUNKING.maxBytes } }), 'a minimum above the average is refused');
    check(
      attempt({ pageCacheBytes: 4 * MAX_CHUNK, maxFileBytes: 0, maxLayerDepth: 2, chunking: CHUNKING }),
      'the smallest valid options are accepted',
    );
  });

  return cases;
}
