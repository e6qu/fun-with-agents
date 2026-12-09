// Sessions in a named sandbox, served and opened in a browser (design 28,
// 32.6): `fwa serve --sessions --sandboxes`, the real command line with the
// model scripted at the far end of the network, makes a workspace and two
// sessions in it; each session's page in the browser chats with its agent, and
// what one agent writes the other reads, since both work in the workspace's one
// tree.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { some } from '@fwa/core';
import { client, parseJson } from '@fwa/codec';
import { MAIN_AGENT } from '@fwa/runtime';
import { readSessionStore } from '../../../hosts/host-node/src/session/read-session.ts';
import { tempDirectory } from '../test/support.ts';
import { engine } from './engine.ts';

const ROOT = resolve(import.meta.dirname, '../../../..');
const CLI = resolve(ROOT, 'packages/hosts/host-node/src/cli/cli.ts');
const FAKE = resolve(ROOT, 'packages/hosts/host-node/test-node/fake-anthropic.ts');
const CONFIG = resolve(ROOT, 'examples/config.claude.json');
const TOKEN = 'workspace-page-token-0123456789abcdef';
const WAIT_MS = 60_000;

async function ask(base: string, request: client.HomeRequest): Promise<client.HomeAnswer> {
  const response = await fetch(`${base}/v3/home`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: client.homeRequest.encode(request) });
  assert.equal(response.status, 200, await response.clone().text());
  return JSON.parse(await response.text()) as client.HomeAnswer;
}

test('28, 32.6: sessions in a workspace (a named sandbox), served by `fwa serve --sessions --sandboxes` and opened in a browser, chat with their agents, and one reads what the other wrote', { timeout: 300_000 }, async (t) => {
  const directory = tempDirectory('sessions-workspace');
  const sessions = join(directory, 'sessions');
  const sandboxes = join(directory, 'sandboxes');
  // One reply per request, in order: the first session's agent writes the file, the second's reads it.
  const script = join(directory, 'fake-script.json');
  writeFileSync(
    script,
    JSON.stringify([
      { tool: 'write_file', input: { path: 'shared.txt', content: 'written by the first session\n' } },
      { text: 'Written.' },
      { tool: 'read_file', input: { path: 'shared.txt' } },
      { text: 'Read.' },
    ]),
  );
  const environment = { PATH: process.env['PATH'] ?? '', ANTHROPIC_API_KEY: 'sk-ant-test-0000', FWA_FAKE_MODEL: 'script', FWA_FAKE_SCRIPT: script, FWA_TOKEN: TOKEN };
  const server = spawn(process.execPath, ['--import', FAKE, CLI, 'serve', '--sessions', '--config', CONFIG, '--dir', sessions, '--sandboxes', sandboxes, '--listen', '127.0.0.1:0', '--token-env', 'FWA_TOKEN', '--follow-queue', '1000'], {
    cwd: ROOT,
    env: environment,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let said = '';
  server.stderr.setEncoding('utf8');
  server.stderr.on('data', (chunk: string) => {
    said += chunk;
  });
  t.after(() => {
    server.kill('SIGKILL');
    // The workspace's sandbox runs detached from the server: it is stopped as a person would stop it.
    spawnSync(process.execPath, [CLI, 'sandbox', 'stop', 'team', '--sandboxes', sandboxes], { cwd: ROOT, env: environment, encoding: 'utf8', timeout: 120_000 });
  });
  const deadline = Date.now() + WAIT_MS;
  let base = '';
  while (base === '') {
    const found = /at (http:\/\/127\.0\.0\.1:\d+)\//.exec(said);
    if (found !== null) base = found[1] ?? '';
    else if (server.exitCode !== null || Date.now() > deadline) assert.fail(`the server did not start: ${said}`);
    else await new Promise((wake) => setTimeout(wake, 100));
  }

  assert.equal((await ask(base, { kind: 'NewWorkspace', name: 'team' })).kind, 'Done');
  for (const name of ['first', 'second']) assert.equal((await ask(base, { kind: 'NewSession', name, workspace: { kind: 'Some', value: 'team' } })).kind, 'Done', name);

  const browser = await engine.launch();
  t.after(() => browser.close());
  const problems: string[] = [];
  const chat = async (session: string, text: string, answer: string): Promise<void> => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.on('console', (entry) => {
      if (entry.type() === 'error' || entry.type() === 'warning') problems.push(`${session}: ${entry.type()}: ${entry.text()}`);
    });
    page.on('pageerror', (error) => problems.push(`${session}: page error: ${error.message}`));
    await page.goto(`${base}/sessions/${session}/#token=${TOKEN}`);
    await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
    await page.fill('#input', text);
    await page.keyboard.press('Enter');
    await page.waitForSelector(`#items >> text=${answer}`, { timeout: WAIT_MS });
    await page.close();
  };
  await chat('first', 'Write the file.', 'Written.');
  await chat('second', 'Read the file.', 'Read.');

  // The second agent read what the first wrote: the two sessions work in the workspace's one tree.
  const read = readSessionStore(join(sessions, 'second'))
    .events(MAIN_AGENT)
    .flatMap((event) => (event.kind === 'tool_result' ? [JSON.stringify(event.outcome, (_key, value: unknown) => (value instanceof Uint8Array ? new TextDecoder().decode(value) : value))] : []));
  assert.ok(read.some((outcome) => outcome.includes('written by the first session')), read.join('\n'));
  // The home lists both in the workspace.
  const listed = await fetch(`${base}/v3/home`, { headers: { authorization: `Bearer ${TOKEN}` } });
  const home = parseJson(client.home, await listed.text());
  assert.ok(home.ok, 'the home is the protocol\'s');
  assert.deepEqual(
    home.value.sessions.map((entry) => [entry.name, entry.workspace]).sort(),
    [
      ['first', some('team')],
      ['second', some('team')],
    ],
  );
  assert.deepEqual(problems, []);
});
