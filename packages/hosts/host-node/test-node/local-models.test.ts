import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { modelEndpoint } from '@fwa/core';
import { chooseLocal, localSessionConfig } from '../src/cli/cli-local.ts';
import { discoverLocal } from '../src/session/local-models.ts';
import { modelConfig } from '../src/session/model-config.ts';
import { tempDirectory } from '../test/support.ts';

const cli = resolve(import.meta.dirname, '../src/cli/cli.ts');
const run = (args: string[]) => promisify(execFile)(process.execPath, [cli, ...args], {
  env: { PATH: process.env['PATH'], OPENAI_API_KEY: 'never-forward-me', HTTP_PROXY: 'http://127.0.0.1:1' },
  timeout: 60000,
});

test('metadata discovery prefers loaded models, skips remote and embedding entries and preserves the MLX model', async () => {
  const fixtures = new Map<string, unknown>([
    ['11434/api/tags', { models: [{ name: 'a' }, { name: 'z:4b' }, { name: 'cloud:cloud' }, { name: 'alias', remote_host: 'other' }, { name: 'bad\nname' }] }],
    ['11434/api/ps', { models: [{ name: 'z:4b' }] }],
    ['1234/api/v1/models', { models: [{ type: 'embedding', key: 'embedding' }, { type: 'llm', key: 'a' }, { type: 'llm', key: 'z', loaded_instances: [{ id: 'my-llm@q4' }] }] }],
    ['8080/v1/models', { data: [{ id: 'mlx-community/cached' }, { id: '/user/private/model' }] }],
    ['8080/health', { status: 'ok' }],
    ['8081/v1/models', { data: [{ id: 'default_model', owned_by: 'puny-local-ai' }] }],
  ]);
  const servers = await discoverLocal(undefined, undefined, async (port, path) => {
    const key = String(port) + path;
    assert.ok(fixtures.has(key), key);
    return { json: fixtures.get(key), server: '' };
  });
  assert.deepEqual(servers, [
    { provider: 'ollama', port: 11434, models: ['z:4b', 'a'] },
    { provider: 'lmstudio', port: 1234, models: ['my-llm@q4', 'a'] },
    { provider: 'mlx', port: 8080, models: ['default_model'] },
    { provider: 'puny', port: 8081, models: ['default_model'] },
  ]);
  assert.equal(JSON.parse(chooseLocal(servers)).model, 'z:4b');
  assert.equal(JSON.parse(chooseLocal(servers, 'my-llm@q4')).provider, 'lmstudio');
  assert.throws(() => chooseLocal(servers, 'cloud:cloud'));
  assert.throws(() => chooseLocal([]));
  for (const server of servers) {
    const config = JSON.parse(modelConfig(chooseLocal([server])));
    assert.deepEqual(config.secrets.names, []);
    assert.deepEqual(config.egress.bindings, []);
    assert.equal(config.egress.rules[0].pathExact, '/v1/chat/completions');
    assert.equal(config.roles[0].model.pricing.outputPerMillion, 0);
  }
});

test('missing servers, legacy LM Studio, empty MLX cache and nonlocal URLs', async () => {
  assert.deepEqual(await discoverLocal(undefined, undefined, async () => undefined), []);
  await assert.rejects(discoverLocal(undefined, 1234));
  await assert.rejects(discoverLocal('mlx', 65536));
  const lm = await discoverLocal('lmstudio', 3030, async (_, path) => path === '/v1/models' ? { json: { data: [{ id: 'test' }] }, server: '' } : undefined);
  assert.deepEqual(lm, [{ provider: 'lmstudio', port: 3030, models: ['test'] }]);
  const mlx = await discoverLocal('mlx', 3030, async (_, path) => path === '/health' ? { json: { status: 'ok' }, server: 'BaseHTTP/0.6 Python/3' } : undefined);
  assert.equal(mlx[0]?.models[0], 'default_model');
  for (const url of ['http://example.org:8080/v1', 'http://127.0.0.1:8888/other', 'http://127.0.0.1:80/v1?destination=x', 'http://localhost:0/v1', 'http://localhost:65536/v1', 'http://localhost@evil.example:8080/v1']) {
    assert.equal(modelEndpoint('mlx', url).ok, false);
  }
  assert.equal(modelEndpoint('chat-completions', 'https://mlx-8080.fwa-local.invalid/v1').ok, false);
  const dir = tempDirectory('local-invalid');
  await assert.rejects(localSessionConfig(dir, async () => []), /No matching/);
  const sample = JSON.parse(chooseLocal(mlx));
  assert.throws(() => modelConfig(JSON.stringify({ ...sample, model: 'cached' })), /default_model/);
  assert.throws(() => modelConfig(JSON.stringify({ ...sample, provider: 'ollama', model: 'model:cloud' })), /local Ollama/);
  writeFileSync(join(dir, 'local-model.json'), JSON.stringify({ provider: 'openai' }));
  await assert.rejects(localSessionConfig(dir), /Invalid local/);
});

test('real CLI discovers a loopback server and runs a keyless tool loop with a pinned session', async () => {
  const requests: string[] = [];
  const offered: string[][] = [];
  const calls = [
    { name: 'write_file', arguments: '{"path":"local.txt","content":"ok"}' },
    { name: 'tool_search', arguments: '{"query":"stat"}' },
    { name: 'stat', arguments: '{"path":"local.txt"}' },
  ];
  let receivedKey = false;
  let toolResult = '';
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(req.method + ' ' + req.url);
    receivedKey ||= Boolean(req.headers.authorization || req.headers['x-api-key']);
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'default_model', owned_by: 'puny-local-ai' }] }));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (body.model !== 'default_model' || body.stream || body.max_tokens !== 2048) return res.writeHead(400).end();
    if (body.chat_template_kwargs?.enable_thinking !== false) return res.writeHead(400).end();
    const next = calls[offered.length];
    offered.push(body.tools.map((entry: { function: { name: string } }) => entry.function.name));
    toolResult = JSON.stringify(body.messages);
    const message = next ? { role: 'assistant', content: null, tool_calls: [
      { id: 't' + offered.length, type: 'function', function: next },
    ] } : { role: 'assistant', content: 'LOCAL-OK' };
    return res.end(JSON.stringify({
      choices: [{ finish_reason: next ? 'tool_calls' : 'stop', message }],
      usage: { prompt_tokens: 31, completion_tokens: 6 },
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const { stdout } = await run(['local', '--provider', 'puny', '--port', String(address.port), '--config']);
    const config = JSON.parse(stdout);
    const dir = tempDirectory('local-cli');
    const generated = await localSessionConfig(dir, async () => [{ provider: 'puny', port: address.port, models: ['default_model'] }]);
    assert.deepEqual(JSON.parse(generated), config);
    const reply = await run(['run', '--local', '--dir', dir, 'Write local.txt.']);
    assert.match(reply.stdout, /LOCAL-OK/);
    assert.match(toolResult, /added \/workspace\/local.txt/);
    assert.match(toolResult, /2 bytes/);
    const initial = ['edit_file', 'glob', 'grep', 'list_dir', 'read_file', 'shell', 'tool_search', 'write_file'];
    assert.deepEqual(offered[0], initial);
    assert.deepEqual(offered[2], [...initial, 'stat'].sort());
    const resumed = await run(['run', '--local', '--dir', dir, 'Are you there?']);
    assert.match(resumed.stdout, /LOCAL-OK/);
    assert.ok(offered[4]?.includes('stat'));
    assert.equal(receivedKey, false);
    assert.deepEqual(requests, ['GET /v1/models', ...Array(5).fill('POST /v1/chat/completions')]);
  } finally {
    server.close();
  }
});
