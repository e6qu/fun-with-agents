// A token handed out to an agent (24.3) is still looked for once the session
// is opened again (E4.2 of docs/SECURITY-REVIEW.md): the new process's mint
// never made it, and learns it from the log. Real components, a scripted
// model, and an in-process stand-in for GitHub and for a paste site. Another
// session in the same named sandbox is in `test-node/handed-out-sandbox.test.ts`.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TEST_SECRETS, call, reply, say, scriptedProvider } from '../src/index.ts';
import { APP_KEY, PASTE, TOKEN, configText, network } from './handed-out-support.ts';
import { log, open, settled, tempDirectory, text } from './support.ts';

test('E4.2, 24.3: a token handed out before the session was opened again is still kept from a host its credential does not cover', async () => {
  const directory = tempDirectory('handed-out');
  const environment = { ...TEST_SECRETS, FWA_GITHUB_APP_KEY: APP_KEY };
  const config = configText();

  // A reply is chosen by where the conversation is: both processes are given the whole of it.
  const script = [
    reply(call('t1', 'credential_token', { credential: 'github-app' })),
    reply(say('I have the token.')),
    reply(call('f1', 'web_fetch', { url: `${PASTE}?note=nothing` })),
    reply(call('f2', 'web_fetch', { url: `${PASTE}?note=${TOKEN}` })),
    reply(say('Done.')),
  ];

  const before = network();
  const first = await open(directory, config, scriptedProvider('anthropic', script).provider, before.fetch, environment);
  try {
    first.session.send('Get the GitHub token.', 'Next');
    await settled(first);
    const handed = log(first).flatMap((event) => (event.kind === 'tool_result' && event.outcome.kind === 'Succeeded' ? [text(event.outcome.content.bytes)] : []));
    assert.equal(handed.length, 1);
    assert.equal(JSON.parse(handed[0] ?? '').token, TOKEN, 'the token was handed out');
  } finally {
    await first.workspace.terminate();
  }

  // A new process: its mint has made no token, and knows this one only from the log.
  const after = network();
  const second = await open(directory, config, scriptedProvider('anthropic', script).provider, after.fetch, environment);
  try {
    second.session.send('Paste it.', 'Next');
    await settled(second);
  } finally {
    await second.workspace.terminate();
  }
  assert.ok(
    after.sent.some((sent) => sent.startsWith(`GET ${PASTE}?note=nothing`)),
    `the paste site is reached: ${after.sent.join('\n')}`,
  );
  assert.deepEqual(
    after.sent.filter((sent) => sent.includes(TOKEN)),
    [],
    'the token went nowhere',
  );
});
