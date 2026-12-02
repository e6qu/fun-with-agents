import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Millis, WorkspacePath, hashText, none, some } from '@fwa/core';
import type { Sha256 } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import { buildManifest, checkMount, mountDigest, replacedBuild, selfEventCodec, selfManifestCodec } from '../src/index.ts';
import type { MountEntry, SelfInstalled } from '../src/index.ts';

const CHUNKING = { minBytes: 16_384, averageBytes: 65_536, maxBytes: 262_144 };

function path(text: string): WorkspacePath {
  if (WorkspacePath.is(text)) return text;
  throw new Error(`not a path: ${text}`);
}

const MANIFEST = path('/self/manifest.json');
const directory = (name: string): MountEntry => ({ kind: 'Directory', path: path(name) });
const file = (name: string, content: string): MountEntry => ({ kind: 'File', path: path(name), hash: hashText(content) });

const expected: readonly MountEntry[] = [directory('/self/runtime'), directory('/self/src'), file('/self/manifest.json', 'manifest of this build'), file('/self/src/a.ts', 'a'), file('/self/src/b.ts', 'b')];

test('X2: a mount with no manifest holds no build, whatever else is there', () => {
  assert.deepEqual(checkMount(MANIFEST, expected, []), { kind: 'NoManifest' });
  assert.deepEqual(checkMount(MANIFEST, expected, [directory('/self/src'), file('/self/src/a.ts', 'a')]), { kind: 'NoManifest' });
});

test('X2: a different manifest is another build, and what lies beside it is not compared', () => {
  const other = [file('/self/manifest.json', 'manifest of another build'), file('/self/src/a.ts', 'a')];
  assert.deepEqual(checkMount(MANIFEST, expected, other), { kind: 'OtherBuild' });
  // A directory where the manifest should be is not this build's manifest either.
  assert.deepEqual(checkMount(MANIFEST, expected, [directory('/self/manifest.json')]), { kind: 'OtherBuild' });
});

test('X2: the same manifest with the same content beside it is intact, in whatever order it is listed', () => {
  assert.deepEqual(checkMount(MANIFEST, expected, [...expected].reverse()), { kind: 'Intact' });
});

test('X2, 6.2: the digest of a mount is the same in whatever order it is listed, and differs whenever checkMount would find a difference', () => {
  const digest = mountDigest(expected);
  assert.equal(mountDigest([...expected].reverse()), digest);
  const [first, ...rest] = expected;
  assert.ok(first !== undefined);
  const others = [
    rest,
    [...expected, file('/self/src/extra.ts', 'not ours')],
    [...rest, file('/self/runtime', 'a file where a directory belongs')],
    expected.map((entry) => (entry.path === '/self/src/a.ts' ? file('/self/src/a.ts', 'a, edited') : entry)),
    expected.map((entry) => (entry.path === '/self/src/a.ts' ? file('/self/src/a2.ts', 'a') : entry)),
  ];
  for (const other of others) {
    assert.notEqual(checkMount(MANIFEST, expected, other).kind, 'Intact');
    assert.notEqual(mountDigest(other), digest, JSON.stringify(other));
  }
});

test('X2: the same manifest with different content beside it is altered, and every difference is named', () => {
  const found = [
    file('/self/manifest.json', 'manifest of this build'),
    directory('/self/src'),
    file('/self/src/a.ts', 'a, edited'),
    file('/self/src/extra.ts', 'not ours'),
    file('/self/runtime', 'a file where a directory belongs'),
  ];
  assert.deepEqual(checkMount(MANIFEST, expected, found), {
    kind: 'Altered',
    differences: [
      { kind: 'Changed', path: '/self/runtime' },
      { kind: 'Changed', path: '/self/src/a.ts' },
      { kind: 'Missing', path: '/self/src/b.ts' },
      { kind: 'Unexpected', path: '/self/src/extra.ts' },
    ],
  });
});

const identity = { name: 'fwa', version: '0.1.0', commit: 'abc123', host: 'node' };

test('X2: the build that wrote a manifest is read from it, and from a manifest of another shape', () => {
  const manifest = buildManifest({
    identity,
    packages: [],
    executors: [],
    tools: [],
    pythonPackages: [],
    configShape: { kind: 'Unknown' },
    documents: [{ name: 'DESIGN.md', text: 'the design' }],
    sources: [{ path: 'core/src/index.ts', text: 'export {};' }],
  });
  assert.deepEqual(manifest.documents, [{ name: 'DESIGN.md', hash: hashText('the design') }], 'a document is in the manifest by its hash, so a changed document is a changed build');
  assert.deepEqual(replacedBuild(selfManifestCodec.encode(manifest)), { kind: 'Build', identity, source: manifest.source.hash });

  // What an earlier build wrote: fields this build does not know, and one it reads differently.
  const earlier = JSON.stringify({ identity, documents: ['DESIGN.md'], source: { hash: manifest.source.hash, files: 'not a list' }, somethingElse: 1 });
  assert.deepEqual(replacedBuild(earlier), { kind: 'Build', identity, source: manifest.source.hash });

  for (const unreadable of ['', 'not json', '[]', '{"identity":{"name":"fwa"}}', JSON.stringify({ identity, source: { hash: 'short' } })]) {
    assert.deepEqual(replacedBuild(unreadable), { kind: 'UnreadableManifest' }, unreadable);
  }
});

test('X2: the record of an installation reads back as it was written', () => {
  const at = 1_800_000_000_000;
  assert.ok(Millis.is(at));
  const source: Sha256 = hashText('source');
  const events: SelfInstalled[] = [
    { kind: 'self_installed', seq: 0, at, build: { identity, source, manifest: hashText('m0'), stored: hashText('s0'), chunking: some(CHUNKING), mounts: some(hashText('d0')) }, replaced: { kind: 'Nothing' } },
    {
      kind: 'self_installed',
      seq: 1,
      at,
      build: { identity: { ...identity, commit: 'def456' }, source, manifest: hashText('m1'), stored: hashText('s1'), chunking: some(CHUNKING), mounts: some(hashText('d1')) },
      replaced: { kind: 'Build', identity, source },
    },
    { kind: 'self_installed', seq: 2, at, build: { identity, source, manifest: hashText('m2'), stored: hashText('s2'), chunking: none, mounts: none }, replaced: { kind: 'UnreadableManifest' } },
    { kind: 'self_installed', seq: 3, at, build: { identity, source, manifest: hashText('m3'), stored: hashText('s3'), chunking: none, mounts: none }, replaced: { kind: 'Unknown' } },
  ];
  for (const event of events) {
    const parsed = parseJson(selfEventCodec, selfEventCodec.encode(event));
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.value, event);
  }
  assert.equal(parseJson(selfEventCodec, '{"kind":"self_installed","seq":0}').ok, false);
});

test('X2, 6.2: a record made before chunks were cut by their content reads with no chunking, so its hash is worked out again', () => {
  const at = 1_800_000_000_000;
  assert.ok(Millis.is(at));
  const event: SelfInstalled = { kind: 'self_installed', seq: 0, at, build: { identity, source: hashText('source'), manifest: hashText('m'), stored: hashText('s'), chunking: none, mounts: none }, replaced: { kind: 'Nothing' } };
  const older = selfEventCodec.encode(event).replace(',"chunking":null', '').replace(',"mounts":null', '');
  assert.ok(!older.includes('chunking') && !older.includes('mounts'));
  assert.deepEqual(parseJson(selfEventCodec, older), { ok: true, value: event });
});
