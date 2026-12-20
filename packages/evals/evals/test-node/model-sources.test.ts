// The same starter files the CLI accepts, using a local network double only.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { workerServer } from '../../../hosts/host-node/src/sandbox/fleet/server.ts';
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
  for (const provider of ['bedrock', 'vertex', 'azure']) {
    assert.throws(() => modelConfig(JSON.stringify({ ...model, provider }), 'CLOUD_KEY', 'x-api-key'), /bearer/);
  }
  assert.throws(() => modelConfig(JSON.stringify(model), 'FWA_SANDBOX_TOKEN', 'bearer'), /reserved/);
  const messages = { ...model, provider: 'messages' };
  assert.equal(wire.modelRef.read({ ...messages, baseUrl: model.baseUrl + '/v1' }, '$').ok, false);
  const proxy = parseNodeSessionConfig(modelConfig(JSON.stringify(messages), 'TEAM_KEY', 'x-api-key'));
  assert.equal(proxy.roles[0].model.baseUrl, 'https://proxy.example.net/team');
  assert.throws(() => modelConfig(JSON.stringify(model), 'token-value', 'bearer'), /variable name/);
  assert.throws(() => modelConfig(JSON.stringify(model), 'KEY', 'typo'), /Choose/);
});

for (const [provider, baseUrl, name, auth] of [
  ['azure', 'https://team.openai.azure.com/openai/v1', 'test-deployment', 'api-key'],
  ['bedrock', 'https://bedrock-runtime.us-west-2.amazonaws.com/openai/v1', 'openai.gpt-oss-120b-1:0', 'bearer'],
  ['vertex', 'https://us-central1-aiplatform.googleapis.com/v1beta1/projects/demo/locations/us-central1/endpoints/openapi', 'google/gemini-2.5-flash', 'bearer'],
] as const) {
  test(`${provider} tool loop over a remote sandbox separates model and worker credentials and records usage`, async t => {
    const credential = 'not-a-live-key-123456789';
    const workerKey = 'sandbox-test-key'.repeat(3);
    const instance = workerServer(workerKey, 1);
    t.after(instance.shutdown);
    instance.server.listen(0, '127.0.0.1');
    await once(instance.server, 'listening');
    const bound = instance.server.address();
    assert.ok(bound && typeof bound !== 'string');
    const config = modelConfig(JSON.stringify({ ...model, model: name, provider, baseUrl }), 'MODEL_KEY', auth);
    const seen: Request[] = [];
    const network: typeof fetch = async (input, init) => {
      seen.push(new Request(input, init));
      const first = seen.length === 1;
      const message = first
        ? { role: 'assistant', content: null, tool_calls: [{ id: 'tc-1', type: 'function', function: { name: 'write_file', arguments: '{"path":"test.txt","content":"ok"}' } }] }
        : { role: 'assistant', content: 'Done' };
      return Response.json({ choices: [{ finish_reason: first ? 'tool_calls' : 'stop', message }], usage: { prompt_tokens: 10, completion_tokens: 2 } });
    };
    const opened = await open(tempDirectory(provider), config, chatProvider(provider), network, {
      MODEL_KEY: credential, FWA_SANDBOX_TOKEN: workerKey, FWA_SANDBOX_URL: `ws://127.0.0.1:${bound.port}/realm`,
    });
    try {
      opened.session.send('Write test.txt.', 'Next');
      const state = await settled(opened);
      assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
      assert.equal(seen.length, 2);
      for (const req of seen) {
        assert.equal(req.url, baseUrl + '/chat/completions');
        assert.equal(req.headers.get('api-key'), auth === 'api-key' ? credential : null);
        assert.equal(req.headers.get('authorization'), auth === 'bearer' ? 'Bearer ' + credential : null);
        assert.ok(!JSON.stringify([...req.headers]).includes(workerKey));
        assert.equal(JSON.parse(await req.clone().text()).model, name);
      }
      assert.match(await seen[1]!.text(), /added \/workspace\/test\.txt/);
      const events = log(opened);
      assert.equal(events.filter((event) => event.kind === 'egress_request').length, 2);
      assert.ok(!JSON.stringify(events).includes(credential));
      assert.ok(!JSON.stringify(events).includes(workerKey));
      assert.equal(state.model.baseUrl, baseUrl);
      assert.equal(state.counters.tokens, 24);
      assert.equal(state.counters.spend, 28);
    } finally {
      await opened.workspace.terminate();
    }
  });
}
