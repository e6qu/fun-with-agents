// `serve` on Deno (P3, 21.4): started by the launcher with the narrowest
// permissions, which add to the agent's own only the one address it listens on
// and the variable that holds the client token. Run by Deno only. The same
// server tests as on Node run on Deno in `packages/evals/evals/test`; this one shows
// that the launcher's permissions are enough and no more is granted.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { none, some } from '@fwa/core';
import { client, parseJson } from '@fwa/codec';
import { parseConfig } from '@fwa/runtime';
import { DENO_IMPORT_HOSTS, denoAgentAccess, denoAgentPermissions, denoHost, nodeToolRegistry } from '../src/index.ts';
import { repoRoot, tempDirectory } from '../test/support.ts';

const host = denoHost();
const launcher = fileURLToPath(new URL('../src/cli/deno-launch.ts', import.meta.url));
const configFile = join(repoRoot, 'examples/config.claude.json');
const TOKEN = 'a-token-for-tests-that-is-long-enough-0123456789';

test('serve on Deno is granted the one address it listens on and its token\'s variable, beside what every command has', () => {
  const directory = join(tempDirectory('serve-flags'), 'session');
  const config = parseConfig(readFileSync(configFile, 'utf8'), nodeToolRegistry().descriptors);
  assert.ok(config.ok);
  const serving = denoAgentAccess(config.value, configFile, [], directory, some({ listen: '127.0.0.1:8787', tokenVariable: 'FWA_TOKEN' }), none);
  assert.deepEqual(denoAgentPermissions(serving), [
    '--no-prompt',
    '--no-remote',
    '--node-modules-dir=manual',
    `--deny-import=${DENO_IMPORT_HOSTS.join(',')}`,
    // The session's signal files (31) are under it, in the configured `signals` directory.
    `--allow-read=${repoRoot},${configFile},${directory},${join(directory, 'signals')}`,
    `--allow-write=${directory},${join(directory, 'signals')}`,
    `--allow-run=${host.binary},git`,
    '--allow-env=ANTHROPIC_API_KEY,FWA_TOKEN,NODE_V8_COVERAGE',
    '--allow-net=api.anthropic.com:443,cdn.jsdelivr.net:443,registry.npmjs.org:443,pypi.org:443,files.pythonhosted.org:443,127.0.0.1:8787',
  ]);
  // Without `serve`, nothing is listened on.
  assert.ok(!denoAgentPermissions(denoAgentAccess(config.value, configFile, [], directory, none, none)).some((flag) => flag.includes('127.0.0.1')));
});

test('21.4: the launcher starts serve on Deno, which answers the client protocol over HTTP and the WebSocket and stops on SIGTERM', async () => {
  const directory = join(tempDirectory('serve'), 'session');
  // The launcher itself needs only to read the configuration and to start the runtime.
  const child = spawn(
    host.binary,
    ['run', '--no-prompt', `--allow-read=${configFile}`, `--allow-run=${host.binary}`, launcher, 'serve', '--config', configFile, '--dir', directory, '--listen', '127.0.0.1:0', '--token-env', 'FWA_TEST_TOKEN', '--follow-queue', '100'],
    { env: { ANTHROPIC_API_KEY: 'sk-test-not-a-key', FWA_TEST_TOKEN: TOKEN, NO_COLOR: '1' }, stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let stderr = '';
  const exited = new Promise<number | null>((resolve) =>
    child.on('exit', (code, signal) => {
      if (signal !== null) stderr += `[ended by ${signal}]`;
      resolve(code);
    }),
  );
  try {
    const port = await new Promise<number>((resolve, reject) => {
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
        const found = /serving the session in .* at http:\/\/127\.0\.0\.1:([0-9]+)\//.exec(stderr);
        if (found !== null) resolve(Number(found[1]));
      });
      void exited.then((code) => reject(new Error(`serve ended with ${code} before it served: ${stderr}`)));
    });
    const base = `http://127.0.0.1:${port}`;

    const info = await fetch(`${base}/v3/session`, { headers: { authorization: `Bearer ${TOKEN}` } });
    const parsed = parseJson(client.sessionInfo, await info.text());
    assert.ok(parsed.ok);
    assert.equal(parsed.value.identity.host, 'deno');
    assert.equal((await fetch(`${base}/v3/session`)).status, 401);
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<script type="importmap">/);

    // The WebSocket: the token first, then a listing of the agent's workspace.
    const socket = new WebSocket(`ws://127.0.0.1:${port}/v3/channel`);
    const replies: client.ChannelReply[] = [];
    const twoReplies = new Promise<void>((resolve, reject) => {
      socket.addEventListener('message', (event) => {
        const reply = parseJson(client.channelReply, String(event.data));
        if (!reply.ok) reject(new Error(`a reply does not parse: ${String(event.data)}`));
        else replies.push(reply.value);
        if (replies.length === 2) resolve();
      });
      socket.addEventListener('error', () => reject(new Error('the WebSocket failed')));
    });
    await new Promise((resolve) => socket.addEventListener('open', resolve, { once: true }));
    socket.send(client.channelCall.encode({ kind: 'Hello', token: TOKEN }));
    socket.send(client.channelCall.encode({ kind: 'Files', id: 1, conversation: 'main', path: '/' }));
    await twoReplies;
    assert.equal(replies[0]?.kind, 'Welcome');
    const listing = replies[1];
    assert.ok(listing?.kind === 'Answer' && listing.answer.kind === 'Files', JSON.stringify(listing));
    const closed = new Promise((resolve) => socket.addEventListener('close', resolve, { once: true }));
    socket.close(1000, '');
    await closed;

    // Sent as a service manager sends it, to the launcher alone, which passes it on. (On Deno,
    // `child.kill` here ends the launcher without its handler running; `process.kill` does not.)
    process.kill(child.pid ?? 0, 'SIGTERM');
    assert.equal(await exited, 0, stderr);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
});
