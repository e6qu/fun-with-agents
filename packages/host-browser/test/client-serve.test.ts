// The client protocol over messages, the agent's side (21.4), run on Node:
// `serveClient` uses nothing of a browser. The session is a real one, with a
// scripted model.

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { none } from '@fwa/core';
import { DEFAULT_EXAMPLE, exampleConfig, reply, say, scriptedProvider } from '@fwa/evals';
import { openNodeSession, silentTelemetry } from '@fwa/host-node';
import { hostUnderTest } from '@fwa/host-node/testing';
import { ClientService, MAIN_AGENT, NoticeFanout } from '@fwa/runtime';
import type { Session } from '@fwa/runtime';
import type { ClientReply } from '../src/messages/messages.ts';
import { serveClient } from '../src/web/client-serve.ts';

test('A4: a follow whose log cannot be read is ended and said to be, so the page follows again, and the cause goes to the diagnostics', { timeout: 60_000 }, async () => {
  const fanout = new NoticeFanout();
  const opened = await openNodeSession({
    host: hostUnderTest(),
    directory: mkdtempSync(join(tmpdir(), 'fwa-client-serve-')),
    session: 'test',
    configText: exampleConfig(DEFAULT_EXAMPLE),
    environment: {},
    fetch: () => Promise.reject(new Error('this test must not reach the network')),
    providers: [scriptedProvider('anthropic', [reply(say('Hello.'))]).provider],
    telemetry: silentTelemetry,
    evaluation: none,
    notify: fanout.publish,
    diagnostics: () => undefined,
  });
  try {
    const healthy = new ClientService(opened.session, fanout, { followQueueLimit: 1000, sandbox: { kind: 'Own' } });
    assert.equal(healthy.send({ text: 'Say hello.', priority: 'Next' }).ok, true);
    const started = Date.now();
    while (opened.session.stateOf(MAIN_AGENT).phase.kind !== 'Stopped') {
      if (Date.now() - started > 30_000) throw new Error('the scripted turn did not end');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(opened.session.logEnd(MAIN_AGENT) > 0);

    // The same session, whose store fails when the follow reads the events it was told of.
    const failing: Session = Object.create(opened.session, {
      readConversation: {
        value: () => {
          throw new Error('the event store could not be read');
        },
      },
    });
    const replies: { readonly id: number; readonly reply: ClientReply }[] = [];
    const diagnostics: string[] = [];
    const call = serveClient(
      new ClientService(failing, fanout, { followQueueLimit: 1000, sandbox: { kind: 'Own' } }),
      (id, answer) => replies.push({ id, reply: answer }),
      (text) => diagnostics.push(text),
    );
    call(7, { kind: 'Follow', conversation: MAIN_AGENT, from: 0, credit: 16 });
    const waited = Date.now();
    while (!replies.some((sent) => sent.reply.kind === 'FollowEnded')) {
      if (Date.now() - waited > 5_000) throw new Error(`the follow was never ended; the page was sent: ${JSON.stringify(replies)}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(replies, [
      { id: 7, reply: { kind: 'Ok', body: '' } },
      { id: 7, reply: { kind: 'FollowEnded', error: '' } },
    ]);
    assert.equal(diagnostics.length, 1);
    assert.match(diagnostics[0] ?? '', /follow 7 failed: .*the event store could not be read/);
    // The follow is gone: a new follow may take its id.
    call(7, { kind: 'Follow', conversation: MAIN_AGENT, from: 0, credit: 16 });
    assert.deepEqual(replies[2], { id: 7, reply: { kind: 'Ok', body: '' } });
  } finally {
    await opened.workspace.terminate();
  }
});
