// The client protocol over a WebSocket (design 21.4, A2, A4): the same calls,
// answers and follow semantics as over HTTP, on the same server, with the
// token as the first message. A real server on a port the system picks, a
// session run by the scripted model. On Node and on Deno.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { none } from '@fwa/core';
import { client, wire } from '@fwa/codec';
import { DIRECTORY, MAIN_AGENT, clientChannelHandler } from '@fwa/runtime';
import type { ChannelClose } from '@fwa/runtime';
import { call, reply, say, scriptedProvider } from '../src/index.ts';
import { TOKEN, acceptFor, answerTo, channelReply, rawWebSocket, serve, welcomedChannel } from './server-support.ts';
import type { RawSocket } from './server-support.ts';
import { settled } from './support.ts';

const encoded = (events: readonly client.ConversationEvent[]): string[] => events.map((event) => client.conversationEvent.encode(event));

function isAgentEvent(reply: client.ChannelReply, kind: string): boolean {
  return reply.kind === 'Frame' && reply.frame.kind === 'Event' && reply.frame.event.kind === 'Agent' && reply.frame.event.event.kind === kind;
}

test('A2, A4: over a WebSocket a client follows from a sequence number, sees CaughtUp and streamed text, detaches and reattaches without a gap or a repeat', async () => {
  const scripted = scriptedProvider('anthropic', [reply(call('c1', 'write_file', { path: 'note.txt', content: 'one\n' })), reply(say('Done.')), reply(say('Again.'))]);
  const served = await serve('channel-follow', scripted.provider);
  try {
    const { channel, info } = await welcomedChannel(served.channel);
    assert.equal(info.protocol, client.CLIENT_PROTOCOL_VERSION);
    assert.equal(info.main, MAIN_AGENT);

    // Followed before anything is said: CaughtUp at 0, then each event as it is committed.
    channel.send({ kind: 'Follow', id: 1, conversation: MAIN_AGENT, from: 0 });
    assert.deepEqual(await answerTo(channel, 1), { kind: 'Answer', id: 1, answer: { kind: 'Following' } });
    assert.deepEqual(await channel.take((r) => r.kind === 'Frame'), { kind: 'Frame', id: 1, frame: { kind: 'CaughtUp', conversation: MAIN_AGENT, next: 0 } });
    channel.send({ kind: 'Send', id: 2, request: { text: 'Write the note.', images: [], priority: 'Next', trace: none } });
    assert.deepEqual(await answerTo(channel, 2), { kind: 'Answer', id: 2, answer: { kind: 'Sent' } });
    const first: client.ChannelReply[] = [];
    for (;;) {
      const frame = await channel.take((r) => r.kind === 'Frame' && r.id === 1);
      first.push(frame);
      if (isAgentEvent(frame, 'tool_call')) break;
    }
    // Detached in the middle of the turn, which goes on without it.
    channel.send({ kind: 'Unfollow', id: 1 });
    const ended = await channel.take((r) => r.kind === 'Ended' && r.id === 1);
    assert.deepEqual(ended, { kind: 'Ended', id: 1, error: { kind: 'None' } });
    await settled(served.opened);

    // Frames of the first follow that were already on their way are kept: the follow ended after them.
    const held = [...first, ...channel.held().filter((r) => r.kind === 'Frame' && r.id === 1)].flatMap((r) => (r.kind === 'Frame' && r.frame.kind === 'Event' ? [r.frame.event] : []));
    channel.send({ kind: 'Follow', id: 3, conversation: MAIN_AGENT, from: held.length });
    await answerTo(channel, 3);
    const after: client.ConversationEvent[] = [];
    for (;;) {
      const frame = await channel.take((r) => r.kind === 'Frame' && r.id === 3);
      if (frame.kind !== 'Frame') throw new Error('unreachable');
      if (frame.frame.kind === 'CaughtUp') {
        assert.equal(frame.frame.next, held.length + after.length);
        break;
      }
      if (frame.frame.kind === 'Event') after.push(frame.frame.event);
    }
    const stored = served.opened.session.readConversation(MAIN_AGENT, 0, Number.MAX_SAFE_INTEGER);
    assert.deepEqual(encoded([...held, ...after]), encoded(stored));

    // A second turn on the same follow: the streamed text arrives before the message that holds it.
    channel.send({ kind: 'Send', id: 4, request: { text: 'And again.', images: [], priority: 'Next', trace: none } });
    const second: client.ChannelReply[] = [];
    for (;;) {
      const frame = await channel.take((r) => r.kind === 'Frame' && r.id === 3);
      second.push(frame);
      if (isAgentEvent(frame, 'stopped')) break;
    }
    const delta = second.findIndex((r) => r.kind === 'Frame' && r.frame.kind === 'Delta' && r.frame.text === 'Again.');
    const message = second.findIndex((r) => isAgentEvent(r, 'assistant_message'));
    assert.ok(delta !== -1 && message !== -1 && delta < message, 'the delta precedes its message');

    // The other calls answer what HTTP answers.
    channel.send({ kind: 'Page', id: 5, conversation: MAIN_AGENT, from: 0, limit: 3 });
    const page = await answerTo(channel, 5);
    assert.ok(page.kind === 'Answer' && page.answer.kind === 'Page');
    assert.deepEqual(encoded(page.answer.page.events), encoded(stored.slice(0, 3)));
    channel.send({ kind: 'Graph', id: 6 });
    const graph = await answerTo(channel, 6);
    assert.ok(graph.kind === 'Answer' && graph.answer.kind === 'Graph');
    assert.equal(wire.directoryState.encode(graph.answer.graph), wire.directoryState.encode(served.opened.session.directoryState()));
    channel.send({ kind: 'Conversations', id: 7 });
    const listed = await answerTo(channel, 7);
    assert.ok(listed.kind === 'Answer' && listed.answer.kind === 'Conversations');
    assert.deepEqual(listed.answer.list.conversations.map((entry) => entry.id), ['main']);
    channel.send({ kind: 'Session', id: 8 });
    assert.deepEqual(await answerTo(channel, 8), { kind: 'Answer', id: 8, answer: { kind: 'Session', info } });

    // Refusals name the call they refuse; the channel stays open.
    channel.send({ kind: 'Page', id: 9, conversation: 'nobody', from: 0, limit: 3 });
    assert.deepEqual(await answerTo(channel, 9), { kind: 'Refused', id: 9, error: { kind: 'NotFound', detail: 'this session has no conversation "nobody"' } });
    channel.send({ kind: 'Follow', id: 3, conversation: DIRECTORY, from: 0 });
    assert.deepEqual(await answerTo(channel, 3), { kind: 'Refused', id: 3, error: { kind: 'BadRequest', detail: 'a follow with id 3 is already open on this channel' } });
    channel.send({ kind: 'Send', id: 10, request: { text: '   ', images: [], priority: 'Next', trace: none } });
    assert.equal((await answerTo(channel, 10)).kind, 'Refused');
    channel.send({ kind: 'Session', id: 0 });
    assert.deepEqual(await answerTo(channel, 0), { kind: 'Refused', id: 0, error: { kind: 'BadRequest', detail: 'a call needs an id of 1 or more' } });
    channel.send({ kind: 'Hello', token: TOKEN });
    assert.deepEqual(await answerTo(channel, 0), { kind: 'Refused', id: 0, error: { kind: 'BadRequest', detail: 'Hello is the first message only' } });

    // Closing the channel ends its follows on the server.
    channel.socket.close(1000, 'done');
    assert.equal((await channel.closed).code, 1000);
  } finally {
    await served.close();
  }
});

async function upgradeAnswer(served: { readonly server: { readonly port: number } }, request: string): Promise<string> {
  const { connect } = await import('node:net');
  return new Promise((resolve, reject) => {
    const socket = connect(served.server.port, '127.0.0.1');
    let answer = '';
    socket.on('data', (chunk: Buffer) => {
      answer += chunk.toString('latin1');
      // The status line and headers are all that is asserted on; an accepted socket would otherwise stay open.
      if (answer.includes('\r\n\r\n')) {
        socket.destroy();
        resolve(answer);
      }
    });
    socket.on('end', () => resolve(answer));
    socket.on('error', reject);
    socket.write(request);
  });
}

test('21.4: the WebSocket reads nothing before the token, which is the first message and never in the address; framing a client must not send ends the connection', async () => {
  const served = await serve('channel-refusals', scriptedProvider('anthropic', [reply(say('Hello.'))]).provider, { followQueueLimit: 10_000, helloDeadlineMs: 400, maxWaiting: 16 });
  try {
    const expectClosed = async (socket: RawSocket, code: number): Promise<client.ChannelReply[]> => {
      const replies: client.ChannelReply[] = [];
      for (;;) {
        const frame = await socket.next();
        if (frame.kind === 'Close') {
          assert.equal(frame.code, code, frame.reason);
          await socket.ended;
          return replies;
        }
        replies.push(channelReply(frame));
      }
    };

    // The handshake proves the server read the key, and agrees no subprotocol and no extension.
    const plain = await rawWebSocket(served.channel);
    assert.match(plain.response, /^HTTP\/1\.1 101 /);
    assert.ok(plain.response.includes(`Sec-WebSocket-Accept: ${acceptFor(plain.key)}`));
    assert.doesNotMatch(plain.response, /Sec-WebSocket-(Protocol|Extensions)/i);
    // A call before Hello is refused as unauthorized, and the channel is closed.
    plain.text(client.channelCall.encode({ kind: 'Send', id: 1, request: { text: 'hi', images: [], priority: 'Next', trace: none } }));
    assert.deepEqual(await expectClosed(plain, 1008), [{ kind: 'Refused', id: 0, error: { kind: 'Unauthorized', detail: 'the first message must be {"kind":"Hello","token":"<token>"} with the token the server was started with' } }]);

    const wrong = await rawWebSocket(served.channel);
    wrong.text(client.channelCall.encode({ kind: 'Hello', token: 'not-the-token-not-the-token-not-the-token' }));
    wrong.text(client.channelCall.encode({ kind: 'Send', id: 1, request: { text: 'hi', images: [], priority: 'Next', trace: none } }));
    assert.deepEqual(await expectClosed(wrong, 1008), [{ kind: 'Refused', id: 0, error: { kind: 'Unauthorized', detail: 'the server refused that token' } }]);

    // Silence is not waited on for ever.
    const silent = await rawWebSocket(served.channel);
    assert.deepEqual(await expectClosed(silent, 1008), []);
    // Nothing above reached the agent.
    assert.equal(served.opened.session.logEnd(MAIN_AGENT), 0);

    // Calls sent right behind Hello wait for the token to be accepted, then are answered.
    const eager = await rawWebSocket(served.channel);
    eager.text(client.channelCall.encode({ kind: 'Hello', token: TOKEN }));
    eager.text(client.channelCall.encode({ kind: 'Session', id: 1 }));
    assert.equal(channelReply(await eager.next()).kind, 'Welcome');
    const answered = channelReply(await eager.next());
    assert.ok(answered.kind === 'Answer' && answered.id === 1);
    // An unmasked frame from a client is a protocol error.
    eager.frame(0x1, new TextEncoder().encode(client.channelCall.encode({ kind: 'Session', id: 2 })), { masked: false });
    assert.deepEqual(await expectClosed(eager, 1002), []);

    // A message larger than the server reads, and a message that is not a call.
    const big = await rawWebSocket(served.channel);
    big.text(client.channelCall.encode({ kind: 'Hello', token: TOKEN }));
    assert.equal(channelReply(await big.next()).kind, 'Welcome');
    big.text('x'.repeat(1024 * 1024 + 1));
    assert.deepEqual(await expectClosed(big, 1009), []);
    const garbled = await rawWebSocket(served.channel);
    garbled.text(client.channelCall.encode({ kind: 'Hello', token: TOKEN }));
    assert.equal(channelReply(await garbled.next()).kind, 'Welcome');
    garbled.text('{"kind":"Launch","id":1}');
    assert.deepEqual(await expectClosed(garbled, 1008), []);

    // Upgrades anywhere else, or not as RFC 6455 says, are refused over HTTP.
    const key = 'dGhlIHNhbXBsZSBub25jZQ==';
    const upgrade = (path: string, extra: string): string => `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\n${extra}\r\n`;
    assert.match(await upgradeAnswer(served, upgrade('/v3/elsewhere', 'Sec-WebSocket-Version: 13\r\n')), /^HTTP\/1\.1 404 /);
    assert.match(await upgradeAnswer(served, upgrade('/v1/channel', 'Sec-WebSocket-Version: 13\r\n')), /^HTTP\/1\.1 404 /);
    assert.match(await upgradeAnswer(served, upgrade('/v3/channel', 'Sec-WebSocket-Version: 8\r\n')), /^HTTP\/1\.1 426 [^]*Sec-WebSocket-Version: 13/);
    // A page from another origin is refused before the handshake; its own origin, or no Origin, is not (21.4).
    const v13 = 'Sec-WebSocket-Version: 13\r\n';
    assert.match(await upgradeAnswer(served, upgrade('/v3/channel', `${v13}Origin: https://attacker.example\r\n`)), /^HTTP\/1\.1 403 /);
    assert.match(await upgradeAnswer(served, upgrade('/v3/channel', `${v13}Origin: http://127.0.0.1.attacker.example\r\n`)), /^HTTP\/1\.1 403 /);
    assert.match(await upgradeAnswer(served, upgrade('/v3/channel', `${v13}Origin: null\r\n`)), /^HTTP\/1\.1 403 /);
    assert.match(await upgradeAnswer(served, upgrade('/v3/channel', `${v13}Origin: http://127.0.0.1\r\n`)), /^HTTP\/1\.1 101 /);
    // Without an upgrade, the address is an HTTP route like the others, behind the token.
    assert.equal((await fetch(`${served.base}/v3/channel`)).status, 401);
  } finally {
    await served.close();
  }
});

test('21.4: no keep-alive surprises: an idle channel stays open and silent, a ping is answered, and stopping the server ends the channel with 1001', async () => {
  const served = await serve('channel-idle', scriptedProvider('anthropic', [reply(say('Hello.'))]).provider);
  try {
    const socket = await rawWebSocket(served.channel);
    socket.text(client.channelCall.encode({ kind: 'Hello', token: TOKEN }));
    assert.equal(channelReply(await socket.next()).kind, 'Welcome');
    socket.text(client.channelCall.encode({ kind: 'Follow', id: 1, conversation: MAIN_AGENT, from: 0 }));
    assert.equal(channelReply(await socket.next()).kind, 'Answer');
    assert.equal(channelReply(await socket.next()).kind, 'Frame');

    // Longer than node:http keeps an idle connection (5 s) between requests. Nothing arrives meanwhile.
    let arrived = false;
    const watch = socket.next().then(() => {
      arrived = true;
    });
    await sleep(6000);
    assert.equal(arrived, false, 'the server sent something unasked');
    socket.frame(0x9, new TextEncoder().encode('still there?'));
    await watch;
    assert.equal(arrived, true);
    socket.text(client.channelCall.encode({ kind: 'Session', id: 2 }));
    const after = channelReply(await socket.next());
    assert.ok(after.kind === 'Answer' && after.id === 2, 'the pong came first, then the answer');

    await served.server.close();
    const closing = await socket.next();
    assert.deepEqual(closing, { kind: 'Close', code: 1001, reason: 'the server is stopping' });
    await socket.ended;
  } finally {
    // The server is already stopped above; only the realm is left.
    await served.opened.workspace.terminate();
  }
});

test('21.4: a WebSocket client too slow to take its frames is ended with the reason, after the frames it was sent, and can follow again', async () => {
  const served = await serve('channel-slow', scriptedProvider('anthropic', [reply(say('Hello.'))]).provider, { followQueueLimit: 8, helloDeadlineMs: 10_000, maxWaiting: 16 });
  try {
    const chunk = 'd'.repeat(64 * 1024);
    // A client that reads: the same stream of frames, published in bursts, is taken as fast as it comes.
    {
      const { channel } = await welcomedChannel(served.channel);
      channel.send({ kind: 'Follow', id: 1, conversation: MAIN_AGENT, from: 0 });
      await answerTo(channel, 1);
      for (let burst = 0; burst < 40; burst += 1) {
        for (let index = 0; index < 2; index += 1) served.fanout.publish({ kind: 'Delta', actor: MAIN_AGENT, text: chunk });
        await sleep(5);
      }
      let deltas = 0;
      while (deltas < 80) {
        const frame = await channel.take((r) => r.kind !== 'Welcome' && r.id === 1);
        assert.equal(frame.kind, 'Frame', 'the follow was not ended');
        if (frame.kind === 'Frame' && frame.frame.kind === 'Delta') deltas += 1;
      }
      channel.socket.close(1000, '');
      await channel.closed;
    }

    // A client that stops reading: the socket fills, frames wait in the service, and the follow is ended.
    const slow = await rawWebSocket(served.channel);
    slow.text(client.channelCall.encode({ kind: 'Hello', token: TOKEN }));
    assert.equal(channelReply(await slow.next()).kind, 'Welcome');
    slow.text(client.channelCall.encode({ kind: 'Follow', id: 1, conversation: MAIN_AGENT, from: 0 }));
    assert.equal(channelReply(await slow.next()).kind, 'Answer');
    slow.socket.pause();
    for (let burst = 0; burst < 300; burst += 1) {
      for (let index = 0; index < 2; index += 1) served.fanout.publish({ kind: 'Delta', actor: MAIN_AGENT, text: chunk });
      await sleep(2);
    }
    slow.socket.resume();
    let delivered = 0;
    for (;;) {
      const reply = channelReply(await slow.next());
      if (reply.kind === 'Frame') {
        delivered += 1;
        continue;
      }
      assert.deepEqual(reply, { kind: 'Ended', id: 1, error: { kind: 'Some', value: { kind: 'TooSlow', detail: 'more than 8 frames were waiting for this client; follow again from the last sequence number received' } } });
      break;
    }
    assert.ok(delivered > 0 && delivered < 601, `${delivered} frames were delivered before the follow ended`);
    // The channel itself is still open: the client follows again.
    slow.text(client.channelCall.encode({ kind: 'Follow', id: 2, conversation: MAIN_AGENT, from: 0 }));
    assert.equal(channelReply(await slow.next()).kind, 'Answer');
    assert.deepEqual(channelReply(await slow.next()), { kind: 'Frame', id: 2, frame: { kind: 'CaughtUp', conversation: MAIN_AGENT, next: 0 } });
    slow.socket.destroy();
  } finally {
    await served.close();
  }
});

test('W1: only so many channels may wait for their token at once; one more is told to try again later, and an admitted one frees its place', async () => {
  const served = await serve('channel-waiting', scriptedProvider('anthropic', [reply(say('Hello.'))]).provider, { followQueueLimit: 10_000, helloDeadlineMs: 10_000, maxWaiting: 2 });
  try {
    const first = await rawWebSocket(served.channel);
    const second = await rawWebSocket(served.channel);
    const third = await rawWebSocket(served.channel);
    // The third was upgraded, then ended at once: two are already waiting for their token.
    const refused = await third.next();
    assert.deepEqual(refused.kind === 'Close' ? refused.code : refused.kind, 1013);
    await third.ended;

    // The first presents the token and is admitted: its place among the waiting is free again.
    first.text(JSON.stringify({ kind: 'Hello', token: TOKEN }));
    const welcome = channelReply(await first.next());
    assert.equal(welcome.kind, 'Welcome');
    const fourth = await rawWebSocket(served.channel);
    fourth.text(JSON.stringify({ kind: 'Hello', token: TOKEN }));
    assert.equal(channelReply(await fourth.next()).kind, 'Welcome');
    for (const socket of [first, second, fourth]) socket.socket.destroy();
  } finally {
    await served.close();
  }
});

test('W1, C1: the calls a channel sends behind its Hello, held while the token is checked, may come to no more than one message', async () => {
  const served = await serve('channel-early', scriptedProvider('anthropic', [reply(say('Hello.'))]).provider);
  try {
    const handler = await clientChannelHandler(served.service, TOKEN, { helloDeadlineMs: 10_000, maxWaiting: 16, log: served.opened.signals.observer('server') });
    const opened = (): { readonly closes: ChannelClose[]; readonly sent: string[]; readonly receive: (text: string) => void } => {
      const closes: ChannelClose[] = [];
      const sent: string[] = [];
      const end = handler({ send: async (text) => void sent.push(text), close: (close) => void closes.push(close) });
      return { closes, sent, receive: end.receive };
    };
    const hello = JSON.stringify({ kind: 'Hello', token: TOKEN });
    const big = (id: number): string => JSON.stringify({ kind: 'Send', id, request: { text: 'x'.repeat(600 * 1024), priority: 'Next' } });

    // Two calls of 600 KiB each arrive before the digest of the token is done: the second is more than it may hold.
    const flooded = opened();
    flooded.receive(hello);
    flooded.receive(big(1));
    flooded.receive(big(2));
    assert.equal(flooded.closes.length, 1);
    assert.deepEqual(flooded.closes[0], { kind: 'PolicyViolation', reason: 'the calls sent before the token was accepted came to more than 1048576 characters' });

    // One such call is held, and answered once the token is accepted.
    const held = opened();
    held.receive(hello);
    held.receive(JSON.stringify({ kind: 'Follow', id: 1, conversation: MAIN_AGENT, from: 0 }));
    for (let tries = 0; tries < 200 && held.sent.length < 2; tries++) await sleep(10);
    assert.deepEqual(held.closes, []);
    assert.equal(channelReply({ kind: 'Text', text: held.sent[0] ?? '' }).kind, 'Welcome');
    assert.deepEqual(JSON.parse(held.sent[1] ?? ''), { kind: 'Answer', id: 1, answer: { kind: 'Following' } });
  } finally {
    await served.close();
  }
});
