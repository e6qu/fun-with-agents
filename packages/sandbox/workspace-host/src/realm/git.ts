// The workspace's half of the git tools (design 5.1, 24.1). The agent side
// talks to the remote through the egress proxy; everything that touches files
// happens here, through the same synchronous filesystem as everything else:
// a fetched pack is checked and its tree written, and the commit a push sends
// is built from what a directory holds now.
//
// Every request is one filesystem transaction. Nothing is committed until a
// request has done all it does, so a process killed part of the way through
// leaves the layer as it was: a fetched directory is absent or complete.
//
// What a fetched directory came from is recorded beside it, not in it: under
// `/.agent/git`, in the same layer, in the same transaction. A record inside
// the directory would be part of the tree the next push sends, and could
// collide with a file of the repository. The record follows the layer through
// snapshots, forks and merges as installed packages do. It is found by the
// directory's path, so a directory that is moved is no longer known.

import { WorkspacePath, hashText, none, protectedChange, some } from '@fwa/core';
import type { EntryInfo, FsError, LayerId, ProtectedZone, Sha256, SyncFs } from '@fwa/core';
import { encodeJsonBytes, parseJsonBytes } from '@fwa/codec';
import {
  commitMessage,
  createdAfter,
  encodeCommit,
  encodeTree,
  identityProblem,
  indexPack,
  objectHasher,
  objectId,
  ObjectId,
  originRecordCodec,
  packBuilder,
  parseTree,
  planPush,
  treeOfCommit,
  unsafeName,
} from '@fwa/git';
import type { FileMode, GitReply, GitRequest, OriginRecord, PackIndex, RealmFailure, Snapshot, TreeEntry, TreeFile } from '@fwa/git';

/** The part of the workspace filesystem the git requests use. */
interface GitFs {
  readonly view: (layer: LayerId) => SyncFs;
  /** Makes everything written since the last commit durable, together. */
  readonly commit: () => void;
}

/** Where the records of fetched directories live, in every layer. */
export const GIT_RECORDS = '/.agent/git';

const PIECE = 1 << 20;
/** What one tree entry is counted as, beyond its name, against the limit on what a pack unpacks to. */
const ENTRY_BYTES = 28;

type Outcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly failure: RealmFailure };

const fine = <T>(value: T): Outcome<T> => ({ ok: true, value });
const refuse = (failure: RealmFailure): { readonly ok: false; readonly failure: RealmFailure } => ({ ok: false, failure });
const failed = (failure: RealmFailure): GitReply => ({ kind: 'GitFailed', failure });
const filesystem = (error: FsError): RealmFailure => ({ kind: 'Filesystem', error });

function workspacePath(text: string): WorkspacePath {
  const parsed = WorkspacePath.parse(text);
  if (!parsed.ok) throw new Error(`git: ${text} is not a workspace path`);
  return parsed.value;
}

function recordPath(directory: WorkspacePath): WorkspacePath {
  return workspacePath(`${GIT_RECORDS}/${hashText(directory)}.json`);
}

function readAll(view: SyncFs, path: WorkspacePath, size: number): Outcome<Uint8Array> {
  const out = new Uint8Array(size);
  for (let at = 0; at < size; ) {
    const piece = view.read(path, at, Math.min(PIECE, size - at));
    if (!piece.ok) return refuse(filesystem(piece.error));
    if (piece.value.length === 0) return refuse({ kind: 'RecordUnreadable', detail: `${path} is shorter than its size` });
    out.set(piece.value, at);
    at += piece.value.length;
  }
  return fine(out);
}

function readRecord(view: SyncFs, directory: WorkspacePath): Outcome<OriginRecord> {
  const path = recordPath(directory);
  const info = view.stat(path);
  if (!info.ok || info.value.kind !== 'File' || !view.stat(directory).ok) return refuse({ kind: 'NotFetched', directory });
  const bytes = readAll(view, path, info.value.size);
  if (!bytes.ok) return bytes;
  const parsed = parseJsonBytes(originRecordCodec, bytes.value);
  if (!parsed.ok) return refuse({ kind: 'RecordUnreadable', detail: `${parsed.error.path}: expected ${parsed.error.expected}` });
  if (parsed.value.directory !== directory) return refuse({ kind: 'RecordUnreadable', detail: `it is the record of ${parsed.value.directory}` });
  return fine(parsed.value);
}

function writeRecord(view: SyncFs, record: OriginRecord): Outcome<true> {
  for (const directory of ['/.agent', GIT_RECORDS]) {
    const made = view.makeDirectory(workspacePath(directory), 0o755);
    if (!made.ok && made.error.kind !== 'AlreadyExists') return refuse(filesystem(made.error));
  }
  const path = recordPath(record.directory);
  // Written beside its place and moved there, so a record that cannot be written whole leaves the old one as it was.
  const partial = workspacePath(`${path}.partial`);
  const abandon = (error: FsError): Outcome<true> => {
    view.remove(partial);
    return refuse(filesystem(error));
  };
  const created = view.create(partial, 0o644);
  if (!created.ok && created.error.kind !== 'AlreadyExists') return refuse(filesystem(created.error));
  const emptied = view.truncate(partial, 0);
  if (!emptied.ok) return abandon(emptied.error);
  const bytes = encodeJsonBytes(originRecordCodec, record);
  for (let at = 0; at < bytes.length; at += PIECE) {
    const written = view.write(partial, at, bytes.subarray(at, at + PIECE));
    if (!written.ok) return abandon(written.error);
  }
  const placed = view.rename(partial, path);
  return placed.ok ? fine(true) : abandon(placed.error);
}

// --- fetch: a pack becomes a directory ------------------------------------------------

interface PlannedFile {
  readonly path: WorkspacePath;
  readonly relative: string;
  readonly mode: FileMode;
  readonly id: ObjectId;
}

interface Plan {
  readonly tree: ObjectId;
  /** Parents before children. */
  readonly directories: readonly WorkspacePath[];
  readonly files: readonly PlannedFile[];
  readonly submodules: readonly { readonly path: WorkspacePath; readonly relative: string; readonly id: ObjectId }[];
  readonly trees: readonly ObjectId[];
  readonly bytes: number;
}

/**
 * Reads the commit's whole tree and decides every path, before anything is
 * written. The same tree or blob may be named at many paths, so a small pack
 * can describe a very large directory: what is counted against the limit is
 * what would be written, every entry and every file once per path.
 */
function plan(index: PackIndex, commit: ObjectId, directory: WorkspacePath, maxUnpackedBytes: number): Outcome<Plan> {
  const commitObject = index.objects.get(commit);
  const commitBytes = index.kept.get(commit);
  if (commitObject === undefined) return refuse({ kind: 'ObjectMissing', id: commit, neededAs: 'the commit that was asked for' });
  if (commitObject.type !== 'commit' || commitBytes === undefined) return refuse({ kind: 'WrongObjectType', id: commit, expected: 'commit', found: commitObject.type });
  const root = treeOfCommit(commitBytes);
  if (!root.ok) return refuse({ kind: 'MalformedCommit', detail: root.error });

  const directories: WorkspacePath[] = [];
  const files: PlannedFile[] = [];
  const submodules: { path: WorkspacePath; relative: string; id: ObjectId }[] = [];
  const trees = new Set<ObjectId>();
  let bytes = 0;
  const pending: { readonly id: ObjectId; readonly prefix: string }[] = [{ id: root.value, prefix: '' }];
  for (;;) {
    const next = pending.pop();
    if (next === undefined) break;
    const where = next.prefix === '' ? 'the root tree' : `the tree ${next.prefix}`;
    const object = index.objects.get(next.id);
    const content = index.kept.get(next.id);
    if (object === undefined) return refuse({ kind: 'ObjectMissing', id: next.id, neededAs: where });
    if (object.type !== 'tree' || content === undefined) return refuse({ kind: 'WrongObjectType', id: next.id, expected: 'tree', found: object.type });
    const entries = parseTree(content);
    if (!entries.ok) return refuse(entries.error);
    trees.add(next.id);
    for (const entry of entries.value) {
      const relative = `${next.prefix}${entry.name}`;
      bytes += ENTRY_BYTES + entry.name.length;
      const path = WorkspacePath.resolve(directory, relative);
      if (!path.ok || !path.value.startsWith(`${directory}/`)) return refuse({ kind: 'PathNotUsable', path: relative.slice(0, 200), detail: path.ok ? 'it leaves the directory' : path.error.expected });
      if (entry.kind === 'Directory') {
        directories.push(path.value);
        pending.push({ id: entry.id, prefix: `${relative}/` });
      } else if (entry.kind === 'Submodule') {
        submodules.push({ path: path.value, relative, id: entry.id });
      } else {
        const blob = index.objects.get(entry.id);
        if (blob === undefined) return refuse({ kind: 'ObjectMissing', id: entry.id, neededAs: `the file ${relative.slice(0, 200)}` });
        if (blob.type !== 'blob') return refuse({ kind: 'WrongObjectType', id: entry.id, expected: 'blob', found: blob.type });
        bytes += blob.size;
        files.push({ path: path.value, relative, mode: entry.kind, id: entry.id });
      }
      if (bytes > maxUnpackedBytes) return refuse({ kind: 'UnpackedTooLarge', limit: maxUnpackedBytes });
    }
  }
  // Depth first leaves a directory after its children's siblings; by path, a parent always comes first.
  directories.sort();
  return fine({ tree: root.value, directories, files, submodules, trees: [...trees], bytes });
}

function checkout(fs: GitFs, request: Extract<GitRequest, { kind: 'Checkout' }>): GitReply {
  const view = fs.view(request.layer);
  const { directory } = request;
  if (directory === WorkspacePath.root || view.stat(directory).ok) return failed({ kind: 'DirectoryExists', directory });
  const index = indexPack(request.pack, request.limits);
  if (!index.ok) return failed(index.error);
  const planned = plan(index.value, request.commit, directory, request.limits.maxUnpackedBytes);
  if (!planned.ok) return failed(planned.failure);
  const { files, directories, submodules } = planned.value;

  const created: WorkspacePath[] = [];
  const undo = (failure: RealmFailure): GitReply => {
    for (const path of created.reverse()) view.remove(path);
    fs.commit();
    return failed(failure);
  };

  const ancestors: WorkspacePath[] = [];
  for (let up = WorkspacePath.parent(directory); up !== WorkspacePath.root && !view.stat(up).ok; up = WorkspacePath.parent(up)) ancestors.unshift(up);
  for (const path of [...ancestors, directory, ...directories, ...submodules.map((submodule) => submodule.path)]) {
    const made = view.makeDirectory(path, 0o755);
    if (!made.ok) return undo(filesystem(made.error));
    created.push(path);
  }
  const pathsOf = new Map<ObjectId, WorkspacePath[]>();
  for (const file of files) {
    const made = view.create(file.path, file.mode === 'Executable' ? 0o755 : 0o644);
    if (!made.ok) return undo(filesystem(made.error));
    created.push(file.path);
    // Added in place: a list copied for each path took time quadratic in the files that share a content.
    const paths = pathsOf.get(file.id);
    if (paths === undefined) pathsOf.set(file.id, [file.path]);
    else paths.push(file.path);
  }
  let writeFailure: FsError | undefined;
  const read = index.value.read(new Set(pathsOf.keys()), (object, offset, piece) => {
    if (writeFailure !== undefined) return;
    for (const path of pathsOf.get(object.id) ?? []) {
      for (let at = 0; at < piece.length; at += PIECE) {
        // A copy: the piece is the reader's own buffer, and the filesystem may keep what it is given.
        const written = view.write(path, offset + at, piece.slice(at, at + PIECE));
        if (!written.ok) {
          writeFailure = written.error;
          return;
        }
      }
    }
  });
  if (writeFailure !== undefined) return undo(filesystem(writeFailure));
  if (!read.ok) return undo(read.error);

  const recorded: TreeFile[] = [];
  for (const file of files) {
    const info = view.stat(file.path);
    if (!info.ok) return undo(filesystem(info.error));
    if (info.value.content.kind !== 'FileContent') return undo({ kind: 'PathNotUsable', path: file.relative, detail: 'it is not a file' });
    recorded.push({ kind: 'File', path: file.relative, mode: file.mode, id: file.id, content: info.value.content.hash });
  }
  for (const submodule of submodules) recorded.push({ kind: 'Submodule', path: submodule.relative, id: submodule.id });
  const base: Snapshot = { commit: request.commit, tree: planned.value.tree, files: recorded, trees: planned.value.trees };
  const written = writeRecord(view, { directory, remote: request.remote, ref: request.ref, base, pending: none, created: [] });
  if (!written.ok) return undo(written.failure);
  fs.commit();
  return {
    kind: 'CheckedOut',
    commit: request.commit,
    tree: planned.value.tree,
    files: files.length,
    bytes: planned.value.bytes,
    links: files.filter((file) => file.mode === 'Link').map((file) => file.relative),
    submodules: submodules.map((submodule) => submodule.relative),
  };
}

// --- push: a directory becomes a commit ---------------------------------------------------

interface Built {
  readonly tree: ObjectId;
  readonly files: readonly TreeFile[];
  /** Every tree object of the directory, by id. */
  readonly trees: ReadonlyMap<ObjectId, Uint8Array>;
  /** Where the content of each blob can be read. */
  readonly blobs: ReadonlyMap<ObjectId, { readonly path: WorkspacePath; readonly size: number }>;
}

function nameOf(entry: EntryInfo): string {
  return entry.path.slice(entry.path.lastIndexOf('/') + 1);
}

/**
 * The tree the directory holds now. A file whose content the record already
 * knows is not read: the workspace's own content hash says it is unchanged.
 */
function build(view: SyncFs, directory: WorkspacePath, known: readonly Snapshot[]): Outcome<Built> {
  const idOfContent = new Map<Sha256, ObjectId>();
  const links = new Map<string, Sha256>();
  const submodules = new Map<string, ObjectId>();
  for (const snapshot of known) {
    for (const file of snapshot.files) {
      if (file.kind === 'Submodule') submodules.set(file.path, file.id);
      else {
        idOfContent.set(file.content, file.id);
        if (file.mode === 'Link') links.set(file.path, file.content);
      }
    }
  }
  const files: TreeFile[] = [];
  const trees = new Map<ObjectId, Uint8Array>();
  const blobs = new Map<ObjectId, { path: WorkspacePath; size: number }>();

  const hashFile = (entry: EntryInfo): Outcome<ObjectId> => {
    const hasher = objectHasher('blob', entry.size);
    for (let at = 0; at < entry.size; ) {
      const piece = view.read(entry.path, at, Math.min(PIECE, entry.size - at));
      if (!piece.ok) return refuse(filesystem(piece.error));
      if (piece.value.length === 0) return refuse(filesystem({ kind: 'NotFound', path: entry.path }));
      hasher.update(piece.value);
      at += piece.value.length;
    }
    return fine(ObjectId.ofBytes(hasher.digest()));
  };

  const treeOf = (path: WorkspacePath, prefix: string): Outcome<{ readonly id: ObjectId; readonly entries: number }> => {
    const listed = view.list(path);
    if (!listed.ok) return refuse(filesystem(listed.error));
    const entries: TreeEntry[] = [];
    for (const entry of listed.value) {
      const name = nameOf(entry);
      const relative = `${prefix}${name}`;
      const unsafe = unsafeName(name);
      if (unsafe.kind === 'Some') return refuse({ kind: 'UnsafePath', path: relative, reason: unsafe.value });
      if (entry.kind === 'Directory') {
        const submodule = submodules.get(relative);
        if (submodule !== undefined) {
          const inside = view.list(entry.path);
          if (!inside.ok) return refuse(filesystem(inside.error));
          if (inside.value.length > 0) return refuse({ kind: 'SubmoduleChanged', path: relative });
          entries.push({ name, kind: 'Submodule', id: submodule });
          files.push({ kind: 'Submodule', path: relative, id: submodule });
          continue;
        }
        const inner = treeOf(entry.path, `${relative}/`);
        if (!inner.ok) return inner;
        // git has no empty directories.
        if (inner.value.entries > 0) entries.push({ name, kind: 'Directory', id: inner.value.id });
        continue;
      }
      if (entry.content.kind !== 'FileContent') return refuse({ kind: 'UnsafePath', path: relative, reason: 'it is a file without content' });
      const content = entry.content.hash;
      let id = idOfContent.get(content);
      if (id === undefined) {
        const hashed = hashFile(entry);
        if (!hashed.ok) return hashed;
        id = hashed.value;
        idOfContent.set(content, id);
      }
      // A link stays a link only while it is untouched; a file written over one is a file.
      const mode: FileMode = links.get(relative) === content ? 'Link' : (entry.mode & 0o111) !== 0 ? 'Executable' : 'Regular';
      entries.push({ name, kind: mode, id });
      files.push({ kind: 'File', path: relative, mode, id, content });
      if (!blobs.has(id)) blobs.set(id, { path: entry.path, size: entry.size });
    }
    const bytes = encodeTree(entries);
    const id = objectId('tree', bytes);
    // An empty directory is in no tree, so its own tree is not an object of the commit. An empty root is.
    if (entries.length > 0 || prefix === '') trees.set(id, bytes);
    return fine({ id, entries: entries.length });
  };

  const root = treeOf(directory, '');
  if (!root.ok) return root;
  return fine({ tree: root.value.id, files, trees, blobs });
}

/**
 * The first file a commit of `files` on top of `parent` would add, change or
 * remove inside a read-only zone (18.4, 30.1), as a failure; none when there is
 * none. The filesystem refuses such a change when it is made; this is the
 * backstop, so that a push never carries one.
 */
function protectedInCommit(directory: WorkspacePath, zones: readonly ProtectedZone[], parent: Snapshot, files: readonly TreeFile[]): RealmFailure | undefined {
  if (zones.length === 0) return undefined;
  const key = (file: TreeFile): string => (file.kind === 'File' ? `${file.mode} ${file.id}` : `submodule ${file.id}`);
  const before = new Map(parent.files.map((file) => [file.path, key(file)]));
  const after = new Map(files.map((file) => [file.path, key(file)]));
  // A file the parent does not have is added: where a zone lets the agent only add files, that is allowed.
  const changed: (readonly [string, 'File' | 'NewFile'])[] = [...after].filter(([path, value]) => before.get(path) !== value).map(([path]) => [path, before.has(path) ? 'File' : 'NewFile'] as const);
  for (const path of before.keys()) if (!after.has(path)) changed.push([path, 'File']);
  for (const [relative, reach] of changed) {
    const full = WorkspacePath.parse(`${directory}/${relative}`);
    // The tree's own paths were checked as it was built; one that does not parse here is refused, not let through.
    if (!full.ok) return { kind: 'PathNotUsable', path: relative.slice(0, 200), detail: full.error.expected };
    const found = protectedChange(zones, full.value, reach);
    if (found.kind === 'Some') return { kind: 'Filesystem', error: { kind: 'ProtectedPath', ...found.value } };
  }
  return undefined;
}

function prepare(fs: GitFs, request: Extract<GitRequest, { kind: 'Prepare' }>): GitReply {
  const view = fs.view(request.layer);
  const record = readRecord(view, request.directory);
  if (!record.ok) return failed(record.failure);
  const message = commitMessage(request.message);
  if (!message.ok) return failed({ kind: 'InvalidMessage', detail: message.error });
  const identity = identityProblem(request.author);
  if (identity.kind === 'Some') return failed({ kind: 'InvalidMessage', detail: `the author cannot be written in a commit: ${identity.value}` });

  const pending = record.value.pending;
  const built = build(view, request.directory, pending.kind === 'Some' ? [record.value.base, pending.value.snapshot] : [record.value.base]);
  if (!built.ok) return failed(built.failure);
  const planned = planPush(record.value, { branch: request.branch, message: message.value, author: request.author, remoteBranch: request.remoteBranch, tree: built.value.tree });
  if (!planned.ok) return failed(planned.error);

  if (planned.value.kind === 'AlreadyPushed') {
    const settled = writeRecord(view, { ...record.value, base: planned.value.base, pending: none, created: planned.value.created });
    if (!settled.ok) return failed(settled.failure);
    fs.commit();
    return { kind: 'AlreadyPushed', commit: planned.value.base.commit };
  }

  const { parent, reuse } = planned.value;
  const guarded = protectedInCommit(request.directory, request.protected, parent, built.value.files);
  if (guarded !== undefined) return failed(guarded);
  // A commit made for this same push before is made again exactly, with the time it had then.
  const seconds = reuse.kind === 'Some' ? reuse.value.seconds : Math.floor(request.at / 1000);
  const commitBytes = encodeCommit({ tree: built.value.tree, parents: [parent.commit], author: request.author, committer: request.author, seconds, message: message.value });
  const commit = objectId('commit', commitBytes);

  // The remote has the parent's tree; everything else of the new tree is sent.
  const remoteHas = new Set<ObjectId>(parent.trees);
  for (const file of parent.files) remoteHas.add(file.id);
  const pack = packBuilder();
  let objects = 1;
  pack.add('commit', commitBytes);
  for (const [id, bytes] of built.value.trees) {
    if (remoteHas.has(id)) continue;
    pack.add('tree', bytes);
    objects += 1;
  }
  for (const [id, blob] of built.value.blobs) {
    if (remoteHas.has(id)) continue;
    if (pack.size() + blob.size > request.maxPackBytes) return failed({ kind: 'PackTooLarge', limit: request.maxPackBytes });
    const content = readAll(view, blob.path, blob.size);
    if (!content.ok) return failed(content.failure);
    pack.add('blob', content.value);
    objects += 1;
  }
  if (pack.size() > request.maxPackBytes) return failed({ kind: 'PackTooLarge', limit: request.maxPackBytes });

  const snapshot: Snapshot = { commit, tree: built.value.tree, files: built.value.files, trees: [...built.value.trees.keys()] };
  // Durable before anything is sent: if the answer to the push is lost, this is how the next try knows the commit.
  const creates = planned.value.expected.kind === 'None';
  const noted = writeRecord(view, { ...record.value, base: parent, created: planned.value.created, pending: some({ branch: request.branch, message: message.value, author: request.author, seconds, snapshot, creates }) });
  if (!noted.ok) return failed(noted.failure);
  fs.commit();
  return { kind: 'Prepared', commit, expected: planned.value.expected, pack: pack.finish(), objects };
}

function settle(fs: GitFs, request: Extract<GitRequest, { kind: 'Settle' }>): GitReply {
  const view = fs.view(request.layer);
  const record = readRecord(view, request.directory);
  if (!record.ok) return failed(record.failure);
  const pending = record.value.pending;
  if (pending.kind === 'Some' && pending.value.snapshot.commit === request.commit) {
    const written = writeRecord(view, { ...record.value, base: pending.value.snapshot, pending: none, created: createdAfter(record.value, pending.value) });
    if (!written.ok) return failed(written.failure);
    fs.commit();
    return { kind: 'Settled' };
  }
  return record.value.base.commit === request.commit ? { kind: 'Settled' } : failed({ kind: 'NothingPending', commit: request.commit });
}

/** Performs one git request against the filesystem. Synchronous, so nothing else runs part of the way through it. */
export function handleGit(fs: GitFs, request: GitRequest): GitReply {
  switch (request.kind) {
    case 'Checkout':
      return checkout(fs, request);
    case 'Origin': {
      const record = readRecord(fs.view(request.layer), request.directory);
      return record.ok ? { kind: 'OriginFound', remote: record.value.remote, ref: record.value.ref, commit: record.value.base.commit } : failed(record.failure);
    }
    case 'Prepare':
      return prepare(fs, request);
    case 'Settle':
      return settle(fs, request);
  }
}
