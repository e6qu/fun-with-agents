// `--image` and the turn-end notice on the command line, as a user runs it
// (PJ3, 30.3). Run by Node only: it starts the Node entry point. The model is
// the far end of the network, scripted (`fake-anthropic.ts`), and says how
// many images each request carried.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { tempDirectory } from '../test/support.ts';

const root = resolve(import.meta.dirname, '../../../..');
const CLI = resolve(root, 'packages/hosts/host-node/src/cli/cli.ts');
const FAKE = resolve(import.meta.dirname, 'fake-anthropic.ts');
const CONFIG = resolve(root, 'examples/config.claude.json');
// Made up. The egress proxy sends it to the fake model, which does not look at it.
const KEY = 'sk-ant-test-0000';
const ENV = { PATH: process.env['PATH'] ?? '', ANTHROPIC_API_KEY: KEY, FWA_FAKE_MODEL: 'say' };

function fwa(line: readonly string[], input = ''): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const ran = spawnSync(process.execPath, ['--import', FAKE, CLI, ...line], { cwd: root, env: ENV, encoding: 'utf8', input, timeout: 60_000 });
  return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr };
}

function session(directory: string, config = CONFIG): string[] {
  return ['--config', config, '--dir', directory];
}

/** The example configuration with `turnEndNotice` replaced. */
function withNotice(parent: string, notice: unknown): string {
  const settings: unknown = JSON.parse(readFileSync(CONFIG, 'utf8'));
  assert.ok(typeof settings === 'object' && settings !== null);
  const file = join(parent, 'config.json');
  writeFileSync(file, JSON.stringify({ ...settings, turnEndNotice: notice }));
  return file;
}

const PNG = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3);

test('PJ3: `run --image` sends the images with the prompt; a file that is not an image, or is missing, sends nothing, and a goal takes none', () => {
  const parent = tempDirectory('cli-images');
  const png = join(parent, 'shot.png');
  writeFileSync(png, PNG);
  const text = join(parent, 'notes.txt');
  writeFileSync(text, 'not a picture\n');

  const ran = fwa(['run', ...session(join(parent, 'ok')), '--image', png, '--image', png, 'What are these?']);
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stderr, /# fake model: 2 images/);

  const refused = fwa(['run', ...session(join(parent, 'refused')), '--image', png, '--image', text, 'What is this?']);
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /! not sent: image 2: not a PNG, JPEG, GIF or WebP image/);
  assert.equal(refused.stderr.includes('# fake model: asked'), false);

  const missing = fwa(['run', ...session(join(parent, 'missing')), '--image', join(parent, 'absent.png'), 'What is this?']);
  assert.equal(missing.status, 2, missing.stderr);
  assert.match(missing.stderr, /! --image: .*absent\.png/);

  const elsewhere = fwa(['log', ...session(join(parent, 'ok')), '--image', png]);
  assert.equal(elsewhere.status, 2);
  assert.match(elsewhere.stderr, /^fwa: --image is an option of `run` and `chat` only/);

  const withGoal = fwa(['run', ...session(join(parent, 'goal')), '--goal', text, '--image', png, 'Do it.']);
  assert.equal(withGoal.status, 2);
  assert.match(withGoal.stderr, /^fwa: --image cannot go with --goal: a goal carries no images/);
});

test('30.3: `chat` gives the configured notice when a turn ends: the bell, a command of the host with the summary, or none', async () => {
  const parent = tempDirectory('cli-turn-end');
  const BEL = '\u0007';

  const bell = fwa(['chat', ...session(join(parent, 'bell'), withNotice(parent, { kind: 'Bell' }))], 'Hello.\n');
  assert.equal(bell.status, 0, bell.stderr);
  assert.equal(bell.stderr.split(BEL).length - 1, 1, 'one bell for one turn');

  const quiet = fwa(['chat', ...session(join(parent, 'none'), withNotice(parent, { kind: 'None' }))], 'Hello.\n');
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.equal(quiet.stderr.includes(BEL), false);

  // The notifier writes what it was given; it is started and not waited for, so the test waits for its file.
  const out = join(parent, 'notified.json');
  const notifier = join(parent, 'notify.cjs');
  writeFileSync(notifier, `require('node:fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));\n`);
  const command = withNotice(parent, { kind: 'Command', argv: [process.execPath, notifier, '--from-fwa'] });
  const chat = spawn(process.execPath, ['--import', FAKE, CLI, 'chat', ...session(join(parent, 'command'), command)], { cwd: root, env: ENV, stdio: ['pipe', 'pipe', 'pipe'] });
  try {
    chat.stdin.write('Hello.\n');
    const deadline = Date.now() + 60_000;
    while (!existsSync(out)) {
      assert.ok(Date.now() < deadline, 'the notifier did not run');
      await new Promise((wake) => setTimeout(wake, 100));
    }
    await new Promise((wake) => setTimeout(wake, 200));
    const given: unknown = JSON.parse(readFileSync(out, 'utf8'));
    assert.ok(Array.isArray(given) && given.length === 2 && given[0] === '--from-fwa', JSON.stringify(given));
    assert.match(String(given[1]), /^fwa: the turn ended: Completed/);
    chat.stdin.end();
    const code = await new Promise<number | null>((done) => chat.once('close', (exit) => done(exit)));
    assert.equal(code, 0);
  } finally {
    chat.kill('SIGKILL');
  }
});
