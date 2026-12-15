// The same starter files the CLI accepts, using a local network double only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MODEL_SOURCES, isLocalSource } from '@fwa/core';
import { wire } from '@fwa/codec';
import { modelOffer } from '@fwa/runtime';
import { messageProviders } from '@fwa/provider-anthropic';
import { chatProvider, localProviders, openaiProviders } from '@fwa/provider-openai';
import { modelConfig } from '../../../../scripts/model-config.ts';
import { parseNodeSessionConfig } from '../../../hosts/host-node/src/session/node-config.ts';
import { log, open, settled, tempDirectory } from '../test/support.ts';

const model = {
  model: 'team/instruct', provider: 'chat-completions', baseUrl: 'https://proxy.example.net/team/v1',
  maxOutputTokens: 256, effort: 'medium',
  pricing: { inputPerMillion: 1000000, outputPerMillion: 2000000, cacheReadPerMillion: 500000, cacheWritePerMillion: 1000000 },
};

test('every configured source has a matching adapter, exact egress rule, credential and durable model reference', () => {
  const adapters = [...messageProviders(), ...openaiProviders(), ...localProviders()].map((provider) => provider.name);
  assert.deepEqual(adapters, [...MODEL_SOURCES]);
  for (const provider of MODEL_SOURCES) {
    if (isLocalSource(provider)) {
      const input = { ...model, provider, model: 'default_model', baseUrl: 'http://127.0.0.1:10400/v1' };
      const config = parseNodeSessionConfig(modelConfig(JSON.stringify(input)));
      const selection = { role: config.roles[0].name, adapters, rules: config.egress.rules, bindings: config.egress.bindings };
      assert.deepEqual(modelOffer(config.roles, selection).choices, [input]);
      assert.equal(modelOffer(config.roles, { ...selection, rules: [] }).choices.length, 0);
      assert.deepEqual(config.egress.bindings, []);
      assert.throws(() => modelConfig(JSON.stringify(input), 'TEAM_API_KEY', 'bearer'), /credentials/);
      continue;
    }
    const baseUrl = ['anthropic', 'openai', 'kimi', 'glm', 'minimax'].includes(provider) ? undefined : model.baseUrl + '/';
    const config = parseNodeSessionConfig(modelConfig(JSON.stringify({ ...model, provider, baseUrl }), 'TEAM_API_KEY', 'bearer'));
    const root = config.roles[0];
    const selection = { role: root.name, adapters, rules: config.egress.rules, bindings: config.egress.bindings };
    assert.deepEqual(modelOffer(config.roles, selection).choices, [root.model]);
    const canonical = provider === 'messages' ? 'https://proxy.example.net/team' : model.baseUrl;
    assert.deepEqual(JSON.parse(wire.modelRef.encode(root.model)), baseUrl ? { ...model, provider, baseUrl: canonical } : {
      model: model.model, provider, maxOutputTokens: model.maxOutputTokens, effort: model.effort, pricing: model.pricing,
    });
    const binding = config.egress.bindings[0]!;
    assert.equal(binding.requests.kind, 'Only');
    const wrongPath = { ...binding, requests: { kind: 'Only' as const, methods: ['POST'] as const, paths: [{ kind: 'Exact' as const, path: '/wrong' }] as const } };
    assert.equal(modelOffer(config.roles, { ...selection, bindings: [wrongPath] }).choices.length, 0);
    assert.equal(modelOffer(config.roles, { ...selection, rules: [] }).choices.length, 0);
  }
});

test('reject unsafe or ambiguous model endpoints and unknown credentials before a session opens', () => {
  for (const baseUrl of [undefined, '', 'http://example.org', 'https://example.org/a/../b', 'https://example.org/a%2fb', 'https://127.0.0.1', 'https://a:b@example.org', 'https://example.org?key=x', 'https://example.org/#x', 'https://example.org/v1/chat/completions']) {
    assert.equal(wire.modelRef.read({ ...model, baseUrl }, '$').ok, false, String(baseUrl));
  }
  for (const provider of ['openai', 'anthropic', 'unknown']) assert.equal(wire.modelRef.read({ ...model, provider }, '$').ok, false);
  const direct = { ...model, provider: 'openai', baseUrl: undefined };
  assert.throws(() => modelConfig(JSON.stringify(direct), 'KEY', 'api-key'), /bearer/);
  const messages = { ...model, provider: 'messages' };
  assert.equal(wire.modelRef.read({ ...messages, baseUrl: model.baseUrl + '/v1' }, '$').ok, false);
  const proxy = parseNodeSessionConfig(modelConfig(JSON.stringify(messages), 'TEAM_KEY', 'x-api-key'));
  assert.equal(proxy.roles[0].model.baseUrl, 'https://proxy.example.net/team');
  assert.throws(() => modelConfig(JSON.stringify(model), 'token-value', 'bearer'), /variable name/);
  assert.throws(() => modelConfig(JSON.stringify(model), 'KEY', 'typo'), /Choose/);
});

test('Azure tool loop through the real proxy sends only api-key, accounts for usage and keeps the secret out of the log', async () => {
  const credential = 'not-a-live-key-123456789';
  const baseUrl = 'https://team.openai.azure.com/openai/v1';
  const config = modelConfig(JSON.stringify({ ...model, model: 'test-deployment', provider: 'azure', baseUrl }), 'AZURE_KEY', 'api-key');
  const seen: Request[] = [];
  const network: typeof fetch = async (input, init) => {
    seen.push(new Request(input, init));
    const first = seen.length === 1;
    const message = first
      ? { role: 'assistant', content: null, tool_calls: [{ id: 'tc-1', type: 'function', function: { name: 'write_file', arguments: '{"path":"test.txt","content":"ok"}' } }] }
      : { role: 'assistant', content: 'Done' };
    return Response.json({ choices: [{ finish_reason: first ? 'tool_calls' : 'stop', message }], usage: { prompt_tokens: 10, completion_tokens: 2 } });
  };
  const opened = await open(tempDirectory('azure'), config, chatProvider('azure'), network, { AZURE_KEY: credential });
  try {
    opened.session.send('Write test.txt.', 'Next');
    const state = await settled(opened);
    assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
    assert.equal(seen.length, 2);
    for (const req of seen) {
      assert.equal(req.url, baseUrl + '/chat/completions');
      assert.equal(req.headers.get('api-key'), credential);
      assert.equal(req.headers.get('authorization'), null);
    }
    assert.match(await seen[1]!.text(), /added \/workspace\/test\.txt/);
    const events = log(opened);
    assert.equal(events.filter((event) => event.kind === 'egress_request').length, 2);
    assert.ok(!JSON.stringify(events).includes(credential));
    assert.equal(state.model.baseUrl, baseUrl);
    assert.equal(state.counters.tokens, 24);
    assert.equal(state.counters.spend, 28);
  } finally {
    await opened.workspace.terminate();
  }
});
