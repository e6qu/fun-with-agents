// Helper for git-kill.test.ts: runs a scripted session whose network is a git
// remote served in process, and kills its own process, with SIGKILL, the
// moment the remote has served a chosen request and before the answer is
// returned. Run as a child process.
//
// usage: node git-kill-driver.ts <options file>
// The options file holds { directory, config, script, host, path, bare,
// authorization, environment, dieAt }, where `dieAt` is the last segment of
// the request to die after: `git-upload-pack:fetch` or `git-receive-pack`.

import { readFileSync } from 'node:fs';
import process from 'node:process';
import { openNodeSession, silentTelemetry } from '@fwa/host-node';
import { hostUnderTest } from '@fwa/host-node/testing';
import { scriptedProvider } from '../src/index.ts';
import type { ScriptedReply } from '../src/index.ts';
import { remote } from '../../../agent/tools/test/support/git-remote.ts';
import { none } from '@fwa/core';

interface Options {
  readonly directory: string;
  readonly config: string;
  readonly script: ScriptedReply[];
  readonly host: string;
  readonly path: string;
  readonly bare: string;
  readonly authorization: string;
  readonly environment: { [name: string]: string };
  readonly dieAt: string;
}

const file = process.argv[2];
if (file === undefined) throw new Error('usage: git-kill-driver <options file>');
// Written by the test that starts this process, and by nothing else.
const options: Options = JSON.parse(readFileSync(file, 'utf8'));

const server = remote({
  host: options.host,
  repositories: { [options.path]: options.bare },
  authorization: options.authorization,
  afterServed: (request) => {
    const isFetch = request.url.endsWith('/git-upload-pack') && new TextDecoder().decode(request.body).includes('command=fetch');
    const reached = request.url.endsWith('/git-receive-pack') ? 'git-receive-pack' : isFetch ? 'git-upload-pack:fetch' : '';
    // The remote has done what was asked. Die here, before the agent hears of it.
    if (reached !== '') process.stdout.write(`${reached}\n`);
    if (reached === options.dieAt) process.kill(process.pid, 'SIGKILL');
  },
});

const opened = await openNodeSession({
  host: hostUnderTest(),
  directory: options.directory,
  session: 'test',
  configText: options.config,
  environment: options.environment,
  fetch: server.fetch,
  providers: [scriptedProvider('anthropic', options.script).provider],
  telemetry: silentTelemetry,
  diagnostics: (text) => process.stderr.write(text),
  evaluation: none,
  notify: () => undefined,
});
opened.session.send('Do the work.', 'Next');
