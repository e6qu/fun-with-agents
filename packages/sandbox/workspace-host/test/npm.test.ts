// The workspace's half of npm_install (design 7.6): a tarball is checked,
// unpacked and written as one transaction, recorded beside the project, and
// taken out again; nothing an install did not place is overwritten, and a
// package that cannot be written whole leaves nothing behind.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { LayerId, Millis, WorkspacePath, utf8Decode, utf8Encode } from '@fwa/core';
import type { SyncFs } from '@fwa/core';
import type { NpmReply, PackageSource, Plan } from '@fwa/npm';
import { WorkspaceFs } from '../src/index.ts';
import { NPM_RECORDS, handleNpm } from '../src/realm/npm.ts';
import { openNodeBlockStore } from '../src/fs/node-store.ts';
import { integrityOf, tarballOf } from '../../../agent/tools/test/support/npm-registry.ts';
import type { FixturePackage } from '../../../agent/tools/test/support/npm-registry.ts';

const directories: string[] = [];

after(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

function path(text: string): WorkspacePath {
  if (WorkspacePath.is(text)) return text;
  throw new Error(`not a path: ${text}`);
}

function fsOptions(file: string, maxFileBytes: number) {
  let layers = 0;
  let clock = 1_800_000_000_000;
  return {
    store: openNodeBlockStore(file),
    now: () => {
      clock += 1;
      if (Millis.is(clock)) return clock;
      throw new Error('not a time');
    },
    newLayerId: () => {
      layers += 1;
      const layer = `N${layers}`;
      if (LayerId.is(layer)) return layer;
      throw new Error('bad layer id');
    },
    pageCacheBytes: 1024 * 1024,
    maxFileBytes,
    maxLayerDepth: 8,
    chunking: { minBytes: 16_384, averageBytes: 65_536, maxBytes: 262_144 },
  };
}

interface Workspace {
  readonly fs: WorkspaceFs;
  readonly layer: LayerId;
  readonly view: SyncFs;
  readonly file: string;
}

function workspace(maxFileBytes = 64 * 1024 * 1024): Workspace {
  const directory = mkdtempSync(join(tmpdir(), 'fwa-npm-realm-'));
  directories.push(directory);
  const file = join(directory, 'workspace.db');
  const { fs, root } = WorkspaceFs.create(fsOptions(file, maxFileBytes));
  const view = fs.view(root);
  assert.ok(view.makeDirectory(path('/app'), 0o755).ok);
  writeText(view, '/app/package.json', '{"name":"app","dependencies":{"a":"1.0.0"}}');
  fs.commit();
  return { fs, layer: root, view, file };
}

function writeText(view: SyncFs, file: string, content: string): void {
  const created = view.create(path(file), 0o644);
  if (!created.ok && created.error.kind !== 'AlreadyExists') throw new Error(`${file}: ${created.error.kind}`);
  assert.ok(view.truncate(path(file), 0).ok);
  assert.ok(view.write(path(file), 0, utf8Encode(content)).ok);
}

function readText(view: SyncFs, file: string): string | undefined {
  const info = view.stat(path(file));
  if (!info.ok) return undefined;
  const bytes = view.read(path(file), 0, info.value.size);
  if (!bytes.ok) return undefined;
  const decoded = utf8Decode(bytes.value);
  return decoded.kind === 'Text' ? decoded.text : '<binary>';
}

function exists(view: SyncFs, file: string): boolean {
  return view.stat(path(file)).ok;
}

const A: FixturePackage = {
  name: 'a',
  version: '1.0.0',
  scripts: { postinstall: 'node setup.js' },
  bin: { a: 'cli.js' },
  files: { 'index.js': 'module.exports = 1;', 'lib/deep/x.js': 'x', 'cli.js': '#!/usr/bin/env node' },
  raw: [{ path: 'package/link', type: '2', linkname: 'index.js' }],
};

function sourceOf(pkg: FixturePackage, location: string, tarball: Uint8Array): PackageSource {
  return { directory: path('/app'), location, name: pkg.name, version: pkg.version, integrity: integrityOf(tarball), source: `https://registry.fixture.example/${pkg.name}/-/${pkg.name}-${pkg.version}.tgz` };
}

async function place(w: Workspace, pkg: FixturePackage, location: string, options: { readonly integrity?: string; readonly maxUnpackedBytes?: number } = {}): Promise<NpmReply> {
  const tarball = tarballOf(pkg);
  const source = sourceOf(pkg, location, tarball);
  return handleNpm(w.fs, { kind: 'Place', layer: w.layer, source: { ...source, integrity: options.integrity ?? source.integrity }, tarball, maxUnpackedBytes: options.maxUnpackedBytes ?? 1 << 24 });
}

async function survey(w: Workspace): Promise<Extract<NpmReply, { kind: 'Surveyed' }>> {
  const reply = await handleNpm(w.fs, { kind: 'Survey', layer: w.layer, directory: path('/app'), maxFileBytes: 1 << 20 });
  assert.equal(reply.kind, 'Surveyed', JSON.stringify(reply));
  if (reply.kind !== 'Surveyed') throw new Error('unreachable');
  return reply;
}

test('7.6: a package is unpacked into its place, recorded beside the project, and kept across a reopen; links are not written', async () => {
  const w = workspace();
  const placed = await place(w, A, 'node_modules/a');
  assert.equal(placed.kind, 'Placed', JSON.stringify(placed));
  if (placed.kind !== 'Placed') return;
  assert.deepEqual(placed.skipped, ['link']);
  assert.equal(placed.record.files, 4);
  assert.deepEqual(placed.record.scripts, { kind: 'Scripts', names: ['postinstall'] });
  assert.deepEqual(placed.record.bin, ['a']);
  assert.equal(readText(w.view, '/app/node_modules/a/lib/deep/x.js'), 'x');
  assert.ok(!exists(w.view, '/app/node_modules/a/link'));
  assert.ok(!exists(w.view, '/app/node_modules/.bin'));
  const info = w.view.stat(path('/app/node_modules/a/cli.js'));
  assert.ok(info.ok);

  // Durable: a reopened workspace finds the package and its record.
  const reopened = WorkspaceFs.open(fsOptions(w.file, 64 * 1024 * 1024));
  const again: Workspace = { fs: reopened, layer: w.layer, view: reopened.view(w.layer), file: w.file };
  const found = await survey(again);
  assert.deepEqual(found.installed.map((r) => `${r.location} ${r.version}`), ['node_modules/a 1.0.0']);
  assert.equal(found.manifest.kind, 'Some');
  assert.equal(found.lock.kind, 'None');
  assert.equal(found.remembered.kind, 'None');
});

test('7.6: a tarball that does not match its integrity, or unpacks to more than allowed, leaves no trace', async () => {
  const w = workspace();
  const wrong = await place(w, A, 'node_modules/a', { integrity: integrityOf(utf8Encode('something else')) });
  assert.deepEqual(wrong, { kind: 'NpmFailed', failure: { kind: 'IntegrityMismatch', location: 'node_modules/a', integrity: integrityOf(utf8Encode('something else')) } });
  const large = await place(w, A, 'node_modules/a', { maxUnpackedBytes: 100 });
  assert.ok(large.kind === 'NpmFailed' && large.failure.kind === 'UnpackedTooLarge');
  assert.ok(!exists(w.view, '/app/node_modules'));
  assert.ok(!exists(w.view, NPM_RECORDS));
});

test('7.6: a package that cannot be written whole is undone: nothing of it, and no record, is left', async () => {
  const w = workspace(64);
  const big: FixturePackage = { name: 'big', version: '1.0.0', files: { 'small.js': 'x', 'z-large.js': 'y'.repeat(1000) } };
  const reply = await place(w, big, 'node_modules/big');
  assert.ok(reply.kind === 'NpmFailed' && reply.failure.kind === 'Filesystem', JSON.stringify(reply));
  assert.ok(!exists(w.view, '/app/node_modules/big'));
  assert.deepEqual((await survey(w)).installed, []);
});

test('7.6: install overwrites only what an install placed; a replaced package takes what was nested in it along', async () => {
  const w = workspace();
  assert.ok(w.view.makeDirectory(path('/app/node_modules'), 0o755).ok);
  assert.ok(w.view.makeDirectory(path('/app/node_modules/mine'), 0o755).ok);
  writeText(w.view, '/app/node_modules/mine/index.js', 'hand written');
  const refused = await place(w, { name: 'mine', version: '1.0.0' }, 'node_modules/mine');
  assert.deepEqual(refused, { kind: 'NpmFailed', failure: { kind: 'NotPlacedHere', path: '/app/node_modules/mine' } });
  assert.equal(readText(w.view, '/app/node_modules/mine/index.js'), 'hand written');
  const notRecorded = await handleNpm(w.fs, { kind: 'Remove', layer: w.layer, directory: path('/app'), location: 'node_modules/mine' });
  assert.deepEqual(notRecorded, { kind: 'NpmFailed', failure: { kind: 'NotRecorded', location: 'node_modules/mine' } });

  assert.equal((await place(w, A, 'node_modules/a')).kind, 'Placed');
  assert.equal((await place(w, { name: 'c', version: '1.0.0' }, 'node_modules/a/node_modules/c')).kind, 'Placed');
  assert.deepEqual((await survey(w)).installed.map((r) => r.location).sort(), ['node_modules/a', 'node_modules/a/node_modules/c']);
  const replaced = await place(w, { ...A, version: '1.1.0', files: { 'index.js': 'module.exports = 2;' } }, 'node_modules/a');
  assert.equal(replaced.kind, 'Placed');
  assert.ok(!exists(w.view, '/app/node_modules/a/lib'));
  assert.ok(!exists(w.view, '/app/node_modules/a/node_modules/c'));
  assert.deepEqual((await survey(w)).installed.map((r) => `${r.location} ${r.version}`), ['node_modules/a 1.1.0']);

  const removed = await handleNpm(w.fs, { kind: 'Remove', layer: w.layer, directory: path('/app'), location: 'node_modules/a' });
  assert.deepEqual(removed, { kind: 'Removed' });
  assert.ok(!exists(w.view, '/app/node_modules/a'));
  assert.deepEqual((await survey(w)).installed, []);
});

test('7.6: a bundling package is placed with its bundle, whose packages its record names; nothing is written over them', async () => {
  const w = workspace();
  const bundler: FixturePackage = {
    name: 'bundler',
    version: '1.0.0',
    files: {
      'index.js': 'module.exports = 1;',
      'node_modules/inner/package.json': '{"name":"inner","version":"1.0.0"}',
      'node_modules/inner/node_modules/deeper/package.json': '{"name":"deeper","version":"1.0.0"}',
      'node_modules/@scope/shared/package.json': '{"name":"@scope/shared","version":"1.0.0"}',
      'node_modules/.cache/notes.txt': 'not a package',
    },
  };
  const placed = await place(w, bundler, 'node_modules/bundler');
  assert.equal(placed.kind, 'Placed', JSON.stringify(placed));
  if (placed.kind !== 'Placed') return;
  assert.deepEqual(placed.record.bundled, ['node_modules/bundler/node_modules/@scope/shared', 'node_modules/bundler/node_modules/inner']);
  assert.deepEqual((await survey(w)).installed.map((r) => r.bundled), [placed.record.bundled]);
  // The realm never writes over the bundle: the tool does not ask it to, and were it asked, it refuses.
  const over = await place(w, { name: 'inner', version: '1.1.0' }, 'node_modules/bundler/node_modules/inner');
  assert.deepEqual(over, { kind: 'NpmFailed', failure: { kind: 'NotPlacedHere', path: '/app/node_modules/bundler/node_modules/inner' } });
  assert.equal(readText(w.view, '/app/node_modules/bundler/node_modules/inner/package.json'), '{"name":"inner","version":"1.0.0"}');
});

test('7.6: a record whose package was removed by other means is given back as stale; a remembered plan is kept and read back', async () => {
  const w = workspace();
  assert.equal((await place(w, A, 'node_modules/a')).kind, 'Placed');
  for (const file of ['index.js', 'cli.js', 'package.json', 'lib/deep/x.js']) assert.ok(w.view.remove(path(`/app/node_modules/a/${file}`)).ok);
  for (const directory of ['lib/deep', 'lib', '']) assert.ok(w.view.remove(path(`/app/node_modules/a${directory === '' ? '' : `/${directory}`}`)).ok);
  const found = await survey(w);
  assert.deepEqual(found.installed, []);
  assert.deepEqual(found.stale, ['node_modules/a']);

  const plan: Plan = { placements: [], skipped: [{ kind: 'PlatformOptional', location: 'node_modules/x', name: 'x' }] };
  assert.deepEqual(await handleNpm(w.fs, { kind: 'Remember', layer: w.layer, directory: path('/app'), remembered: { key: 'the-key', plan } }), { kind: 'Remembered' });
  const remembered = (await survey(w)).remembered;
  assert.deepEqual(remembered, { kind: 'Some', value: { key: 'the-key', plan } });
});
