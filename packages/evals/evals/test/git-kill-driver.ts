// Helper for git-kill.test.ts: runs a scripted session whose network is a git
// remote that the test serves on a loopback address, and kills its own
// process, with SIGKILL, the moment the remote has served a chosen request and
// before the agent hears the answer. Run as a child process, on Node or Deno.
//
// usage: git-kill-driver.ts <options file>
// The options file holds { directory, config, script, relay, environment,
// dieAt }: `relay` is the loopback address (`host:port`) the test serves the
// remote on, and `dieAt` the request to die after, `git-upload-pack:fetch` or
// `git-receive-pack`, as the test marks it on the answer.

import { readFileSync } from 'node:fs';
import process from 'node:process';
import { openNodeSession, silentTelemetry } from '@fwa/host-node';
import { hostUnderTest } from '@fwa/host-node/testing';
import { none } from '@fwa/core';
import { scriptedProvider } from '../src/index.ts';
import type { ScriptedReply } from '../src/index.ts';
import { RELAYED_URL, SERVED } from './git-relay.ts';

interface Options {
  readonly directory: string;
  readonly config: string;
  readonly script: ScriptedReply[];
  readonly relay: string;
  readonly environment: { [name: string]: string };
  readonly dieAt: string;
}

const file = process.argv[2];
if (file === undefined) throw new Error('usage: git-kill-driver <options file>');
// Written by the test that starts this process, and by nothing else.
const options: Options = JSON.parse(readFileSync(file, 'utf8'));

/** The network after the egress proxy: each request goes to the test's remote, which says what it served. */
const relayed: typeof fetch = async (input, init) => {
  const asked = new Request(input, init);
  const headers = new Headers(asked.headers);
  headers.set(RELAYED_URL, asked.url);
  const body = asked.method === 'GET' || asked.method === 'HEAD' ? undefined : new Uint8Array(await asked.arrayBuffer());
  const answer = await fetch(`http://${options.relay}/`, { method: asked.method, headers, signal: asked.signal, ...(body === undefined ? {} : { body }) });
  const served = answer.headers.get(SERVED) ?? '';
  const bytes = new Uint8Array(await answer.arrayBuffer());
  if (served !== '') process.stdout.write(`${served}\n`);
  // The remote has done what was asked. Die here, before the agent hears of it.
  if (served === options.dieAt) process.kill(process.pid, 'SIGKILL');
  const kept = new Headers(answer.headers);
  kept.delete(SERVED);
  return new Response(bytes, { status: answer.status, headers: kept });
};

const opened = await openNodeSession({
  host: hostUnderTest(),
  directory: options.directory,
  session: 'test',
  configText: options.config,
  environment: options.environment,
  fetch: relayed,
  providers: [scriptedProvider('anthropic', options.script).provider],
  telemetry: silentTelemetry,
  evaluation: none,
  notify: () => undefined,
});
opened.session.send('Do the work.', 'Next');
