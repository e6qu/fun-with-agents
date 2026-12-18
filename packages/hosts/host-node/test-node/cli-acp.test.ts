// `fwa acp` as an editor drives it: a scripted ACP client on its standard
// input and output, the model scripted at the far end of the network. What is
// checked is what an editor relies on (a prompt's updates come before its
// answer, a load replays the conversation, a cancel ends the prompt
// `cancelled`) and what this agent promises never to do: ask the editor for
// anything. Run by Node only: `fwa acp` is Node only.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { tempDirectory } from '../test/support.ts';
import { ASKED, CONFIG, startStdio } from './stdio-client.ts';
import type { FakeModel, Message, StdioClient } from './stdio-client.ts';

function acp(t: TestContext, sessions: string, model: FakeModel): StdioClient {
  const client = startStdio(['acp', '--config', CONFIG, '--dir', sessions, '--follow-queue', '1000'], model);
  t.after(() => client.kill());
  return client;
}

function answerTo(id: number): (message: Message) => boolean {
  return (message) => message['id'] === id && !('method' in message);
}

function field(message: Message, ...path: readonly string[]): unknown {
  let at: unknown = message;
  for (const name of path) at = typeof at === 'object' && at !== null ? (at as Message)[name] : undefined;
  return at;
}

async function initialize(client: StdioClient): Promise<Message> {
  client.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true } } });
  return client.next(answerTo(1), 'the answer to initialize');
}

async function newSession(client: StdioClient, id: number): Promise<string> {
  client.send({ jsonrpc: '2.0', id, method: 'session/new', params: { cwd: '/home/user/project', mcpServers: [] } });
  const made = await client.next(answerTo(id), 'the answer to session/new');
  const sessionId = field(made, 'result', 'sessionId');
  assert.equal(typeof sessionId, 'string', JSON.stringify(made));
  return sessionId as string;
}

/** The session updates of one kind written so far for a session. */
function updates(client: StdioClient, sessionId: string, kind: string): readonly Message[] {
  return client.lines().filter((line) => line['method'] === 'session/update' && field(line, 'params', 'sessionId') === sessionId && field(line, 'params', 'update', 'sessionUpdate') === kind);
}

/** What this agent never does: every message it writes is an answer or a session update, never a request to the editor. */
function askedNothing(client: StdioClient): void {
  for (const line of client.lines()) {
    if (!('method' in line)) continue;
    assert.equal(line['method'], 'session/update', `the agent sent the editor ${JSON.stringify(line)}`);
    assert.equal('id' in line, false, `the agent asked the editor ${JSON.stringify(line)}`);
  }
}

test('29.5, F3: an ACP client initializes, makes a session and prompts it; the reply streams before the prompt is answered end_turn, and the agent asks the editor nothing', async (t) => {
  const sessions = tempDirectory('acp');
  const client = acp(t, sessions, { kind: 'say' });
  const initialized = await initialize(client);
  assert.equal(field(initialized, 'result', 'protocolVersion'), 1);
  assert.equal(field(initialized, 'result', 'agentCapabilities', 'loadSession'), true);
  assert.deepEqual(field(initialized, 'result', 'authMethods'), []);
  const sessionId = await newSession(client, 2);
  assert.ok(existsSync(join(sessions, sessionId, 'session.sqlite')), 'the ACP session is a session in the directory of sessions, of its id');

  client.send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'Say hello.' }, { type: 'resource_link', name: 'notes', uri: 'file:///home/user/project/notes.md' }] } });
  const answered = await client.next(answerTo(3), 'the answer to session/prompt');
  assert.deepEqual(answered['result'], { stopReason: 'end_turn' });
  const chunks = updates(client, sessionId, 'agent_message_chunk');
  assert.equal(chunks.map((chunk) => field(chunk, 'params', 'update', 'content', 'text')).join(''), 'Done.');
  const order = client.lines();
  assert.ok(order.indexOf(chunks.at(-1) as Message) < order.indexOf(answered), 'the reply is shown before the prompt is answered');
  // Live, the editor shows the prompt it sent: it is not echoed back.
  assert.equal(updates(client, sessionId, 'user_message_chunk').length, 0);
  askedNothing(client);
  client.close();
  assert.equal(await client.ended, 0);
});

test('29.5, F3: a tool call is shown as ACP\'s tool call, pending, then in progress, then completed with its result', async (t) => {
  const sessions = tempDirectory('acp');
  const client = acp(t, sessions, { kind: 'script', directory: sessions, replies: [{ tool: 'write_file', input: { path: 'answer.txt', content: 'yes\n' } }, { text: 'Written.' }] });
  await initialize(client);
  const sessionId = await newSession(client, 2);
  client.send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'Write the answer.' }] } });
  assert.deepEqual((await client.next(answerTo(3), 'the answer to session/prompt'))['result'], { stopReason: 'end_turn' });
  const [call] = updates(client, sessionId, 'tool_call');
  assert.ok(call !== undefined, 'the tool call was announced');
  assert.equal(field(call, 'params', 'update', 'kind'), 'edit');
  assert.equal(field(call, 'params', 'update', 'status'), 'pending');
  assert.equal(field(call, 'params', 'update', 'title'), 'write_file /workspace/answer.txt');
  assert.deepEqual(field(call, 'params', 'update', 'rawInput'), { path: 'answer.txt', content: 'yes\n' });
  const id = field(call, 'params', 'update', 'toolCallId');
  const statuses = updates(client, sessionId, 'tool_call_update').filter((update) => field(update, 'params', 'update', 'toolCallId') === id).map((update) => field(update, 'params', 'update', 'status'));
  assert.deepEqual(statuses, ['in_progress', 'completed']);
  askedNothing(client);
  client.close();
  assert.equal(await client.ended, 0);
});

test('29.5, F3: session/load in a new process replays the conversation before it answers, and the session takes the next prompt', async (t) => {
  const sessions = tempDirectory('acp');
  const first = acp(t, sessions, { kind: 'say' });
  await initialize(first);
  const sessionId = await newSession(first, 2);
  first.send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'Say hello.' }] } });
  await first.next(answerTo(3), 'the answer to the first prompt');
  first.close();
  assert.equal(await first.ended, 0);

  const second = acp(t, sessions, { kind: 'say' });
  await initialize(second);
  second.send({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId, cwd: '/home/user/project', mcpServers: [] } });
  const loaded = await second.next(answerTo(2), 'the answer to session/load');
  assert.deepEqual(loaded['result'], {});
  const said = updates(second, sessionId, 'user_message_chunk');
  const replied = updates(second, sessionId, 'agent_message_chunk');
  assert.deepEqual(said.map((update) => field(update, 'params', 'update', 'content', 'text')), ['Say hello.']);
  assert.deepEqual(replied.map((update) => field(update, 'params', 'update', 'content', 'text')), ['Done.']);
  const order = second.lines();
  assert.ok(order.indexOf(replied.at(-1) as Message) < order.indexOf(loaded), 'the replay comes before the answer');

  second.send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'Again.' }] } });
  assert.deepEqual((await second.next(answerTo(3), 'the answer to the second prompt'))['result'], { stopReason: 'end_turn' });
  second.send({ jsonrpc: '2.0', id: 4, method: 'session/load', params: { sessionId: 'no-such-session', cwd: '/home/user/project', mcpServers: [] } });
  assert.equal(field(await second.next(answerTo(4), 'the answer to a load of no session'), 'error', 'code'), -32002);
  askedNothing(second);
  second.close();
  assert.equal(await second.ended, 0);
});

test('29.5, F3: session/cancel stops the turn under way, and the prompt is answered cancelled', async (t) => {
  const sessions = tempDirectory('acp');
  const client = acp(t, sessions, { kind: 'hang' });
  await initialize(client);
  const sessionId = await newSession(client, 2);
  client.send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'Think forever.' }] } });
  await client.untilStderr(ASKED);
  client.send({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'And this.' }] } });
  assert.equal(field(await client.next(answerTo(4), 'the answer to a second prompt'), 'error', 'code'), -32600, 'one prompt at a time');
  client.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
  assert.deepEqual((await client.next(answerTo(3), 'the answer to the cancelled prompt'))['result'], { stopReason: 'cancelled' });
  askedNothing(client);
  client.close();
  assert.equal(await client.ended, 0);
});

test('29.5, F3: what the agent does not take is refused with the reason: unknown and refused methods, MCP servers from the editor, audio, lines that are not JSON-RPC', async (t) => {
  const sessions = tempDirectory('acp');
  const client = acp(t, sessions, { kind: 'say' });
  client.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/home/user/project', mcpServers: [] } });
  assert.equal(field(await client.next(answerTo(1), 'the answer to session/new before initialize'), 'error', 'code'), -32600);
  client.send('this is not JSON');
  const unparsed = await client.next((message) => message['id'] === null, 'the answer to a line that is not JSON');
  assert.equal(field(unparsed, 'error', 'code'), -32700);
  client.send([{ jsonrpc: '2.0', id: 9, method: 'initialize', params: { protocolVersion: 1 } }] as unknown as Message);
  assert.equal(field(await client.next((message) => message['id'] === null, 'the answer to a batch'), 'error', 'code'), -32600);
  await initialize(client);

  client.send('{"jsonrpc":"2.0","id":9,"method":"session/new","params":{"nested":' + '['.repeat(600) + ']'.repeat(600) + '}}');
  const nested = await client.next(() => true, 'the answer to a deeply nested message');
  assert.equal(field(nested, 'error', 'code'), -32600);
  const refusals: readonly (readonly [number, string, Message, number, string])[] = [
    [10, 'authenticate', { methodId: 'x' }, -32601, 'nothing to authenticate'],
    [11, 'session/set_mode', { sessionId: 'x', modeId: 'ask' }, -32601, 'grants'],
    [12, 'session/list', {}, -32601, 'fwa sessions list'],
    [13, 'session/teleport', {}, -32601, 'there is no method'],
    [14, 'session/new', { cwd: '/home/user/project', mcpServers: [{ name: 'fs', command: '/bin/fs', args: [], env: [] }] }, -32602, 'MCP servers'],
    [16, 'session/new', { cwd: '/tmp', additionalDirectories: 'somewhere' }, -32602, 'additionalDirectories'],
    [15, 'session/new', { cwd: 'relative/path', mcpServers: [] }, -32602, 'absolute'],
  ];
  for (const [id, method, params, code, reason] of refusals) {
    client.send({ jsonrpc: '2.0', id, method, params });
    const refused = await client.next(answerTo(id), `the answer to ${method}`);
    assert.equal(field(refused, 'error', 'code'), code, JSON.stringify(refused));
    assert.match(String(field(refused, 'error', 'message')), new RegExp(reason), JSON.stringify(refused));
  }
  const sessionId = await newSession(client, 20);
  client.send({ jsonrpc: '2.0', id: 21, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'audio', data: 'AAAA', mimeType: 'audio/wav' }] } });
  const audio = await client.next(answerTo(21), 'the answer to a prompt of audio');
  assert.equal(field(audio, 'error', 'code'), -32602);
  assert.match(String(field(audio, 'error', 'message')), /audio/);
  askedNothing(client);
  client.close();
  assert.equal(await client.ended, 0);
});

test('ACP answers session/new even if stdin closes while the session is starting', async (t) => {
  const client = acp(t, tempDirectory('acp-eof'), { kind: 'say' });
  await initialize(client);
  client.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/home/user/project', mcpServers: [] } });
  client.close();
  assert.equal(await client.ended, 0, client.stderr());
  const made = client.lines().find(answerTo(2));
  assert.ok(made && typeof field(made, 'result', 'sessionId') === 'string', JSON.stringify(client.lines()));
});

test('a prompt reports its own model stop reason, and the next prompt can complete', async (t) => {
  const sessions = tempDirectory('acp');
  const replies = [{ text: 'partial', stopReason: 'max_tokens' }, { text: 'no', stopReason: 'refusal' }, { text: 'done' }] as const;
  const client = acp(t, sessions, { kind: 'script', directory: sessions, replies });
  await initialize(client);
  const sessionId = await newSession(client, 2);
  for (const [index, stopReason] of ['max_tokens', 'refusal', 'end_turn'].entries()) {
    const id = 3 + index;
    client.send({ jsonrpc: '2.0', id, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'Go.' }] } });
    assert.deepEqual((await client.next(answerTo(id), 'the prompt answer'))['result'], { stopReason });
  }
  askedNothing(client);
  client.close();
  assert.equal(await client.ended, 0);
});

test('ACP closes a policy denial with a failed tool update and its explanation', async (t) => {
  const sessions = tempDirectory('acp');
  const client = acp(t, sessions, { kind: 'script', directory: sessions, replies: [{ tool: 'write_file', input: { path: 'CODEOWNERS', content: 'no' } }] });
  await initialize(client);
  const sessionId = await newSession(client, 2);
  client.send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'Write the file.' }] } });
  await client.next(answerTo(3), 'the prompt answer');
  const [call] = updates(client, sessionId, 'tool_call');
  const end = updates(client, sessionId, 'tool_call_update').at(-1);
  assert.ok(call && end);
  assert.equal(field(end, 'params', 'update', 'toolCallId'), field(call, 'params', 'update', 'toolCallId'));
  assert.equal(field(end, 'params', 'update', 'status'), 'failed');
  assert.match(JSON.stringify(field(end, 'params', 'update', 'content')), /CODEOWNERS/);
  askedNothing(client);
  client.close();
  assert.equal(await client.ended, 0);
});
