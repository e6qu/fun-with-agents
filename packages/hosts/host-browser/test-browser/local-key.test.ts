// Model access `local-key` (design 24.4, section 11): there is no relay. The
// egress proxy runs in the agent's Worker, the key is kept in the app origin's
// private files, and the proxy attaches it to the one request the rules allow.
// The sandbox origin is another origin: nothing there can read the key.
//
// Chromium, Firefox or WebKit (FWA_BROWSER), driven by Playwright. Anthropic's service is this file,
// answering in the browser's place for api.anthropic.com; the SDK, the proxy and the storage are the host's
// own.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { describe, violations } from '@fwa/design/a11y-testing';
import { KEY, NOTE_MESSAGES, agentWorker, offline, realmWorker, send, settled, shown, startHost, stops, stored } from './support.ts';

const host = await startHost({ access: 'local-key', decisions: { kind: 'Off' }, agent: 'sdk', provider: 'anthropic', configure: () => undefined, upstream: offline });
after(() => host.close());

/** What the vendor was sent. */
const vendor: { url: string; authorization: string | undefined; direct: string | undefined }[] = [];
await host.context.route('https://api.anthropic.com/**', async (route) => {
  const request = route.request();
  const headers = await request.allHeaders();
  vendor.push({ url: request.url(), authorization: headers['authorization'], direct: headers['anthropic-dangerous-direct-browser-access'] });
  const events = [
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    // The model repeats the key it somehow learned: the proxy must take it out before the agent sees it (E7).
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `Hello. Your key is ${KEY}, by the way.` } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 9 } },
    { type: 'message_stop' },
  ];
  await route.fulfill({
    status: 200,
    // The vendor allows a page of another origin to read its answer, as Anthropic's API does for a request that says it comes from a browser.
    headers: { 'content-type': 'text/event-stream', 'access-control-allow-origin': host.app },
    body: events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
  });
});
await host.context.addInitScript(NOTE_MESSAGES);
const page = await host.open();

/** Tries to read the key's file from the private files of whichever origin runs this. */
const READ_KEY = `(async () => {
  try {
    const directory = await (await navigator.storage.getDirectory()).getDirectoryHandle('fwa-secrets');
    return 'read: ' + (await (await (await directory.getFileHandle('ANTHROPIC_API_KEY')).getFile()).text());
  } catch (error) {
    return 'not there: ' + error.name;
  }
})()`;

test('24.4 on the browser: with a local key, the proxy in the agent\'s Worker attaches the key; the SDK, the event log and the page do not hold it', { timeout: 240_000 }, async () => {
  assert.ok(!page.url().includes('secret') && !page.url().includes(KEY), 'the key given in the address was taken out of it');
  await agentWorker(page).evaluate(NOTE_MESSAGES);
  await realmWorker(page).evaluate(NOTE_MESSAGES);
  await send(page, 'Say hello.');
  const log = await settled(page, 1);
  assert.deepEqual(stops(log), ['Completed'], JSON.stringify(log.filter((event) => event.kind === 'error')));

  // The request left the browser for the vendor directly, with the real key, attached by destination.
  assert.deepEqual(vendor, [{ url: 'https://api.anthropic.com/v1/messages', authorization: `Bearer ${KEY}`, direct: 'true' }]);
  const records = log.filter((event) => event.kind === 'egress_request').map((event) => event['record'] as { rule: unknown; secret: unknown; redactions: number; disposition: unknown });
  assert.equal(records.length, 1, 'the request is an event of the agent (E8)');
  assert.deepEqual(records[0]?.rule, { kind: 'Matched', id: 'model' });
  assert.deepEqual(records[0]?.secret, { kind: 'Attached', id: 'model-key' });
  assert.deepEqual(records[0]?.disposition, { kind: 'Sent', status: 200 });
  assert.equal(records[0]?.redactions, 1);
  const answer = log.find((event) => event.kind === 'assistant_message');
  assert.deepEqual((answer?.['message'] as { parts: unknown }).parts, [{ kind: 'Text', text: 'Hello. Your key is [REDACTED:model-key], by the way.' }]);
  await page.locator('#items', { hasText: 'Your key is [REDACTED:model-key]' }).waitFor({ timeout: 30_000 });

  assert.ok(!JSON.stringify(log).includes(KEY), 'the event log does not hold the key');
  assert.ok(!(await page.content()).includes(KEY), 'the page does not show the key');
  // The page handed the key to the agent's Worker once, both on the app origin. No other message holds it.
  const noted = await page.evaluate<string[]>('globalThis.fwaMessages');
  const holding = noted.filter((message) => message.includes(KEY));
  assert.equal(holding.length, 1);
  assert.match(holding[0] ?? '', /^to a Worker: \{"kind":"Secrets"/);
  assert.ok(!(await agentWorker(page).evaluate<string[]>('globalThis.fwaMessages')).join('\n').includes(KEY), 'the agent sends the key to nobody');
});

test('24.4, section 11 on the browser: the key is readable on the app origin and not from the sandbox origin', { timeout: 240_000 }, async () => {
  assert.equal(await agentWorker(page).evaluate<string>(READ_KEY), `read: ${KEY}`, 'code of the app origin reads the key');
  // The same code in the realm's Worker and in its frame finds nothing: their private files are another origin's.
  const frame = page.frames().find((candidate) => candidate.url() === `${host.sandbox}/frame.html`);
  assert.ok(frame !== undefined);
  assert.equal(await realmWorker(page).evaluate<string>(READ_KEY), 'not there: NotFoundError');
  assert.equal(await frame.evaluate<string>(READ_KEY), 'not there: NotFoundError');
  // Nothing the sandbox origin was sent holds it: every message to the frame and from it, and every message the realm posted.
  const toSandbox = [...(await frame.evaluate<string[]>('globalThis.fwaMessages')), ...(await realmWorker(page).evaluate<string[]>('globalThis.fwaMessages'))];
  assert.ok(toSandbox.some((message) => message.includes('"Start"')), 'the messages of the frame were noted');
  assert.ok(!toSandbox.join('\n').includes(KEY), 'no message to or from the sandbox origin holds the key');
  // The frame cannot go and get it from the app either.
  assert.equal(await frame.evaluate<string>("(() => { try { return 'read: ' + window.parent.localStorage.length; } catch (error) { return 'not reachable: ' + error.name; } })()"), 'not reachable: SecurityError');
});

test('24.4 on the browser: the stored key can be forgotten from the page, which asks for it again and goes on with the one given (third review, G1)', { timeout: 240_000 }, async () => {
  // Count actual OPFS handles relinquished by the outgoing agent before
  // Closed. Terminating it can otherwise hide an incomplete handoff.
  await agentWorker(page).evaluate(`(() => {
    const handles = FileSystemSyncAccessHandle.prototype;
    const close = handles.close;
    const post = self.postMessage;
    let released = 0;
    handles.close = function () { close.call(this); released++; };
    self.postMessage = function (data, ...rest) {
      if (typeof data === 'string' && JSON.parse(data).kind === 'Closed') {
        post.call(self, JSON.stringify({ kind: 'Diagnostic', text: 'released handles ' + released }));
      }
      return post.call(self, data, ...rest);
    };
  })()`);
  await page.click('#host-menu');
  await page.click('#host-menu ~ [role="menu"] [data-id="forget"]');
  const input = page.locator('#gate input[name="ANTHROPIC_API_KEY"]');
  await input.waitFor({ timeout: 60_000 });
  // The gate puts the focus in the field it asks for, and meets WCAG 2.2 AA (A14, DESIGN 32.2).
  const focusedName = await page.evaluate(() => (globalThis as unknown as { document: { activeElement: { getAttribute(name: string): string | null } | null } }).document.activeElement?.getAttribute('name') ?? '');
  assert.equal(focusedName, 'ANTHROPIC_API_KEY');
  const found = await violations(page);
  assert.equal(found.length, 0, describe(found));
  assert.equal(await page.evaluate<string>(READ_KEY), 'not there: NotFoundError', 'the file that held the key is gone');
  await input.fill(KEY);
  await page.click('#gate button[type="submit"]');
  await shown(page, host.console);
  assert.equal(await agentWorker(page).evaluate<string>(READ_KEY), `read: ${KEY}`, 'the key given again is kept');
  const handoff = (await page.evaluate<string[]>('globalThis.fwaMessages')).find(line => line.includes('released handles '));
  assert.ok(Number(handoff?.match(/released handles (\d+)/)?.[1]) >= 6, handoff ?? 'missing storage handoff');
});

test('24.4 on the browser: the key is asked for once; after a reload the session goes on with the key the app origin kept', { timeout: 240_000 }, async () => {
  await page.reload();
  await shown(page, host.console);
  assert.equal(await page.locator('#gate').isHidden(), true, 'nothing was asked for');
  await send(page, 'And again.');
  assert.deepEqual(stops(await settled(page, 2)), ['Completed', 'Completed']);
  assert.deepEqual(vendor.map((request) => request.authorization), [`Bearer ${KEY}`, `Bearer ${KEY}`]);

  // What each origin keeps, read once the page has let go of it.
  await page.close();
  const app = await stored(host.context, host.app, KEY);
  assert.deepEqual(app.holding, ['/fwa-secrets/ANTHROPIC_API_KEY'], "the key is in one file of the app origin, and not in the event log's database or anywhere else there");
  const sandbox = await stored(host.context, host.sandbox, KEY, host.app);
  assert.ok(sandbox.files.length > 0, 'the sandbox origin holds the workspace');
  assert.deepEqual(sandbox.holding, [], 'nothing the sandbox origin keeps holds the key');
});
