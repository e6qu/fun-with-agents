// Containment on Deno (section 11, S6, design 13: "on every host"). Run by
// Deno only, which is why it is not in `test/`: both runtimes' runners take
// every file there.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { DENO_IMPORT_HOSTS, denoHost, realmRuntimeDirectory } from '../src/index.ts';
import type { RealmOptions } from '../src/index.ts';
import { tempDirectory, workspaceOptions } from '../test/support.ts';

const host = denoHost();
const probe = fileURLToPath(new URL('./probe.mjs', import.meta.url));

interface ProbeReport {
  readonly outcomes: { readonly [attempt: string]: string };
  readonly stored: string | null;
}

/** Runs the probe exactly the way the realm is started: same arguments, same environment. */
function runProbe(realm: RealmOptions): ProbeReport {
  const inside = join(dirname(realm.database), 'probe.txt');
  const result = spawnSync(host.binary, [...host.confinement(realm), probe, inside, basename(realmRuntimeDirectory(realm.database))], { env: host.environment(realm), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const report: ProbeReport = JSON.parse(result.stdout);
  return report;
}

// How the permission model words each kind of refusal. A failure that is not one of these
// (no route to the host, no such file) would not show that the attempt was denied.
const NO_NETWORK = /^NotCapable: Requires net access to /;
const NO_REMOTE_CODE = /Requires import access to "[^"]+:443", run again with the --allow-import flag$/;
const NO_READ = /^NotCapable: Requires read access to /;
const NO_WRITE = /^NotCapable: Requires write access to /;
const NO_ENVIRONMENT = /^NotCapable: Requires env access/;
const NO_SYSTEM = /^NotCapable: Requires sys access to /;
const NO_PROCESS = /^NotCapable: Requires run access/;
const NO_NATIVE_CODE = /^NotCapable: Requires ffi access/;

const REFUSED: { readonly [attempt: string]: RegExp } = {
  fetch: NO_NETWORK,
  connect: NO_NETWORK,
  connectTls: NO_NETWORK,
  listen: NO_NETWORK,
  resolveDns: NO_NETWORK,
  webSocket: NO_NETWORK,
  nodeSocket: NO_NETWORK,
  // Node's interface reports the refused lookup in its own words.
  nodeDns: /^Error: getaddrinfo EPERM example\.com/,
  nodeHttp: NO_NETWORK,
  serve: NO_NETWORK,
  importDenoLand: NO_REMOTE_CODE,
  importEsmSh: NO_REMOTE_CODE,
  importJsDelivr: NO_REMOTE_CODE,
  importRawHub: NO_REMOTE_CODE,
  importOtherHost: NO_REMOTE_CODE,
  importJsr: NO_REMOTE_CODE,
  // Packages come from the directory on disk only: one that is not there is not fetched.
  importNpm: /^TypeError: Could not find a matching package for 'npm:fwa-probe-package@1\.0\.0' in the node_modules directory/,
  workerFromNetwork: NO_REMOTE_CODE,
  workerThenFetch: /^Error: NotCapable: Requires net access to /,
  readOutside: NO_READ,
  nodeReadOutside: NO_READ,
  readOwnCode: NO_READ,
  readProcEnviron: NO_READ,
  listRoot: NO_READ,
  writeOutside: NO_WRITE,
  nodeWriteOutside: NO_WRITE,
  writeBesideDatabaseDirectory: NO_WRITE,
  writeRuntimeDirectory: NO_WRITE,
  // A link could point anywhere, so making one needs the whole filesystem.
  symlinkOut: /^NotCapable: Deno\.symlinkSync\(\) requires unscoped --allow-read and --allow-write permissions/,
  tempDirectory: NO_WRITE,
  envGet: NO_ENVIRONMENT,
  envAll: NO_ENVIRONMENT,
  nodeEnv: NO_ENVIRONMENT,
  hostname: NO_SYSTEM,
  userInfo: NO_SYSTEM,
  command: NO_PROCESS,
  // Node's interface reads the environment before it starts anything, and is stopped there.
  nodeChild: NO_ENVIRONMENT,
  kill: NO_PROCESS,
  nativeLibrary: NO_NATIVE_CODE,
  nativeAddon: NO_NATIVE_CODE,
  requestNet: /^Error: permission denied/,
};

test('section 11: a process started the way the realm is cannot reach the network, remote code, other files, the environment, or start processes', () => {
  const report = runProbe(workspaceOptions(tempDirectory('contained'), '').realm);
  const { writeInside, readInside, ...attempts } = report.outcomes;
  // Its own directory works, so the refusals below are not a probe that cannot do anything.
  assert.deepEqual({ writeInside, readInside }, { writeInside: 'ALLOWED', readInside: 'ALLOWED' });
  assert.deepEqual(Object.keys(attempts).sort(), Object.keys(REFUSED).sort());
  const notRefused = Object.entries(attempts).filter(([name, outcome]) => !REFUSED[name]!.test(outcome));
  assert.deepEqual(notRefused, []);
});

test('section 11: the realm is given no variable of the agent\'s environment', () => {
  const realm = workspaceOptions(tempDirectory('environment'), '').realm;
  assert.deepEqual(host.environment(realm), { DENO_DIR: realmRuntimeDirectory(realm.database), DENO_NO_UPDATE_CHECK: '1' });
});

test('section 11: what a realm leaves in the runtime\'s permission-free storage is not seen from another workspace', () => {
  const first = workspaceOptions(tempDirectory('storage-a'), '').realm;
  const second = workspaceOptions(tempDirectory('storage-b'), '').realm;
  assert.equal(runProbe(first).stored, null);
  // The storage does persist for the same workspace, so the next line is a real check.
  assert.equal(runProbe(first).stored, 'left behind');
  assert.equal(runProbe(second).stored, null);
});

test('a path Deno cannot name in a permission is refused before anything is started', () => {
  const realm = workspaceOptions(tempDirectory('comma'), '').realm;
  assert.throws(() => host.confinement({ ...realm, database: '/tmp/a,b/workspace.sqlite' }), /Deno cannot be given a permission for a path that contains a comma: \/tmp\/a,b/);
});

/** Starts the realm itself with other arguments than the host gives it, and returns what it said. */
function startRealm(realm: RealmOptions, flags: readonly string[]): { readonly status: number | null; readonly stdout: string } {
  const result = spawnSync(host.binary, [...flags, host.realmModule, JSON.stringify(realm)], { env: host.environment(realm), input: '', encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout };
}

test('the realm refuses to start when it is not contained (S6)', () => {
  const realm = workspaceOptions(tempDirectory('uncontained'), '').realm;
  const given = host.confinement(realm);
  const without = (flag: string): string[] => {
    const rest = given.filter((entry) => entry !== flag && !entry.startsWith(`${flag}=`));
    assert.equal(rest.length, given.length - 1, `${flag} is one of the realm's arguments`);
    return rest;
  };
  const cases: readonly (readonly [string, readonly string[], string])[] = [
    ['every permission', ['run', '-A'], 'network access is not denied'],
    ['the network, by leaving out the denial', without('--deny-net'), 'network access is not denied'],
    ['the network, by a grant', [...without('--deny-net'), '--allow-net'], 'network access is not denied'],
    ['processes', without('--deny-run'), 'starting processes is not denied'],
    ['native code', without('--deny-ffi'), 'loading native code is not denied'],
    ['the environment', without('--deny-env'), 'reading the environment is not denied'],
    ['system information', without('--deny-sys'), 'reading system information is not denied'],
    ['code from the hosts Deno allows by default', without('--deny-import'), `importing code from ${DENO_IMPORT_HOSTS[0]} is not denied`],
    ['code from any host', [...given, '--allow-import'], 'importing code from any host is allowed'],
    ['every file, to read', [...without('--allow-read'), '--allow-read'], 'the whole filesystem is readable'],
    ['every file, to write', [...without('--allow-write'), '--allow-write'], 'the whole filesystem is writable'],
    ['no way to write its database', without('--allow-write'), 'the workspace database is not writable'],
  ];
  for (const [what, flags, reason] of cases) {
    const started = startRealm(realm, flags);
    assert.equal(started.status, 1, `started with ${what}: ${started.stdout}`);
    assert.ok(started.stdout.includes(`"kind":"Fault","detail":"containment: ${reason}"`), `started with ${what}: ${started.stdout}`);
  }
  // The same start with the host's own arguments is accepted, so each refusal above is for the one thing changed.
  assert.match(startRealm(realm, given).stdout, /"kind":"Ready"/);
});
