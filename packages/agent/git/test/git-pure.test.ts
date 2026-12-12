// The git tools' formats (design 5.1, 24.1), checked against the system's git.
// git is run here only to make fixtures and to check results; see
// support/git-remote.ts.

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deflateRawSync, deflateSync, inflateSync } from 'node:zlib';
import { concatBytes, none, some, utf8Encode } from '@fwa/core';
import type { Option } from '@fwa/core';
import {
  ObjectId,
  applyDelta,
  commitMessage,
  createdAfter,
  encodeCommit,
  encodeTree,
  identityProblem,
  indexPack,
  inflateZlib,
  objectId,
  packBuilder,
  parsePkts,
  parseTree,
  pktLine,
  planPush,
  refNameProblem,
  sha1Hex,
  zlibStored,
} from '@fwa/git';
import type { OriginRecord, PackFailure, PackIndex, PackLimits, Snapshot } from '@fwa/git';
import { WorkspacePath } from '@fwa/core';
import { git, gitText, rawDelta, rawPack, repository, resealed } from '../../tools/test/support/git-remote.ts';

const LIMITS: PackLimits = { maxObjectBytes: 1 << 22, maxUnpackedBytes: 1 << 24, maxDeltaDepth: 50 };

function temp(): string {
  return mkdtempSync(join(tmpdir(), 'fwa-git-pure-'));
}

function id(text: string): ObjectId {
  const parsed = ObjectId.parse(text);
  if (!parsed.ok) throw new Error(`not an object id: ${text}`);
  return parsed.value;
}

function inflateAll(input: Uint8Array, start: number, limit: number): { out: Uint8Array; next: number } {
  const pieces: Uint8Array[] = [];
  const done = inflateZlib(input, start, limit, (piece) => pieces.push(piece.slice()));
  if (!done.ok) throw new Error(`inflate failed: ${done.error.kind}`);
  return { out: concatBytes(pieces), next: done.value.next };
}

function indexed(pack: Uint8Array, limits: PackLimits = LIMITS): PackIndex {
  const index = indexPack(pack, limits);
  if (!index.ok) throw new Error(`the pack was refused: ${JSON.stringify(index.error)}`);
  return index.value;
}

function refusal(pack: Uint8Array, limits: PackLimits = LIMITS): PackFailure {
  const index = indexPack(pack, limits);
  if (index.ok) throw new Error('the pack was accepted');
  return index.error;
}

test('24.1 sha1: digests are those of the standard, whatever pieces the data arrives in', () => {
  assert.equal(sha1Hex(utf8Encode('')), 'da39a3ee5e6b4b0d3255bfef95601890afd80709');
  assert.equal(sha1Hex(utf8Encode('abc')), 'a9993e364706816aba3e25717850c26c9cd0d89d');
  for (const size of [1, 55, 56, 63, 64, 65, 119, 120, 1000, 70_000]) {
    const data = new Uint8Array(randomBytes(size));
    assert.equal(sha1Hex(data), createHash('sha1').update(data).digest('hex'), `size ${size}`);
  }
});

test('24.1 zlib: every kind of block inflates to what was deflated, and the end of the stream is reported', () => {
  const text = utf8Encode('the quick brown fox jumps over the lazy dog. '.repeat(400));
  const noise = new Uint8Array(randomBytes(100_000));
  const cases: [string, Uint8Array][] = [
    ['dynamic codes', new Uint8Array(deflateSync(text, { level: 9 }))],
    ['fixed codes', new Uint8Array(deflateSync(utf8Encode('aaaaaaaaab'), { strategy: 4 }))],
    ['stored blocks', new Uint8Array(deflateSync(noise, { level: 0 }))],
    ['incompressible data', new Uint8Array(deflateSync(noise))],
    ['nothing', new Uint8Array(deflateSync(new Uint8Array(0)))],
    ['long matches', new Uint8Array(deflateSync(new Uint8Array(300_000)))],
  ];
  for (const [name, stream] of cases) {
    const expected = new Uint8Array(inflateSync(stream));
    // What follows a stream in a pack is the next object: the reader must stop exactly at the end.
    const followed = concatBytes([Uint8Array.of(9, 9, 9), stream, Uint8Array.of(1, 2, 3, 4, 5)]);
    const { out, next } = inflateAll(followed, 3, expected.length);
    assert.deepEqual(out, expected, name);
    assert.equal(next, 3 + stream.length, name);
  }
});

test('24.1 zlib: a stream longer than allowed, cut short, or failing its checksum is an error and not output', () => {
  const bomb = new Uint8Array(deflateSync(new Uint8Array(50_000_000)));
  assert.ok(bomb.length < 100_000);
  let produced = 0;
  const refused = inflateZlib(bomb, 0, 1000, (piece) => {
    produced += piece.length;
  });
  assert.deepEqual(refused, { ok: false, error: { kind: 'TooLong', limit: 1000 } });
  assert.ok(produced <= 1000);

  const stream = new Uint8Array(deflateSync(utf8Encode('hello hello hello hello')));
  assert.deepEqual(inflateZlib(stream.subarray(0, stream.length - 2), 0, 100, () => undefined), { ok: false, error: { kind: 'Truncated' } });
  const damaged = stream.slice();
  damaged[damaged.length - 1] = (damaged[damaged.length - 1] ?? 0) ^ 1;
  assert.deepEqual(inflateZlib(damaged, 0, 100, () => undefined), { ok: false, error: { kind: 'ChecksumMismatch' } });
  const raw = new Uint8Array(deflateRawSync(utf8Encode('no zlib header')));
  assert.equal(inflateZlib(raw, 0, 100, () => undefined).ok, false);
});

test('24.1 zlib: what is written without compression is a stream any zlib reads', () => {
  for (const size of [0, 1, 65_535, 65_536, 200_000]) {
    const data = new Uint8Array(randomBytes(size));
    assert.deepEqual(new Uint8Array(inflateSync(concatBytes(zlibStored(data)))), data, `size ${size}`);
  }
});

test('24.1 pkt-line: lines are framed as git frames them, and a malformed length is an error', () => {
  const bytes = concatBytes([pktLine('command=ls-refs'), utf8Encode('0001'), pktLine('peel'), utf8Encode('0000')]);
  assert.equal(new TextDecoder().decode(bytes), '0014command=ls-refs\n00010009peel\n0000');
  const parsed = parsePkts(bytes);
  assert.ok(parsed.ok);
  assert.deepEqual(
    parsed.value.map((pkt) => pkt.kind),
    ['Data', 'Delimiter', 'Data', 'Flush'],
  );
  assert.equal(parsePkts(utf8Encode('00zz')).ok, false);
  assert.equal(parsePkts(utf8Encode('0003')).ok, false);
  assert.equal(parsePkts(utf8Encode('0009pe')).ok, false);
});

/** A repository whose history makes git store deltas: a large file changed a little, several times. */
function deltaRepository(): { work: string; commits: string[] } {
  const repo = repository(temp());
  const commits: string[] = [];
  const lines: string[] = [];
  for (let i = 0; i < 400; i++) lines.push(`line ${i}: ${createHash('sha1').update(String(i)).digest('hex')}`);
  for (let version = 0; version < 6; version++) {
    lines[version * 50] = `changed in version ${version}`;
    repo.write('big.txt', `${lines.join('\n')}\n`);
    repo.write(`dir/sub/file-${version}.txt`, `version ${version}\n`);
    repo.writeExecutable('run.sh', '#!/bin/sh\necho hi\n');
    commits.push(repo.commit(`version ${version}`));
  }
  return { work: repo.work, commits };
}

function packOf(work: string, revisions: string, extra: readonly string[]): Uint8Array {
  return git(work, ['pack-objects', '--stdout', '--revs', '--window=10', '--depth=50', ...extra], utf8Encode(`${revisions}\n`));
}

function assertSameObjects(work: string, index: PackIndex): void {
  const wanted = new Set(index.objects.keys());
  const contents = new Map<string, Uint8Array[]>();
  const read = index.read(wanted, (object, offset, piece) => {
    const pieces = contents.get(object.id) ?? [];
    assert.equal(offset, pieces.reduce((total, part) => total + part.length, 0), 'pieces arrive in order');
    pieces.push(piece.slice());
    contents.set(object.id, pieces);
  });
  assert.ok(read.ok);
  for (const [objectIdText, object] of index.objects) {
    assert.equal(gitText(work, ['cat-file', '-t', objectIdText]), object.type);
    const expected = git(work, ['cat-file', object.type, objectIdText]);
    assert.equal(object.size, expected.length);
    assert.deepEqual(concatBytes(contents.get(objectIdText) ?? []), expected, `content of ${objectIdText}`);
    if (object.type === 'commit' || object.type === 'tree') assert.deepEqual(index.kept.get(objectIdText), expected);
  }
}

test('24.1 pack: a pack with offset deltas gives every object the id and content git gives it', () => {
  const { work } = deltaRepository();
  const pack = packOf(work, 'main', ['--delta-base-offset']);
  const index = indexed(pack);
  assert.ok(index.deltas.offset > 0, 'the fixture holds offset deltas');
  assert.equal(index.objects.size, Number(gitText(work, ['rev-list', '--objects', '--count', 'main']).split('\n')[0]));
  assertSameObjects(work, index);
});

test('24.1 pack: a pack with reference deltas gives every object the id and content git gives it', () => {
  const { work } = deltaRepository();
  const pack = packOf(work, 'main', []);
  const index = indexed(pack);
  assert.ok(index.deltas.reference > 0, 'the fixture holds reference deltas');
  assert.equal(index.deltas.offset, 0);
  assertSameObjects(work, index);
});

test('24.1 pack: a changed byte anywhere fails the pack checksum', () => {
  const { work } = deltaRepository();
  const pack = packOf(work, 'main', ['--delta-base-offset']);
  for (const at of [5, 20, Math.floor(pack.length / 2), pack.length - 25, pack.length - 1]) {
    const damaged = pack.slice();
    damaged[at] = (damaged[at] ?? 0) ^ 0x40;
    assert.equal(refusal(damaged).kind, at === 5 ? 'MalformedPack' : 'PackChecksumMismatch', `byte ${at}`);
  }
});

test('24.1 pack: an object whose content was changed no longer has the id it is asked for by', () => {
  const blob = utf8Encode('the real content\n');
  const real = objectId('blob', blob);
  const forged = rawPack([{ kind: 'Whole', type: 'blob', content: utf8Encode('other content!!!\n') }]);
  const index = indexed(forged);
  assert.equal(index.objects.has(real), false);
  assert.equal(index.objects.size, 1);
});

test('24.1 pack: a delta that reads outside its base is refused', () => {
  const base = utf8Encode('0123456789');
  // Copy 8 bytes from offset 5 of a 10-byte base.
  const delta = rawDelta(10, 8, [0x80 | 0x01 | 0x10, 5, 8]);
  const failure = refusal(rawPack([{ kind: 'Whole', type: 'blob', content: base }, { kind: 'OffsetDelta', back: (offsets, offset) => offset - (offsets[0] ?? 0), delta }]));
  assert.deepEqual(failure, { kind: 'DeltaInvalid', detail: 'it copies from outside its base' });
  assert.equal(applyDelta(base, rawDelta(11, 1, [1, 65]), () => undefined).ok, false, 'a delta made for a base of another size');
  assert.equal(applyDelta(base, rawDelta(10, 5, [1, 65]), () => undefined).ok, false, 'a delta that produces less than it declares');
  assert.equal(applyDelta(base, rawDelta(10, 1, [2, 65, 66]), () => undefined).ok, false, 'a delta that produces more than it declares');
  assert.equal(applyDelta(base, rawDelta(10, 1, [0]), () => undefined).ok, false, 'a reserved instruction');
});

test('24.1 pack: a chain of deltas deeper than the bound is refused, and one at the bound is read', () => {
  const chain = (length: number): Uint8Array => {
    const entries: Parameters<typeof rawPack>[0][number][] = [{ kind: 'Whole', type: 'blob', content: utf8Encode('x') }];
    // Each delta appends one byte to the object before it.
    for (let i = 0; i < length; i++) {
      entries.push({ kind: 'OffsetDelta', back: (offsets, offset) => offset - (offsets[i] ?? 0), delta: rawDelta(i + 1, i + 2, [0x80 | 0x10, i + 1, 1, 0x79]) });
    }
    return rawPack(entries);
  };
  const limits = { ...LIMITS, maxDeltaDepth: 5 };
  const atBound = indexed(chain(5), limits);
  assert.ok(atBound.objects.has(objectId('blob', utf8Encode('xyyyyy'))));
  assert.deepEqual(refusal(chain(6), limits), { kind: 'DeltaTooDeep', limit: 5 });
});

test('24.1 pack: a small pack that would unpack to a great deal is refused before it does', () => {
  const zeros = new Uint8Array(3_000_000);
  // Each object is under the limit for one object; together they pass the limit for a pack.
  const many = rawPack(Array.from({ length: 8 }, () => ({ kind: 'Whole' as const, type: 'blob' as const, content: zeros })));
  assert.ok(many.length < 100_000);
  assert.deepEqual(refusal(many), { kind: 'UnpackedTooLarge', limit: LIMITS.maxUnpackedBytes });
  // One object that declares more than a file may hold.
  const large = rawPack([{ kind: 'Whole', type: 'blob', content: new Uint8Array(5_000_000) }]);
  assert.deepEqual(refusal(large), { kind: 'ObjectTooLarge', size: 5_000_000, limit: LIMITS.maxObjectBytes });
  // An object that declares a small size and inflates to a large one.
  const lying = rawPack([{ kind: 'Whole', type: 'blob', content: zeros, declaredSize: 100 }]);
  assert.equal(refusal(lying).kind, 'MalformedPack');
  // A delta that declares a result larger than one object may be.
  const grown = rawPack([
    { kind: 'Whole', type: 'blob', content: utf8Encode('x') },
    { kind: 'OffsetDelta', back: (offsets, offset) => offset - (offsets[0] ?? 0), delta: rawDelta(1, 2 ** 40, [0x80 | 0x10, 1]) },
  ]);
  assert.equal(refusal(grown).kind, 'ObjectTooLarge');
});

test('24.1 pack: a delta whose base is not in the pack, and data after the last object, are refused', () => {
  const orphan = rawPack([{ kind: 'ReferenceDelta', base: 'a'.repeat(40), delta: rawDelta(1, 1, [1, 65]) }]);
  assert.deepEqual(refusal(orphan), { kind: 'DeltaBaseMissing' });
  const before = rawPack([{ kind: 'OffsetDelta', back: () => 5, delta: rawDelta(1, 1, [1, 65]) }]);
  assert.deepEqual(refusal(before), { kind: 'DeltaBaseMissing' });
  const honest = rawPack([{ kind: 'Whole', type: 'blob', content: utf8Encode('x') }]);
  const padded = resealed(concatBytes([honest.subarray(0, honest.length - 20), Uint8Array.of(0, 0, 0), honest.subarray(honest.length - 20)]));
  assert.equal(refusal(padded).kind, 'MalformedPack');
  const short = honest.slice();
  short[11] = 2;
  assert.equal(refusal(resealed(short)).kind, 'MalformedPack');
});

test('24.1 trees: an entry named .git, a dot segment, or holding a slash is refused, in any case', () => {
  const blob = id('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
  const raw = (mode: string, name: Uint8Array): Uint8Array => concatBytes([utf8Encode(`${mode} `), name, Uint8Array.of(0), Buffer.from(blob, 'hex')]);
  for (const name of ['.git', '.GIT', '.Git', '..', '.', 'a/b', '']) {
    const parsed = parseTree(raw('100644', utf8Encode(name)));
    assert.equal(parsed.ok, false, `the name "${name}"`);
    if (!parsed.ok) assert.equal(parsed.error.kind, 'UnsafeName');
  }
  // A NUL ends a name, so one inside a name leaves the rest to be read as an object id and a next entry: never as a name.
  assert.equal(parseTree(raw('100644', Uint8Array.of(0x61, 0, 0x62))).ok, false);
  assert.equal(parseTree(raw('100644', Uint8Array.of(0xff, 0xfe))).ok, false, 'a name that is not UTF-8');
  assert.deepEqual(parseTree(raw('100600', utf8Encode('a'))), { ok: false, error: { kind: 'UnknownMode', mode: '100600' } });
  assert.equal(parseTree(concatBytes([raw('100644', utf8Encode('a')), raw('100755', utf8Encode('a'))])).ok, false, 'the same name twice');
  assert.equal(parseTree(utf8Encode('100644 a')).ok, false);
});

test('24.1 trees and commits: what is written is, byte for byte, what git writes', () => {
  const repo = repository(temp());
  repo.write('b.txt', 'b\n');
  repo.write('b/inner.txt', 'inner\n');
  repo.write('b-dash.txt', 'dash\n');
  repo.writeExecutable('exec.sh', '#!/bin/sh\n');
  const commit = repo.commit('fixture');
  const tree = gitText(repo.work, ['rev-parse', `${commit}^{tree}`]);
  const expected = git(repo.work, ['cat-file', 'tree', tree]);
  const parsed = parseTree(expected);
  assert.ok(parsed.ok);
  assert.deepEqual(
    parsed.value.map((entry) => `${entry.kind} ${entry.name}`),
    ['Regular b-dash.txt', 'Regular b.txt', 'Directory b', 'Executable exec.sh'],
  );
  // Given in another order, the entries come out in git's.
  assert.deepEqual(encodeTree([...parsed.value].reverse()), expected);
  assert.equal(objectId('tree', expected), tree);

  const message = commitMessage('A change\n\nwith a body\n\n');
  assert.ok(message.ok);
  const author = { name: 'An Agent', email: 'agent@example.org' };
  const bytes = encodeCommit({ tree: id(tree), parents: [id(commit)], author, committer: author, seconds: 1_700_000_000, message: message.value });
  const written = gitText(repo.work, ['hash-object', '-t', 'commit', '-w', '--stdin'], bytes);
  assert.equal(objectId('commit', bytes), written);
  git(repo.work, ['fsck', '--strict', '--no-dangling']);
  assert.equal(gitText(repo.work, ['log', '-1', '--format=%an <%ae> %at %s', written]), 'An Agent <agent@example.org> 1700000000 A change');
  assert.equal(commitMessage('  \n').ok, false);
  assert.equal(identityProblem({ name: 'A <B>', email: 'a@b' }).kind, 'Some');
  assert.equal(identityProblem({ name: 'A', email: 'a b' }).kind, 'Some');
  assert.equal(identityProblem(author).kind, 'None');
});

test('24.1 pack: a pack written here is one git unpacks and finds sound', () => {
  const repo = repository(temp());
  const blob = new Uint8Array(randomBytes(150_000));
  const empty = new Uint8Array(0);
  const tree = encodeTree([
    { name: 'data.bin', kind: 'Regular', id: objectId('blob', blob) },
    { name: 'empty', kind: 'Regular', id: objectId('blob', empty) },
  ]);
  const author = { name: 'An Agent', email: 'agent@example.org' };
  const commit = encodeCommit({ tree: objectId('tree', tree), parents: [], author, committer: author, seconds: 1_700_000_000, message: 'first\n' });
  const builder = packBuilder();
  builder.add('commit', commit);
  builder.add('tree', tree);
  builder.add('blob', blob);
  builder.add('blob', empty);
  const pack = builder.finish();
  assert.equal(pack.length, builder.size());
  git(repo.bare, ['index-pack', '--stdin', '--strict'], pack);
  assert.equal(readdirSync(join(repo.bare, 'objects', 'pack')).filter((name) => name.endsWith('.pack')).length, 1);
  assert.deepEqual(git(repo.bare, ['cat-file', 'blob', `${objectId('commit', commit)}:data.bin`]), blob);
  // And it reads back here.
  const index = indexed(pack);
  assert.equal(index.objects.size, 4);
});

test('24.1 names: branch names git would refuse are refused', () => {
  for (const name of ['', '-x', 'a..b', 'a b', 'a~1', 'a^', 'a:b', 'a?', 'a*', 'a[', 'a\\b', '.hidden', 'a/.b', 'a//b', 'a/', '/a', 'a.lock', 'a.lock/b', '@', 'a@{1}', 'a.', 'a\x7f']) {
    assert.equal(refNameProblem(name).kind, 'Some', `"${name}"`);
  }
  for (const name of ['main', 'feature/x', 'agent/fix-1', 'v1.2.3', 'a@b']) assert.equal(refNameProblem(name).kind, 'None', `"${name}"`);
});

function snapshot(commit: string, tree: string): Snapshot {
  return { commit: id(commit.repeat(40)), tree: id(tree.repeat(40)), files: [], trees: [] };
}

test('24.1, L1 push: only a branch that is absent, or that this directory created and is exactly at the base commit, is ever updated', () => {
  const author = { name: 'A', email: 'a@example.org' };
  const directory = WorkspacePath.parse('/workspace/repo');
  assert.ok(directory.ok);
  const base = snapshot('1', 'a');
  const record: OriginRecord = { directory: directory.value, remote: 'https://git.example.org/r.git', ref: { kind: 'Branch', name: 'main' }, base, pending: none, created: [] };
  const push = (remoteBranch: Option<ObjectId>, tree: string, from: OriginRecord = record, message = 'm', branch = 'agent/work') => planPush(from, { branch, message, author, remoteBranch, tree: id(tree.repeat(40)) });

  // The branch that was fetched is where the directory is based, and is still not moved: this directory did not create it.
  assert.deepEqual(push(some(base.commit), 'b', record, 'm', 'main'), { ok: false, error: { kind: 'BranchNotCreatedHere', branch: 'main', remoteAt: base.commit } });
  assert.deepEqual(push(none, 'b'), { ok: true, value: { kind: 'Commit', parent: base, expected: none, reuse: none, created: [] } });
  const mine: OriginRecord = { ...record, created: ['agent/work'] };
  assert.deepEqual(push(some(base.commit), 'b', mine), { ok: true, value: { kind: 'Commit', parent: base, expected: some(base.commit), reuse: none, created: ['agent/work'] } });
  const elsewhere = push(some(id('9'.repeat(40))), 'b', mine);
  assert.equal(!elsewhere.ok && elsewhere.error.kind, 'NonFastForward');
  const unchanged = push(some(base.commit), 'a', mine);
  assert.equal(!unchanged.ok && unchanged.error.kind, 'NothingToCommit');
  // A branch someone else made under the same name, wherever it is, is refused before anything is compared.
  assert.equal(push(some(base.commit), 'b', mine, 'm', 'agent/other').ok, false);

  // A push that creates the branch was prepared and its answer lost.
  const sent = snapshot('2', 'b');
  const waiting: OriginRecord = { ...record, pending: some({ branch: 'agent/work', message: 'm', author, seconds: 5, snapshot: sent, creates: true }) };
  // It arrived: the branch is at the commit that was sent, nothing is sent again, and the branch is now this directory's.
  assert.deepEqual(push(some(sent.commit), 'b', waiting), { ok: true, value: { kind: 'AlreadyPushed', base: sent, created: ['agent/work'] } });
  // It did not arrive, and someone else made the branch in the meantime: it is not moved.
  const taken = push(some(base.commit), 'b', waiting);
  assert.equal(!taken.ok && taken.error.kind, 'BranchNotCreatedHere');
  // It did not arrive: the same commit is sent again.
  const resent = push(none, 'b', waiting);
  assert.ok(resent.ok && resent.value.kind === 'Commit');
  assert.deepEqual(resent.value.reuse, waiting.pending);
  // It did not arrive and the message changed: a new commit.
  const reworded = push(none, 'b', waiting, 'other');
  assert.ok(reworded.ok && reworded.value.kind === 'Commit');
  assert.deepEqual(reworded.value.reuse, none);
  // It arrived and the directory changed since: the next commit goes on top of it, on the branch it created.
  assert.deepEqual(push(some(sent.commit), 'c', waiting), { ok: true, value: { kind: 'Commit', parent: sent, expected: some(sent.commit), reuse: none, created: ['agent/work'] } });

  // A push that moved a branch, rather than made it, is no claim on another one; one that made it is counted once.
  const moved = { branch: 'agent/other', message: 'm', author, seconds: 5, snapshot: sent, creates: false };
  assert.deepEqual(createdAfter(mine, moved), ['agent/work']);
  assert.deepEqual(createdAfter(mine, { ...moved, branch: 'agent/work', creates: true }), ['agent/work']);
  // Moving a branch it created, the same commit is sent again while the answer is lost.
  const again = push(some(base.commit), 'b', { ...mine, pending: some({ ...moved, branch: 'agent/work' }) });
  assert.ok(again.ok && again.value.kind === 'Commit');
  assert.equal(again.value.reuse.kind, 'Some');
});

/** A pack of `count` entries made by `entry`, each a header and a zlib stream written without compression. */
function manyEntries(count: number, entry: (index: number, offset: number) => Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [Uint8Array.of(0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2, (count >>> 24) & 255, (count >>> 16) & 255, (count >>> 8) & 255, count & 255)];
  let offset = 12;
  for (let index = 0; index < count; index++) {
    const part = entry(index, offset);
    parts.push(part);
    offset += part.length;
  }
  const body = concatBytes(parts);
  return concatBytes([body, createHash('sha1').update(body).digest()]);
}

function whole(content: Uint8Array): Uint8Array {
  return concatBytes([Uint8Array.of(0x30 | content.length), ...zlibStored(content)]);
}

test('24.1 pack: a pack of many small objects is indexed in time linear in its size', () => {
  // Found by fuzzing: each object was inflated into buffers of 96 KiB, so 200,000 objects of a few bytes took seventeen seconds.
  const count = 200_000;
  const pack = manyEntries(count, (index) => whole(utf8Encode(`${index}`)));
  const started = performance.now();
  const index = indexed(pack);
  assert.ok(performance.now() - started < 10_000, `${Math.round(performance.now() - started)} ms`);
  assert.equal(index.objects.size, count);
  assert.equal(index.objects.has(objectId('blob', utf8Encode('199999'))), true);
});

test('24.1 pack: a pack of many deltas against one base is indexed in time linear in its size', () => {
  // Found by fuzzing: the deltas waiting for a base were held in a list copied for each, so 200,000 took a minute.
  const base = utf8Encode('base\n');
  const delta = rawDelta(base.length, 1, [0x01, 0x41]);
  const stream = concatBytes(zlibStored(delta));
  const baseId = Buffer.from(objectId('blob', base), 'hex');
  const count = 150_000;
  for (const byId of [true, false]) {
    const pack = manyEntries(count, (index, offset) => {
      if (index === 0) return whole(base);
      const head = Uint8Array.of(byId ? 0x70 | delta.length : 0x60 | delta.length);
      return concatBytes([head, byId ? baseId : Uint8Array.from(offsetBack(offset - 12)), stream]);
    });
    const started = performance.now();
    const index = indexed(pack);
    assert.ok(performance.now() - started < 10_000, `${Math.round(performance.now() - started)} ms`);
    assert.deepEqual([...index.objects.keys()].sort(), [objectId('blob', base), objectId('blob', utf8Encode('A'))].sort());
  }
});

/** The distance back to an offset delta's base, as a pack writes it. */
function offsetBack(back: number): number[] {
  const out = [back & 0x7f];
  let rest = Math.floor(back / 128);
  while (rest > 0) {
    rest -= 1;
    out.unshift(0x80 | (rest & 0x7f));
    rest = Math.floor(rest / 128);
  }
  return out;
}
