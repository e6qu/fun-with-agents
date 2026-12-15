// Sign in with ChatGPT on the Node host (24.4): `fwa login chatgpt` signs in
// through the loopback callback and keeps the sign-in in a file of the user's
// alone, and `fwa run` with examples/config.chatgpt.json pays for its model
// calls with it, the egress proxy renewing the access token and keeping the
// refresh token that replaces the one it sent. OpenAI is the far end of the
// network, scripted (`fake-vendor.ts`). Run by Node only: it starts the Node
// entry point.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { readSignIn, writeSignIn } from '../src/sign-in/sign-in-store.ts';
import type { SignInRecord } from '../src/sign-in/sign-in-store.ts';
import { tempDirectory } from '../test/support.ts';

const root = resolve(import.meta.dirname, '../../../..');
const CLI = resolve(root, 'packages/hosts/host-node/src/cli/cli.ts');
const FAKE = resolve(import.meta.dirname, 'fake-vendor.ts');
const EXAMPLE = resolve(root, 'examples/config.chatgpt.json');
const CLIENT_ID = 'oaiapp_fake0123456789';
// Made up. The fake token endpoint takes this one, and replaces it.
const REFRESH = 'rt_first_0123456789abcdefghij';

type Raw = { [key: string]: unknown };

/** The shipped configuration, with the client ID and the file of this sign-in. */
function configFor(parent: string, file: string, clientId = CLIENT_ID): string {
  const config = JSON.parse(readFileSync(EXAMPLE, 'utf8')) as { egress: { credentials: Raw[] }; secrets: { signIns: Raw[] } };
  config.egress.credentials = config.egress.credentials.map((credential) => (credential['kind'] === 'ChatGptSignIn' ? { ...credential, clientId } : credential));
  config.secrets.signIns = config.secrets.signIns.map((entry) => ({ ...entry, file }));
  const written = join(parent, 'config.json');
  writeFileSync(written, JSON.stringify(config));
  return written;
}

function signIn(file: string, overrides: Partial<SignInRecord> = {}): void {
  writeSignIn(file, { version: 1, hostId: 'urn:uuid:00000000-0000-4000-8000-000000000000', clientId: CLIENT_ID, subject: 'user-fake', email: 'person@example.com', refreshToken: REFRESH, ...overrides });
}

function run(config: string, directory: string, refresh = REFRESH): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const env = { PATH: process.env['PATH'] ?? '', FWA_FAKE_CHATGPT_CLIENT: CLIENT_ID, FWA_FAKE_CHATGPT_REFRESH: refresh };
  const ran = spawnSync(process.execPath, ['--import', FAKE, CLI, 'run', '--config', config, '--dir', directory, 'Say hello.'], { cwd: root, env, encoding: 'utf8', timeout: 120_000 });
  return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr };
}

/** Every file under `directory`, as text, to look for a value in. */
function everything(directory: string): string {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name)).toString('latin1'))
    .join('\n');
}

test('24.4: `run` pays for its OpenAI calls with the sign-in, renewing it, and keeps the refresh token that replaced the one sent', () => {
  const parent = tempDirectory('chatgpt-run');
  const file = join(parent, 'keys', 'chatgpt-sign-in.json');
  signIn(file);
  const session = join(parent, 'session');
  const ran = run(configFor(parent, file), session);
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stderr, /# fake vendor: chatgpt sign-in renewed/);
  assert.match(ran.stderr, /# fake vendor: openai with the sign-in's token/);
  // The model said the token back; it was redacted on the way to the agent.
  assert.ok(!ran.stdout.includes('at_fake_1'), ran.stdout);
  const kept = readSignIn(file);
  assert.ok(kept.ok, kept.ok ? '' : kept.error);
  assert.equal(kept.value.refreshToken, 'rt_fake_1_0123456789abcdef');
  assert.equal(kept.value.clientId, CLIENT_ID);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  // Nothing the session wrote holds a refresh token or the access token.
  const written = everything(session);
  for (const secret of [REFRESH, 'rt_fake_1_0123456789abcdef', 'at_fake_1_0123456789abcdef']) assert.ok(!written.includes(secret), `the session's files hold ${secret}`);

  // Run again: the fake takes only the refresh token that replaced the first, so the one kept is the one sent.
  const again = run(configFor(parent, file), session, 'rt_fake_1_0123456789abcdef');
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stderr, /# fake vendor: chatgpt sign-in renewed/);
});

test('24.4: a sign-in that is missing, open to others, issued another client ID or inside the session is refused as the session opens', () => {
  const parent = tempDirectory('chatgpt-refused');
  const file = join(parent, 'keys', 'chatgpt-sign-in.json');
  const missing = run(configFor(parent, file), join(parent, 'one'));
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /there is no sign-in at .*fwa login chatgpt --sign-in/);

  signIn(file);
  chmodSync(file, 0o644);
  const open = run(configFor(parent, file), join(parent, 'two'));
  assert.notEqual(open.status, 0);
  assert.match(open.stderr, /open to other users \(mode 644\)/);

  chmodSync(file, 0o600);
  const other = run(configFor(parent, file, 'oaiapp_someone_else'), join(parent, 'three'));
  assert.notEqual(other.status, 0);
  assert.match(other.stderr, /was issued client ID "oaiapp_fake0123456789", and credential "chatgpt" names "oaiapp_someone_else"/);

  const session = join(parent, 'four');
  const inside = join(session, 'chatgpt-sign-in.json');
  signIn(inside);
  const within = run(configFor(parent, inside), session);
  assert.notEqual(within.status, 0);
  assert.match(within.stderr, /is inside .*four; keep it where no session can reach it/);
});

for (const busy of [false, true]) test(`24.4: ChatGPT sign-in through ${busy ? 'paste when the port is busy' : 'the loopback callback'} keeps only the refresh token and prints the client ID`, async (t) => {
  const parent = tempDirectory('chatgpt-login');
  const file = join(parent, 'keys', 'chatgpt-sign-in.json');
  const reservation = createServer().listen(0, '127.0.0.1');
  t.after(() => { if (reservation.listening) reservation.close(); });
  await once(reservation, 'listening');
  const bound = reservation.address();
  assert.ok(bound && typeof bound !== 'string');
  const port = bound.port;
  if (!busy) await new Promise<void>((done) => reservation.close(() => done()));
  const child = spawn(process.execPath, ['--import', FAKE, CLI, 'login', 'chatgpt', '--sign-in', file, '--port', String(port)], {
    cwd: root,
    env: { PATH: process.env['PATH'] ?? '', FWA_FAKE_CHATGPT_CLIENT: CLIENT_ID },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  const exited = new Promise<number | null>((done) => child.on('close', done));
  const ready = busy ? 'Paste here the address' : 'Waiting for the browser';
  while (!stdout.includes(ready) && !child.stdout.readableEnded) {
    await once(child.stdout, 'data', { signal: AbortSignal.timeout(30_000) });
  }
  assert.ok(stdout.includes(ready), stderr);
  const address = /https:\/\/auth\.openai\.com\/api\/accounts\/authorize\?\S+/.exec(stdout)?.[0];
  assert.ok(address !== undefined, stdout + stderr);
  const asked = new URL(address).searchParams;
  assert.equal(asked.get('client_id'), 'dynamic_agent_client');
  assert.equal(asked.get('redirect_uri'), `http://127.0.0.1:${String(port)}/auth/callback`);
  assert.equal(asked.get('scope'), 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct');
  assert.equal(asked.get('resource'), 'https://api.openai.com/v1');
  assert.equal(asked.get('code_challenge_method'), 'S256');
  assert.equal(asked.get('agent_name_hint'), 'fun-with-agents');
  assert.match(asked.get('ext_agent_host_id') ?? '', /^urn:uuid:/);
  const state = asked.get('state') ?? '';
  const nonce = asked.get('nonce') ?? '';

  const callback = `http://127.0.0.1:${port}/auth/callback?code=code-${nonce}&state=${state}&client_id=${CLIENT_ID}`;
  if (busy) {
    assert.doesNotMatch(stdout, /Waiting for the browser/);
    child.stdin.end(callback + '\n');
  } else {
    // Another sign-in's return is turned away, and the listener goes on waiting.
    const stray = await fetch(`http://127.0.0.1:${port}/auth/callback?code=code-x&state=not-this-one&client_id=${CLIENT_ID}`);
    assert.equal(stray.status, 400);
    const back = await fetch(callback);
    assert.equal(back.status, 200);
    assert.match(await back.text(), /Signed in/);
  }
  assert.equal(await exited, 0, stderr);
  assert.match(stdout, /Signed in as person@example\.com/);
  assert.match(stdout, new RegExp(`Client ID: ${CLIENT_ID}`));
  const kept = readSignIn(file);
  assert.ok(kept.ok, kept.ok ? '' : kept.error);
  assert.equal(kept.value.refreshToken, 'rt_fake_1_0123456789abcdef');
  assert.equal(kept.value.subject, 'user-fake');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(!readFileSync(file, 'utf8').includes('at_fake_1'), 'the access token is not kept');
  assert.ok(!stdout.includes('rt_fake_1') && !stderr.includes('rt_fake_1'), 'the refresh token is not shown');
});

test('24.4: `logout chatgpt` removes the sign-in, and says whether it was revoked', () => {
  const parent = tempDirectory('chatgpt-logout');
  const file = join(parent, 'chatgpt-sign-in.json');
  signIn(file);
  // The fake network has no discovery document, so the revocation is not made, and that is said.
  const ran = spawnSync(process.execPath, ['--import', FAKE, CLI, 'logout', 'chatgpt', '--sign-in', file], { cwd: root, env: { PATH: process.env['PATH'] ?? '' }, encoding: 'utf8', timeout: 60_000 });
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /Removed .*chatgpt-sign-in\.json; OpenAI could not be reached .* not revoked there\./);
  assert.equal(existsSync(file), false);
});
