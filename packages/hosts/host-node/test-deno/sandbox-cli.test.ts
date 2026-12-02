// Named sandboxes on Deno (section 28), through the launcher: it works out
// what `fwa sandbox` and a session in a sandbox may do, and the sandbox's own
// process runs under Deno's permission model with its socket as its only
// network. Run by Deno only.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { denoHost } from '../src/index.ts';
import { repoRoot, tempDirectory } from '../test/support.ts';

const host = denoHost();
const launcher = fileURLToPath(new URL('../src/cli/deno-launch.ts', import.meta.url));
const configFile = join(repoRoot, 'examples/config.claude.json');
// The realm settings of that configuration alone: what `sandbox create` takes (29.2).
const realmFile = join(repoRoot, 'examples/sandbox.json');
// Not a key: nothing is ever sent. The variable must exist for the egress proxy to read.
const environment = { ANTHROPIC_API_KEY: 'sk-test-not-a-key', NO_COLOR: '1', PATH: process.env['PATH'] ?? '' };

test('on Deno the launcher makes, lists and stops a named sandbox, and a session opened with --sandbox joins it (section 28)', () => {
  const sandboxes = join(tempDirectory('deno-sandboxes'), 'sandboxes');
  // The launcher reads the configuration, and the directory of sandboxes to find the sockets `list` reaches.
  const launch = (args: readonly string[]) =>
    spawnSync(host.binary, ['run', '--no-prompt', `--allow-read=${configFile},${realmFile},${sandboxes}`, `--allow-run=${host.binary}`, launcher, ...args], { env: environment, encoding: 'utf8', timeout: 120_000 });
  const where = ['--sandboxes', sandboxes];
  let created = false;
  try {
    // Made inside the try: a create that fails or times out after starting the process still has it stopped below.
    const made = launch(['sandbox', 'create', 'deno', ...where, '--config', realmFile]);
    assert.equal(made.status, 0, made.stderr);
    created = true;
    // Keeping a record opens the session, and so joins the sandbox; `log` then reads what its log holds.
    const session = ['--config', configFile, '--dir', join(tempDirectory('deno-sandbox-session'), 'session'), '--sandbox', 'deno', ...where];
    const record = JSON.stringify({ kind: 'Improvement', summary: 'joined', rationale: 'r', component: 'cli', evidence: '' });
    const joined = launch(['record', ...session, record]);
    assert.equal(joined.status, 0, joined.stderr);
    const logged = launch(['log', ...session]);
    assert.equal(logged.status, 0, logged.stderr);
    assert.match(logged.stdout, /^0\tsandbox_notice\t# sandbox: This session works in sandbox "deno"/);
    const listed = launch(['sandbox', 'list', ...where]);
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, /^deno\trunning\t1 sessions, 0 connected\n$/);
  } finally {
    const stopped = launch(['sandbox', 'stop', 'deno', ...where]);
    // Whether or not the stop reached it: a sandbox's process whose records are gone ends within five seconds.
    rmSync(sandboxes, { recursive: true, force: true });
    if (created) assert.equal(stopped.status, 0, stopped.stderr);
  }
});

test('30.7, C1: on Deno, `fwa sandbox verify` through the launcher finds each containment check holding, and leaves nothing behind', () => {
  const sandboxes = join(tempDirectory('deno-verify'), 'sandboxes');
  const ran = spawnSync(host.binary, ['run', '--no-prompt', `--allow-read=${configFile},${sandboxes}`, `--allow-run=${host.binary}`, launcher, 'sandbox', 'verify', '--sandboxes', sandboxes, '--config', configFile], {
    env: environment,
    encoding: 'utf8',
    timeout: 300_000,
  });
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  assert.match(ran.stdout, /^# containment of a realm on deno, /);
  assert.match(ran.stdout, /^# every check passed \(\d+\)$/m);
  assert.doesNotMatch(ran.stdout, /^FAIL/m);
  // Deno's own refusal, not a missing file.
  assert.match(ran.stdout, /^pass {2}readConfig: it cannot read the configuration \(.*(NotCapable|Requires read access)/m);
  // The variable that holds the key is set for the launcher, and the realm is still not given it.
  assert.match(ran.stdout, /^pass {2}environmentGiven: /m);
  assert.match(ran.stdout, /^pass {2}secrets: /m);
  assert.deepEqual(readdirSync(sandboxes), [], 'the realm it made is removed');
});
