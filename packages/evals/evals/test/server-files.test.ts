// An agent's files through the client protocol (design 5.1 `ui-web` file
// tree, 21.4): one directory of the layer the agent works in, and a file in
// pieces, over HTTP and over the WebSocket. Read-only: nothing a viewer asks
// writes, and the agent's log does not change. On Node and on Deno.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { client, parseJson } from '@fwa/codec';
import { MAIN_AGENT } from '@fwa/runtime';
import { call, reply, say, scriptedProviderByAgent } from '../src/index.ts';
import { TOKEN, answerTo, serve, welcomedChannel } from './server-support.ts';
import type { Served } from './server-support.ts';
import { settled } from './support.ts';

const auth = { authorization: `Bearer ${TOKEN}` };

async function getJson<T>(served: Served, path: string, codec: Parameters<typeof parseJson<T>>[0]): Promise<{ readonly status: number; readonly value: T | client.ClientError }> {
  const response = await fetch(`${served.base}${path}`, { headers: auth });
  const text = await response.text();
  if (response.status !== 200) {
    const refused = parseJson(client.clientError, text);
    if (!refused.ok) throw new Error(`${path}: ${response.status} ${text}`);
    return { status: response.status, value: refused.value };
  }
  const parsed = parseJson(codec, text);
  if (!parsed.ok) throw new Error(`${path} does not parse at ${parsed.error.path}`);
  return { status: 200, value: parsed.value };
}

async function listing(served: Served, conversation: string, path: string): Promise<client.WorkspaceListing> {
  const got = await getJson(served, `/v3/conversations/${encodeURIComponent(conversation)}/files?path=${encodeURIComponent(path)}`, client.workspaceListing);
  assert.equal(got.status, 200, JSON.stringify(got.value));
  if ('kind' in got.value) throw new Error('refused');
  return got.value;
}

async function refusal(served: Served, path: string): Promise<{ readonly status: number; readonly kind: string }> {
  const got = await getJson(served, path, client.workspaceListing);
  return { status: got.status, kind: 'kind' in got.value ? got.value.kind : 'none' };
}

const brief = {
  role: 'implementer',
  objective: 'Write child.txt.',
  context: [{ kind: 'Note', text: 'A small task.' }],
  boundaries: { kind: 'WriteScope', paths: ['/workspace'] },
  output: { kind: 'Text' },
  acceptance: [{ kind: 'ModelJudged', name: 'done', criterion: 'The file is written.' }],
  step_cap: 5,
  budget: { tokens: 20000, spend_micro_usd: 500000, wall_ms: 60000 },
};

test('file tree (5.1, 21.4): each agent\'s own layer is listed and its files read in pieces, over HTTP and the WebSocket, and viewing writes nothing', async () => {
  // A file larger than two pieces, with characters of several bytes, so a piece can end inside one.
  const big = Array.from({ length: 9000 }, (_, index) => `line ${index}: ünïcödé ✓\n`).join('');
  const scripted = scriptedProviderByAgent('anthropic', {
    main: [
      reply(call('m1', 'write_file', { path: 'note.txt', content: 'one\n' }), call('m2', 'make_dir', { path: 'src' })),
      reply(call('m3', 'write_file', { path: 'src/big.txt', content: big })),
      reply(call('m4', 'spawn', brief)),
      reply(call('m5', 'wait', { children: ['main.1'] })),
      reply(say('Done.')),
    ],
    'main.1': [reply(call('s1', 'write_file', { path: 'child.txt', content: 'from the child' })), reply(say('child.txt is written.'))],
  });
  const served = await serve('files', scripted.provider);
  try {
    served.opened.session.send('Write the files.', 'Next');
    assert.deepEqual((await settled(served.opened, 120_000)).phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
    const logEnd = served.opened.session.logEnd(MAIN_AGENT);

    const root = await listing(served, 'main', '/');
    assert.ok(root.entries.some((entry) => entry.path === '/workspace' && entry.kind === 'Directory'), JSON.stringify(root.entries));
    assert.equal(root.complete, true);
    const workspace = await listing(served, 'main', '/workspace');
    assert.deepEqual(
      workspace.entries.map((entry) => `${entry.kind} ${entry.path} ${entry.size}`),
      ['File /workspace/note.txt 4', 'Directory /workspace/src 0'],
      'the parent\'s layer does not hold what the child wrote and never merged',
    );
    const bytes = new TextEncoder().encode(big);
    assert.deepEqual((await listing(served, 'main', '/workspace/src')).entries, [{ path: '/workspace/src/big.txt', kind: 'File', size: bytes.length }]);
    // The child's own layer: what it forked from, and its own file.
    assert.deepEqual(
      (await listing(served, 'main.1', '/workspace')).entries.map((entry) => entry.path),
      ['/workspace/child.txt', '/workspace/note.txt', '/workspace/src'],
    );

    // The large file, piece by piece, is the file.
    const pieces: Uint8Array[] = [];
    for (let offset = 0; ; ) {
      const got = await getJson(served, `/v3/conversations/main/file?path=${encodeURIComponent('/workspace/src/big.txt')}&offset=${offset}&length=${client.MAX_FILE_PIECE}`, client.filePiece);
      assert.equal(got.status, 200);
      if ('kind' in got.value) throw new Error('refused');
      assert.equal(got.value.size, bytes.length);
      assert.equal(got.value.offset, offset);
      assert.ok(got.value.bytes.length <= client.MAX_FILE_PIECE);
      pieces.push(got.value.bytes);
      offset += got.value.bytes.length;
      if (offset >= got.value.size) break;
    }
    assert.ok(pieces.length >= 3, `${pieces.length} pieces`);
    assert.equal(new TextDecoder().decode(Buffer.concat(pieces)), big);

    // The same through the WebSocket.
    const { channel } = await welcomedChannel(served.channel);
    channel.send({ kind: 'Files', id: 1, conversation: 'main', path: '/workspace' });
    const viaChannel = await answerTo(channel, 1);
    assert.deepEqual(viaChannel, { kind: 'Answer', id: 1, answer: { kind: 'Files', listing: workspace } });
    channel.send({ kind: 'File', id: 2, conversation: 'main.1', path: '/workspace/child.txt', offset: 0, length: 100 });
    const piece = await answerTo(channel, 2);
    assert.ok(piece.kind === 'Answer' && piece.answer.kind === 'File');
    assert.equal(new TextDecoder().decode(piece.answer.piece.bytes), 'from the child');
    assert.equal(piece.answer.piece.size, 14);
    channel.send({ kind: 'Files', id: 3, conversation: 'main', path: '/workspace/nothing' });
    assert.deepEqual(await answerTo(channel, 3), { kind: 'Refused', id: 3, error: { kind: 'NotFound', detail: 'no such file or directory: /workspace/nothing' } });
    channel.socket.close(1000, '');
    await channel.closed;

    // What is refused, and how.
    const files = (conversation: string, path: string): string => `/v3/conversations/${conversation}/files?path=${encodeURIComponent(path)}`;
    const file = (path: string, offset: number, length: number): string => `/v3/conversations/main/file?path=${encodeURIComponent(path)}&offset=${offset}&length=${length}`;
    assert.deepEqual(await refusal(served, files('main', 'workspace')), { status: 400, kind: 'BadRequest' });
    assert.deepEqual(await refusal(served, files('main', '/workspace/../etc')), { status: 400, kind: 'BadRequest' });
    assert.deepEqual(await refusal(served, files('main', '/workspace/missing')), { status: 404, kind: 'NotFound' });
    assert.deepEqual(await refusal(served, files('main', '/workspace/note.txt')), { status: 400, kind: 'BadRequest' });
    assert.deepEqual(await refusal(served, files('nobody', '/')), { status: 404, kind: 'NotFound' });
    assert.deepEqual(await refusal(served, files('directory', '/')), { status: 400, kind: 'BadRequest' });
    assert.deepEqual(await refusal(served, '/v3/conversations/main/files'), { status: 400, kind: 'BadRequest' });
    assert.deepEqual(await refusal(served, file('/workspace/src', 0, 10)), { status: 400, kind: 'BadRequest' });
    assert.deepEqual(await refusal(served, file('/workspace/note.txt', 0, 0)), { status: 400, kind: 'BadRequest' });
    assert.deepEqual(await refusal(served, file('/workspace/note.txt', 0, client.MAX_FILE_PIECE + 1)), { status: 400, kind: 'BadRequest' });
    assert.equal((await fetch(`${served.base}${files('main', '/')}`)).status, 401, 'the token is needed here too');

    // Viewing is not an act of the agent: its log is as it was, and its files are unchanged.
    assert.equal(served.opened.session.logEnd(MAIN_AGENT), logEnd);
    assert.deepEqual((await listing(served, 'main', '/workspace')).entries, workspace.entries);
  } finally {
    await served.close();
  }
});
