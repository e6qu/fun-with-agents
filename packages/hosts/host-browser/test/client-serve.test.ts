// The client protocol over messages, the agent's side (21.4), run on Node:
// `serveClient` uses nothing of a browser. The session is a real one, with a
// scripted model.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { client } from '@fwa/codec';
import { none } from '@fwa/core';
import { DEFAULT_EXAMPLE, exampleConfig, reply, say, scriptedProvider } from '@fwa/evals';
import { openNodeSession, silentTelemetry } from '@fwa/host-node';
import { hostUnderTest } from '@fwa/host-node/testing';
import { ClientService, MAIN_AGENT, NoticeFanout, memoryTelemetry, observer } from '@fwa/runtime';
import type { Session } from '@fwa/runtime';
import type { ClientReply } from '../src/messages/messages.ts';
import { serveClient } from '../src/web/client-serve.ts';

/** A session on Node in a directory of its own, which is removed with it. */
async function openSession(fanout: NoticeFanout): Promise<{ readonly opened: Awaited<ReturnType<typeof openNodeSession>>; readonly close: () => Promise<void> }> {
  const directory = mkdtempSync(join(tmpdir(), 'fwa-client-serve-'));
  const opened = await openNodeSession({
    host: hostUnderTest(),
    directory,
    session: 'test',
    configText: exampleConfig(DEFAULT_EXAMPLE),
    environment: {},
    fetch: () => Promise.reject(new Error('this test must not reach the network')),
    providers: [scriptedProvider('anthropic', [reply(say('Hello.'))]).provider],
    telemetry: silentTelemetry,
    evaluation: none,
    notify: fanout.publish,
  });
  return {
    opened,
    close: async () => {
      try {
        await opened.workspace.terminate();
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  };
}

test('A4: a follow whose log cannot be read is ended and said to be, so the page follows again, and the cause is logged as an error', { timeout: 60_000 }, async () => {
  const fanout = new NoticeFanout();
  const { opened, close } = await openSession(fanout);
  try {
    const healthy = new ClientService(opened.session, fanout, { followQueueLimit: 1000, sandbox: { kind: 'Own' }, signals: { kind: 'Files' } });
    assert.equal(healthy.send({ text: 'Say hello.', images: [], priority: 'Next', trace: none }).ok, true);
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
    const logged = memoryTelemetry(100);
    const call = serveClient(
      new ClientService(failing, fanout, { followQueueLimit: 1000, sandbox: { kind: 'Own' }, signals: { kind: 'Files' } }),
      (id, answer) => replies.push({ id, reply: answer }),
      observer(logged, 'server', Date.now),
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
    const errors = logged.signals().flatMap((signal) => (signal.kind === 'Log' && signal.level === 'error' ? [signal.message] : []));
    assert.equal(errors.length, 1);
    assert.match(errors[0] ?? '', /follow 7 failed: .*the event store could not be read/);
    // The follow is gone: a new follow may take its id.
    call(7, { kind: 'Follow', conversation: MAIN_AGENT, from: 0, credit: 16 });
    assert.deepEqual(replies[2], { id: 7, reply: { kind: 'Ok', body: '' } });
  } finally {
    await close();
  }
});

test('21.4: a workspace the realm fails to read is refused as a failure of the server, not as a bad request (third review, G3)', { timeout: 60_000 }, async () => {
  const fanout = new NoticeFanout();
  const { opened, close } = await openSession(fanout);
  try {
    // The same session, whose realm fails each time its workspace is read.
    const failing: Session = Object.create(opened.session, {
      viewWorkspace: { value: () => Promise.reject(new Error('the realm went away')) },
    });
    const replies: { readonly id: number; readonly reply: ClientReply }[] = [];
    const call = serveClient(
      new ClientService(failing, fanout, { followQueueLimit: 1000, sandbox: { kind: 'Own' }, signals: { kind: 'Files' } }),
      (id, answer) => replies.push({ id, reply: answer }),
      observer(silentTelemetry, 'server', Date.now),
    );
    call(1, { kind: 'Files', conversation: MAIN_AGENT, path: '/workspace' });
    call(2, { kind: 'File', conversation: MAIN_AGENT, path: '/workspace/notes.txt', offset: 0, length: 16 });
    const waited = Date.now();
    while (replies.length < 2) {
      if (Date.now() - waited > 5_000) throw new Error(`the reads were not answered; the page was sent: ${JSON.stringify(replies)}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const refusal = { kind: 'Refused', error: client.clientError.encode({ kind: 'ServerError', detail: 'the workspace could not be read: the realm went away' }) };
    assert.deepEqual(
      [...replies].sort((a, b) => a.id - b.id),
      [
        { id: 1, reply: refusal },
        { id: 2, reply: refusal },
      ],
    );
  } finally {
    await close();
  }
});

test('30.2, 21.4: the commands are listed and run over messages as over HTTP, and an unknown one is refused with the list', { timeout: 60_000 }, async () => {
  const fanout = new NoticeFanout();
  const { opened, close } = await openSession(fanout);
  try {
    const replies = new Map<number, ClientReply>();
    const call = serveClient(
      new ClientService(opened.session, fanout, { followQueueLimit: 1000, sandbox: { kind: 'Own' }, signals: { kind: 'Files' } }),
      (id, answer) => replies.set(id, answer),
      observer(silentTelemetry, 'server', Date.now),
    );
    const answer = async (id: number): Promise<ClientReply> => {
      const waited = Date.now();
      for (;;) {
        const found = replies.get(id);
        if (found !== undefined) return found;
        if (Date.now() - waited > 5_000) throw new Error(`call ${id} was never answered`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    call(1, { kind: 'Commands' });
    assert.deepEqual(await answer(1), { kind: 'Ok', body: client.commandList.encode({ directory: none, commands: [] }) });
    call(2, { kind: 'Command', body: client.commandRequest.encode({ line: '/review now', priority: 'Next', trace: none }) });
    assert.deepEqual(await answer(2), {
      kind: 'Refused',
      error: client.clientError.encode({ kind: 'BadRequest', detail: 'there is no command /review. No commands: no prompt template directory is configured (promptTemplates).' }),
    });
    call(3, { kind: 'Command', body: '{"line":3}' });
    const malformed = await answer(3);
    assert.ok(malformed.kind === 'Refused' && malformed.error.includes('BadRequest'));
    assert.equal(opened.session.logEnd(MAIN_AGENT), 0, 'nothing was sent');
  } finally {
    await close();
  }
});

test('32.3, 21.4: any other call is asked over messages and answered as over a channel, and a follow is not asked that way', { timeout: 60_000 }, async () => {
  const fanout = new NoticeFanout();
  const { opened, close } = await openSession(fanout);
  try {
    const replies = new Map<number, ClientReply>();
    const source: client.SignalSource = { kind: 'Memory', keep: 10, reason: 'a test keeps them in memory' };
    const call = serveClient(
      new ClientService(opened.session, fanout, { followQueueLimit: 1000, sandbox: { kind: 'Own' }, signals: source }),
      (id, answer) => replies.set(id, answer),
      observer(silentTelemetry, 'server', Date.now),
    );
    const answer = async (id: number): Promise<ClientReply> => {
      const waited = Date.now();
      for (;;) {
        const found = replies.get(id);
        if (found !== undefined) return found;
        if (Date.now() - waited > 5_000) throw new Error(`call ${id} was never answered`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    call(1, { kind: 'Ask', body: client.channelCall.encode({ kind: 'SignalSource', id: 0 }) });
    assert.deepEqual(await answer(1), { kind: 'Ok', body: client.channelAnswer.encode({ kind: 'SignalSource', source }) });
    call(2, { kind: 'Ask', body: client.channelCall.encode({ kind: 'Agent', id: 0, conversation: 'main' }) });
    const main = await answer(2);
    assert.ok(main.kind === 'Ok' && main.body.includes('"kind":"Agent"') && main.body.includes('"Root"'), JSON.stringify(main));
    call(3, { kind: 'Ask', body: client.channelCall.encode({ kind: 'Cancel', id: 0, conversation: 'main' }) });
    const cancel = await answer(3);
    assert.ok(cancel.kind === 'Refused' && cancel.error.includes('nothing is running'), JSON.stringify(cancel));
    call(4, { kind: 'Ask', body: client.channelCall.encode({ kind: 'Follow', id: 0, conversation: 'main', from: 0 }) });
    const follow = await answer(4);
    assert.ok(follow.kind === 'Refused' && follow.error.includes('BadRequest'));
    assert.equal(opened.session.logEnd(MAIN_AGENT), 0, 'nothing was sent');
  } finally {
    await close();
  }
});
