// `npm_install` end to end with the scripted model (design 7.6, which extends
// 7.2): an agent installs a project's npm dependencies from a stand-in
// registry served in process behind the real egress proxy. No test here opens
// a connection to anything but 127.0.0.1.
//
// What was written is checked against two outside judges, when they are on the
// machine: real npm, installing the same project from the same registry
// (served on 127.0.0.1) with scripts off, must lay out the same tree; and
// real node, run on a copy of the workspace's tree, must resolve every
// dependency to a version its range allows and load the packages.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { WorkspacePath } from '@fwa/core';
import { parseRange, satisfies, parseVersion } from '@fwa/npm';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import { integrityOf, serveOverHttp, standInRegistry } from '../../../agent/tools/test/support/npm-registry.ts';
import type { FixturePackage, StandInRegistry } from '../../../agent/tools/test/support/npm-registry.ts';
import { log, mainState, open, readFile, settled, tempDirectory, toolResults } from './support.ts';
import type { Opened } from './support.ts';

const HOST = 'registry.fixture.example';
const KEYS = { ANTHROPIC_API_KEY: 'sk-ant-test-0000' };
const COMPLETED = { kind: 'Stopped', reason: { kind: 'Completed' } };
const NPM = process.env['FWA_NPM_CLI'] ?? '/opt/tools/node/lib/node_modules/npm/bin/npm-cli.js';

/** The shipped example, with its registry and the egress rule for it pointed at the stand-in. */
function npmConfig(change: (config: { npm: { [key: string]: unknown }; egress: { rules: { id: string; host: string }[] } }) => void = () => undefined): string {
  const config = JSON.parse(exampleConfig(DEFAULT_EXAMPLE));
  config.npm.url = `https://${HOST}/`;
  for (const rule of config.egress.rules) if (rule.id === 'npm-registry') rule.host = HOST;
  change(config);
  return JSON.stringify(config);
}

/** A module that loads its dependencies and says what it is, so loading the root's packages walks the whole tree. */
function index(name: string, version: string, deps: readonly string[]): string {
  return `module.exports = { name: ${JSON.stringify(name)}, version: ${JSON.stringify(version)}, deps: [${deps.map((dep) => `require(${JSON.stringify(dep)})`).join(', ')}] };\n`;
}

function pkg(name: string, version: string, dependencies: { [name: string]: string } = {}, extra: Partial<FixturePackage> = {}): FixturePackage {
  return { name, version, ...(Object.keys(dependencies).length > 0 ? { dependencies } : {}), ...extra, files: { 'index.js': index(name, version, Object.keys(dependencies)), ...(extra.files ?? {}) } };
}

/**
 * A registry whose packages make npm nest: `a` needs a `c` that the project's
 * own `c` is not, and `@scope/e` needs a `d` that `b`'s `d` is not. Others
 * carry install scripts, a native build, executables, a link, and a platform.
 */
const PACKAGES: readonly FixturePackage[] = [
  pkg('a', '1.0.0', { c: '^1.0.0' }),
  pkg('a', '1.2.0', { c: '^1.0.0' }),
  pkg('a', '2.0.0-beta.1', { c: '^2.0.0' }),
  pkg('b', '1.0.0', { d: '^1.0.0', '@scope/e': '^1.0.0' }),
  pkg('c', '1.0.0'),
  pkg('c', '1.1.0'),
  pkg('c', '2.0.0', {}, { bin: { 'c-tool': 'bin/c.js' }, files: { 'bin/c.js': '#!/usr/bin/env node\nconsole.log("c")\n' } }),
  pkg('d', '1.0.0'),
  pkg('d', '1.5.0'),
  pkg('d', '2.0.0'),
  pkg('@scope/e', '1.0.0', { d: '^2.0.0' }),
  pkg('opt', '1.0.0', {}, { os: ['aix'] }),
  pkg('native-thing', '1.0.0', {}, { gypfile: true, files: { 'binding.gyp': '{"targets":[]}\n' } }),
  pkg('scripted', '1.0.0', {}, { scripts: { postinstall: 'node setup.js' }, files: { 'setup.js': '\n' } }),
  pkg('linky', '1.0.0', {}, { raw: [{ path: 'package/alias.js', type: '2', linkname: 'index.js' }] }),
  pkg('old', '1.0.0', {}, { deprecated: 'use new' }),
];

const PROJECT = {
  name: 'app',
  version: '1.0.0',
  dependencies: { a: '^1.0.0', b: '1.x', 'native-thing': '^1.0.0', scripted: '~1.0.0', linky: '*' },
  devDependencies: { c: '>=2.0.0' },
  optionalDependencies: { opt: '^1.0.0' },
};

function results(scripted: { readonly requests: readonly { readonly items: Parameters<typeof toolResults>[0] }[] }, index: number): string[] {
  const request = scripted.requests[index];
  assert.ok(request !== undefined, `no request ${index}`);
  return toolResults(request.items);
}

function workspacePath(path: string): WorkspacePath {
  const parsed = WorkspacePath.parse(path);
  if (!parsed.ok) throw new Error(`not a workspace path: ${path}`);
  return parsed.value;
}

/** Copies a directory of the workspace to the host, files and modes. */
async function exportTree(opened: Opened, from: string, to: string): Promise<void> {
  const layer = mainState(opened).layer;
  const listed = await opened.workspace.fs({ kind: 'List', layer, path: workspacePath(from), depth: 1000 as never });
  if (listed.kind !== 'Listed') throw new Error(`cannot list ${from}: ${listed.kind}`);
  for (const entry of listed.entries) {
    const target = join(to, entry.path.slice(from.length));
    if (entry.kind === 'Directory') {
      mkdirSync(target, { recursive: true });
      continue;
    }
    const read = await opened.workspace.fs({ kind: 'Read', layer, path: entry.path, range: { kind: 'Whole' } });
    if (read.kind !== 'ReadDone') throw new Error(`cannot read ${entry.path}`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, read.content.bytes, { mode: entry.mode & 0o777 });
  }
}

/** Every package folder under a `node_modules` on the host, by location, with its version. */
function layoutOf(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (modules: string, prefix: string): void => {
    if (!existsSync(modules)) return;
    for (const name of readdirSync(modules)) {
      if (name.startsWith('.')) continue;
      const folders = name.startsWith('@') ? readdirSync(join(modules, name)).map((inner) => `${name}/${inner}`) : [name];
      for (const folder of folders) {
        const location = `${prefix}node_modules/${folder}`;
        const manifest = join(modules, folder, 'package.json');
        if (!existsSync(manifest)) continue;
        out.set(location, (JSON.parse(readFileSync(manifest, 'utf8')) as { version: string }).version);
        walk(join(modules, folder, 'node_modules'), `${location}/`);
      }
    }
  };
  walk(join(root, 'node_modules'), '');
  return new Map([...out].sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** Real npm, installing the project from the registry served on 127.0.0.1, scripts off. Undefined when npm is not on this machine. */
async function npmLayout(registry: StandInRegistry, project: object, lock?: string): Promise<{ readonly layout: Map<string, string>; readonly lock: string } | undefined> {
  if (!existsSync(NPM)) return undefined;
  const served = await serveOverHttp(registry);
  try {
    const directory = tempDirectory('npm-real');
    writeFileSync(join(directory, 'package.json'), JSON.stringify(project));
    // A lock that real npm wrote names the registry it was served from then.
    if (lock !== undefined) writeFileSync(join(directory, 'package-lock.json'), lock.replace(/http:\/\/127\.0\.0\.1:\d+\//g, served.url));
    const environment = { PATH: process.env['PATH'] ?? '', HOME: directory, npm_config_cache: join(directory, '.cache'), npm_config_userconfig: join(directory, '.npmrc-none'), NO_PROXY: '127.0.0.1' };
    const args = [NPM, 'install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier', `--registry=${served.url}`];
    // Not execFileSync: it would block this process, and with it the server npm installs from.
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, args, { cwd: directory, env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
      let errors = '';
      child.stderr.on('data', (chunk: Buffer) => (errors += chunk.toString()));
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`npm install failed (${code}): ${errors}`))));
    });
    return { layout: layoutOf(directory), lock: readFileSync(join(directory, 'package-lock.json'), 'utf8') };
  } finally {
    await served.close();
  }
}

/** Real node, on a copy of the workspace's project: every dependency of every package resolves to a version its range allows, and the root's packages load. */
function checkWithNode(directory: string, roots: readonly string[]): void {
  const script = `
    const { createRequire } = require('node:module');
    const { readdirSync, existsSync, readFileSync } = require('node:fs');
    const { join } = require('node:path');
    const edges = [];
    const visit = (dir) => {
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      const req = createRequire(join(dir, 'package.json'));
      for (const [name, range] of Object.entries({ ...manifest.dependencies, ...manifest.optionalDependencies, ...(dir === process.cwd() ? manifest.devDependencies : {}) })) {
        let version = null;
        try { version = JSON.parse(readFileSync(req.resolve(name + '/package.json'), 'utf8')).version; } catch {}
        edges.push({ from: dir.slice(process.cwd().length) || '.', name, range, version });
      }
    };
    const walk = (modules) => {
      if (!existsSync(modules)) return;
      for (const name of readdirSync(modules)) {
        const folders = name.startsWith('@') ? readdirSync(join(modules, name)).map((inner) => name + '/' + inner) : [name];
        for (const folder of folders) { visit(join(modules, folder)); walk(join(modules, folder, 'node_modules')); }
      }
    };
    visit(process.cwd());
    walk(join(process.cwd(), 'node_modules'));
    const loaded = ${JSON.stringify(roots)}.map((name) => require(join(process.cwd(), 'node_modules', name)));
    console.log(JSON.stringify({ edges, loaded }));
  `;
  const output = JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: directory, encoding: 'utf8' })) as {
    edges: { from: string; name: string; range: string; version: string | null }[];
    loaded: unknown[];
  };
  for (const edge of output.edges) {
    if (edge.name === 'opt') {
      assert.equal(edge.version, null, 'the platform package is not installed');
      continue;
    }
    assert.ok(edge.version !== null, `${edge.from} cannot resolve ${edge.name}`);
    const range = parseRange(edge.range);
    const version = parseVersion(edge.version);
    assert.ok(range.ok && version.kind === 'Some' && satisfies(version.value, range.value), `${edge.from} resolves ${edge.name} to ${edge.version}, outside ${edge.range}`);
  }
  assert.equal(output.loaded.length, roots.length);
}

async function workspaceLayout(opened: Opened, project: string): Promise<{ readonly layout: Map<string, string>; readonly copy: string }> {
  const copy = tempDirectory('npm-export');
  await exportTree(opened, project, copy);
  return { layout: layoutOf(copy), copy };
}

const EXPECTED_LAYOUT = new Map([
  ['node_modules/@scope/e', '1.0.0'],
  ['node_modules/@scope/e/node_modules/d', '2.0.0'],
  ['node_modules/a', '1.2.0'],
  ['node_modules/a/node_modules/c', '1.1.0'],
  ['node_modules/b', '1.0.0'],
  ['node_modules/c', '2.0.0'],
  ['node_modules/d', '1.5.0'],
  ['node_modules/linky', '1.0.0'],
  ['node_modules/native-thing', '1.0.0'],
  ['node_modules/scripted', '1.0.0'],
]);

test('7.6: the agent installs a project without a lock as npm lays it out, through the proxy, with every tarball checked; node resolves the tree', async () => {
  const registry = standInRegistry(HOST, PACKAGES);
  const scripted = scriptedProvider('anthropic', [
    reply(call('m1', 'make_dir', { path: 'app' }), call('w1', 'write_file', { path: 'app/package.json', content: JSON.stringify(PROJECT, null, 2) })),
    reply(call('n1', 'npm_install', { directory: 'app' })),
    reply(call('n2', 'npm_install', { directory: 'app' })),
    reply(say('Installed.')),
  ]);
  const opened = await open(tempDirectory('npm'), npmConfig(), scripted.provider, registry.fetch, KEYS);
  try {
    opened.session.send('Install the dependencies.', 'Next');
    assert.deepEqual((await settled(opened, 120_000)).phase, COMPLETED);

    const first = results(scripted, 2).at(-1) ?? '';
    assert.match(first, /^Ok: Installed the npm dependencies of \/workspace\/app resolved against the registry \(no lock file; \d+ packuments read\): 10 packages in \/workspace\/app\/node_modules/);
    assert.match(first, /10 placed now, 0 already in place/);
    assert.match(first, /Not usable in the sandbox, .*native-thing@1\.0\.0 \(it has a binding\.gyp\)/);
    assert.match(first, /Install scripts were not run .*scripted@1\.0\.0 \(postinstall\)/);
    assert.match(first, /Left out, as npm leaves them out on another platform: 1 optional package built for particular systems, such as native binaries, which the sandbox cannot run: opt\./);
    assert.match(first, /Symbolic links and special files in tarballs, not written: node_modules\/linky\/alias\.js/);
    assert.match(first, /Executables were not linked into node_modules\/\.bin.*c \(c-tool\)/);

    // Run again: the tree resolved then is the tree now; nothing is fetched, and nothing changes.
    const second = results(scripted, 3).at(-1) ?? '';
    assert.match(second, /^Ok: Installed the npm dependencies of \/workspace\/app as an earlier install resolved them .*: 10 packages in [^\n]*\n0 placed now, 10 already in place; 0 bytes fetched\./);

    // Every request went through the proxy under the registry's rule, and a tarball was fetched once.
    const records = log(opened).flatMap((event) => (event.kind === 'egress_request' ? [event.record] : []));
    assert.ok(records.length > 0);
    for (const record of records) assert.deepEqual({ host: record.host, method: record.method, rule: record.rule }, { host: HOST, method: 'GET', rule: { kind: 'Matched', id: 'npm-registry' } });
    const packuments = registry.requests.filter((url) => !url.endsWith('.tgz'));
    assert.equal(new Set(packuments).size, packuments.length, 'each packument was read once: the second install asked the registry nothing');
    const tarballs = registry.requests.filter((url) => url.endsWith('.tgz'));
    assert.equal(tarballs.length, 10);
    assert.equal(new Set(tarballs).size, 10);
    assert.ok(registry.requests.some((url) => url === `https://${HOST}/@scope/e`), 'a scoped name is asked for with its slash as it is');

    // The files, as the tarballs hold them; no install script ran, no .bin was made.
    assert.equal(await readFile(opened, '/workspace/app/node_modules/a/node_modules/c/index.js'), index('c', '1.1.0', []));
    await assert.rejects(readFile(opened, '/workspace/app/node_modules/.bin/c-tool'));
    await assert.rejects(readFile(opened, '/workspace/app/node_modules/linky/alias.js'));

    const ours = await workspaceLayout(opened, '/workspace/app');
    assert.deepEqual(ours.layout, EXPECTED_LAYOUT);
    // The executable bit survives.
    assert.equal((await opened.workspace.fs({ kind: 'Stat', layer: mainState(opened).layer, path: workspacePath('/workspace/app/node_modules/c/bin/c.js') })).kind, 'Statted');
    checkWithNode(ours.copy, ['a', 'b', 'native-thing', 'scripted', 'linky', 'c']);

    const real = await npmLayout(registry, PROJECT);
    if (real !== undefined) assert.deepEqual(ours.layout, real.layout, 'real npm lays out the same tree');
  } finally {
    await opened.workspace.terminate();
  }
});

test('7.6: with a lock, the lock decides versions and places, as npm wrote it; a stale lock is refused', async (t) => {
  const registry = standInRegistry(HOST, PACKAGES);
  // The lock real npm writes for the project.
  const real = await npmLayout(registry, PROJECT);
  if (real === undefined) {
    t.skip('npm is not on this machine');
    return;
  }
  // Pin `d` lower than the registry would choose now, as an older lock would.
  const lock = JSON.parse(real.lock) as { packages: { [location: string]: { version?: string; resolved?: string; integrity?: string } } };
  const d = lock.packages['node_modules/d'];
  assert.ok(d !== undefined);
  d.version = '1.0.0';
  assert.ok(d.resolved !== undefined);
  d.resolved = d.resolved.replace('d-1.5.0.tgz', 'd-1.0.0.tgz');
  d.integrity = integrityOf(registry.tarball('d', '1.0.0'));
  const lockText = JSON.stringify(lock, null, 2);
  const stale = { ...PROJECT, dependencies: { ...PROJECT.dependencies, old: '^1.0.0' } };

  const scripted = scriptedProvider('anthropic', [
    reply(call('m1', 'make_dir', { path: 'app' }), call('w1', 'write_file', { path: 'app/package.json', content: JSON.stringify(PROJECT, null, 2) }), call('w2', 'write_file', { path: 'app/package-lock.json', content: lockText })),
    reply(call('n1', 'npm_install', { directory: 'app' })),
    reply(call('r1', 'read_file', { path: 'app/package.json' })),
    reply(call('w3', 'write_file', { path: 'app/package.json', content: JSON.stringify(stale, null, 2) })),
    reply(call('n2', 'npm_install', { directory: 'app' })),
    reply(say('Done.')),
  ]);
  const opened = await open(tempDirectory('npm-lock'), npmConfig(), scripted.provider, registry.fetch, KEYS);
  try {
    opened.session.send('Install the dependencies.', 'Next');
    assert.deepEqual((await settled(opened, 120_000)).phase, COMPLETED);
    assert.match(results(scripted, 2).at(-1) ?? '', /^Ok: Installed the npm dependencies of \/workspace\/app as package-lock\.json has them: 10 packages/);
    assert.ok(!registry.requests.some((url) => !url.endsWith('.tgz')), 'with a lock, no packument is read');
    assert.match(results(scripted, 5).at(-1) ?? '', /^Error: StaleLock: package\.json and the lock file disagree: .*old/);

    const ours = await workspaceLayout(opened, '/workspace/app');
    const withLock = await npmLayout(registry, PROJECT, lockText);
    assert.ok(withLock !== undefined);
    assert.equal(ours.layout.get('node_modules/d'), '1.0.0');
    assert.deepEqual(ours.layout, withLock.layout, 'real npm installs the same tree from the same lock');
    // The project as it was installed, before the change that made the lock stale.
    writeFileSync(join(ours.copy, 'package.json'), JSON.stringify(PROJECT));
    checkWithNode(ours.copy, ['a', 'b']);
  } finally {
    await opened.workspace.terminate();
  }
});

/**
 * `bundler` bundles `inner`, and its tarball brings `shared` too, which
 * `inner` needs. `bundler` also needs `shared` and `lone` itself, at versions
 * the project's own are not, so both are resolved to places inside it: the
 * bundle holds one of them, at an older version than the registry's newest.
 * tap 16 is such a package (its bundle holds glob and minimatch).
 */
const BUNDLING: readonly FixturePackage[] = [
  pkg('bundler', '1.0.0', { inner: '^1.0.0', shared: '^1.0.0', lone: '^1.0.0' }, {
    bundleDependencies: ['inner'],
    files: {
      'node_modules/inner/package.json': JSON.stringify({ name: 'inner', version: '1.0.0', dependencies: { shared: '^1.0.0' } }),
      'node_modules/inner/index.js': index('inner', '1.0.0', ['shared']),
      'node_modules/shared/package.json': JSON.stringify({ name: 'shared', version: '1.0.0' }),
      'node_modules/shared/index.js': index('shared', '1.0.0', []),
    },
  }),
  pkg('inner', '1.0.0', { shared: '^1.0.0' }),
  pkg('inner', '2.0.0'),
  pkg('shared', '1.0.0'),
  pkg('shared', '1.1.0'),
  pkg('shared', '2.0.0'),
  pkg('lone', '1.0.0'),
  pkg('lone', '2.0.0'),
];

const BUNDLING_PROJECT = { name: 'app', version: '1.0.0', dependencies: { bundler: '^1.0.0', inner: '^2.0.0', shared: '^2.0.0', lone: '^2.0.0' } };

test('7.6: a bundling package brings its bundle, kept as npm keeps it over what was resolved for the same place; what the bundle lacks is placed', async () => {
  const registry = standInRegistry(HOST, BUNDLING);
  const scripted = scriptedProvider('anthropic', [
    reply(call('m1', 'make_dir', { path: 'app' }), call('w1', 'write_file', { path: 'app/package.json', content: JSON.stringify(BUNDLING_PROJECT, null, 2) })),
    reply(call('n1', 'npm_install', { directory: 'app' })),
    reply(call('n2', 'npm_install', { directory: 'app' })),
    reply(say('Installed.')),
  ]);
  const opened = await open(tempDirectory('npm-bundled'), npmConfig(), scripted.provider, registry.fetch, KEYS);
  try {
    opened.session.send('Install the dependencies.', 'Next');
    assert.deepEqual((await settled(opened, 120_000)).phase, COMPLETED);
    const kept = /Kept as the tarballs of bundler bundle them, as npm keeps them, in place of what was resolved for the same place: node_modules\/bundler\/node_modules\/shared\./;
    const first = results(scripted, 2).at(-1) ?? '';
    assert.match(first, /^Ok: Installed .*: 5 packages in [^\n]*\n5 placed now, 0 already in place/);
    assert.match(first, kept);
    const second = results(scripted, 3).at(-1) ?? '';
    assert.match(second, /: 5 packages in [^\n]*\n0 placed now, 5 already in place; 0 bytes fetched\./);
    assert.match(second, kept);
    // The bundled place's resolved version (shared 1.1.0) is never fetched, nor is the bundled dependency.
    const tarballs = registry.requests.filter((url) => url.endsWith('.tgz'));
    assert.deepEqual(tarballs.map((url) => url.slice(url.lastIndexOf('/') + 1)).sort(), ['bundler-1.0.0.tgz', 'inner-2.0.0.tgz', 'lone-1.0.0.tgz', 'lone-2.0.0.tgz', 'shared-2.0.0.tgz']);

    const ours = await workspaceLayout(opened, '/workspace/app');
    assert.deepEqual(
      ours.layout,
      new Map([
        ['node_modules/bundler', '1.0.0'],
        ['node_modules/bundler/node_modules/inner', '1.0.0'],
        ['node_modules/bundler/node_modules/lone', '1.0.0'],
        ['node_modules/bundler/node_modules/shared', '1.0.0'],
        ['node_modules/inner', '2.0.0'],
        ['node_modules/lone', '2.0.0'],
        ['node_modules/shared', '2.0.0'],
      ]),
    );
    checkWithNode(ours.copy, ['bundler', 'inner', 'shared', 'lone']);
    const real = await npmLayout(registry, BUNDLING_PROJECT);
    if (real !== undefined) assert.deepEqual(ours.layout, real.layout, 'real npm lays out the same tree');
  } finally {
    await opened.workspace.terminate();
  }
});

test('7.6: a tarball that does not match its integrity is refused and nothing of it is written; the rest stays whole, and a rerun continues', async () => {
  const tampered = standInRegistry(HOST, PACKAGES, { tampered: ['scripted'] });
  const project = { name: 'app', version: '1.0.0', dependencies: { a: '^1.0.0', scripted: '1.0.0' } };
  const good = standInRegistry(HOST, PACKAGES);
  // The honest registry answers once the tampered tarball has been served: the second install, and only it, gets it.
  let servedTampered = false;
  const network: typeof fetch = (input, init) => {
    if (servedTampered) return good.fetch(input, init);
    if (String(input instanceof Request ? input.url : input).endsWith('/scripted-1.0.0.tgz')) servedTampered = true;
    return tampered.fetch(input, init);
  };
  const scripted = scriptedProvider('anthropic', [
    reply(call('m1', 'make_dir', { path: 'app' }), call('w1', 'write_file', { path: 'app/package.json', content: JSON.stringify(project) })),
    reply(call('n1', 'npm_install', { directory: 'app' })),
    reply(call('n2', 'npm_install', { directory: 'app' })),
    reply(say('Done.')),
  ]);
  const opened = await open(tempDirectory('npm-tampered'), npmConfig(), scripted.provider, network, KEYS);
  try {
    opened.session.send('Install.', 'Next');
    assert.deepEqual((await settled(opened, 120_000)).phase, COMPLETED);
    assert.match(results(scripted, 2).at(-1) ?? '', /^Error: IntegrityMismatch: the tarball of scripted@1\.0\.0 does not match its integrity sha512-.*\. 2 of 3 packages were placed before it stopped, each whole; calling npm_install again continues from there/);
    assert.match(results(scripted, 3).at(-1) ?? '', /: 3 packages in [^\n]*\n1 placed now, 2 already in place/);
    assert.equal(good.requests.filter((url) => url.endsWith('.tgz')).length, 1);
  } finally {
    await opened.workspace.terminate();
  }
});

test('7.6: with no registry configured the tool is refused by a typed denial; the egress rules, the package limit, the download limit and a read-only zone each stop an install', async () => {
  const registry = standInRegistry(HOST, PACKAGES);
  const cases: { readonly config: string; readonly expect: RegExp; readonly denial?: boolean; readonly fetches?: number }[] = [
    { config: npmConfig((config) => (config.npm = { kind: 'Off' })), expect: /^Error: denied: npm_install with no npm registry in the configuration is not supported in this build$/, denial: true },
    { config: npmConfig((config) => (config.egress.rules = config.egress.rules.filter((rule) => rule.id !== 'npm-registry'))), expect: /^Error: EgressDenied: egress denied: no rule allows role lead to send GET to registry\.fixture\.example\/a\.$/ },
    { config: npmConfig((config) => (config.npm['maxPackages'] = 2)), expect: /^Error: TooManyPackages: the project needs more than 2 packages/ },
    { config: npmConfig((config) => (config.npm['maxDownloadBytes'] = 3000)), expect: /^Error: DownloadLimit: the install would fetch more than 3000 bytes/ },
    { config: npmConfig((config) => (config.npm['maxUnpackedBytes'] = 200)), expect: /^Error: UnpackedTooLarge: the tarball for node_modules\/\S+ unpacks to more than the \d+ bytes left/ },
    // A read-only zone that node_modules could come to hold (30.1): refused before anything is fetched.
    {
      config: npmConfig((config) => {
        (config as unknown as { project: { protectedPaths: unknown[] } }).project.protectedPaths = [{ pattern: 'app/node_modules/a/LICENSE', effect: 'ReadOnly', roles: { kind: 'All' } }];
      }),
      expect: /^Error: denied: .*app\/node_modules/,
      fetches: 0,
    },
  ];
  for (const { config, expect, denial, fetches } of cases) {
    const before = registry.requests.length;
    const scripted = scriptedProvider('anthropic', [
      reply(call('m1', 'make_dir', { path: 'app' }), call('w1', 'write_file', { path: 'app/package.json', content: JSON.stringify(PROJECT) })),
      reply(call('n1', 'npm_install', { directory: 'app' })),
      reply(say('Done.')),
    ]);
    const opened = await open(tempDirectory('npm-refused'), config, scripted.provider, registry.fetch, KEYS);
    try {
      opened.session.send('Install.', 'Next');
      await settled(opened, 120_000);
      assert.match(results(scripted, 2).at(-1) ?? '', expect);
      // A refusal by policy is recorded as a denial, with its kind; a failure is not.
      assert.equal(JSON.stringify(log(opened)).includes('"NotSupported"'), denial === true);
      if (fetches !== undefined) assert.equal(registry.requests.length - before, fetches);
    } finally {
      await opened.workspace.terminate();
    }
  }
});
