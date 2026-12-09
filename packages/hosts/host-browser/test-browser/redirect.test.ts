// A redirect with model access `local-key` (design 24.4, E5): the egress proxy
// runs in the agent's Worker, and a browser does not show a page where a
// redirect goes. So a redirect cannot be checked hop by hop against the rules,
// and it is not followed: the request fails, saying why, and the place it
// pointed to is not asked, even when the rules allow it.
//
// Chromium, Firefox or WebKit (FWA_BROWSER), driven by Playwright. The model is scripted; the two hosts are this
// file, answering in the browser's place.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { call, reply, say } from '@fwa/evals';
import { engineName } from './engine.ts';
import { agentWorker, offline, send, settled, startHost, stops, toolResults } from './support.ts';
import type { TestHooks } from './web/hooks.ts';

const host = await startHost({
  access: 'local-key',
  decisions: { kind: 'Off' },
  agent: 'scripted',
  provider: 'anthropic',
  configure: (config) => {
    config['egress'].rules.push(
      { id: 'moved', roles: ['lead'], host: 'moved.example.org', methods: ['GET'], pathPrefix: '/' },
      { id: 'target', roles: ['lead'], host: 'target.example.org', methods: ['GET'], pathPrefix: '/' },
    );
  },
  upstream: offline,
});
after(() => host.close());

/** What each host was asked for. */
const asked: string[] = [];
await host.context.route('https://moved.example.org/**', async (route) => {
  asked.push(route.request().url());
  await route.fulfill({ status: 302, headers: { location: 'https://target.example.org/landed', 'access-control-allow-origin': host.app } });
});
await host.context.route('https://target.example.org/**', async (route) => {
  asked.push(route.request().url());
  await route.fulfill({ status: 200, headers: { 'content-type': 'text/plain', 'access-control-allow-origin': host.app }, body: 'landed' });
});
const page = await host.open();

// Playwright's WebKit refuses to fulfil a route with a redirect status, so the request never ends. See STATUS.
const webkitSkip = engineName === 'webkit' ? 'in WebKit as Playwright drives it, a route cannot answer with a redirect, so the fetch never ends (see STATUS)' : false;

const requestCount = (): Promise<number> => agentWorker(page).evaluate(() => (globalThis as unknown as { fwaTest: TestHooks }).fwaTest.requestCount());

test('24.4, E5 on the browser: with a local key, a redirect is not followed; the request fails saying why, and its target is not asked', { timeout: 180_000, skip: webkitSkip }, async () => {
  const first = await requestCount();
  await send(page, JSON.stringify([reply(call('f1', 'web_fetch', { url: 'https://moved.example.org/start' })), reply(say('Tried.'))]));
  const log = await settled(page, 1);
  assert.deepEqual(stops(log), ['Completed']);
  const told = (await toolResults(page, first + 1))[0] ?? '';
  assert.match(told, /^Error: .*redirect/is, `the model is told the request was redirected: ${told}`);
  assert.deepEqual(asked, ['https://moved.example.org/start'], 'the place the redirect points to is never asked');
});
