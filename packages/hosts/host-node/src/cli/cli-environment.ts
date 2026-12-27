import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { parseJson, string, tagged } from '@fwa/codec';
import type { NodeSessionOptions } from '../session/open-session.ts';
import { inspectImage } from '../sandbox/environment/docker.ts';

type Environment = NonNullable<NodeSessionOptions['executionEnvironment']>;
const profile = tagged<Environment, 'kind'>('kind', { Sandbox: {}, Docker: { image: string } });

export function environmentOption(value: string): Environment {
  if (value === 'sandbox') return { kind: 'Sandbox' };
  if (value.startsWith('docker:')) return { kind: 'Docker', image: value.slice(7) };
  const parsed = parseJson(profile, readFileSync(value, 'utf8'));
  if (!parsed.ok) throw new Error(`invalid environment file ${value} at ${parsed.error.path}`);
  return parsed.value;
}

const usage = `fwa environment create <file> [--image <local Linux image>]
fwa environment inspect <file|sandbox|docker:IMAGE>
Choose with --environment <file|sandbox|docker:IMAGE>. The default is sandbox.
Docker profiles pin a local image ID. Pull the image first. Native shell
commands run offline in disposable containers and save workspace files.`;

export async function environmentCommand(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args: [...args], allowPositionals: true, options: {
    image: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  const [action, file] = positionals;
  if (action === 'help' || values.help) { console.log(usage); return 0; }
  if (!file || positionals.length !== 2 || (action !== 'create' && action !== 'inspect') ||
      (action === 'inspect' && values.image !== undefined)) throw new Error(usage);
  if (action === 'create' && (file === 'sandbox' || file.startsWith('docker:'))) throw new Error('reserved profile name');
  const selected: Environment = action === 'inspect' ? environmentOption(file) :
    values.image === undefined ? { kind: 'Sandbox' } : { kind: 'Docker', image: values.image };
  const pinned = profile.encode(selected.kind === 'Docker' ? { kind: 'Docker', image: await inspectImage(selected.image) } : selected);
  if (action === 'create') writeFileSync(file, pinned + '\n', { flag: 'wx', mode: 0o600 });
  console.log(pinned);
  return 0;
}
