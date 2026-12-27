import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { parseJson, string, tagged } from '@fwa/codec';
import type { EnvironmentSelection, SandboxSnapshot } from '../sandbox/environment/snapshots.ts';
import { snapshots } from '../sandbox/environment/snapshots.ts';
import { readSqliteStore } from '../session/sqlite-store.ts';
import { sessionNameProblem } from './cli-main.ts';
import { inspectImage } from '../sandbox/environment/docker.ts';

const profile = tagged<SandboxSnapshot, 'kind'>('kind', { Wasm: {}, Docker: { image: string } });

export function environmentOption(value: string): EnvironmentSelection {
  if (value === 'sandbox' || value === 'wasm') return { kind: 'Wasm' };
  if (value === 'docker') return { kind: 'Docker' };
  if (value.startsWith('docker:')) return { kind: 'Docker', image: value.slice(7) };
  const parsed = parseJson(profile, readFileSync(value, 'utf8'));
  if (!parsed.ok) throw new Error(`invalid environment file ${value} at ${parsed.error.path}`);
  return parsed.value;
}

const usage = `fwa environment create <file> [--image <local Linux image>]
fwa environment inspect <file|wasm|docker:IMAGE>
fwa environment list --dir <directory> [--session <name>]
Choose with --environment <file|wasm|docker|docker:IMAGE>. The default is wasm.
Use docker to restore the previous image after a switch.
Docker profiles pin a local image ID. Pull the image first. Native shell
commands run offline in disposable containers and save workspace files.`;

export async function environmentCommand(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args: [...args], allowPositionals: true, options: {
    dir: { type: 'string' }, session: { type: 'string' }, image: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  const [action, file] = positionals;
  if (action === 'help' || values.help) { console.log(usage); return 0; }
  if (action === 'list' && positionals.length === 1 && values.dir && values.image === undefined) {
    if (values.session !== undefined && sessionNameProblem(values.session).kind === 'Some') throw new Error('invalid session name');
    const { current, available } = readSqliteStore(join(values.dir, values.session ?? '', 'session.sqlite'), snapshots);
    console.log(JSON.stringify({ current, available }));
    return 0;
  }
  if (values.dir !== undefined || values.session !== undefined || !file || positionals.length !== 2 || (action !== 'create' && action !== 'inspect') ||
      (action === 'inspect' && values.image !== undefined)) throw new Error(usage);
  if (action === 'create' && (['sandbox', 'wasm', 'docker'].includes(file) || file.startsWith('docker:'))) throw new Error('reserved profile name');
  const selected: EnvironmentSelection = action === 'inspect' ? environmentOption(file) :
    values.image === undefined ? { kind: 'Wasm' } : { kind: 'Docker', image: values.image };
  let pinned: string;
  if (selected.kind === 'Docker') {
    if (!selected.image) throw new Error('give docker:IMAGE or list a session with environment list');
    pinned = profile.encode({ kind: 'Docker', image: await inspectImage(selected.image) });
  } else pinned = profile.encode(selected);
  if (action === 'create') writeFileSync(file, pinned + '\n', { flag: 'wx', mode: 0o600 });
  console.log(pinned);
  return 0;
}
