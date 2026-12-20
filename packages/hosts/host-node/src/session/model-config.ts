// Build a complete starter configuration without reading any credential.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { wire, parseJson } from '@fwa/codec';
import { isLocalSource, modelEndpoint } from '@fwa/core';
import { parseNodeSessionConfig } from './node-config.ts';
import { repoRoot } from './self-sources.ts';

export function modelConfig(text: string, variable?: string, auth?: string): string {
  const parsed = parseJson(wire.modelRef, text);
  if (!parsed.ok) throw new Error(`${parsed.error.path} expected ${parsed.error.expected}`);
  const model = parsed.value;
  const endpoint = modelEndpoint(model.provider, model.baseUrl);
  if (!endpoint.ok) throw new Error(endpoint.error.expected);
  const { host, path } = endpoint.value;
  const template = join(repoRoot, 'examples/config.claude.json');
  const config = JSON.parse(readFileSync(template, 'utf8'));
  for (const role of config.roles) role.model = model;
  config.reviewer = model;
  const rule = config.egress.rules.find((entry: { id: string }) => entry.id === 'model');
  delete rule.pathPrefix;
  rule.host = host;
  rule.pathExact = path;
  if (isLocalSource(model.provider)) {
    if (variable || auth) throw new Error('Local model routes do not take credentials');
    for (const role of config.roles) {
      if (!role.tools.includes('tool_search')) role.tools.push('tool_search');
      role.instructions += ' Use tool_search to load any missing tool by name or keyword before calling it.';
    }
    config.compaction.thresholdTokens = 4096;
    config.egress.bindings = [];
    config.secrets.names = [];
  } else {
    if (!variable || !/^[A-Z_][A-Z0-9_]*$/.test(variable)) throw new Error('Supply an environment variable name in upper case');
    if (auth !== 'bearer' && auth !== 'api-key' && auth !== 'x-api-key') throw new Error('Choose bearer, api-key or x-api-key');
    if ((model.provider === 'anthropic' || model.provider === 'openai') && auth !== 'bearer') {
      throw new Error('Use bearer for a direct provider, or messages or responses for a custom header');
    }
    if ((model.provider === 'bedrock' || model.provider === 'vertex') && auth !== 'bearer') {
      throw new Error('Use bearer for Bedrock API keys and Vertex access tokens');
    }
    if (model.provider === 'azure' && auth === 'x-api-key') throw new Error('Use api-key or bearer for Azure');
    if (variable === 'FWA_SANDBOX_TOKEN') throw new Error('FWA_SANDBOX_TOKEN is reserved for worker authentication');
    const binding = config.egress.bindings.find((entry: { secret: string }) => entry.secret === 'model-key');
    binding.hosts = [host];
    binding.requests = { kind: 'Only', methods: ['POST'], paths: [{ pathExact: path }] };
    binding.attach = auth === 'bearer'
      ? { kind: 'Header', header: 'authorization', prefix: 'Bearer ' }
      : { kind: 'Header', header: auth, prefix: '' };
    config.secrets.names = [{ id: 'model-key', variable }];
  }
  for (const limit of config.egressServe.missingOutputLimit) {
    limit.anthropic = { kind: 'Refuse' };
    limit.openai = { kind: 'Refuse' };
  }
  const result = JSON.stringify(config, null, 2) + '\n';
  parseNodeSessionConfig(result);
  return result;
}
