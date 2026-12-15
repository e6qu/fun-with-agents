// Discovery is an explicit CLI operation, outside any session. An unattended
// session pins the result so changes in catalog order never redirect a resume.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { isLocalSource } from '@fwa/core';
import { parseJson, wire } from '@fwa/codec';
import { discoverLocal } from '../session/local-models.ts';
import type { LocalServer } from '../session/local-models.ts';
import { modelConfig } from '../session/model-config.ts';
import { makePrivateDirectory } from '../session/private-directory.ts';
import { LOCAL_USAGE } from './usage.ts';

export function chooseLocal(servers: readonly LocalServer[], requested?: string): string {
  for (const { provider, port, models } of servers) {
    const model = requested === undefined ? models[0] : models.find((id) => id === requested);
    if (!model) continue;
    return JSON.stringify({
      provider, model, baseUrl: `http://127.0.0.1:${port}/v1`, maxOutputTokens: 2048, effort: 'medium',
      pricing: { inputPerMillion: 0, outputPerMillion: 0, cacheReadPerMillion: 0, cacheWritePerMillion: 0 },
    });
  }
  throw new Error('No matching local model. Start a local server with a model and check "fwa local".');
}

export async function localSessionConfig(directory: string, discover: () => Promise<LocalServer[]> = discoverLocal): Promise<string> {
  const file = join(directory, 'local-model.json');
  let selection: string;
  const pinned = existsSync(file);
  if (pinned) {
    selection = readFileSync(file, 'utf8');
  } else {
    if (existsSync(join(directory, 'session.sqlite'))) throw new Error('This session has no local model selection. Use its original --config.');
    selection = chooseLocal(await discover());
  }
  const parsed = parseJson(wire.modelRef, selection);
  if (!parsed.ok || !isLocalSource(parsed.value.provider)) throw new Error('Invalid local model selection');
  const config = modelConfig(selection);
  makePrivateDirectory(directory);
  if (!pinned) writeFileSync(file, selection + '\n', { flag: 'wx', mode: 0o600 });
  const { provider, model, baseUrl } = parsed.value;
  process.stderr.write(`Local model ${provider}/${model} at ${baseUrl}\n`);
  return config;
}

export async function localCommand(args: string[]): Promise<number> {
  try {
    const { values } = parseArgs({ args, options: {
      help: { type: 'boolean', short: 'h' }, provider: { type: 'string' }, port: { type: 'string' },
      model: { type: 'string' }, json: { type: 'boolean' }, config: { type: 'boolean' },
    } });
    if (values.help) {
      process.stdout.write(LOCAL_USAGE + '\n');
      return 0;
    }
    const { provider, port, model } = values;
    if (provider !== undefined && !isLocalSource(provider)) throw new Error('Unknown local provider');
    if (values.config && values.json) throw new Error('Choose --config or --json');
    if (model !== undefined && !values.config) throw new Error('--model needs --config');
    if (port !== undefined && !/^[1-9][0-9]{0,4}$/.test(port)) throw new Error('Invalid port');
    const servers = await discoverLocal(provider, port === undefined ? undefined : Number(port));
    if (values.config) process.stdout.write(modelConfig(chooseLocal(servers, model)));
    else if (values.json) process.stdout.write(JSON.stringify(servers) + '\n');
    else if (!servers.length) process.stdout.write('No local model servers detected.\n');
    else for (const server of servers) {
      process.stdout.write(`${server.provider} http://127.0.0.1:${server.port}/v1  ${server.models.join(', ') || '(no local models)'}\n`);
    }
    return 0;
  } catch (error) {
    process.stderr.write(`fwa local: ${error instanceof Error ? error.message : String(error)}\n${LOCAL_USAGE}\n`);
    return 2;
  }
}
