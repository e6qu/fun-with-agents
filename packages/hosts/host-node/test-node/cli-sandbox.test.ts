// `fwa sandbox` and `--sandbox` (section 28): a named sandbox made, looked at,
// stopped and started from the command line, and a session put in it. Run by
// Node only: it starts the Node entry point as its own process, and the
// sandbox's process outlives each command, as it does for a user.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { takeProcessLock } from '../src/sandbox/process-lock.ts';
import { namedSandboxPaths } from '../src/sandbox/sandbox-launch.ts';
import { tempDirectory } from '../test/support.ts';

const root = resolve(import.meta.dirname, '../../../..');
const CLI = resolve(root, 'packages/hosts/host-node/src/cli/cli.ts');
const CONFIG = resolve(root, 'examples/config.claude.json');
// What `sandbox create` takes: the realm settings of that configuration and nothing else (29.2).
const REALM = resolve(root, 'examples/sandbox.json');
// Made up. The command line needs the variable the configuration names to exist; nothing here calls a model.
const KEY = 'sk-ant-test-0000';
// Keeping a record opens the session, and so joins its sandbox; `log` then reads what the session's log holds.
const RECORD = JSON.stringify({ kind: 'Improvement', summary: 'joined', rationale: 'r', component: 'cli', evidence: '' });

function fwa(args: readonly string[]): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const ran = spawnSync(process.execPath, [CLI, ...args], { cwd: root, env: { PATH: process.env['PATH'] ?? '', ANTHROPIC_API_KEY: KEY }, encoding: 'utf8', timeout: 120_000 });
  return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr };
}

test('a named sandbox is made, listed, stopped and started from the command line, and a session opened with --sandbox joins it (section 28)', () => {
  const directory = tempDirectory('cli-sandbox');
  const sandboxes = join(directory, 'sandboxes');
  const where = ['--sandboxes', sandboxes];
  const session = ['--config', CONFIG, '--dir', join(tempDirectory('cli-sandbox-session'), 'session'), '--sandbox', 'cli', ...where];
  // The example's realm settings with a shorter idle stop: should this test be killed before its own stop runs, the
  // sandbox it started ends by itself within two minutes. No step here leaves the sandbox with no session that long.
  const realm = join(directory, 'sandbox.json');
  writeFileSync(realm, JSON.stringify({ ...(JSON.parse(readFileSync(REALM, 'utf8')) as object), sandboxIdleStopMs: 120_000 }));
  try {
    // Made inside the try: a create that fails or times out after starting the process still has it stopped below.
    const made = fwa(['sandbox', 'create', 'cli', ...where, '--config', realm]);
    assert.equal(made.status, 0, made.stderr);
    assert.match(made.stdout, /sandbox "cli" is made and running/);
    assert.equal(fwa(['sandbox', 'create', 'cli', ...where, '--config', realm]).status, 1, 'a sandbox is made once');
    assert.match(fwa(['sandbox', 'create', '../out', ...where, '--config', realm]).stderr, /is not a sandbox name/);

    // A session opened in it: its log says it joined; the sandbox then knows it, though it has gone again.
    const joined = fwa(['record', ...session, RECORD]);
    assert.equal(joined.status, 0, joined.stderr);
    const first = fwa(['log', ...session]);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /^0\tsandbox_notice\t# sandbox: This session works in sandbox "cli"/);
    const status = fwa(['sandbox', 'status', 'cli', ...where]);
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /process: running; realm: running; working tree: layer \S+/);
    assert.match(status.stdout, /s1: session "main" in .*session \(not connected\)/);
    assert.match(fwa(['sandbox', 'list', ...where]).stdout, /^cli\trunning\t1 sessions, 0 connected\n$/);

    // One of the pair without the other is a mistake, not a default.
    assert.equal(fwa(['log', '--config', CONFIG, '--dir', join(sandboxes, 'x'), '--sandbox', 'cli']).status, 2);

    // Stopped, the session cannot open and is told what to run; started again, it opens as before.
    const stopped = fwa(['sandbox', 'stop', 'cli', ...where]);
    assert.equal(stopped.status, 0, stopped.stderr);
    assert.match(fwa(['sandbox', 'list', ...where]).stdout, /^cli\tstopped\t1 sessions\n$/);
    const refused = fwa(['record', ...session, RECORD]);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /the process of sandbox "cli" is not running .*fwa sandbox start cli --sandboxes /);
    assert.equal(fwa(['sandbox', 'stop', 'cli', ...where]).status, 1, 'a stopped sandbox is not stopped again');

    // A process that holds the sandbox's lock and does not answer (this one): neither running nor stopped, and a
    // start that loses the lock to it says the sandbox has a process rather than that its own ended.
    const held = takeProcessLock(namedSandboxPaths({ sandboxes, name: 'cli' }).lock);
    assert.equal(held.kind, 'Some');
    try {
      assert.match(fwa(['sandbox', 'list', ...where]).stdout, /^cli\tnot answering\t1 sessions\n$/);
      assert.match(fwa(['sandbox', 'status', 'cli', ...where]).stdout, /process: does not answer \(it holds .*process\.lock; see /);
      const deaf = fwa(['sandbox', 'stop', 'cli', ...where]);
      assert.equal(deaf.status, 1);
      assert.match(deaf.stderr, /sandbox "cli" has a process that does not answer/);
      const lost = fwa(['sandbox', 'start', 'cli', ...where]);
      assert.equal(lost.status, 1);
      assert.match(lost.stderr, /sandbox "cli" is already running: another process started it/);
    } finally {
      if (held.kind === 'Some') held.value.close();
    }
    assert.equal(fwa(['sandbox', 'start', 'cli', ...where]).status, 0);
    const rejoined = fwa(['record', ...session, RECORD]);
    assert.equal(rejoined.status, 0, rejoined.stderr);
    const again = fwa(['log', ...session]);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(again.stdout, first.stdout, 'the session joins as the member it was, and is not told it joined twice');
  } finally {
    fwa(['sandbox', 'stop', 'cli', ...where]);
    // Whether or not the stop reached it: a sandbox's process whose records are gone ends within five seconds.
    rmSync(sandboxes, { recursive: true, force: true });
  }
});

test('section 28: `sandbox list` passes over what in the directory is not a sandbox, and --sandbox takes only a sandbox\'s name', () => {
  const sandboxes = join(tempDirectory('cli-sandbox-stray'), 'sandboxes');
  for (const stray of ['lost+found', '.git']) mkdirSync(join(sandboxes, stray), { recursive: true });
  const listed = fwa(['sandbox', 'list', '--sandboxes', sandboxes]);
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(listed.stdout, '');

  const outside = fwa(['log', '--config', CONFIG, '--dir', join(tempDirectory('cli-sandbox-outside'), 'session'), '--sandbox', '../x', '--sandboxes', sandboxes]);
  assert.equal(outside.status, 2, outside.stderr);
  assert.match(outside.stderr, /A sandbox's name is 1 to 64 letters/);
});

test("29.2: `sandbox create` takes a file of the realm settings alone: a session's whole configuration, or one setting missing, is refused and nothing is made", () => {
  const directory = tempDirectory('cli-sandbox-sections');
  const where = ['--sandboxes', join(directory, 'sandboxes')];
  const whole = fwa(['sandbox', 'create', 'whole', ...where, '--config', CONFIG]);
  assert.equal(whole.status, 1);
  assert.match(whole.stderr, /"roles" is not one of the realm settings, and this file takes only those: processKillGraceMs, filesystem, workingDirectory, sandboxIdleStopMs/);
  const realm = JSON.parse(readFileSync(REALM, 'utf8')) as { [key: string]: { [key: string]: unknown } };
  for (const [section, key] of [['processKillGraceMs', ''], ['filesystem', ''], ['workingDirectory', ''], ['filesystem', 'pageCacheBytes'], ['filesystem', 'maxLayerDepth'], ['sandboxIdleStopMs', '']] as const) {
    const missing = structuredClone(realm);
    if (key === '') delete missing[section];
    else delete missing[section]?.[key];
    const file = join(directory, `missing-${section}-${key}.json`);
    writeFileSync(file, JSON.stringify(missing));
    const refused = fwa(['sandbox', 'create', 'missing', ...where, '--config', file]);
    assert.equal(refused.status, 1, `${section}.${key}`);
    assert.match(refused.stderr, new RegExp(`configuration: \\$\\.${section}${key === '' ? '' : `\\.${key}`}: expected a value, found nothing`), `${section}.${key}`);
  }
  assert.match(fwa(['sandbox', 'list', ...where]).stdout, /^no sandboxes: /, 'nothing was made');
});
