// What the wasmtime tests share: one build of the components for the whole
// run, and the host (`host/host.py`) started as a process, as it is used.
//
// The tests need the toolchain in `toolchain/` (`npm ci --ignore-scripts`)
// and Python with the pinned `wasmtime` (`pip install --require-hashes -r
// host/requirements.txt`). Without them they fail and say which is missing.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeHost } from '@fwa/host-node';
import { ENTRIES, buildComponent, buildComponents } from '../src/index.ts';
import type { Built, BuiltComponent } from '../src/index.ts';

const here = dirname(fileURLToPath(import.meta.url));
export const HOST = resolve(here, '../host/host.py');

export function tempDirectory(name: string): string {
  return mkdtempSync(join(tmpdir(), `fwa-wasmtime-${name}-`));
}

export interface TestBuild extends Built {
  readonly directory: string;
  readonly conformance: BuiltComponent;
}

let building: Promise<TestBuild> | undefined;

/** The components with a scripted model in the agent, and the conformance suite as a component of its own. Built once per run. */
export function testBuild(): Promise<TestBuild> {
  if (building === undefined) {
    building = (async () => {
      const directory = tempDirectory('build');
      const built = await buildComponents(directory, { agent: join(here, 'guest/scripted-agent.ts'), realm: ENTRIES.realm }, nodeHost().commit);
      const conformance = await buildComponent(directory, 'conformance', join(here, 'guest/workspace-conformance.ts'), 'conformance-suite', ['http', 'fetch-event']);
      return { ...built, directory, conformance };
    })();
  }
  return building;
}

/** Runs the host and returns each line it printed, parsed. A run that fails throws with what it wrote. */
export function host(args: readonly string[], environment: { readonly [name: string]: string } = {}): unknown[] {
  const ran = spawnSync('python3', [HOST, ...args], { encoding: 'utf8', env: { ...process.env, ...environment }, maxBuffer: 64 * 1024 * 1024, timeout: 600_000 });
  if (ran.error !== undefined) throw ran.error;
  if (ran.status !== 0) throw new Error(`host.py ${args[0] ?? ''} exited with ${ran.status}:\n${ran.stderr}`);
  return ran.stdout
    .split('\n')
    .filter((line) => line !== '')
    .map((line): unknown => JSON.parse(line));
}

/** The host's output for a failed run: its exit status and what it wrote to standard error. */
export function hostFails(args: readonly string[]): { readonly status: number | null; readonly stderr: string } {
  const ran = spawnSync('python3', [HOST, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 600_000 });
  if (ran.error !== undefined) throw ran.error;
  return { status: ran.status, stderr: ran.stderr };
}

export function writeConfig(directory: string, text: string): string {
  const path = join(directory, 'config.json');
  writeFileSync(path, text);
  return path;
}

/** A script for the scripted model, as the text of a user message (see `guest/scripted-agent.ts`). */
export function script(...replies: readonly (readonly ({ readonly say: string } | { readonly call: string; readonly tool: string; readonly args: object })[])[]): string {
  return JSON.stringify(replies.map((parts) => ({ parts: parts.map((part) => ('say' in part ? part : { call: part.call, tool: part.tool, args: JSON.stringify(part.args) })), inputTokens: 100 })));
}

export interface SessionRun {
  readonly stops: readonly string[];
  readonly events: readonly { readonly kind: string; readonly [field: string]: unknown }[];
  readonly timings: { readonly [name: string]: number };
}

function isRecord(value: unknown): value is { readonly [field: string]: unknown } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Opens the session in `directory` (or reopens it), sends each message to the end of its turn, and reads the main agent's log. */
export async function session(directory: string, config: string, messages: readonly string[], environment: { readonly [name: string]: string } = {}, secrets: readonly string[] = []): Promise<SessionRun> {
  const build = await testBuild();
  const lines = host(['session', '--build', build.directory, '--dir', directory, '--config', config, '--session', 'test', ...secrets.flatMap((name) => ['--secret', name]), ...messages.flatMap((text) => ['--send', text]), '--events', '--timings'], environment);
  const stops: string[] = [];
  const events: { readonly kind: string; readonly [field: string]: unknown }[] = [];
  let timings: { readonly [name: string]: number } = {};
  for (const line of lines) {
    if (!isRecord(line)) throw new Error('the host printed a line that is not an object');
    const stopped = line['stopped'];
    const event = line['event'];
    const measured = line['timings'];
    if (typeof stopped === 'string') stops.push(stopped);
    else if (isRecord(event) && typeof event['kind'] === 'string') events.push({ ...event, kind: event['kind'] });
    else if (isRecord(measured)) timings = Object.fromEntries(Object.entries(measured).filter((entry): entry is [string, number] => typeof entry[1] === 'number'));
  }
  return { stops, events, timings };
}

/** The text of each tool result in the log, in order. */
export function toolResults(events: SessionRun['events']): string[] {
  return events.flatMap((event) => {
    if (event.kind !== 'tool_result') return [];
    const outcome = event['outcome'];
    if (!isRecord(outcome)) return [];
    const content = outcome['content'];
    const text = isRecord(content) ? content['text'] : undefined;
    return [`${String(outcome['kind'])}: ${typeof text === 'string' ? text : ''}`];
  });
}
