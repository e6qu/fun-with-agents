// The demo (DESIGN 32.4, 7.3, 24.4): the browser host as static files, built
// as `pnpm run demo:build` builds it and served under a base path with no
// header of its own, as GitHub Pages serves it. Chromium, driven by
// Playwright.
//
// With the demo agent a whole turn runs, with no key and no request beyond
// the site. With a key, Anthropic's service is this file, answering in the
// browser's place for api.anthropic.com; the SDK, the egress proxy and the
// storage are the host's own. The key is kept in the agent's memory unless
// the visitor asks for it to be remembered.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Page } from 'playwright';
import { DEMO_DONE } from '../src/web/demo/script.ts';
import { BASE_PATH, demoShown, serveDemo } from './demo-support.ts';
import { KEY, send, stored } from './support.ts';

const demo = await serveDemo();
after(() => demo.close());

/** What the vendor was sent. */
const vendor: { url: string; authorization: string | undefined; direct: string | undefined }[] = [];
await demo.context.route('https://api.anthropic.com/**', async (route) => {
  const request = route.request();
  const headers = await request.allHeaders();
  vendor.push({ url: request.url(), authorization: headers['authorization'], direct: headers['anthropic-dangerous-direct-browser-access'] });
  const events = [
    { type: 'message_start', message: { id: `msg_${vendor.length}`, type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `Hello from the fake vendor, answer ${vendor.length}.` } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 9 } },
    { type: 'message_stop' },
  ];
  await route.fulfill({
    status: 200,
    headers: { 'content-type': 'text/event-stream', 'access-control-allow-origin': demo.origin },
    body: events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
  });
});

function said(page: Page): string[] {
  return [...demo.console, `the page is at ${page.url()}`];
}

async function startWithKey(remember: boolean): Promise<Page> {
  const page = await demo.open();
  await page.check('#demo-mode-key');
  await page.selectOption('#demo-vendor', 'claude');
  await page.fill('#demo-key-input', KEY);
  if (remember) await page.check('#demo-remember');
  await page.click('#gate button[type="submit"]');
  await demoShown(page, said(page));
  return page;
}

test('32.4: the demo agent runs a turn to its end from the static files, under the base path, with no key and nothing beyond the site', { timeout: 300_000 }, async () => {
  const page = await demo.open();
  assert.equal(await page.isChecked('#demo-mode-scripted'), true, 'the demo agent is the first choice');
  await page.click('#gate button[type="submit"]');
  await demoShown(page, said(page));
  assert.match(await page.locator('#demo-scripted-label').innerText(), /not a real model/);
  await send(page, 'Show me what you can do.');
  await page.locator('#items', { hasText: DEMO_DONE }).waitFor({ timeout: 180_000 });
  // The program was written, run, changed and run again, with the shell beside the second run in the same
  // reply: the terminal view shows all three runs, in order, each with what it wrote.
  await page.click('#tab-terminal');
  await page.locator('#terminal-screen', { hasText: 'wc -l hello.py' }).waitFor({ timeout: 30_000 });
  const runs = await page.locator('#terminal-screen .run').allInnerTexts();
  assert.equal(runs.length, 3, `three runs: ${JSON.stringify(runs)}`);
  assert.match(runs[0] ?? '', /Hello, browser!\n/);
  assert.match(runs[1] ?? '', /Hello, browser! \(7 letters\)/);
  assert.match(runs[2] ?? '', /3:\s+return f"Hello, \{name\}! \(\{len\(name\)\} letters\)"/);
  assert.ok(demo.asked.every((path) => path.startsWith(BASE_PATH) || path.startsWith('/fwa-test-')), `every file was asked for under the base path: ${demo.asked.filter((path) => !path.startsWith(BASE_PATH)).join(', ')}`);
  assert.deepEqual(vendor, [], 'no model was called');
  assert.deepEqual(demo.problems, []);
  await page.close();
});

test('24.4 on the demo: a key given for the session goes from the browser to the vendor only, and is kept nowhere', { timeout: 300_000 }, async () => {
  const page = await startWithKey(false);
  assert.ok(!page.url().includes(KEY), 'the key is not in the address');
  await send(page, 'Say hello.');
  await page.locator('#items', { hasText: 'Hello from the fake vendor, answer 1.' }).waitFor({ timeout: 120_000 });
  assert.deepEqual(vendor, [{ url: 'https://api.anthropic.com/v1/messages', authorization: `Bearer ${KEY}`, direct: 'true' }]);
  assert.ok(!(await page.content()).includes(KEY), 'the page does not show the key');
  await page.close();
  // Neither the event log nor any other file of the origin holds it, and nothing else is kept.
  const kept = await stored(demo.context, demo.origin, KEY);
  assert.ok(kept.files.some((file) => file.startsWith('/fwa-agent/')), 'the agent kept its log in the origin');
  assert.deepEqual(kept.holding, [], 'nothing the origin keeps holds the key');
  assert.deepEqual(kept.other, []);
  assert.deepEqual(demo.problems, []);
});

test('24.4 on the demo: a key the visitor asks to be remembered is kept in the one place the host keeps keys, and used again', { timeout: 300_000 }, async () => {
  const first = await startWithKey(true);
  await send(first, 'Say hello.');
  await first.locator('#items', { hasText: 'Hello from the fake vendor, answer 2.' }).waitFor({ timeout: 120_000 });
  await first.close();
  const kept = await stored(demo.context, demo.origin, KEY);
  assert.deepEqual(kept.holding, ['/fwa-secrets/ANTHROPIC_API_KEY']);

  // The next visit says a key is remembered, starts with the field left empty, and begins a new session.
  const again = await demo.open();
  await again.check('#demo-mode-key');
  await again.locator('#demo-key-status', { hasText: 'is remembered on this device' }).waitFor();
  await again.click('#gate button[type="submit"]');
  await demoShown(again, said(again));
  await send(again, 'Say hello again.');
  await again.locator('#items', { hasText: 'Hello from the fake vendor, answer 3.' }).waitFor({ timeout: 120_000 });
  assert.equal(await again.locator('#items', { hasText: 'answer 2.' }).count(), 0, 'the session of the earlier visit is gone');
  assert.deepEqual(
    vendor.slice(1).map((request) => request.authorization),
    [`Bearer ${KEY}`, `Bearer ${KEY}`],
  );
  await again.close();

  // Forgetting it from the chooser removes the file.
  const last = await demo.open();
  await last.check('#demo-mode-key');
  await last.click('#demo-forget');
  await last.locator('#demo-key-status', { hasText: 'was forgotten' }).waitFor();
  await last.close();
  assert.deepEqual((await stored(demo.context, demo.origin, KEY)).holding, []);
  assert.deepEqual(demo.problems, []);
});
