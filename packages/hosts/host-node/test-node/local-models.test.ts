import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { modelEndpoint } from '@fwa/core';
import { chooseLocal, localSessionConfig } from '../src/cli/cli-local.ts';
import { discoverLocal } from '../src/session/local-models.ts';
import { modelConfig } from '../src/session/model-config.ts';
import { letGoOfSessionDirectory } from '../src/session/session-lock.ts';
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
    return { json: fixtures.get(key), server: port === 8080 ? 'BaseHTTP/0.6 Python/3' : '' };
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
  const mlx = await discoverLocal('mlx', 3030, async (_, path) => ({ json: path === '/health' ? { status: 'ok' } : undefined, server: 'BaseHTTP/0.6 Python/3' }));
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
    const sessions = tempDirectory('local-cli');
    const dir = join(sessions, 'work');
    const generated = await localSessionConfig(dir, async () => [{ provider: 'puny', port: address.port, models: ['default_model'] }]);
    letGoOfSessionDirectory(dir);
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
    await run(['sessions', 'fork', 'work', 'copy', '--dir', sessions]);
    const fork = join(sessions, 'copy');
    assert.equal(statSync(fork).mode & 0o077, 0);
    assert.equal(statSync(join(fork, 'workspace')).mode & 0o077, 0);
    assert.equal(statSync(join(fork, 'local-model.json')).mode & 0o077, 0);
    assert.deepEqual(JSON.parse(readFileSync(join(fork, 'local-model.json'), 'utf8')), config.roles[0].model);
    const continued = await run(['run', '--local', '--dir', fork, 'Continue in the copy.']);
    assert.match(continued.stdout, /LOCAL-OK/);
    writeFileSync(join(fork, 'local-model.json'), 'broken');
    await assert.rejects(run(['sessions', 'fork', 'copy', 'corrupt', '--dir', sessions]), /Invalid local model selection/);
    assert.equal(existsSync(join(sessions, 'corrupt')), false);
    assert.equal(receivedKey, false);
    const catalog = 'GET /v1/models';
    const turn = 'POST /v1/chat/completions';
    assert.deepEqual(requests, [catalog, catalog, turn, turn, turn, turn, catalog, turn, catalog, turn]);
  } finally {
    server.close();
  }
});

test('unrelated health endpoints and an explicitly different provider cannot claim a model', async () => {
  const unrelated = async (_port: number, path: string) => path === '/health' ? { json: { status: 'ok' }, server: 'BaseHTTP/0.6 Python/3' } : undefined;
  assert.deepEqual(await discoverLocal('mlx', 8080, unrelated), []);
  const puny = async () => ({ json: { data: [{ id: 'default_model', owned_by: 'puny-local-ai' }] }, server: '' });
  assert.deepEqual(await discoverLocal('mlx', 8081, puny), []);
  assert.deepEqual(await discoverLocal('lmstudio', 8081, puny), []);
  const mlx = async (_port: number, path: string) => ({ json: path === '/health' ? { status: 'ok' } : { object: 'list', data: [{ id: 'cached' }] }, server: 'BaseHTTP/0.6 Python/3' });
  assert.deepEqual(await discoverLocal('puny', 8080, mlx), []);
  assert.deepEqual(await discoverLocal('lmstudio', 8080, mlx), []);
  assert.deepEqual(await discoverLocal(undefined, undefined, (port, path) => port === 1234 ? mlx(port, path) : Promise.resolve(undefined)),
    [{ provider: 'mlx', port: 1234, models: ['default_model'] }]);
});

test('catalogs skip incompatible models even when loaded and tolerate legacy metadata', async () => {
  const ollama = await discoverLocal('ollama', undefined, async (_, path) => ({
    json: { models: path === '/api/ps' ? [{ name: 'embed' }] : [
      { name: 'embed', capabilities: ['embedding'] }, { name: 'image', capabilities: ['image'] },
      { name: 'text-only', capabilities: ['completion'] }, { name: 'legacy' },
      { name: 'coder', capabilities: ['completion', 'tools'] },
    ] }, server: '',
  }));
  assert.deepEqual(ollama[0]?.models, ['coder', 'legacy']);
  const studio = await discoverLocal('lmstudio', undefined, async (_, path) => path === '/v1/models' ? {
    json: { data: [{ id: 'embed', type: 'embedding' }, { id: 'decision', type: 'decision' }, { id: 'llm' }] }, server: '',
  } : undefined);
  assert.deepEqual(studio[0]?.models, ['llm']);
});

test('a symlink cannot supply the pinned model and a missing pin never starts discovery on resume', async () => {
  const dir = tempDirectory('local-pin');
  const pin = join(dir, 'local-model.json');
  writeFileSync(join(dir, 'other'), chooseLocal([{ provider: 'puny', port: 8081, models: ['default_model'] }]));
  symlinkSync('other', pin);
  await assert.rejects(localSessionConfig(dir, async () => assert.fail('unexpected discovery')), /local model selection/);
  const old = tempDirectory('local-old');
  writeFileSync(join(old, 'session.sqlite'), '');
  await assert.rejects(localSessionConfig(old, async () => assert.fail('unexpected discovery')), /original --config/);
  assert.equal(existsSync(join(old, 'local-model.json')), false);
});

test('resume checks only the pinned address and refuses a cloud alias without replacing the pin', async () => {
  const dir = tempDirectory('local-recheck');
  const pin = join(dir, 'local-model.json');
  const selection = { provider: 'ollama' as const, port: 10101, models: ['my-model'] };
  const initial = await localSessionConfig(dir, async () => [selection]);
  const before = readFileSync(pin, 'utf8');
  const visited: string[] = [];
  await assert.rejects(localSessionConfig(dir, (provider, port) => discoverLocal(provider, port, async (address, path) => {
    visited.push(String(address) + path);
    return { server: '', json: { models: [{ name: 'other' }, { name: 'my-model', remote_host: 'cloud' }] } };
  })), /Pinned local model ollama\/my-model is unavailable/);
  assert.deepEqual(visited.sort(), ['10101/api/ps', '10101/api/tags']);
  assert.equal(readFileSync(pin, 'utf8'), before);
  assert.equal(await localSessionConfig(dir, async () => [{ ...selection, models: ['other', 'my-model'] }]), initial);
  letGoOfSessionDirectory(dir);
});

test('discovery cannot overwrite a concurrent selection or attach one to a newly created configured session', async () => {
  const dir = tempDirectory('local-race');
  const start = (model: string) => localSessionConfig(dir, async () => [{ provider: 'ollama', port: 11434, models: [model] }]);
  const results = await Promise.allSettled([start('first'), start('second')]);
  assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'rejected']);
  assert.equal(JSON.parse(readFileSync(join(dir, 'local-model.json'), 'utf8')).model, 'first');
  letGoOfSessionDirectory(dir);
  const configured = tempDirectory('local-concurrent');
  await assert.rejects(localSessionConfig(configured, async () => {
    writeFileSync(join(configured, 'session.sqlite'), '');
    return [{ provider: 'ollama', port: 11434, models: ['other'] }];
  }), /original --config/);
  assert.equal(existsSync(join(configured, 'local-model.json')), false);
  letGoOfSessionDirectory(configured);
});

test('local --json drains a large catalog into a slow pipe before the CLI exits', async () => {
  const models = Array.from({ length: 6000 }, (_, i) => `local-${String(i).padStart(4, '0')}-${'q'.repeat(100)}`);
  const body = JSON.stringify({ models: models.map((name) => ({ name })) });
  const server = createServer((request, response) => response.end(request.url === '/api/tags' ? body : '{"models":[]}'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const child = spawn(process.execPath, [cli, 'local', '--provider', 'ollama', '--port', String(address.port), '--json'], { timeout: 60_000 });
    const closed = once(child, 'close');
    const chunks: Buffer[] = [];
    child.stdout.once('data', () => {
      child.stdout.pause();
      setTimeout(() => child.stdout.resume(), 150);
    });
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    assert.equal((await closed)[0], 0);
    const text = Buffer.concat(chunks).toString('utf8');
    const expected = JSON.stringify([{ provider: 'ollama', port: address.port, models }]) + '\n';
    assert.equal(text.length, expected.length);
    assert.equal(text, expected);
  } finally {
    server.close();
  }
});

test('Ollama never promotes a remote alias or incompatible model when catalogs disagree', async () => {
  const tags = [
    { name: 'good' }, { name: 'remote' }, { name: 'embed' }, { name: 'duplicate' },
    { name: 'duplicate', remote_host: 'cloud' }, { name: 'alias', model: 'remote:cloud' },
  ];
  const active = [{ name: 'remote', remote_model: 'off-host' }, { name: 'embed', capabilities: ['embedding'] }];
  const servers = await discoverLocal('ollama', undefined, async (_, path) => ({
    json: { models: path === '/api/ps' ? active : tags }, server: '',
  }));
  assert.deepEqual(servers[0]?.models, ['good']);
});

test('LM Studio keeps a usable key when the loaded instance has no usable id', async () => {
  const servers = await discoverLocal('lmstudio', undefined, async () => ({
    json: { models: [
      { type: 'llm', key: 'a' },
      { type: 'llm', key: 'b', loaded_instances: [{}, { id: 'bad id' }] },
      { type: 'llm', key: 'c', loaded_instances: [{ id: 'loaded-c' }] },
    ] }, server: '',
  }));
  assert.deepEqual(servers[0]?.models, ['loaded-c', 'a', 'b']);
});
