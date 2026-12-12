// The workspace's half of the git tools (design 5.1, 24.1): a fetched pack
// becomes a directory, a directory becomes the commit a push sends, and
// neither is ever left half done. The system's git is run here only to make
// the repositories and packs these tests read and to check what was written;
// see packages/agent/tools/test/support/git-remote.ts. The code under test runs none.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { LayerId, Millis, WorkspacePath, concatBytes, none, some, utf8Decode, utf8Encode } from '@fwa/core';
import type { Option, ProtectedZone, SyncFs } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import { ObjectId, describeRealmFailure, gitReplyCodec, gitRequestCodec, objectId } from '@fwa/git';
import type { GitReply, GitRequest, PackLimits } from '@fwa/git';
import { WorkspaceFs } from '../src/index.ts';
import { GIT_RECORDS, handleGit } from '../src/realm/git.ts';
import { openNodeBlockStore } from '../src/fs/node-store.ts';
import { git, gitText, rawDelta, rawPack, repository } from '../../../agent/tools/test/support/git-remote.ts';
import type { RawEntry, Repository } from '../../../agent/tools/test/support/git-remote.ts';

const directories: string[] = [];

function temp(): string {
  const directory = mkdtempSync(join(tmpdir(), 'fwa-git-realm-'));
  directories.push(directory);
  return directory;
}

after(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

const LIMITS: PackLimits = { maxObjectBytes: 1 << 22, maxUnpackedBytes: 1 << 24, maxDeltaDepth: 50 };
const REMOTE = 'https://git.fixture.example/team/project.git';
const AUTHOR = { name: 'Agent Under Test', email: 'agent@fixture.example' };
const SUBMODULE = '1234567890abcdef1234567890abcdef12345678';

function path(text: string): WorkspacePath {
  if (WorkspacePath.is(text)) return text;
  throw new Error(`not a path: ${text}`);
}

function id(text: string): ObjectId {
  const parsed = ObjectId.parse(text);
  if (!parsed.ok) throw new Error(`not an object id: ${text}`);
  return parsed.value;
}

function millis(value: number): Millis {
  if (Millis.is(value)) return value;
  throw new Error('not a time');
}

interface Workspace {
  readonly fs: WorkspaceFs;
  readonly root: LayerId;
  readonly view: SyncFs;
  readonly file: string;
}

function fsOptions(file: string, maxFileBytes: number) {
  let layers = 0;
  let clock = 1_800_000_000_000;
  return {
    store: openNodeBlockStore(file),
    now: () => millis((clock += 1)),
    newLayerId: () => {
      layers += 1;
      const layer = `K${layers}`;
      if (LayerId.is(layer)) return layer;
      throw new Error('bad layer id');
    },
    pageCacheBytes: 1024 * 1024,
    maxFileBytes,
    maxLayerDepth: 8,
    chunking: { minBytes: 16_384, averageBytes: 65_536, maxBytes: 262_144 },
  };
}

function workspace(maxFileBytes = 64 * 1024 * 1024): Workspace {
  const file = join(temp(), 'workspace.db');
  const { fs, root } = WorkspaceFs.create(fsOptions(file, maxFileBytes));
  return { fs, root, view: fs.view(root), file };
}

function reopened(file: string): Workspace {
  const fs = WorkspaceFs.open(fsOptions(file, 64 * 1024 * 1024));
  const root = fs.layers()[0]?.id;
  if (root === undefined) throw new Error('no layers');
  return { fs, root, view: fs.view(root), file };
}

function readText(view: SyncFs, file: string): string {
  const info = view.stat(path(file));
  if (!info.ok) throw new Error(`${file}: ${info.error.kind}`);
  const bytes = view.read(path(file), 0, info.value.size);
  if (!bytes.ok) throw new Error(`${file}: ${bytes.error.kind}`);
  const decoded = utf8Decode(bytes.value);
  return decoded.kind === 'Text' ? decoded.text : '<binary>';
}

function writeText(view: SyncFs, file: string, content: string, mode = 0o644): void {
  const created = view.create(path(file), mode);
  if (!created.ok && created.error.kind !== 'AlreadyExists') throw new Error(`${file}: ${created.error.kind}`);
  assert.ok(view.truncate(path(file), 0).ok);
  assert.ok(view.write(path(file), 0, utf8Encode(content)).ok);
}

/** Every file under `directory`, relative to it, sorted. */
function filesUnder(view: SyncFs, directory: string): string[] {
  const out: string[] = [];
  const walk = (at: string): void => {
    const listed = view.list(path(at));
    if (!listed.ok) throw new Error(`${at}: ${listed.error.kind}`);
    for (const entry of listed.value) {
      if (entry.kind === 'Directory') walk(entry.path);
      else out.push(entry.path.slice(directory.length + 1));
    }
  };
  walk(directory);
  return out.sort();
}

/** The pack of everything reachable from `commit`, as git writes it. */
function packOf(repo: Repository, commit: string, args: readonly string[] = []): Uint8Array {
  return git(repo.work, ['pack-objects', '--revs', '--stdout', '--quiet', ...args], utf8Encode(`${commit}\n`));
}

function checkout(ws: Workspace, directory: string, pack: Uint8Array, commit: string, limits: PackLimits = LIMITS): GitReply {
  return handleGit(ws.fs, { kind: 'Checkout', layer: ws.root, directory: path(directory), remote: REMOTE, ref: { kind: 'Branch', name: 'main' }, commit: id(commit), pack, limits });
}

function prepare(ws: Workspace, directory: string, over: Partial<Extract<GitRequest, { kind: 'Prepare' }>> = {}): GitReply {
  return handleGit(ws.fs, {
    kind: 'Prepare',
    layer: ws.root,
    directory: path(directory),
    branch: 'agent/work',
    remoteBranch: none,
    message: 'Change the fixture',
    author: AUTHOR,
    at: millis(1_750_000_000_123),
    maxPackBytes: 1 << 24,
    protected: [],
    ...over,
  });
}

function refusal(reply: GitReply): string {
  assert.equal(reply.kind, 'GitFailed', JSON.stringify(reply).slice(0, 300));
  return reply.kind === 'GitFailed' ? reply.failure.kind : '';
}

/** A repository with every kind of entry a tree can hold. */
function fixture(): { repo: Repository; commit: string } {
  const repo = repository(temp());
  repo.write('README.md', '# Fixture\n');
  repo.writeExecutable('bin/run.sh', '#!/bin/sh\necho run\n');
  repo.write('docs/deep/a/b.txt', 'deep\n');
  repo.write('empty', '');
  repo.write('data.bin', Uint8Array.from({ length: 70_000 }, (_unused, index) => (index * 31 + (index >>> 8)) % 256));
  symlinkSync('README.md', join(repo.work, 'link'));
  git(repo.work, ['add', '--all']);
  // A submodule entry, without the submodule: only the commit it names is in the tree.
  git(repo.work, ['update-index', '--add', '--cacheinfo', `160000,${SUBMODULE},vendor/lib`]);
  git(repo.work, ['commit', '--quiet', '-m', 'fixture']);
  return { repo, commit: gitText(repo.work, ['rev-parse', 'HEAD']) };
}

test('24.1 fetch: the tree is written with its files, modes, links as files and submodules as empty directories, and its origin is recorded', () => {
  const { repo, commit } = fixture();
  const ws = workspace();
  const reply = checkout(ws, '/workspace/project', packOf(repo, commit), commit);
  assert.equal(reply.kind, 'CheckedOut', JSON.stringify(reply));
  if (reply.kind !== 'CheckedOut') return;
  assert.equal(reply.commit, commit);
  assert.equal(reply.tree, gitText(repo.work, ['rev-parse', `${commit}^{tree}`]));
  assert.deepEqual(reply.links, ['link']);
  assert.deepEqual(reply.submodules, ['vendor/lib']);
  assert.equal(reply.files, 6);

  const view = ws.view;
  assert.deepEqual(filesUnder(view, '/workspace/project'), ['README.md', 'bin/run.sh', 'data.bin', 'docs/deep/a/b.txt', 'empty', 'link']);
  for (const file of ['README.md', 'bin/run.sh', 'docs/deep/a/b.txt', 'empty', 'data.bin']) {
    const info = view.stat(path(`/workspace/project/${file}`));
    assert.ok(info.ok);
    const bytes = view.read(path(`/workspace/project/${file}`), 0, info.value.size + 1);
    assert.ok(bytes.ok);
    assert.deepEqual(bytes.value, git(repo.work, ['cat-file', 'blob', `${commit}:${file}`]), file);
    assert.equal((info.value.mode & 0o111) !== 0, file === 'bin/run.sh', `${file} is executable only if it was`);
  }
  // A link is a file that holds its target; nothing in the workspace points outside the directory.
  assert.equal(readText(view, '/workspace/project/link'), 'README.md');
  const submodule = view.list(path('/workspace/project/vendor/lib'));
  assert.ok(submodule.ok);
  assert.deepEqual(submodule.value, []);
  // No git metadata is inside the directory.
  assert.equal(view.stat(path('/workspace/project/.git')).ok, false);

  const origin = handleGit(ws.fs, { kind: 'Origin', layer: ws.root, directory: path('/workspace/project') });
  assert.deepEqual(origin, { kind: 'OriginFound', remote: REMOTE, ref: { kind: 'Branch', name: 'main' }, commit });
  const records = view.list(path(GIT_RECORDS));
  assert.ok(records.ok);
  assert.equal(records.value.length, 1);
});

test('24.1 fetch: packs with offset deltas and with reference deltas give the same directory', () => {
  const repo = repository(temp());
  const lines = Array.from({ length: 3000 }, (_unused, index) => `line ${index} of a file long enough to be worth storing as a delta`);
  repo.write('a.txt', `${lines.join('\n')}\n`);
  repo.write('b.txt', `${lines.join('\n')}\nwith one more line\n`);
  repo.write('c.txt', `a first line\n${lines.join('\n')}\n`);
  const commit = repo.commit('alike');
  for (const args of [['--delta-base-offset'], []]) {
    const pack = packOf(repo, commit, ['--window=10', '--depth=10', ...args]);
    const ws = workspace();
    const reply = checkout(ws, '/project', pack, commit);
    assert.equal(reply.kind, 'CheckedOut');
    for (const file of ['a.txt', 'b.txt', 'c.txt']) assert.equal(readText(ws.view, `/project/${file}`), gitText(repo.work, ['cat-file', 'blob', `${commit}:${file}`]) + '\n');
  }
  // The two packs are what they are meant to be: one has deltas by offset, the other by id.
  const verify = (args: readonly string[]): string => {
    const directory = temp();
    writeFileSync(join(directory, 'p.pack'), packOf(repo, commit, ['--window=10', '--depth=10', ...args]));
    git(directory, ['index-pack', 'p.pack']);
    return gitText(directory, ['verify-pack', '-v', 'p.idx']);
  };
  assert.match(verify(['--delta-base-offset']), /chain length = 1/);
  assert.match(verify([]), /chain length = 1/);
});

test('24.1 fetch: a directory that exists is not written into', () => {
  const { repo, commit } = fixture();
  const ws = workspace();
  assert.ok(ws.view.makeDirectory(path('/taken'), 0o755).ok);
  writeText(ws.view, '/taken/mine.txt', 'mine');
  assert.equal(refusal(checkout(ws, '/taken', packOf(repo, commit), commit)), 'DirectoryExists');
  assert.equal(refusal(checkout(ws, '/taken/mine.txt', packOf(repo, commit), commit)), 'DirectoryExists');
  assert.equal(refusal(checkout(ws, '/', packOf(repo, commit), commit)), 'DirectoryExists');
  assert.deepEqual(filesUnder(ws.view, '/taken'), ['mine.txt']);
});

// --- hostile input ---------------------------------------------------------------------

const BLOB = utf8Encode('content\n');

function treeBytes(entries: readonly (readonly [mode: string, name: string | Uint8Array, id: string])[]): Uint8Array {
  return concatBytes(entries.flatMap(([mode, name, object]) => [utf8Encode(`${mode} `), typeof name === 'string' ? utf8Encode(name) : name, Uint8Array.of(0), Uint8Array.from(Buffer.from(object, 'hex'))]));
}

function commitBytes(tree: string): Uint8Array {
  return utf8Encode(`tree ${tree}\nauthor A <a@fixture.example> 1700000000 +0000\ncommitter A <a@fixture.example> 1700000000 +0000\n\nhostile\n`);
}

/** A pack of a commit, its root tree and whatever else is given. Returns the pack and the commit's id. */
function forged(root: Uint8Array, others: readonly RawEntry[] = [{ kind: 'Whole', type: 'blob', content: BLOB }]): { pack: Uint8Array; commit: string } {
  const commit = commitBytes(objectId('tree', root));
  return { pack: rawPack([{ kind: 'Whole', type: 'commit', content: commit }, { kind: 'Whole', type: 'tree', content: root }, ...others]), commit: objectId('commit', commit) };
}

/** Checks that the request was refused with `kind` and left nothing: no directory, no parent made for it, no record. */
function refusedCleanly(ws: Workspace, reply: GitReply, kind: string, label: string): void {
  assert.equal(refusal(reply), kind, label);
  assert.equal(ws.view.stat(path('/into')).ok, false, `${label}: nothing was left behind`);
  assert.equal(ws.view.stat(path(GIT_RECORDS)).ok, false, `${label}: no record was left behind`);
}

test('24.1 hostile input: a tree entry named .git, a dot segment, or holding a slash or a NUL is refused, and nothing is written', () => {
  const blob = objectId('blob', BLOB);
  const inner = treeBytes([['100644', 'config', blob]]);
  const cases: readonly (readonly [string, Uint8Array, string, RawEntry[]?])[] = [
    ['a file named .git', treeBytes([['100644', '.git', blob]]), 'UnsafeName'],
    ['a directory named .git', treeBytes([['40000', '.git', objectId('tree', inner)]]), 'UnsafeName', [{ kind: 'Whole', type: 'tree', content: inner }, { kind: 'Whole', type: 'blob', content: BLOB }]],
    ['.GIT in another case', treeBytes([['100644', '.GiT', blob]]), 'UnsafeName'],
    ['a parent segment', treeBytes([['100644', '..', blob]]), 'UnsafeName'],
    ['a directory named ..', treeBytes([['40000', '..', objectId('tree', inner)]]), 'UnsafeName', [{ kind: 'Whole', type: 'tree', content: inner }, { kind: 'Whole', type: 'blob', content: BLOB }]],
    ['a current segment', treeBytes([['100644', '.', blob]]), 'UnsafeName'],
    ['a name with a slash', treeBytes([['100644', 'a/b', blob]]), 'UnsafeName'],
    ['a path that climbs out', treeBytes([['100644', '../../etc/passwd', blob]]), 'UnsafeName'],
    ['an absolute path', treeBytes([['100644', '/etc/passwd', blob]]), 'UnsafeName'],
    ['an empty name', treeBytes([['100644', '', blob]]), 'UnsafeName'],
    // A NUL ends a name in a tree, so one inside a name leaves an entry that does not parse.
    ['a name with a NUL', treeBytes([['100644', Uint8Array.of(0x61, 0, 0x62), blob]]), 'MalformedTree'],
    ['a name that is not UTF-8', treeBytes([['100644', Uint8Array.of(0x61, 0xff, 0x62), blob]]), 'UnsafeName'],
    ['a name twice', treeBytes([['100644', 'a', blob], ['100644', 'a', blob]]), 'MalformedTree'],
    ['a mode git does not have', treeBytes([['100666', 'a', blob]]), 'UnknownMode'],
    ['a name longer than a path segment may be', treeBytes([['100644', 'x'.repeat(300), blob]]), 'PathNotUsable'],
  ];
  for (const [label, root, kind, others] of cases) {
    const ws = workspace();
    const { pack, commit } = forged(root, others);
    refusedCleanly(ws, checkout(ws, '/into/project', pack, commit), kind, label);
  }
});

test('24.1 hostile input: a wrong checksum, an object that is not what its id says, and objects that are missing or of the wrong type are refused', () => {
  const blob = objectId('blob', BLOB);
  const root = treeBytes([['100644', 'file.txt', blob]]);

  const good = forged(root);
  const ok = workspace();
  assert.equal(checkout(ok, '/into/project', good.pack, good.commit).kind, 'CheckedOut', 'the honest form of these packs is accepted');

  const damaged = good.pack.slice();
  damaged[damaged.length - 1] = (damaged[damaged.length - 1] ?? 0) ^ 1;
  let ws = workspace();
  refusedCleanly(ws, checkout(ws, '/into/project', damaged, good.commit), 'PackChecksumMismatch', 'a wrong checksum');

  // The tree names the blob "content"; the pack holds other bytes in its place. Their id is their own, so the named one is absent.
  const swapped = forged(root, [{ kind: 'Whole', type: 'blob', content: utf8Encode('evil\n') }]);
  ws = workspace();
  const reply = checkout(ws, '/into/project', swapped.pack, swapped.commit);
  refusedCleanly(ws, reply, 'ObjectMissing', 'content that does not match the id');
  assert.deepEqual(reply.kind === 'GitFailed' && reply.failure, { kind: 'ObjectMissing', id: blob, neededAs: 'the file file.txt' });

  ws = workspace();
  refusedCleanly(ws, checkout(ws, '/into/project', good.pack, 'a'.repeat(40)), 'ObjectMissing', 'a commit that is not in the pack');
  ws = workspace();
  refusedCleanly(ws, checkout(ws, '/into/project', good.pack, blob), 'WrongObjectType', 'a blob asked for as a commit');
  const blobAsTree = forged(treeBytes([['40000', 'dir', blob]]));
  ws = workspace();
  refusedCleanly(ws, checkout(ws, '/into/project', blobAsTree.pack, blobAsTree.commit), 'WrongObjectType', 'a blob named as a directory');
  const treeAsBlob = forged(treeBytes([['100644', 'file', objectId('tree', new Uint8Array(0))]]), [{ kind: 'Whole', type: 'tree', content: new Uint8Array(0) }]);
  ws = workspace();
  refusedCleanly(ws, checkout(ws, '/into/project', treeAsBlob.pack, treeAsBlob.commit), 'WrongObjectType', 'a tree named as a file');
  const noTree = rawPack([{ kind: 'Whole', type: 'commit', content: commitBytes(objectId('tree', root)) }]);
  ws = workspace();
  refusedCleanly(ws, checkout(ws, '/into/project', noTree, objectId('commit', commitBytes(objectId('tree', root)))), 'ObjectMissing', 'a commit without its tree');
  const noHeader = utf8Encode('author A <a@fixture.example> 1 +0000\n\nno tree\n');
  ws = workspace();
  refusedCleanly(ws, checkout(ws, '/into/project', rawPack([{ kind: 'Whole', type: 'commit', content: noHeader }]), objectId('commit', noHeader)), 'MalformedCommit', 'a commit that names no tree');
});

test('24.1 hostile input: a delta that reads outside its base, and a chain of deltas deeper than the bound, are refused', () => {
  const blob = objectId('blob', BLOB);
  const root = treeBytes([['100644', 'file.txt', blob]]);
  const previous = (offsets: readonly number[], offset: number): number => offset - (offsets[offsets.length - 2] ?? 0);
  // Copy 64 bytes from offset 0 of a base that has 8.
  const outside = forged(root, [{ kind: 'Whole', type: 'blob', content: BLOB }, { kind: 'OffsetDelta', back: previous, delta: rawDelta(BLOB.length, 64, [0x80 | 0x10, 64]) }]);
  let ws = workspace();
  refusedCleanly(ws, checkout(ws, '/into/project', outside.pack, outside.commit), 'DeltaInvalid', 'a delta that reads outside its base');

  // Each delta copies its whole base and adds a byte.
  const chain = (length: number): RawEntry[] => [
    { kind: 'Whole', type: 'blob', content: BLOB },
    ...Array.from({ length }, (_unused, index): RawEntry => ({ kind: 'OffsetDelta', back: previous, delta: rawDelta(BLOB.length + index, BLOB.length + index + 1, [0x80 | 0x10, BLOB.length + index, 1, 0x2b]) })),
  ];
  const shallow = { ...LIMITS, maxDeltaDepth: 4 };
  const atBound = forged(root, chain(4));
  ws = workspace();
  assert.equal(checkout(ws, '/into/project', atBound.pack, atBound.commit, shallow).kind, 'CheckedOut');
  const tooDeep = forged(root, chain(5));
  ws = workspace();
  const reply = checkout(ws, '/into/project', tooDeep.pack, tooDeep.commit, shallow);
  refusedCleanly(ws, reply, 'DeltaTooDeep', 'a chain one deeper than the bound');
});

test('24.1 hostile input: a zlib bomb, a large object and a small tree that names a great deal are refused before they are written', () => {
  const zeros = new Uint8Array(3_000_000);
  const blob = objectId('blob', BLOB);
  const root = treeBytes([['100644', 'file.txt', blob]]);

  // A megabyte of pack that declares little and inflates to a great deal.
  const lying = forged(root, [{ kind: 'Whole', type: 'blob', content: BLOB }, { kind: 'Whole', type: 'blob', content: zeros, declaredSize: 100 }]);
  assert.ok(lying.pack.length < 10_000);
  let ws = workspace();
  refusedCleanly(ws, checkout(ws, '/into/project', lying.pack, lying.commit), 'MalformedPack', 'an object that inflates to more than it declares');

  const large = forged(treeBytes([['100644', 'big', objectId('blob', new Uint8Array(5_000_000))]]), [{ kind: 'Whole', type: 'blob', content: new Uint8Array(5_000_000) }]);
  ws = workspace();
  refusedCleanly(ws, checkout(ws, '/into/project', large.pack, large.commit), 'ObjectTooLarge', 'an object larger than a file may be');

  const many = forged(root, [{ kind: 'Whole', type: 'blob', content: BLOB }, ...Array.from({ length: 8 }, (_unused, index): RawEntry => ({ kind: 'Whole', type: 'blob', content: zeros.subarray(index) }))]);
  ws = workspace();
  refusedCleanly(ws, checkout(ws, '/into/project', many.pack, many.commit), 'UnpackedTooLarge', 'objects that together unpack to too much');

  // One 3 MB blob, named at 10 paths in each of 10 directories that are all the same tree: 3 MB of objects, 300 MB of files.
  const big = objectId('blob', zeros);
  const leaf = treeBytes(Array.from({ length: 10 }, (_unused, index) => ['100644', `f${index}`, big] as const));
  const fan = treeBytes(Array.from({ length: 10 }, (_unused, index) => ['40000', `d${index}`, objectId('tree', leaf)] as const));
  const bomb = forged(fan, [{ kind: 'Whole', type: 'tree', content: leaf }, { kind: 'Whole', type: 'blob', content: zeros }]);
  assert.ok(bomb.pack.length < 10_000);
  ws = workspace();
  refusedCleanly(ws, checkout(ws, '/into/project', bomb.pack, bomb.commit), 'UnpackedTooLarge', 'a tree that names one blob at many paths');
});

test('24.1 fetch: a file the workspace will not hold fails the whole fetch, and what was written is taken back', () => {
  const { repo, commit } = fixture();
  // The workspace allows files of 50 000 bytes; the limits given allow more, and data.bin has 70 000.
  const ws = workspace(50_000);
  const reply = checkout(ws, '/into/project', packOf(repo, commit), commit);
  refusedCleanly(ws, reply, 'Filesystem', 'a file over the workspace limit');
  assert.equal(ws.view.stat(path('/into')).ok, false);
  // The same workspace takes a fetch that fits.
  const small = repository(temp());
  small.write('a.txt', 'a\n');
  const next = small.commit('small');
  assert.equal(checkout(ws, '/into/project', packOf(small, next), next).kind, 'CheckedOut');
});

// --- push --------------------------------------------------------------------------------

/** Puts a pack's objects into the repository, as a remote that received it would. */
function receive(repo: Repository, pack: Uint8Array, branch: string, commit: string): void {
  git(repo.work, ['unpack-objects', '-q', '--strict'], pack);
  git(repo.work, ['update-ref', `refs/heads/${branch}`, commit]);
  git(repo.work, ['fsck', '--strict', '--no-dangling']);
}

function fetched(): { repo: Repository; commit: string; ws: Workspace } {
  const { repo, commit } = fixture();
  const ws = workspace();
  assert.equal(checkout(ws, '/workspace/project', packOf(repo, commit), commit).kind, 'CheckedOut');
  return { repo, commit, ws };
}

function prepared(reply: GitReply): Extract<GitReply, { kind: 'Prepared' }> {
  if (reply.kind !== 'Prepared') throw new Error(`expected a prepared push, got ${JSON.stringify(reply).slice(0, 300)}`);
  return reply;
}

test('24.1 push: the directory as it is now becomes one commit on the fetched one, which git finds sound and reads back', () => {
  const { repo, commit, ws } = fetched();
  const view = ws.view;
  writeText(view, '/workspace/project/README.md', '# Fixture\n\nEdited.\n');
  writeText(view, '/workspace/project/docs/new.txt', 'new\n');
  writeText(view, '/workspace/project/bin/tool', '#!/bin/sh\n', 0o755);
  assert.ok(view.remove(path('/workspace/project/empty')).ok);
  assert.ok(view.makeDirectory(path('/workspace/project/nothing-in-here'), 0o755).ok);

  const reply = prepared(prepare(ws, '/workspace/project'));
  assert.deepEqual(reply.expected, none);
  receive(repo, reply.pack, 'agent/work', reply.commit);

  // One commit, on the fetched one, by the author given, at the second the call was made.
  assert.equal(gitText(repo.work, ['log', '--format=%H %P|%an <%ae>|%cn <%ce>|%at %ct|%s', '-1', 'agent/work']), `${reply.commit} ${commit}|Agent Under Test <agent@fixture.example>|Agent Under Test <agent@fixture.example>|1750000000 1750000000|Change the fixture`);
  // The tree: what changed is changed, what was not is as it was, with its mode.
  assert.deepEqual(gitText(repo.work, ['ls-tree', '-r', '--format=%(objectmode) %(path)', 'agent/work']).split('\n'), [
    '100644 README.md',
    '100755 bin/run.sh',
    '100755 bin/tool',
    '100644 data.bin',
    '100644 docs/deep/a/b.txt',
    '100644 docs/new.txt',
    '120000 link',
    '160000 vendor/lib',
  ]);
  assert.equal(gitText(repo.work, ['show', 'agent/work:README.md']), '# Fixture\n\nEdited.');
  assert.equal(gitText(repo.work, ['show', 'agent/work:docs/new.txt']), 'new');
  assert.equal(gitText(repo.work, ['rev-parse', 'agent/work:vendor/lib']), SUBMODULE);
  assert.equal(gitText(repo.work, ['rev-parse', 'agent/work:link']), gitText(repo.work, ['rev-parse', `${commit}:link`]));
  assert.equal(gitText(repo.work, ['diff', '--name-status', commit, 'agent/work']), 'M\tREADME.md\nA\tbin/tool\nA\tdocs/new.txt\nD\tempty');
  // Only what the remote lacks was sent: the commit, three trees and three files.
  assert.equal(reply.objects, 7);
});

test('24.1 push: a link that was written over becomes a file, and a submodule directory that was filled is refused', () => {
  const { repo, ws } = fetched();
  writeText(ws.view, '/workspace/project/link', 'no longer a link\n');
  const reply = prepared(prepare(ws, '/workspace/project'));
  receive(repo, reply.pack, 'agent/work', reply.commit);
  assert.match(gitText(repo.work, ['ls-tree', 'agent/work', 'link']), /^100644 blob /);

  writeText(ws.view, '/workspace/project/vendor/lib/file.c', 'int x;\n');
  assert.equal(refusal(prepare(ws, '/workspace/project', { message: 'fill the submodule' })), 'SubmoduleChanged');
});

test('24.1 push: the commit time is the time of the call, so the same call makes the same commit', () => {
  const one = fetched();
  const two = fetched();
  for (const { ws } of [one, two]) writeText(ws.view, '/workspace/project/README.md', 'changed\n');
  const first = prepared(prepare(one.ws, '/workspace/project', { at: millis(1_760_000_000_999) }));
  const second = prepared(prepare(two.ws, '/workspace/project', { at: millis(1_760_000_000_999) }));
  assert.equal(first.commit, second.commit);
  assert.deepEqual(first.pack, second.pack);
  const later = fetched();
  writeText(later.ws.view, '/workspace/project/README.md', 'changed\n');
  assert.notEqual(prepared(prepare(later.ws, '/workspace/project', { at: millis(1_760_000_001_000) })).commit, first.commit);
});

test('24.1 push: a push whose answer was lost is made again as the same commit, and is found when it had arrived', () => {
  const { ws } = fetched();
  writeText(ws.view, '/workspace/project/README.md', 'changed\n');
  const first = prepared(prepare(ws, '/workspace/project'));

  // The remote never took it: tried again later, it is the same commit, not a second one.
  const again = prepared(prepare(ws, '/workspace/project', { at: millis(1_750_000_999_000) }));
  assert.equal(again.commit, first.commit);
  assert.deepEqual(again.pack, first.pack);

  // The remote did take it: the branch is at the commit, and nothing is sent.
  const found = prepare(ws, '/workspace/project', { at: millis(1_750_001_999_000), remoteBranch: some(first.commit) });
  assert.deepEqual(found, { kind: 'AlreadyPushed', commit: first.commit });
  // From then on the directory is at that commit: with nothing changed there is nothing to push,
  assert.equal(refusal(prepare(ws, '/workspace/project', { remoteBranch: some(first.commit) })), 'NothingToCommit');
  // and a change is one commit on top of it.
  writeText(ws.view, '/workspace/project/README.md', 'changed again\n');
  const next = prepared(prepare(ws, '/workspace/project', { remoteBranch: some(first.commit) }));
  assert.deepEqual(next.expected, some(first.commit));
  assert.notEqual(next.commit, first.commit);
});

test('24.1, L1 push: a branch this directory did not create is never moved, even at the fetched commit; one it created moves only forward', () => {
  const { commit, ws } = fetched();
  writeText(ws.view, '/workspace/project/README.md', 'changed\n');
  // The branch that was fetched, or any other that exists, was made by someone else.
  assert.deepEqual(prepare(ws, '/workspace/project', { branch: 'main', remoteBranch: some(id(commit)) }), { kind: 'GitFailed', failure: { kind: 'BranchNotCreatedHere', branch: 'main', remoteAt: id(commit) } });
  assert.equal(refusal(prepare(ws, '/workspace/project', { remoteBranch: some(id(commit)) })), 'BranchNotCreatedHere');
  // Creating it is allowed, and once the remote has taken it the branch is this directory's.
  const made = prepared(prepare(ws, '/workspace/project'));
  assert.deepEqual(made.expected, none);
  assert.deepEqual(handleGit(ws.fs, { kind: 'Settle', layer: ws.root, directory: path('/workspace/project'), commit: made.commit }), { kind: 'Settled' });
  writeText(ws.view, '/workspace/project/README.md', 'changed again\n');
  const elsewhere = id('b'.repeat(40));
  assert.deepEqual(prepare(ws, '/workspace/project', { remoteBranch: some(elsewhere) }), { kind: 'GitFailed', failure: { kind: 'NonFastForward', branch: 'agent/work', remoteAt: elsewhere, base: made.commit } });
  // A branch it created, at the commit it pushed, is updated from exactly there.
  assert.deepEqual(prepared(prepare(ws, '/workspace/project', { remoteBranch: some(made.commit) })).expected, some(made.commit));
  // Another branch, though it be at the same commit, is still not this directory's.
  assert.equal(refusal(prepare(ws, '/workspace/project', { branch: 'agent/other', remoteBranch: some(made.commit) })), 'BranchNotCreatedHere');
  // The request has no field that could say "force".
  const request: unknown = JSON.parse(gitRequestCodec.encode({ kind: 'Prepare', layer: ws.root, directory: path('/workspace/project'), branch: 'x', remoteBranch: none, message: 'm', author: AUTHOR, at: millis(1), maxPackBytes: 1, protected: [] }));
  assert.equal(parseJson(gitRequestCodec, JSON.stringify(request)).ok, true);
  assert.equal(parseJson(gitRequestCodec, JSON.stringify({ ...(request as object), force: true })).ok, false);
});

test('18.4, 30.1 push: a commit that adds, changes or removes a file in a read-only zone is not made, and one beside the zone is', () => {
  const { ws } = fetched();
  const zones: readonly ProtectedZone[] = [{ kind: 'Project', root: path('/workspace/project'), readOnly: ['docs/**', 'CODEOWNERS'] }];
  const refused = (): string => {
    const reply = prepare(ws, '/workspace/project', { protected: zones });
    assert.ok(reply.kind === 'GitFailed' && reply.failure.kind === 'Filesystem' && reply.failure.error.kind === 'ProtectedPath', JSON.stringify(reply).slice(0, 300));
    return describeRealmFailure(reply.failure);
  };
  writeText(ws.view, '/workspace/project/docs/deep/a/b.txt', 'changed\n');
  assert.equal(refused(), '/workspace/project/docs/deep/a/b.txt is read-only: project.protectedPaths protects it ("docs/**"), so no tool or program may write, rename, remove or chmod it. Put the change you want in your final answer as a suggested diff instead');
  assert.ok(ws.view.remove(path('/workspace/project/docs/deep/a/b.txt')).ok);
  assert.match(refused(), /^\/workspace\/project\/docs\/deep\/a\/b\.txt is read-only/, 'a removal');
  writeText(ws.view, '/workspace/project/docs/deep/a/b.txt', 'deep\n');
  writeText(ws.view, '/workspace/project/CODEOWNERS', '* @owner\n');
  assert.match(refused(), /^\/workspace\/project\/CODEOWNERS is read-only/, 'an addition');
  assert.ok(ws.view.remove(path('/workspace/project/CODEOWNERS')).ok);
  // A change beside the zone is pushed, with the zone's files as they were.
  writeText(ws.view, '/workspace/project/README.md', '# Changed\n');
  assert.equal(prepare(ws, '/workspace/project', { protected: zones }).kind, 'Prepared');
});

test('18.4 push: where a zone lets the agent only add files, a commit that adds one is made, and one that changes or removes a file that was there is not', () => {
  const { ws } = fetched();
  // The checkout's root holds proposal directories; `project` is one.
  const zones: readonly ProtectedZone[] = [{ kind: 'SelfCheckout', root: path('/workspace'), writable: ['README.md'], createOnly: ['docs/**'], denied: [] }];
  const refused = (): string => {
    const reply = prepare(ws, '/workspace/project', { protected: zones });
    assert.ok(reply.kind === 'GitFailed' && reply.failure.kind === 'Filesystem' && reply.failure.error.kind === 'ProtectedPath', JSON.stringify(reply).slice(0, 300));
    return describeRealmFailure(reply.failure);
  };
  writeText(ws.view, '/workspace/project/docs/deep/a/b.txt', 'changed\n');
  assert.match(refused(), /^\/workspace\/project\/docs\/deep\/a\/b\.txt is a file that is there already: the agent-writable entry "docs\/\*\*" lets the agent add new files there/);
  assert.ok(ws.view.remove(path('/workspace/project/docs/deep/a/b.txt')).ok);
  assert.match(refused(), /^\/workspace\/project\/docs\/deep\/a\/b\.txt is a file that is there already/, 'a removal');
  writeText(ws.view, '/workspace/project/docs/deep/a/b.txt', 'deep\n');
  // An added file and a change the writable list allows are committed.
  writeText(ws.view, '/workspace/project/docs/new.txt', 'new\n');
  writeText(ws.view, '/workspace/project/README.md', '# Changed\n');
  assert.equal(prepare(ws, '/workspace/project', { protected: zones }).kind, 'Prepared');
});

test('24.1 push: nothing to commit, an unsafe name, a directory that was not fetched and a pack over the limit are typed failures', () => {
  const { ws } = fetched();
  assert.equal(refusal(prepare(ws, '/workspace/project')), 'NothingToCommit');
  assert.equal(refusal(prepare(ws, '/workspace')), 'NotFetched');
  assert.equal(refusal(prepare(ws, '/workspace/project/docs')), 'NotFetched');
  assert.equal(refusal(prepare(ws, '/workspace/project', { message: '  \n' })), 'InvalidMessage');
  assert.equal(refusal(prepare(ws, '/workspace/project', { author: { name: 'A <b>', email: 'a@b' } })), 'InvalidMessage');

  writeText(ws.view, '/workspace/project/big.txt', 'x'.repeat(100_000));
  assert.equal(refusal(prepare(ws, '/workspace/project', { maxPackBytes: 50_000 })), 'PackTooLarge');

  assert.ok(ws.view.makeDirectory(path('/workspace/project/.git'), 0o755).ok);
  writeText(ws.view, '/workspace/project/.git/config', '[core]\n');
  assert.equal(refusal(prepare(ws, '/workspace/project')), 'UnsafePath');
  assert.ok(ws.view.remove(path('/workspace/project/.git/config')).ok);
  assert.ok(ws.view.remove(path('/workspace/project/.git')).ok);

  // The record is found by the directory's path: a directory that was moved is not known.
  assert.ok(ws.view.rename(path('/workspace/project'), path('/workspace/moved')).ok);
  assert.equal(refusal(prepare(ws, '/workspace/moved')), 'NotFetched');
  assert.equal(refusal(prepare(ws, '/workspace/project')), 'NotFetched');
});

// --- kills (S4, K1) ------------------------------------------------------------------------

function runKilled(file: string, request: GitRequest, dieAt: string): string {
  const requestFile = join(temp(), 'request.json');
  writeFileSync(requestFile, gitRequestCodec.encode(request));
  const child = spawnSync(process.execPath, [join(import.meta.dirname, 'git-killed.ts'), file, requestFile, dieAt], { encoding: 'utf8', maxBuffer: 1 << 28 });
  assert.equal(child.signal, 'SIGKILL', `the child should die by SIGKILL at ${dieAt}; stderr: ${child.stderr}`);
  return child.stdout.trim();
}

function replyOf(line: string): GitReply {
  const parsed = parseJson(gitReplyCodec, line);
  if (!parsed.ok) throw new Error(`the child's answer does not parse at ${parsed.error.path}`);
  return parsed.value;
}

test('24.1 and S4: a fetch killed part of the way leaves no directory and no record; killed after its commit, it left the whole of both', () => {
  const { repo, commit } = fixture();
  const pack = packOf(repo, commit);
  const layer: string = 'K1';
  assert.ok(LayerId.is(layer));
  const request: GitRequest = { kind: 'Checkout', layer, directory: path('/workspace/project'), remote: REMOTE, ref: { kind: 'Tag', name: 'v1' }, commit: id(commit), pack, limits: LIMITS };

  for (const dieAt of ['write:1', 'write:3', 'write:6']) {
    const file = join(temp(), 'workspace.db');
    assert.equal(runKilled(file, request, dieAt), '');
    const ws = reopened(file);
    assert.equal(ws.view.stat(path('/workspace')).ok, false, `${dieAt}: no part of the directory is there`);
    assert.equal(ws.view.stat(path(GIT_RECORDS)).ok, false, `${dieAt}: no record is there`);
    // The fetch can simply be made again.
    assert.equal(checkout(ws, '/workspace/project', pack, commit).kind, 'CheckedOut');
    assert.equal(filesUnder(ws.view, '/workspace/project').length, 6);
  }

  const file = join(temp(), 'workspace.db');
  assert.equal(runKilled(file, request, 'committed'), '');
  const ws = reopened(file);
  assert.deepEqual(filesUnder(ws.view, '/workspace/project'), ['README.md', 'bin/run.sh', 'data.bin', 'docs/deep/a/b.txt', 'empty', 'link']);
  assert.deepEqual(readText(ws.view, '/workspace/project/docs/deep/a/b.txt'), 'deep\n');
  assert.deepEqual(handleGit(ws.fs, { kind: 'Origin', layer: ws.root, directory: path('/workspace/project') }), { kind: 'OriginFound', remote: REMOTE, ref: { kind: 'Tag', name: 'v1' }, commit });
  // Made again, it is refused: the directory is there.
  assert.equal(refusal(checkout(ws, '/workspace/project', pack, commit)), 'DirectoryExists');
});

test('24.1 and K1: a push killed after its commit was made does not make a second commit when it is tried again', () => {
  const { repo, commit } = fixture();
  const file = join(temp(), 'workspace.db');
  const layer: string = 'K1';
  assert.ok(LayerId.is(layer));
  const checkoutRequest: GitRequest = { kind: 'Checkout', layer, directory: path('/workspace/project'), remote: REMOTE, ref: { kind: 'Branch', name: 'main' }, commit: id(commit), pack: packOf(repo, commit), limits: LIMITS };
  assert.equal(replyOf(runKilled(file, checkoutRequest, 'answered')).kind, 'CheckedOut');

  let ws = reopened(file);
  writeText(ws.view, '/workspace/project/README.md', 'changed before the kill\n');
  ws.fs.commit();
  const push = (at: number, remoteBranch: Option<ObjectId>): GitRequest => ({ kind: 'Prepare', layer, directory: path('/workspace/project'), branch: 'agent/work', remoteBranch, message: 'Change it', author: AUTHOR, at: millis(at), maxPackBytes: 1 << 24, protected: [] });

  // Killed with the commit made and answered, which is when the tool sends it; whether the remote took it is not known here.
  const sent = prepared(replyOf(runKilled(file, push(1_750_000_000_000, none), 'answered')));
  receive(repo, sent.pack, 'agent/work', sent.commit);

  // Tried again an hour later. The remote did take it: the branch is found at the commit, and nothing more is made.
  ws = reopened(file);
  assert.deepEqual(handleGit(ws.fs, push(1_750_003_600_000, some(sent.commit))), { kind: 'AlreadyPushed', commit: sent.commit });
  assert.equal(gitText(repo.work, ['rev-list', '--count', `${commit}..agent/work`]), '1');

  // Killed before the commit was recorded, there is nothing to find, and the next try makes its own commit.
  const other = join(temp(), 'workspace.db');
  assert.equal(replyOf(runKilled(other, checkoutRequest, 'answered')).kind, 'CheckedOut');
  const before = reopened(other);
  writeText(before.view, '/workspace/project/README.md', 'changed before the kill\n');
  before.fs.commit();
  assert.equal(runKilled(other, push(1_750_000_000_000, none), 'write:1'), '');
  const after = reopened(other);
  const retried = prepared(handleGit(after.fs, push(1_750_003_600_000, none)));
  assert.notEqual(retried.commit, sent.commit, 'no commit was recorded by the killed try, so this one has its own time');
  assert.deepEqual(retried.expected, none);
});

test('24.1 fetch: a tree of many files with the same content is written in time linear in their number', () => {
  // Found in review after fuzzing found the same pattern in indexPack: the list of the paths of a content was copied for
  // each path added, so 60,000 files of one content took twenty seconds.
  const count = 60_000;
  const blob = objectId('blob', BLOB);
  const names = Array.from({ length: count }, (_, at) => `f${String(at).padStart(6, '0')}`);
  const { pack, commit } = forged(treeBytes(names.map((name) => ['100644', name, blob] as const)));
  const ws = workspace();
  const started = performance.now();
  const reply = checkout(ws, '/into', pack, commit);
  assert.ok(performance.now() - started < 12_000, `${Math.round(performance.now() - started)} ms`);
  assert.equal(reply.kind, 'CheckedOut', JSON.stringify(reply).slice(0, 300));
  assert.equal(readText(ws.view, `/into/${names[count - 1] ?? ''}`), 'content\n');
});
