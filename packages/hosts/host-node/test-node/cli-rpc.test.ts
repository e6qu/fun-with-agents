// `fwa rpc` as a program drives it over standard input and output, the model
// scripted at the far end of the network. With --dialect fwa the lines are the
// client protocol's calls and replies, as its codecs write them; with
// --dialect pi they are pi's RPC mode, checked against exchanges transcribed
// from pi's documentation (`fixtures/pi-rpc-exchange.json`). Run by Node only:
// `fwa rpc` is Node only.

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { client, parseJson } from '@fwa/codec';
import { none } from '@fwa/core';
import { tempDirectory } from '../test/support.ts';
import { shapeProblem } from './fixture-shape.ts';
import type { Expected } from './fixture-shape.ts';
import { ASKED, CONFIG, SMALL, startStdio, twoModels } from './stdio-client.ts';
import type { FakeModel, Message, StdioClient } from './stdio-client.ts';

function rpc(t: TestContext, dialect: 'fwa' | 'pi', directory: string, model: FakeModel, config = CONFIG): StdioClient {
  const started = startStdio(['rpc', '--dialect', dialect, '--config', config, '--dir', directory, '--session', 'work', '--follow-queue', '1000'], model);
  t.after(() => started.kill());
  return started;
}

/** A line the agent wrote, read with the client protocol's codec: what a client of the WebSocket channel reads. */
function reply(message: Message): client.ChannelReply {
  const parsed = parseJson(client.channelReply, JSON.stringify(message));
  if (!parsed.ok) throw new Error(`a line is not a reply of the client protocol: ${JSON.stringify(message)} (at ${parsed.error.path})`);
  return parsed.value;
}

function call(made: client.ChannelCall): string {
  return client.channelCall.encode(made);
}

test('29.5, F3: --dialect fwa speaks the client protocol a line at a time: Welcome first, a sent message\'s turn followed to its stop, and a bad line refused without ending the channel', async (t) => {
  const directory = tempDirectory('rpc');
  const rpcClient = rpc(t, 'fwa', directory, { kind: 'say' });
  const welcome = reply(await rpcClient.next(() => true, 'the first line'));
  assert.equal(welcome.kind, 'Welcome');
  if (welcome.kind === 'Welcome') assert.equal(welcome.info.protocol, 3);

  rpcClient.send('this is not a call');
  const refused = reply(await rpcClient.next((message) => message['kind'] === 'Refused', 'the refusal of a bad line'));
  assert.ok(refused.kind === 'Refused' && refused.id === 0 && refused.error.kind === 'BadRequest');
  rpcClient.send(call({ kind: 'Hello', token: 'anything' }));
  const hello = reply(await rpcClient.next((message) => message['kind'] === 'Refused', 'the refusal of Hello'));
  assert.ok(hello.kind === 'Refused' && hello.error.detail.includes('no Hello'));

  rpcClient.send(call({ kind: 'Follow', id: 1, conversation: 'main', from: 0 }));
  await rpcClient.next((message) => message['kind'] === 'Frame' && message['id'] === 1 && (message['frame'] as Message)['kind'] === 'CaughtUp', 'the follow catching up');
  rpcClient.send(call({ kind: 'Send', id: 2, request: { text: 'Say hello.', images: [], priority: 'Next', trace: none } }));
  const sent = reply(await rpcClient.next((message) => message['id'] === 2, 'the answer to Send'));
  assert.ok(sent.kind === 'Answer' && sent.answer.kind === 'Sent');
  const stopped = await rpcClient.next((message) => {
    const frame = message['frame'] as Message | undefined;
    const event = frame?.['event'] as Message | undefined;
    return message['id'] === 1 && (event?.['event'] as Message | undefined)?.['kind'] === 'stopped';
  }, 'the stop of the turn');
  const frames = rpcClient
    .lines()
    .slice(0, rpcClient.lines().indexOf(stopped) + 1)
    .map(reply)
    .flatMap((each) => (each.kind === 'Frame' && each.id === 1 ? [each.frame] : []));
  const kinds = frames.flatMap((frame) => (frame.kind === 'Event' && frame.event.kind === 'Agent' ? [frame.event.event.kind] : frame.kind === 'Delta' ? ['Delta'] : []));
  for (const kind of ['user_message', 'model_call', 'Delta', 'assistant_message', 'stopped']) assert.ok(kinds.includes(kind), `the follow showed ${kind}; it showed ${kinds.join(', ')}`);
  assert.ok(kinds.indexOf('Delta') < kinds.indexOf('assistant_message'), 'the reply streams before it is in the log');

  rpcClient.send(call({ kind: 'Models', id: 3 }));
  const models = reply(await rpcClient.next((message) => message['id'] === 3, 'the answer to Models'));
  assert.ok(models.kind === 'Answer' && models.answer.kind === 'Models' && models.answer.models.current.model === 'claude-opus-5-5');
  rpcClient.send(call({ kind: 'ChangeModel', id: 4, model: 'no-such-model' }));
  const change = reply(await rpcClient.next((message) => message['id'] === 4, 'the answer to ChangeModel'));
  assert.ok(change.kind === 'Refused' && change.error.detail.includes('names no model'));
  rpcClient.close();
  assert.equal(await rpcClient.ended, 0);
});

interface Exchange {
  readonly send: Message | string;
  readonly expect: { readonly [key: string]: Expected };
  readonly events?: readonly string[];
}

test('29.5, F3: --dialect pi answers each command as pi\'s documentation shows, and a prompt\'s events come in pi\'s order', async (t) => {
  const directory = tempDirectory('rpc-pi');
  const fixture = JSON.parse(readFileSync(resolve(import.meta.dirname, 'fixtures/pi-rpc-exchange.json'), 'utf8')) as { readonly exchanges: readonly Exchange[] };
  const piClient = rpc(t, 'pi', directory, { kind: 'say' });
  for (const exchange of fixture.exchanges) {
    const before = piClient.lines().length;
    piClient.send(exchange.send);
    const command = typeof exchange.send === 'string' ? 'parse' : String(exchange.send['type']);
    const response = await piClient.next((message) => message['type'] === 'response' && message['command'] === command, `the response to ${command}`);
    const problem = shapeProblem(exchange.expect, response, command);
    assert.equal(problem, undefined, `${problem ?? ''}: ${JSON.stringify(response)}`);
    if (exchange.events !== undefined) {
      await piClient.next((message) => message['type'] === 'agent_settled', `the end of ${command}`);
      const types = piClient
        .lines()
        .slice(before)
        .map((message) => String(message['type']))
        .filter((type) => type !== 'response');
      assert.deepEqual(types, exchange.events);
    }
  }
  assert.equal(piClient.lines().filter((message) => message['type'] === 'message_update').length, 1);
  piClient.close();
  assert.equal(await piClient.ended, 0);
});

test('29.5, F3: --dialect pi refuses a prompt while the agent runs unless it says how to queue it, and abort stops the run and answers once it has settled', async (t) => {
  const directory = tempDirectory('rpc-pi');
  const piClient = rpc(t, 'pi', directory, { kind: 'hang' });
  piClient.send({ id: 'p1', type: 'prompt', message: 'Think forever.' });
  assert.equal((await piClient.next((message) => message['id'] === 'p1', 'the response to the prompt'))['success'], true);
  await piClient.untilStderr(ASKED);
  piClient.send({ id: 'p2', type: 'prompt', message: 'And this.' });
  const refused = await piClient.next((message) => message['id'] === 'p2', 'the response to the second prompt');
  assert.equal(refused['success'], false);
  assert.match(String(refused['error']), /streamingBehavior/);
  piClient.send({ id: 'a1', type: 'abort' });
  const aborted = await piClient.next((message) => message['id'] === 'a1', 'the response to abort');
  assert.equal(aborted['success'], true);
  const lines = piClient.lines();
  const settled = lines.findIndex((message) => message['type'] === 'agent_settled');
  assert.ok(settled >= 0 && settled < lines.indexOf(aborted), 'abort is answered once the agent has settled');
  assert.equal(lines[settled]?.['aborted'], true);
  piClient.send({ type: 'get_state' });
  const state = await piClient.next((message) => message['command'] === 'get_state', 'the state after abort');
  assert.equal((state['data'] as Message)['isStreaming'], false);
  assert.equal((state['data'] as Message)['sessionId'], 'work');
  assert.equal((state['data'] as Message)['sessionName'], 'work');
  piClient.close();
  assert.equal(await piClient.ended, 0);
});

test('29.5, F3: a signal ends `fwa rpc` while a turn runs, without waiting for the turn (crash-only)', async (t) => {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    const directory = tempDirectory('rpc');
    const rpcClient = rpc(t, 'fwa', directory, { kind: 'hang' });
    await rpcClient.next((message) => message['kind'] === 'Welcome', 'the first line');
    rpcClient.send(call({ kind: 'Send', id: 1, request: { text: 'Think forever.', images: [], priority: 'Next', trace: none } }));
    await rpcClient.untilStderr(ASKED);
    rpcClient.signal(signal);
    const ended = await Promise.race([rpcClient.ended, new Promise<'still running'>((resolve) => setTimeout(() => resolve('still running'), 10_000))]);
    assert.notEqual(ended, 'still running', `${signal} did not end the process while the model had not answered`);
  }
});

test('29.5, 9.3, F3: --dialect pi switches the model with set_model and answers once the conversation is summarized for it; the next prompt goes to it, and the summary is no run of pi\'s', async (t) => {
  const directory = tempDirectory('rpc-pi');
  const piClient = rpc(t, 'pi', directory, { kind: 'say' }, twoModels(directory));
  const settled = (): number => piClient.lines().filter((message) => message['type'] === 'agent_settled').length;
  piClient.send({ id: 'p1', type: 'prompt', message: 'First.' });
  await piClient.next((message) => message['type'] === 'agent_settled', 'the end of the first prompt');
  // A model is named with its provider: the same name for another provider is not a choice, and the session says so.
  piClient.send({ id: 'm0', type: 'set_model', provider: 'openai', modelId: SMALL });
  const elsewhere = await piClient.next((message) => message['id'] === 'm0', 'the response to set_model for another provider');
  assert.equal(elsewhere['success'], false);
  assert.match(String(elsewhere['error']), new RegExp(`names no model "openai/${SMALL}"`));
  piClient.send({ id: 'm1', type: 'set_model', provider: 'anthropic', modelId: SMALL });
  const changed = await piClient.next((message) => message['id'] === 'm1', 'the response to set_model');
  assert.equal(changed['success'], true, JSON.stringify(changed));
  assert.equal((changed['data'] as Message)['id'], SMALL);
  assert.equal(settled(), 1, 'the summary started and ended no run of pi\'s');
  piClient.send({ type: 'get_state' });
  const state = await piClient.next((message) => message['command'] === 'get_state', 'the state after the switch');
  assert.equal(((state['data'] as Message)['model'] as Message)['id'], SMALL);
  piClient.send({ id: 'p2', type: 'prompt', message: 'Second.' });
  await piClient.next((message) => message['type'] === 'agent_settled', 'the end of the second prompt');
  piClient.send({ type: 'get_messages' });
  const messages = ((await piClient.next((message) => message['command'] === 'get_messages', 'the messages'))['data'] as Message)['messages'] as readonly Message[];
  assert.deepEqual(
    messages.flatMap((message) => (message['role'] === 'assistant' ? [message['model']] : [])),
    ['claude-opus-5-5', SMALL],
  );
  assert.equal(
    piClient.lines().filter((message) => message['type'] === 'agent_start').length,
    2,
  );
  piClient.close();
  assert.equal(await piClient.ended, 0);
});

test('pi refuses excessive JSON nesting and can answer a subsequent request', async (t) => {
  const client = rpc(t, 'pi', tempDirectory('pi-depth'), { kind: 'say' });
  client.send('{"type":"get_state","nested":' + '['.repeat(600) + ']'.repeat(600) + '}');
  const refused = await client.next((message) => message['type'] === 'response', 'pi parse error');
  assert.equal(refused['success'], false);
  assert.match(String(refused['error']), /nested/);
  client.send({ type: 'get_state', id: 'next' });
  assert.equal((await client.next((message) => message['id'] === 'next', 'pi state'))['success'], true);
  client.close();
  assert.equal(await client.ended, 0);
});

test('pi returns a policy error live and in history, and reports a failed model switch', async (t) => {
  const directory = tempDirectory('rpc-pi');
  const replies = [{ tool: 'write_file', input: { path: 'CODEOWNERS', content: 'no' } }, { text: 'Denied.' }, { text: 'partial summary', stopReason: 'max_tokens' }] as const;
  const pi = rpc(t, 'pi', directory, { kind: 'script', directory, replies }, twoModels(directory));
  pi.send({ type: 'prompt', message: 'Write the file.' });
  await pi.next((message) => message['type'] === 'agent_settled', 'the end of the prompt');
  const end = pi.lines().find((message) => message['type'] === 'tool_execution_end');
  assert.equal(end?.['isError'], true);
  assert.match(JSON.stringify(end?.['result']), /CODEOWNERS/);
  pi.send({ type: 'get_messages' });
  const history = await pi.next((message) => message['command'] === 'get_messages', 'the messages');
  const messages = (history['data'] as Message)['messages'] as readonly Message[];
  const result = messages.find((message) => message['role'] === 'toolResult');
  assert.equal(result?.['isError'], true);
  assert.equal(result?.['toolCallId'], end?.['toolCallId']);
  pi.send({ type: 'set_model', provider: 'anthropic', modelId: SMALL });
  const change = await pi.next((message) => message['command'] === 'set_model', 'the switch');
  assert.equal(change['success'], false);
  assert.match(String(change['error']), /token limit/);
  pi.send({ type: 'get_state' });
  const state = await pi.next((message) => message['command'] === 'get_state', 'the state');
  assert.equal(((state['data'] as Message)['model'] as Message)['id'], 'claude-opus-5-5');
  pi.close();
  assert.equal(await pi.ended, 0);
});

test('pi keeps the first model switch pending when another request arrives mid-summary', async (t) => {
  const directory = tempDirectory('rpc-pi');
  const replies = [{ text: 'first' }, { text: 'internal summary', waitMs: 1200 }];
  const pi = rpc(t, 'pi', directory, { kind: 'script', directory, replies }, twoModels(directory));
  pi.send({ type: 'prompt', message: 'First.' });
  await pi.next((message) => message['type'] === 'agent_settled', 'the first prompt');
  pi.send({ id: 'm1', type: 'set_model', provider: 'anthropic', modelId: SMALL });
  await pi.untilStderr(ASKED, 2);
  pi.send({ id: 'state', type: 'get_state' });
  pi.send({ id: 'm2', type: 'cycle_model' });
  pi.send({ id: 'p2', type: 'prompt', message: 'Overlapping.' });
  const state = await pi.next((message) => message['id'] === 'state', 'the state');
  assert.equal((state['data'] as Message)['isCompacting'], true);
  for (const id of ['m2', 'p2']) {
    const refused = await pi.next((message) => message['id'] === id, 'overlapping command');
    assert.equal(refused['success'], false);
  }
  assert.equal((await pi.next((message) => message['id'] === 'm1', 'the original switch'))['success'], true);
  assert.doesNotMatch(JSON.stringify(pi.lines()), /internal summary/);
  pi.close();
  assert.equal(await pi.ended, 0);
});

test('pi settles even when a session limit prevents a queued follow-up from running', async (t) => {
  const directory = tempDirectory('rpc-pi');
  const settings = JSON.parse(readFileSync(CONFIG, 'utf8'));
  settings.bounds.modelTurnsPerSession = 1;
  const config = resolve(directory, 'limit.json');
  writeFileSync(config, JSON.stringify(settings));
  const replies = [{ tool: 'read_file', input: { path: 'example.txt' }, waitMs: 1200 }];
  const pi = rpc(t, 'pi', directory, { kind: 'script', directory, replies }, config);
  pi.send({ id: 'p1', type: 'prompt', message: 'First.' });
  await pi.untilStderr(ASKED);
  pi.send({ id: 'p2', type: 'follow_up', message: 'Second.' });
  assert.equal((await pi.next((message) => message['id'] === 'p2', 'the queued follow-up'))['success'], true);
  await pi.next((message) => message['type'] === 'agent_end', 'the command ending at its bound');
  pi.send({ id: 'p3', type: 'prompt', message: 'Third.' });
  assert.equal((await pi.next((message) => message['id'] === 'p3', 'the refused prompt'))['success'], false);
  pi.send({ type: 'get_state' });
  const state = await pi.next((message) => message['command'] === 'get_state', 'the state');
  assert.equal((state['data'] as Message)['pendingMessageCount'], 0);
  assert.equal(pi.lines().filter((message) => message['type'] === 'agent_settled').length, 1);
  pi.close();
  assert.equal(await pi.ended, 0);
});

test('pi can abort alongside a refused prompt and start another one', async (t) => {
  const directory = tempDirectory('rpc-pi');
  const pi = rpc(t, 'pi', directory, { kind: 'say' });
  pi.send('{"id":"empty","type":"prompt","message":" "}\n{"id":"abort","type":"abort"}');
  assert.equal((await pi.next((message) => message['id'] === 'empty', 'the prompt refusal'))['success'], false);
  assert.equal((await pi.next((message) => message['id'] === 'abort', 'the idle abort'))['success'], true);
  pi.send({ type: 'prompt', message: 'Valid.' });
  await pi.next((message) => message['type'] === 'agent_settled', 'the next prompt');
  pi.close();
  assert.equal(await pi.ended, 0);
});
