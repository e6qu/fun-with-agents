// Build one complete starter configuration without reading any credential.
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { wire, parseJson } from '../packages/agent/codec/src/index.ts';
import { modelEndpoint } from '../packages/agent/core/src/index.ts';
import { parseNodeSessionConfig } from '../packages/hosts/host-node/src/session/node-config.ts';

export function modelConfig(text: string, variable: string, auth: string): string {
  const parsed = parseJson(wire.modelRef, text);
  if (!parsed.ok) throw new Error(`${parsed.error.path} expected ${parsed.error.expected}`);
  const model = parsed.value;
  const endpoint = modelEndpoint(model.provider, model.baseUrl);
  if (!endpoint.ok) throw new Error(endpoint.error.expected);
  const { host, path } = endpoint.value;
  if (!/^[A-Z_][A-Z0-9_]*$/.test(variable)) throw new Error('Supply an environment variable name in upper case');
  if (auth !== 'bearer' && auth !== 'api-key' && auth !== 'x-api-key') throw new Error('Choose bearer, api-key or x-api-key');
  if ((model.provider === 'anthropic' || model.provider === 'openai') && auth !== 'bearer') {
    throw new Error('Use bearer for a direct provider, or messages or responses for a custom header');
  }
  const template = new URL('../examples/config.claude.json', import.meta.url);
  const config = JSON.parse(readFileSync(template, 'utf8'));
  for (const role of config.roles) role.model = model;
  config.reviewer = model;
  const rule = config.egress.rules.find((entry: { id: string }) => entry.id === 'model');
  delete rule.pathPrefix;
  rule.host = host;
  rule.pathExact = path;
  const binding = config.egress.bindings.find((entry: { secret: string }) => entry.secret === 'model-key');
  binding.hosts = [host];
  binding.requests = { kind: 'Only', methods: ['POST'], paths: [{ pathExact: path }] };
  binding.attach = auth === 'bearer'
    ? { kind: 'Header', header: 'authorization', prefix: 'Bearer ' }
    : { kind: 'Header', header: auth, prefix: '' };
  config.secrets.names = [{ id: 'model-key', variable }];
  for (const limit of config.egressServe.missingOutputLimit) {
    limit.anthropic = { kind: 'Refuse' };
    limit.openai = { kind: 'Refuse' };
  }
  const result = JSON.stringify(config, null, 2) + '\n';
  parseNodeSessionConfig(result);
  return result;
}

if (import.meta.main) {
  const [file, variable, auth, ...rest] = process.argv.slice(2);
  if (!file || !variable || !auth || rest.length) {
    process.stderr.write('usage: node scripts/model-config.ts <model.json> <KEY_VARIABLE> <bearer|api-key|x-api-key>\n');
    process.exitCode = 2;
  } else {
    try {
      process.stdout.write(modelConfig(readFileSync(file, 'utf8'), variable, auth));
    } catch (error) {
      process.stderr.write(`model-config: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 2;
    }
  }
}
