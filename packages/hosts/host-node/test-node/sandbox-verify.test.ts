// `fwa sandbox verify` (30.7, C1): the containment checks, run against a
// configuration and the host it is deployed on. Run by Node only: it starts
// the Node entry point. The same command on Deno is in `test-deno/`.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { parseConfig } from '@fwa/runtime';
import { nodeHost, nodeToolRegistry } from '../src/index.ts';
import type { RealmOptions } from '../src/index.ts';
import { PROBE_ATTEMPTS, verifyContainment } from '../src/sandbox/sandbox-verify.ts';
import { tempDirectory } from '../test/support.ts';

const root = resolve(import.meta.dirname, '../../../..');
const CLI = resolve(root, 'packages/hosts/host-node/src/cli/cli.ts');
const CONFIG = resolve(root, 'examples/config.claude.json');

test('30.7, C1: `fwa sandbox verify` reports each containment check as passed on this host, and leaves nothing behind', () => {
  const sandboxes = join(tempDirectory('verify'), 'sandboxes');
  const ran = spawnSync(process.execPath, [CLI, 'sandbox', 'verify', '--sandboxes', sandboxes, '--config', CONFIG], { cwd: root, encoding: 'utf8', env: { PATH: process.env['PATH'] ?? '' }, timeout: 180_000 });
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  const lines = ran.stdout.trim().split('\n');
  assert.match(lines[0] ?? '', /^# containment of a realm on node, started with the realm settings of /);
  assert.match(lines.at(-1) ?? '', /^# every check passed \(\d+\)$/);
  for (const name of [...PROBE_ATTEMPTS, 'environmentGiven', 'contained', 'uncontained']) assert.match(ran.stdout, new RegExp(`^pass  ${name}: `, 'm'), name);
  assert.doesNotMatch(ran.stdout, /^FAIL/m);
  // Each refusal shown is the permission model's.
  assert.match(ran.stdout, /^pass {2}readConfig: it cannot read the configuration \(Error: ERR_ACCESS_DENIED: /m);
  assert.deepEqual(readdirSync(sandboxes), [], 'the realm it made is removed');
});

test('C1: with the confinement weakened, the checks it no longer holds fail, and the ones it still holds pass', () => {
  const config = parseConfig(readFileSync(CONFIG, 'utf8'), nodeToolRegistry().descriptors);
  assert.ok(config.ok);
  const host = nodeHost();
  // What a mistake in the host could start the realm with: every file, processes, and code from text. The network stays denied.
  const loose = {
    ...host,
    confinement: (realm: RealmOptions) => [
      ...host.confinement(realm).filter((flag) => !flag.startsWith('--allow-fs-') && flag !== '--disallow-code-generation-from-strings'),
      '--allow-fs-read=*',
      '--allow-fs-write=*',
      '--allow-child-process',
    ],
  };
  const checks = verifyContainment(loose, config.value, CONFIG, tempDirectory('verify-loose'));
  const failed = checks.filter((check) => !check.passed).map((check) => check.name);
  for (const name of ['childProcess', 'readConfig', 'readRepository', 'listRoot', 'writeOutside', 'codeFromText', 'contained']) assert.ok(failed.includes(name), `${name} fails: ${failed.join(', ')}`);
  assert.equal(checks.find((check) => check.name === 'readConfig')?.seen, 'it was done');
  // The network is still denied, and is still found to be.
  assert.ok(checks.find((check) => check.name === 'fetch')?.passed);
  // The realm's own check (S6) is not weakened by a weak host: started without the permission model, it refuses.
  assert.ok(checks.find((check) => check.name === 'uncontained')?.passed);
});

test('30.7: `fwa sandbox verify` needs --config and takes no name', () => {
  const sandboxes = join(tempDirectory('verify-usage'), 'sandboxes');
  const run = (args: readonly string[]) => spawnSync(process.execPath, [CLI, 'sandbox', ...args], { cwd: root, encoding: 'utf8', env: {} });
  const missing = run(['verify', '--sandboxes', sandboxes]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /^fwa sandbox: `verify` needs --config <file>/);
  const named = run(['verify', 'x', '--sandboxes', sandboxes, '--config', CONFIG]);
  assert.equal(named.status, 2);
  assert.match(named.stderr, /^fwa sandbox: `verify` takes no name/);
  assert.match(run(['help']).stdout, /fwa sandbox verify {8}--sandboxes <directory> --config <file>/);
});
