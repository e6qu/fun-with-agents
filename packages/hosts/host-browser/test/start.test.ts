// What the browser host's two servers refuse to start with (section 11, 24.4,
// principle 3). No browser is needed here: each refusal comes before anything
// is built or served. The tests that need a browser are in `test-browser/`.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { DEFAULT_EXAMPLE, exampleConfig, exampleSections } from '@fwa/evals';
import { RELAY_SECTIONS, observer } from '@fwa/runtime';
import type { ExampleOptions } from '@fwa/evals';
import { nodeHost, silentTelemetry } from '@fwa/host-node';
import { startRelay } from '@fwa/host-node/relay';
import { ENTRIES, startBrowserHost } from '../src/node/index.ts';
import type { ListenAddress } from '../src/node/index.ts';

const APP = 'http://127.0.0.1:4310';
const SANDBOX = 'http://127.0.0.1:4311';
const RELAY = 'http://127.0.0.1:4312';
const TOKEN = 'relay-test-token-0123456789abcdef0123456789';

const config = (browser: ExampleOptions['browser']): string => exampleConfig({ ...DEFAULT_EXAMPLE, browser });
const withRelay = config({ kind: 'Browser', appOrigin: APP, sandboxOrigin: SANDBOX, modelAccess: { kind: 'relay', origin: RELAY } });
const withLocalKey = config({ kind: 'Browser', appOrigin: APP, sandboxOrigin: SANDBOX, modelAccess: { kind: 'local-key' } });
const notForBrowser = exampleConfig(DEFAULT_EXAMPLE);
/** What `fwa relay` is given: the egress, browser and server settings alone (29.2). */
const relayFile = (browser: ExampleOptions['browser']): string => exampleSections({ ...DEFAULT_EXAMPLE, browser }, RELAY_SECTIONS);
const relayWithRelay = relayFile({ kind: 'Browser', appOrigin: APP, sandboxOrigin: SANDBOX, modelAccess: { kind: 'relay', origin: RELAY } });

const quiet = observer(silentTelemetry, 'server', Date.now);
// Where the relays these tests start write their signals; removed with it at the end.
const relaySignals = mkdtempSync(join(tmpdir(), 'fwa-relay-signals-'));
after(() => rmSync(relaySignals, { recursive: true, force: true }));
const relayQuiet = (): { readonly base: string; readonly also: typeof silentTelemetry; readonly now: () => number; readonly version: string } => ({ base: relaySignals, also: silentTelemetry, now: Date.now, version: 'test' });

function serve(configText: string, app: ListenAddress, sandbox: ListenAddress): Promise<unknown> {
  return startBrowserHost({ configText, session: 'test', followQueue: 1000, app, sandbox, entries: ENTRIES, commit: nodeHost().commit, log: quiet });
}

function relay(configText: string): Promise<unknown> {
  return startRelay({ configText, environment: {}, fetch: () => Promise.reject(new Error('no network in this test')), host: '127.0.0.1', port: 0, token: TOKEN, maxRequestBytes: 1000, maxConcurrent: 1, ...relayQuiet() });
}

test('section 11: the two origins served at one address are refused at start, in development too', async () => {
  const one = { host: '127.0.0.1', port: 4310 };
  await assert.rejects(serve(withRelay, one, { ...one }), /the app origin and the sandbox origin must be two origins, in development too/);
});

test('section 11: a configuration that names one origin for the app and the sandbox is refused at start', async () => {
  const one = config({ kind: 'Browser', appOrigin: APP, sandboxOrigin: APP, modelAccess: { kind: 'local-key' } });
  await assert.rejects(serve(one, { host: '127.0.0.1', port: 4310 }, { host: '127.0.0.1', port: 4311 }), /the workspace realm must run on an origin of its own/);
});

test('24.4: a configuration that does not say how the browser reaches the model is refused at start: there is no default', async () => {
  const parsed = JSON.parse(withLocalKey) as { browser: { modelAccess?: unknown } };
  delete parsed.browser.modelAccess;
  await assert.rejects(serve(JSON.stringify(parsed), { host: '127.0.0.1', port: 4310 }, { host: '127.0.0.1', port: 4311 }), /modelAccess/);
});

test("the browser host's server refuses a configuration that is not for the browser", async () => {
  await assert.rejects(serve(notForBrowser, { host: '127.0.0.1', port: 4310 }, { host: '127.0.0.1', port: 4311 }), /this configuration is not for the browser host: browser\.kind must be "Browser"/);
});

test('24.4: the relay refuses to start for a configuration that does not use a relay', async () => {
  await assert.rejects(relay(relayFile({ kind: 'Browser', appOrigin: APP, sandboxOrigin: SANDBOX, modelAccess: { kind: 'local-key' } })), /this configuration does not use a relay: browser\.modelAccess\.kind must be "relay"/);
  await assert.rejects(relay(relayFile({ kind: 'NoBrowser' })), /this configuration does not use a relay/);
});

test("29.2: the relay takes a file with only its own sections, and refuses a session's whole configuration rather than reading part of it", async () => {
  await assert.rejects(relay(withRelay), /"roles" is not one of the egress, browser and server settings, and this file takes only those: egress, secrets, browser, server/);
  const extra = JSON.parse(relayWithRelay) as { [section: string]: unknown };
  extra['workingDirectory'] = '/workspace';
  await assert.rejects(relay(JSON.stringify(extra)), /"workingDirectory" is not one of the egress, browser and server settings/);
});

test('29.2, principle 3: every setting of the relay\'s own sections is required', async () => {
  for (const section of RELAY_SECTIONS) {
    const missing = JSON.parse(relayWithRelay) as { [section: string]: unknown };
    delete missing[section];
    await assert.rejects(relay(JSON.stringify(missing)), new RegExp(`configuration: \\$\\.${section}: expected a value, found nothing`), section);
  }
  const noBindings = JSON.parse(relayWithRelay) as { egress: { [key: string]: unknown } };
  delete noBindings.egress['bindings'];
  await assert.rejects(relay(JSON.stringify(noBindings)), /configuration: \$\.egress\.bindings: expected a value, found nothing/);
  // The checks the session's parser makes of these sections are made of the relay's file too.
  const unlisted = JSON.parse(relayWithRelay) as { secrets: { names: unknown[] } };
  unlisted.secrets.names = [];
  await assert.rejects(relay(JSON.stringify(unlisted)), /egress binding names secret "model-key", which the secret store does not list/);
});

test('24.4: the relay started by the command serves the app origin of its configuration, to callers with its token', async () => {
  const running = await startRelay({ configText: relayWithRelay, environment: {}, fetch: () => Promise.reject(new Error('no network in this test')), host: '127.0.0.1', port: 0, token: TOKEN, maxRequestBytes: 1000, maxConcurrent: 1, ...relayQuiet() });
  try {
    const call = (headers: { readonly [name: string]: string }): Promise<Response> => fetch(`http://127.0.0.1:${running.port}/relay/v1/egress`, { method: 'POST', headers, body: '{}' });
    assert.equal((await call({ origin: SANDBOX, authorization: `Bearer ${TOKEN}` })).status, 403);
    assert.equal((await call({ origin: APP })).status, 401);
    // With its origin and its token the caller is heard, and told that this body is not a call.
    assert.equal((await call({ origin: APP, authorization: `Bearer ${TOKEN}` })).status, 400);
  } finally {
    await running.close();
  }
});

test('principle 3: both commands refuse to start without every option, and say what they take', () => {
  const run = (script: string, args: readonly string[]): { status: number | null; stderr: string } => {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL(script, import.meta.url)), ...args], { encoding: 'utf8', env: {} });
    return { status: result.status, stderr: result.stderr };
  };
  const relayed = run('../../host-node/src/cli/cli.ts', ['relay', '--listen', '127.0.0.1:0']);
  assert.equal(relayed.status, 2);
  assert.match(relayed.stderr, /fwa relay --config <file> --listen <host>:<port> --token-env <variable>/);
  const served = run('../src/node/cli.ts', ['serve', '--config', 'x.json', '--session', 'main', '--app-listen', '127.0.0.1:4310']);
  assert.equal(served.status, 2);
  assert.match(served.stderr, /fwa-browser serve --config <file> --session <name>/);
});
