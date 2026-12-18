// `fwa serve` when its server cannot start (the port is taken): the session it
// opened first is ended, its realm process with it, before the error is
// reported. Run in this process, so that the realm it starts is a child of
// the test's and can be looked for. Node only: it reads /proc.

import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { parseCommandLine } from '../src/cli/cli-main.ts';
import { serve } from '../src/cli/cli-serve.ts';
import { nodeHost } from '../src/hosts/node-host.ts';
import { tempDirectory } from '../test/support.ts';

const root = resolve(import.meta.dirname, '../../../..');
const CONFIG = resolve(root, 'examples/config.claude.json');

/** The processes this one has started that are still there. */
function children(): readonly string[] {
  return readdirSync('/proc/self/task').flatMap((task) =>
    readFileSync(`/proc/self/task/${task}/children`, 'utf8')
      .split(' ')
      .filter((pid) => pid !== ''),
  );
}

test('21.4: a server that cannot listen ends the session it opened, and its realm, before it reports why', { skip: !existsSync('/proc/self/task') }, async () => {
  const taken = createServer();
  await new Promise<void>((done) => taken.listen(0, '127.0.0.1', done));
  const address = taken.address();
  assert.ok(address !== null && typeof address !== 'string');
  const { port } = address satisfies AddressInfo;
  process.env['FWA_TEST_SERVE_TOKEN'] = 'a-token-for-tests-that-is-long-enough-0123456789';
  // Made up: opening a session sends nothing to the model.
  process.env['ANTHROPIC_API_KEY'] ??= 'sk-ant-test-0000';
  try {
    const before = children();
    const parsed = parseCommandLine(['serve', '--config', CONFIG, '--dir', join(tempDirectory('serve-taken'), 'session'), '--listen', `127.0.0.1:${port}`, '--token-env', 'FWA_TEST_SERVE_TOKEN', '--follow-queue', '8']);
    assert.ok(parsed.kind === 'Line' && parsed.line.command === 'serve');
    await assert.rejects(serve(nodeHost(), { kind: 'Unavailable', why: 'no evaluation here' }, parsed.line), /EADDRINUSE/);
    assert.deepEqual(children().filter((pid) => !before.includes(pid)), [], 'no realm process is left running');
  } finally {
    await new Promise<void>((done) => taken.close(() => done()));
  }
});

test('empty paths are rejected before resolving directories or granting Deno permissions', () => {
  for (const args of [
    ['run', '--config', CONFIG, '--dir', '', '--session', 'job', 'Hello'],
    ['import', '--config', CONFIG, '--dir', 'store', ''],
    ['export', '--config', CONFIG, '--dir', 'store', '--to='],
    ['chat', '--config', CONFIG, '--dir', 'store', '--sandbox', 'a', '--sandboxes='],
  ]) assert.equal(parseCommandLine(args).kind, 'Wrong', args.join(' '));
});

test('a short API token is refused before session startup can resume any work', async () => {
  const directory = join(tempDirectory('serve-token'), 'session');
  process.env['FWA_TEST_SHORT_TOKEN'] = 'too-short';
  const parsed = parseCommandLine(['serve', '--config', CONFIG, '--dir', directory, '--listen', '127.0.0.1:0', '--token-env', 'FWA_TEST_SHORT_TOKEN', '--follow-queue', '8']);
  assert.ok(parsed.kind === 'Line' && parsed.line.command === 'serve');
  try {
    await assert.rejects(serve(nodeHost(), { kind: 'Unavailable', why: 'test' }, parsed.line), /at least 32/);
    assert.ok(!existsSync(directory));
  } finally {
    delete process.env['FWA_TEST_SHORT_TOKEN'];
  }
});
