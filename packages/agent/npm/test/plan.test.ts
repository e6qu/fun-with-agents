// The computation of npm install (7.6): reading tarballs, where a package's
// tarball is on the configured registry, the plan a lock gives, the tree a
// project without a lock resolves to, and what an install changes.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { none, some } from '@fwa/core';
import {
  bundleHolding,
  bundlesOf,
  changesFor,
  npmReplyCodec,
  npmRequestCodec,
  planFromLock,
  planKey,
  readLock,
  readManifest,
  readPackument,
  readTar,
  registryTarball,
  resolveTree,
  scriptNeed,
  shasumIntegrity,
  strongestDigest,
} from '@fwa/npm';
import type { Known, Manifest, NpmReply, NpmRequest, PackageRecord, Plan, Resolution } from '@fwa/npm';
import { parseJson } from '@fwa/codec';

const REGISTRY = 'https://registry.fixture.example/';

// --- tarballs ---------------------------------------------------------------------------

interface Entry {
  readonly name: string;
  readonly type?: string;
  readonly mode?: number;
  readonly data?: Uint8Array;
}

function header(name: string, type: string, size: number, mode: number): Uint8Array {
  const block = new Uint8Array(512);
  const put = (text: string, at: number): void => block.set(new TextEncoder().encode(text), at);
  put(name.slice(0, 100), 0);
  put(`${mode.toString(8).padStart(7, '0')}\0`, 100);
  put(`${size.toString(8).padStart(11, '0')}\0`, 124);
  put(type, 156);
  put('ustar\0', 257);
  put('00', 263);
  block.fill(0x20, 148, 156);
  let sum = 0;
  for (const byte of block) sum += byte;
  put(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return block;
}

function padded(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(Math.ceil(data.length / 512) * 512);
  out.set(data);
  return out;
}

function archive(entries: readonly Entry[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const entry of entries) {
    const data = entry.data ?? new Uint8Array();
    parts.push(header(entry.name, entry.type ?? '0', data.length, entry.mode ?? 0o644), padded(data));
  }
  parts.push(new Uint8Array(1024));
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let length = body.length + 1;
  while (`${length}${body}`.length !== length) length = `${length}${body}`.length;
  return `${length}${body}`;
}

test('7.6: a tarball is read as npm unpacks it: the top folder dropped, long names from pax and GNU headers, links left out', () => {
  const long = `package/${'deep/'.repeat(30)}file.js`;
  const tar = archive([
    { name: 'package/', type: '5', mode: 0o755 },
    { name: 'package/package.json', data: bytes('{"name":"x"}') },
    { name: 'package/bin/cli.js', mode: 0o755, data: bytes('#!/usr/bin/env node') },
    { name: 'PaxHeader', type: 'x', data: bytes(paxRecord('path', long)) },
    { name: 'short-stand-in', data: bytes('pax') },
    { name: '././@LongLink', type: 'L', data: bytes(`package/${'gnu/'.repeat(30)}file.js\0`) },
    { name: 'short-stand-in-2', data: bytes('gnu') },
    { name: 'package/link', type: '2' },
    { name: 'package/empty-dir', type: '5' },
    { name: 'package/package.json', data: bytes('{"name":"y"}') },
  ]);
  const read = readTar(tar);
  assert.ok(read.ok, JSON.stringify(read));
  const files = new Map(read.value.files.map((file) => [file.path, file]));
  assert.deepEqual([...files.keys()].sort(), ['bin/cli.js', `${'deep/'.repeat(30)}file.js`, `${'gnu/'.repeat(30)}file.js`, 'package.json']);
  assert.equal(new TextDecoder().decode(files.get('package.json')?.content), '{"name":"y"}', 'a later entry replaces an earlier one');
  assert.equal(files.get('bin/cli.js')?.executable, true);
  assert.equal(files.get('package.json')?.executable, false);
  assert.deepEqual(read.value.skipped, ['link']);
  assert.deepEqual(read.value.directories, ['empty-dir']);
});

test('7.6: a tarball with a name that reaches outside the package, a bad checksum, or too few bytes is refused', () => {
  const unsafe = readTar(archive([{ name: 'package/../../etc/passwd', data: bytes('x') }]));
  assert.ok(!unsafe.ok && unsafe.error.kind === 'UnsafeName');
  const backslash = readTar(archive([{ name: 'package\\..\\x', data: bytes('x') }]));
  assert.ok(!backslash.ok && backslash.error.kind === 'UnsafeName');
  const good = archive([{ name: 'package/a.js', data: bytes('hello') }]);
  const corrupt = good.slice();
  corrupt[0] = 0x71;
  const bad = readTar(corrupt);
  assert.ok(!bad.ok && bad.error.kind === 'BadHeader');
  const truncated = readTar(good.subarray(0, 600));
  assert.ok(!truncated.ok && truncated.error.kind === 'Truncated');
});

// --- the registry's tarballs and integrity ---------------------------------------------

test("7.6: a tarball is fetched from the configured registry, whatever registry the lock or packument names; one that is not a registry's tarball has no place", () => {
  assert.deepEqual(registryTarball(REGISTRY, 'a', '1.0.0', none), some(`${REGISTRY}a/-/a-1.0.0.tgz`));
  assert.deepEqual(registryTarball(REGISTRY, '@s/e', '2.0.0', some('https://registry.npmjs.org/@s/e/-/e-2.0.0.tgz')), some(`${REGISTRY}@s/e/-/e-2.0.0.tgz`));
  assert.deepEqual(registryTarball(REGISTRY, '@s/e', '2.0.0', some('https://mirror.example/npm/@s%2fe/-/e-2.0.0.tgz')), some(`${REGISTRY}@s/e/-/e-2.0.0.tgz`));
  assert.equal(registryTarball(REGISTRY, 'a', '1.0.0', some('git+https://github.com/x/a.git#abc')).kind, 'None');
  assert.equal(registryTarball(REGISTRY, 'a', '1.0.0', some('https://example.com/downloads/a.tgz')).kind, 'None');
  assert.equal(registryTarball(REGISTRY, 'a', '1.0.0', some('https://example.com/xa/-/a-1.0.0.tgz')).kind, 'None', 'the name must be a whole path part');
});

test('7.6: the strongest digest of an integrity string is the one content must match; a shasum is an integrity too', () => {
  const content = bytes('tarball');
  const sha512 = createHash('sha512').update(content).digest('base64');
  const sha1 = createHash('sha1').update(content).digest('base64');
  assert.deepEqual(strongestDigest(`sha1-${sha1} sha512-${sha512}`), some({ algorithm: 'sha512', digest: sha512 }));
  assert.deepEqual(strongestDigest(`md5-abc sha1-${sha1}`), some({ algorithm: 'sha1', digest: sha1 }));
  assert.equal(strongestDigest('md5-abc').kind, 'None');
  assert.deepEqual(shasumIntegrity(createHash('sha1').update(content).digest('hex')), some(`sha1-${sha1}`));
  assert.equal(shasumIntegrity('not hex').kind, 'None');
});

// --- packuments and manifests ----------------------------------------------------------

interface Version {
  readonly dependencies?: Record<string, string>;
  readonly optionalDependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
  readonly peerDependenciesMeta?: Record<string, { optional: boolean }>;
  readonly bundleDependencies?: readonly string[];
  readonly os?: readonly string[];
  readonly integrity?: string | null;
}

function packument(name: string, versions: Record<string, Version>, latest?: string): Known {
  const raw = {
    name,
    'dist-tags': { latest: latest ?? Object.keys(versions).at(-1) },
    versions: Object.fromEntries(
      Object.entries(versions).map(([version, v]) => [
        version,
        {
          name,
          version,
          ...v,
          integrity: undefined,
          dist: { tarball: `https://registry.npmjs.org/${name}/-/${name.replace(/^@[^/]+\//, '')}-${version}.tgz`, ...(v.integrity === null ? {} : { integrity: v.integrity ?? `sha512-${name}${version}` }) },
        },
      ]),
    ),
  };
  const read = readPackument(JSON.stringify(raw));
  assert.ok(read.ok);
  return { kind: 'Found', packument: read.value };
}

function manifest(raw: Record<string, unknown>): Manifest {
  const read = readManifest(JSON.stringify({ name: 'app', version: '1.0.0', ...raw }));
  assert.ok(read.ok, JSON.stringify(read));
  return read.value;
}

/** Runs the resolution to the end, answering what it needs from `registry`, and gives location to version. */
function resolve(project: Manifest, registry: ReadonlyMap<string, Known>, maxPackages = 100): { readonly resolution: Resolution; readonly asked: readonly (readonly string[])[] } {
  const known = new Map<string, Known>();
  const asked: string[][] = [];
  for (;;) {
    const resolution = resolveTree(project, known, REGISTRY, maxPackages);
    if (resolution.kind !== 'Need') return { resolution, asked };
    asked.push([...resolution.names]);
    for (const name of resolution.names) known.set(name, registry.get(name) ?? { kind: 'Absent' });
  }
}

function layout(plan: Plan): Record<string, string> {
  return Object.fromEntries(plan.placements.map((p) => [p.location, p.version]));
}

function resolved(project: Manifest, registry: ReadonlyMap<string, Known>): Plan {
  const { resolution } = resolve(project, registry);
  assert.equal(resolution.kind, 'Resolved', JSON.stringify(resolution));
  if (resolution.kind !== 'Resolved') throw new Error('unreachable');
  return resolution.plan;
}

const registryOf = (...entries: readonly (readonly [string, Known])[]): ReadonlyMap<string, Known> => new Map(entries);

test('7.6: without a lock, each package goes as high as it can, nested only where another version holds the higher place', () => {
  const registry = registryOf(
    ['a', packument('a', { '1.0.0': { dependencies: { c: '^1.0.0', d: '^1.0.0' } } })],
    ['b', packument('b', { '1.0.0': { dependencies: { d: '^1.0.0' } } })],
    ['c', packument('c', { '1.0.0': {}, '1.1.0': {}, '2.0.0': {} })],
    ['d', packument('d', { '1.0.0': {}, '1.2.0': {} })],
  );
  const plan = resolved(manifest({ dependencies: { a: '^1', b: '1.x' }, devDependencies: { c: '>=2' } }), registry);
  assert.deepEqual(layout(plan), {
    'node_modules/a': '1.0.0',
    'node_modules/b': '1.0.0',
    'node_modules/c': '2.0.0',
    'node_modules/d': '1.2.0',
    'node_modules/a/node_modules/c': '1.1.0',
  });
  assert.deepEqual(plan.placements[0]?.tarball, `${REGISTRY}a/-/a-1.0.0.tgz`);
  assert.deepEqual(plan.placements[0]?.integrity, 'sha512-a1.0.0');
});

test('7.6: a peer that is not optional is installed; an optional peer is not, and a bundled dependency is not looked for at all', () => {
  const registry = registryOf(
    ['plugin', packument('plugin', { '1.0.0': { peerDependencies: { host: '^2.0.0', maybe: '*' }, peerDependenciesMeta: { maybe: { optional: true } } } })],
    ['wrapper', packument('wrapper', { '1.0.0': { dependencies: { plugin: '1.0.0', inside: '1.0.0' }, bundleDependencies: ['inside'] } })],
    ['host', packument('host', { '1.0.0': {}, '2.0.0': {} })],
  );
  const { resolution, asked } = resolve(manifest({ dependencies: { wrapper: '1.0.0' } }), registry);
  assert.equal(resolution.kind, 'Resolved');
  if (resolution.kind !== 'Resolved') return;
  assert.deepEqual(layout(resolution.plan), { 'node_modules/host': '2.0.0', 'node_modules/plugin': '1.0.0', 'node_modules/wrapper': '1.0.0' });
  assert.ok(!asked.flat().includes('inside'), 'the bundled dependency comes in its tarball');
  assert.ok(!asked.flat().includes('maybe'), 'an optional peer is not installed');
});

test('7.6: an optional package for other systems is laid out, then left out with what only it needs; one also needed elsewhere stays', () => {
  const registry = registryOf(
    ['tool', packument('tool', { '1.0.0': { optionalDependencies: { 'tool-aix': '1.0.0' }, dependencies: { shared: '1.0.0' } } })],
    ['tool-aix', packument('tool-aix', { '1.0.0': { os: ['aix'], dependencies: { helper: '1.0.0', shared: '1.0.0' } } })],
    ['helper', packument('helper', { '1.0.0': {} })],
    ['shared', packument('shared', { '1.0.0': {} })],
  );
  const plan = resolved(manifest({ dependencies: { tool: '1.0.0' } }), registry);
  assert.deepEqual(layout(plan), { 'node_modules/shared': '1.0.0', 'node_modules/tool': '1.0.0' });
  assert.deepEqual(
    plan.skipped.map((s) => `${s.kind} ${'location' in s ? s.location : ''}`).sort(),
    ['OnlyForSkipped node_modules/helper', 'PlatformOptional node_modules/tool-aix'],
  );
});

test('7.6: without a lock, a missing package, a version no range matches, a git dependency, and the package limit are each said', () => {
  const registry = registryOf(['a', packument('a', { '1.0.0': {}, '1.5.0': {} }, '1.5.0')]);
  const missing = resolve(manifest({ dependencies: { nope: '^1.0.0' } }), registry).resolution;
  assert.deepEqual(missing, { kind: 'Failed', failure: { kind: 'UnknownPackage', by: 'the project', name: 'nope' } });
  const none2 = resolve(manifest({ dependencies: { a: '^2.0.0' } }), registry).resolution;
  assert.ok(none2.kind === 'Failed' && none2.failure.kind === 'NoMatchingVersion' && none2.failure.latest.kind === 'Some' && none2.failure.latest.value === '1.5.0');
  const optional = resolved(manifest({ optionalDependencies: { nope: '1.0.0' }, dependencies: { g: 'github:x/g', a: 'latest' } }), registry);
  assert.deepEqual(layout(optional), { 'node_modules/a': '1.5.0' });
  assert.deepEqual(optional.skipped.map((s) => s.kind).sort(), ['OptionalUnavailable', 'UnsupportedSpec']);
  const big = resolve(manifest({ dependencies: { a: '1.0.0' } }), registry, 0).resolution;
  assert.deepEqual(big, { kind: 'Failed', failure: { kind: 'TooManyPackages', limit: 0 } });
  const noIntegrity = resolve(manifest({ dependencies: { b: '1.0.0' } }), registryOf(['b', packument('b', { '1.0.0': { integrity: null } })])).resolution;
  assert.ok(noIntegrity.kind === 'Failed' && noIntegrity.failure.kind === 'Conflict');
});

test('7.6: the layout does not depend on the order packuments arrive in', () => {
  const registry = registryOf(
    ['a', packument('a', { '1.0.0': { dependencies: { x: '^1.0.0' } } })],
    ['b', packument('b', { '1.0.0': { dependencies: { x: '^2.0.0' } } })],
    ['x', packument('x', { '1.0.0': {}, '2.0.0': {} })],
  );
  const project = manifest({ dependencies: { b: '1.0.0', a: '1.0.0' } });
  const all = new Map(registry);
  const once = resolveTree(project, all, REGISTRY, 100);
  assert.equal(once.kind, 'Resolved');
  if (once.kind === 'Resolved') {
    assert.deepEqual(layout(once.plan), { 'node_modules/a': '1.0.0', 'node_modules/b': '1.0.0', 'node_modules/x': '1.0.0', 'node_modules/b/node_modules/x': '2.0.0' });
    assert.deepEqual(layout(resolved(project, registry)), layout(once.plan));
  }
});

test('7.6: the key of a resolved plan changes with the dependencies and the registry, not with their order', () => {
  const one = manifest({ dependencies: { a: '^1', b: '1.x' } });
  const reordered = manifest({ dependencies: { b: '1.x', a: '^1' }, scripts: { test: 'x' } });
  assert.equal(planKey(one, REGISTRY), planKey(reordered, REGISTRY));
  assert.notEqual(planKey(one, REGISTRY), planKey(manifest({ dependencies: { a: '^2', b: '1.x' } }), REGISTRY));
  assert.notEqual(planKey(one, REGISTRY), planKey(manifest({ devDependencies: { a: '^1', b: '1.x' } }), REGISTRY));
  assert.notEqual(planKey(one, REGISTRY), planKey(one, 'https://other.example/'));
});

// --- lock files -------------------------------------------------------------------------

function lock(packages: Record<string, Record<string, unknown>>): string {
  return JSON.stringify({ name: 'app', lockfileVersion: 3, packages });
}

const ROOT = { name: 'app', version: '1.0.0', dependencies: { a: '^1.0.0', git: 'github:x/git' }, optionalDependencies: { fse: '^2.0.0' } };

function entry(name: string, version: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { version, resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`, integrity: `sha512-${name}${version}`, ...extra };
}

test('7.6: with a lock, the lock decides versions and places; platform packages, git sources and what is inside them are left out; bundled ones come in their tarball', () => {
  const project = manifest({ dependencies: { a: '^1.0.0', git: 'github:x/git' }, optionalDependencies: { fse: '^2.0.0' } });
  const text = lock({
    '': ROOT,
    'node_modules/a': entry('a', '1.0.0', { dependencies: { b: '1' }, hasInstallScript: true }),
    'node_modules/a/node_modules/b': entry('b', '1.0.0'),
    'node_modules/a/node_modules/bundled': { version: '3.0.0', inBundle: true },
    'node_modules/fse': entry('fse', '2.3.0', { optional: true, os: ['darwin'] }),
    'node_modules/fse/node_modules/inner': entry('inner', '1.0.0', { optional: true }),
    'node_modules/git': { version: '1.0.0', resolved: 'git+ssh://git@github.com/x/git.git#abc' },
  });
  const read = readLock(text);
  assert.ok(read.ok);
  const plan = planFromLock(project, read.value, REGISTRY);
  assert.ok(plan.ok, JSON.stringify(plan));
  assert.deepEqual(layout(plan.value), { 'node_modules/a': '1.0.0', 'node_modules/a/node_modules/b': '1.0.0' });
  assert.equal(plan.value.placements[0]?.tarball, `${REGISTRY}a/-/a-1.0.0.tgz`);
  assert.equal(plan.value.placements[0]?.hasInstallScript, true);
  assert.deepEqual(plan.value.skipped.map((s) => s.kind).sort(), ['InsideSkipped', 'NotFromRegistry', 'PlatformOptional']);
});

test('7.6: a lock that disagrees with package.json, links folders, is of version 1, or lacks an integrity is refused', () => {
  const project = manifest({ dependencies: { a: '^2.0.0' } });
  const stale = readLock(lock({ '': { name: 'app', dependencies: { a: '^1.0.0' } }, 'node_modules/a': entry('a', '1.0.0') }));
  assert.ok(stale.ok);
  const refused = planFromLock(project, stale.value, REGISTRY);
  assert.ok(!refused.ok && refused.error.kind === 'StaleLock');
  const current = { '': { name: 'app', dependencies: { a: '^2.0.0' } } };
  const linked = readLock(lock({ ...current, 'node_modules/a': { resolved: 'packages/a', link: true }, 'packages/a': { version: '2.0.0' } }));
  assert.ok(linked.ok);
  const linkRefused = planFromLock(project, linked.value, REGISTRY);
  assert.ok(!linkRefused.ok && linkRefused.error.kind === 'Linked');
  const old = readLock(JSON.stringify({ name: 'app', lockfileVersion: 1, dependencies: {} }));
  assert.ok(old.ok);
  const oldRefused = planFromLock(project, old.value, REGISTRY);
  assert.ok(!oldRefused.ok && oldRefused.error.kind === 'LockVersion');
  const noIntegrity = readLock(lock({ ...current, 'node_modules/a': { version: '2.0.0', resolved: 'https://registry.npmjs.org/a/-/a-2.0.0.tgz' } }));
  assert.ok(noIntegrity.ok);
  const integrityRefused = planFromLock(project, noIntegrity.value, REGISTRY);
  assert.ok(!integrityRefused.ok && integrityRefused.error.kind === 'BadEntry');
});

// --- what an install changes -------------------------------------------------------------

function recordOf(location: string, name: string, version: string, bundled: readonly string[] = []): PackageRecord {
  return { directory: '/app' as PackageRecord['directory'], location, name, version, integrity: `sha512-${name}${version}`, source: `${REGISTRY}${name}`, files: 1, bytes: 1, scripts: { kind: 'None' }, bin: [], bundled };
}

test('7.6: an install keeps what is in place as the plan wants it, takes out what it no longer wants, and places again what is nested in a replaced package', () => {
  const plan = resolved(
    manifest({ dependencies: { a: '1.0.0', c: '2.0.0' } }),
    registryOf(['a', packument('a', { '1.0.0': { dependencies: { c: '1.0.0' } } })], ['c', packument('c', { '1.0.0': {}, '2.0.0': {} })]),
  );
  const installed = [
    recordOf('node_modules/a', 'a', '0.9.0'),
    recordOf('node_modules/a/node_modules/c', 'c', '1.0.0'),
    recordOf('node_modules/c', 'c', '2.0.0'),
    recordOf('node_modules/gone', 'gone', '1.0.0'),
    recordOf('node_modules/gone/node_modules/x', 'x', '1.0.0'),
  ];
  const changes = changesFor(plan.placements, installed);
  assert.deepEqual(changes.kept.map((r) => r.location), ['node_modules/c']);
  assert.deepEqual(changes.removals, ['node_modules/a', 'node_modules/gone']);
  assert.deepEqual(changes.placements.map((p) => p.location), ['node_modules/a', 'node_modules/a/node_modules/c']);
});

test('7.6: what a bundling package in place brought is kept, as npm keeps it: nothing the plan has at or inside it is placed; what the bundle lacks is', () => {
  // `bundler` bundles `inner`, whose `shared` its tarball brings too. It also needs `shared` and `lone` itself, at
  // versions the project's own are not, so both are planned inside it; the bundle has a `shared` and no `lone`.
  const plan = resolved(
    manifest({ dependencies: { bundler: '1.0.0', shared: '2.0.0', lone: '2.0.0' } }),
    registryOf(
      ['bundler', packument('bundler', { '1.0.0': { dependencies: { inner: '1.0.0', shared: '^1.0.0', lone: '^1.0.0' }, bundleDependencies: ['inner'] } })],
      ['shared', packument('shared', { '1.0.0': {}, '1.1.0': { dependencies: { deep: '1.0.0' } }, '2.0.0': {} })],
      ['deep', packument('deep', { '1.0.0': {} })],
      ['lone', packument('lone', { '1.0.0': {}, '2.0.0': {} })],
    ),
  );
  assert.deepEqual(layout(plan), {
    'node_modules/bundler': '1.0.0',
    'node_modules/deep': '1.0.0',
    'node_modules/lone': '2.0.0',
    'node_modules/shared': '2.0.0',
    'node_modules/bundler/node_modules/lone': '1.0.0',
    'node_modules/bundler/node_modules/shared': '1.1.0',
  });
  const bundler = recordOf('node_modules/bundler', 'bundler', '1.0.0', ['node_modules/bundler/node_modules/inner', 'node_modules/bundler/node_modules/shared']);
  const kept = changesFor(plan.placements, [bundler]);
  assert.deepEqual(kept.kept.map((r) => r.location), ['node_modules/bundler']);
  assert.deepEqual(kept.provided, [{ location: 'node_modules/bundler/node_modules/shared', bundler: 'node_modules/bundler' }]);
  assert.deepEqual(kept.placements.map((p) => p.location), ['node_modules/deep', 'node_modules/lone', 'node_modules/shared', 'node_modules/bundler/node_modules/lone']);
  assert.deepEqual(kept.removals, []);
  // A bundling package placed again brings its bundle again; until then nothing is taken to be there.
  const replaced = changesFor(plan.placements, [{ ...bundler, version: '0.9.0' }]);
  assert.deepEqual(replaced.provided, []);
  assert.deepEqual(replaced.removals, ['node_modules/bundler']);
  assert.ok(replaced.placements.some((p) => p.location === 'node_modules/bundler/node_modules/shared'));
  assert.deepEqual(bundleHolding('node_modules/bundler/node_modules/shared/node_modules/x', bundlesOf(bundler)), some({ location: 'node_modules/bundler/node_modules/shared', bundler: 'node_modules/bundler' }));
  assert.deepEqual(bundleHolding('node_modules/bundler/node_modules/sharedx', bundlesOf(bundler)), none);
});

test('7.6: install scripts are classified: a binding.gyp, gypfile or a native build tool means a native addon', () => {
  const of = (raw: Record<string, unknown>): Manifest => manifest(raw);
  assert.deepEqual(scriptNeed(of({}), true), { kind: 'Native', reason: 'it has a binding.gyp' });
  assert.deepEqual(scriptNeed(of({ gypfile: true }), false), { kind: 'Native', reason: 'its package.json sets gypfile' });
  assert.deepEqual(scriptNeed(of({ scripts: { install: 'prebuild-install || node-gyp rebuild' } }), false), { kind: 'Native', reason: 'its install script runs node-gyp' });
  assert.deepEqual(scriptNeed(of({ scripts: { postinstall: 'node setup.js', test: 'x' } }), false), { kind: 'Scripts', names: ['postinstall'] });
  assert.deepEqual(scriptNeed(of({ scripts: { test: 'x' } }), false), { kind: 'None' });
});

// --- what crosses to the realm -------------------------------------------------------------

test('7.6: the requests and replies of the realm survive their codecs, a remembered plan included', () => {
  const plan = resolved(
    manifest({ dependencies: { a: '1.0.0' }, optionalDependencies: { g: 'github:x/g' } }),
    registryOf(['a', packument('a', { '1.0.0': {} })]),
  );
  const requests: readonly NpmRequest[] = [
    { kind: 'Remember', layer: 'layer-1' as never, directory: '/app' as never, remembered: { key: 'k', plan } },
    { kind: 'Survey', layer: 'layer-1' as never, directory: '/app' as never, maxFileBytes: 100 },
  ];
  for (const request of requests) {
    const back = parseJson(npmRequestCodec, npmRequestCodec.encode(request));
    assert.ok(back.ok, JSON.stringify(back));
    assert.deepEqual(back.value, request);
  }
  const reply: NpmReply = { kind: 'Remembered' };
  const back = parseJson(npmReplyCodec, npmReplyCodec.encode(reply));
  assert.ok(back.ok);
  assert.deepEqual(back.value, reply);
});
