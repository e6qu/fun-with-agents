// The git tools under a kill of the whole agent process (design 13, K1, 24.1),
// with the scripted model and a remote served by the test under the real
// egress proxy, on Node and Deno. The system's git is run only to make the
// repository, to serve it and to read back what was pushed; see
// packages/agent/tools/test/support/git-remote.ts. The agent process reaches
// the remote over a loopback address (`git-relay.ts`) and kills itself once
// the remote has served the request the test names, before it hears the answer.

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import type { ScriptedReply } from '../src/index.ts';
import { agentProcessReaching } from '@fwa/host-node/testing';
import { gitText, git, remote, repository } from '../../../agent/tools/test/support/git-remote.ts';
import type { Repository } from '../../../agent/tools/test/support/git-remote.ts';
import { relayRemote } from './git-relay.ts';
import { log, open, readFile, settled, tempDirectory, toolResults, untilKilled } from './support.ts';

const driver = fileURLToPath(new URL('./git-kill-driver.ts', import.meta.url));
const HOST = 'git.fixture.example';
const REPO = '/team/project.git';
const REMOTE = `https://${HOST}${REPO}`;
const TOKEN = 'ghp_S3cretValue-With+Odd/Chars=4242';
const ENVIRONMENT = { ANTHROPIC_API_KEY: 'sk-ant-test-4f9c2e7a1b8d', GIT_TOKEN: TOKEN };
const AUTHORIZATION = `Basic ${Buffer.from(`agent:${TOKEN}`).toString('base64')}`;
const COMPLETED = { kind: 'Stopped', reason: { kind: 'Completed' } };

function gitConfig(): string {
  // No memory directory: its index read at the start of the epoch would be one more thing to recover.
  const config = JSON.parse(exampleConfig({ ...DEFAULT_EXAMPLE, memory: 'NoMemory' }));
  config.egress.rules.push({ id: 'git', roles: ['lead'], host: HOST, methods: ['GET', 'POST'], pathPrefix: `${REPO}/` });
  config.egress.bindings.push({ secret: 'git-token', hosts: [HOST], requests: { kind: 'Every' }, attach: { kind: 'Basic', username: 'agent' }, roles: ['lead'] });
  config.secrets.names.push({ id: 'git-token', variable: 'GIT_TOKEN' });
  return JSON.stringify(config);
}

function project(): { repo: Repository; tip: string } {
  const repo = repository(tempDirectory('git-remote'));
  repo.write('README.md', '# Project\n');
  repo.write('src/main.txt', 'main\n');
  const tip = repo.commit('first');
  repo.publish();
  return { repo, tip };
}

/** Runs the session in another process until it kills itself after the remote served the request `dieAt` names. */
async function runUntilKilled(directory: string, config: string, script: readonly ScriptedReply[], repo: Repository, dieAt: string): Promise<void> {
  const relay = await relayRemote(remote({ host: HOST, repositories: { [REPO]: repo.bare }, authorization: AUTHORIZATION }).fetch);
  try {
    const configFile = join(directory, 'config.json');
    const optionsFile = join(directory, 'driver-options.json');
    writeFileSync(configFile, config);
    writeFileSync(optionsFile, JSON.stringify({ directory, config, script, relay: relay.address, environment: ENVIRONMENT, dieAt }));
    await untilKilled(agentProcessReaching(driver, [optionsFile], directory, configFile, [relay.address]), dieAt, 60_000);
  } finally {
    await relay.close();
  }
}

test('24.1 and K1: the agent is killed after the remote accepted its push; recovered, it pushes again and there is still one commit', async () => {
  const { repo, tip } = project();
  const config = gitConfig();
  const script = [
    reply(call('c1', 'git_fetch', { remote: REMOTE, ref: { kind: 'Branch', name: 'main' }, directory: 'project' })),
    // A fetched file is one the agent has not read, and it must read a file before it replaces it (PJ5).
    reply(call('c2r', 'read_file', { path: 'project/README.md' })),
    reply(call('c2', 'write_file', { path: 'project/README.md', content: '# Project, changed\n' })),
    reply(call('c3', 'git_push', { directory: 'project', branch: 'agent/change', message: 'Change the README' })),
    // What a model does when told the outcome of its push is unknown: it pushes again.
    reply(call('c4', 'git_push', { directory: 'project', branch: 'agent/change', message: 'Change the README' })),
    reply(say('Pushed.')),
  ];
  const directory = tempDirectory('git-kill-push');
  await runUntilKilled(directory, config, script, repo, 'git-receive-pack');

  // The remote has the commit; the agent never heard so.
  const pushed = gitText(repo.bare, ['rev-parse', 'refs/heads/agent/change']);
  assert.equal(gitText(repo.bare, ['rev-list', '--count', `${tip}..agent/change`]), '1');

  const server = remote({ host: HOST, repositories: { [REPO]: repo.bare }, authorization: AUTHORIZATION });
  const scripted = scriptedProvider('anthropic', script);
  const opened = await open(directory, config, scripted.provider, server.fetch, ENVIRONMENT);
  try {
    const state = await settled(opened);
    assert.deepEqual(state.phase, COMPLETED);
    // The interrupted push was not made again by recovery: the model was told its outcome is unknown.
    const events = log(opened);
    assert.ok(events.some((event) => event.kind === 'tool_outcome_unknown'));
    // The second push, made at a later time, found the commit of the first and sent nothing.
    assert.equal(toolResults(scripted.requests.at(-1)?.items ?? []).at(-1), `Ok: Commit ${pushed} is already on branch agent/change of ${REMOTE}: an earlier push of it arrived. Nothing was sent.`);
    assert.equal(server.requests.some((request) => request.url.endsWith('/git-receive-pack')), false);
    assert.equal(gitText(repo.bare, ['rev-parse', 'refs/heads/agent/change']), pushed);
    assert.equal(gitText(repo.bare, ['rev-list', '--count', `${tip}..agent/change`]), '1');
    assert.equal(gitText(repo.bare, ['show', 'agent/change:README.md']), '# Project, changed');
    git(repo.bare, ['fsck', '--strict', '--no-dangling']);
    for (const event of events) assert.equal(JSON.stringify(event).includes(TOKEN), false);
  } finally {
    await opened.workspace.terminate();
  }
});

test('24.1 and K1: the agent is killed with a fetched pack in hand; recovered, the directory is absent and the fetch is made again whole', async () => {
  const { repo, tip } = project();
  const config = gitConfig();
  const script = [
    reply(call('c1', 'git_fetch', { remote: REMOTE, ref: { kind: 'Branch', name: 'main' }, directory: 'project' })),
    reply(call('c2', 'list_dir', { path: '.' })),
    reply(call('c3', 'git_fetch', { remote: REMOTE, ref: { kind: 'Branch', name: 'main' }, directory: 'project' })),
    reply(say('Fetched.')),
  ];
  const directory = tempDirectory('git-kill-fetch');
  await runUntilKilled(directory, config, script, repo, 'git-upload-pack:fetch');

  const server = remote({ host: HOST, repositories: { [REPO]: repo.bare }, authorization: AUTHORIZATION });
  const scripted = scriptedProvider('anthropic', script);
  const opened = await open(directory, config, scripted.provider, server.fetch, ENVIRONMENT);
  try {
    assert.deepEqual((await settled(opened)).phase, COMPLETED);
    const [afterKill, afterList, afterFetch] = scripted.requests;
    assert.match(toolResults(afterKill?.items ?? []).at(-1) ?? '', /outcome unknown/);
    // No part of the directory was there.
    assert.doesNotMatch(toolResults(afterList?.items ?? []).at(-1) ?? '', /project/);
    assert.match(toolResults(afterFetch?.items ?? []).at(-1) ?? '', new RegExp(`^Ok: Fetched branch main of ${REMOTE} into /workspace/project: commit ${tip}, 2 files`));
    assert.equal(await readFile(opened, '/workspace/project/src/main.txt'), 'main\n');
  } finally {
    await opened.workspace.terminate();
  }
});
