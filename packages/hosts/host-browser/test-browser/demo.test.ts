// The demo (DESIGN 32.4, 7.3, 24.4): the browser host as static files, built
// as `pnpm run demo:build` builds it and served under a base path with no
// header of its own, as GitHub Pages serves it. Chromium, Firefox or
// WebKit (FWA_BROWSER), driven by Playwright.
//
// With the demo agent a whole turn runs, with no key and no request beyond
// the site, and a reload continues the session. With a key, Anthropic's
// service is this file, answering in the browser's place for
// api.anthropic.com; the SDK, the egress proxy and the storage are the host's
// own. The key is kept in the agent's memory unless the visitor asks for it to
// be remembered. "Clear data" removes what the demo stored, and only
// that: the origin is shared with other sites.
//
// The OpenAI mode is tested the same way, with api.openai.com answered here too.
//
// The tests share one browser, as a visitor's visits do. Each starts by
// clearing what the one before stored.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Page } from 'playwright';
import { DEMO_DONE, DEMO_PROGRAM } from '../src/web/demo/script.ts';
import { BASE_PATH, agentRuns, clearIfStored, demoShown, serveDemo } from './demo-support.ts';
import { KEY, send, stored } from './support.ts';

const demo = await serveDemo();
after(() => demo.close());

const WORKSPACE_ID = 'wrkspc_01FakeWorkspaceForTheTest';

/** What a function run in the page uses of it. The page's policy runs no text as a script, so a function is passed. */
interface InPage {
  readonly document: {
    querySelectorAll(selector: string): { readonly length: number };
    querySelector(selector: string): { readonly textContent: string | null } | null;
  };
}

/** A page whose polite live regions are listened to, and what they said, in order. */
interface Listened {
  fwaSaid: string[];
  readonly document: {
    readonly body: unknown;
    querySelectorAll(selector: string): Iterable<{ readonly textContent: string | null }>;
  };
  readonly MutationObserver: new (callback: () => void) => { observe(target: unknown, options: { readonly subtree: boolean; readonly childList: boolean; readonly characterData: boolean }): void };
}

/** What the vendor was sent. */
const vendor: { url: string; authorization: string | undefined; direct: string | undefined; workspace: string | undefined }[] = [];
await demo.context.route('https://api.anthropic.com/**', async (route) => {
  const request = route.request();
  const headers = await request.allHeaders();
  vendor.push({ url: request.url(), authorization: headers['authorization'], direct: headers['anthropic-dangerous-direct-browser-access'], workspace: headers['anthropic-workspace-id'] });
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

/** What OpenAI was sent. */
const openai: { url: string; authorization: string | undefined; direct: string | undefined }[] = [];
await demo.context.route('https://api.openai.com/**', async (route) => {
  const request = route.request();
  const headers = await request.allHeaders();
  openai.push({ url: request.url(), authorization: headers['authorization'], direct: headers['anthropic-dangerous-direct-browser-access'] });
  const text = `Hello from the fake OpenAI, answer ${openai.length}.`;
  const finished = {
    id: `resp_${openai.length}`,
    object: 'response',
    created_at: 1,
    status: 'completed',
    model: 'gpt-test',
    output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }],
    usage: { input_tokens: 20, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens: 9, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 29 },
    error: null,
    incomplete_details: null,
  };
  // What OpenAI's Responses API streams for a reply of one text.
  const events = [
    { type: 'response.created', sequence_number: 0, response: { ...finished, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', sequence_number: 2, output_index: 0, content_index: 0, item_id: 'msg_1', part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', sequence_number: 3, output_index: 0, content_index: 0, item_id: 'msg_1', delta: text },
    { type: 'response.completed', sequence_number: 4, response: finished },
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

/** Removes what the demo stored, as a visitor does: "Clear data", then the dialog's Clear. */
async function clearStored(page: Page): Promise<void> {
  await page.click('#demo-clear');
  await page.click('dialog.fwa-dialog button[data-value="clear"]');
  await page.locator('#demo-notice', { hasText: 'Stored data cleared' }).waitFor({ timeout: 30_000 });
}

/** The key's fields, once the saved key has been looked for. */
async function keyFieldsRead(page: Page): Promise<void> {
  await page.locator('#demo-key-fields:not([hidden]):not([aria-busy])').waitFor();
}

/** Runs `script` in a page of the demo's origin that runs nothing of the demo, as another site of the origin would. */
async function inOrigin(script: string): Promise<void> {
  const probe = await demo.context.newPage();
  try {
    await probe.goto(`${demo.origin}/fwa-test-nothing-here`);
    await probe.evaluate(script);
  } finally {
    await probe.close();
  }
}

/** The demo's chooser, with nothing stored. A page a failed test left open would hold its session, so none is left. */
async function freshChooser(): Promise<Page> {
  await demo.closePages();
  const page = await demo.open();
  await clearIfStored(page);
  return page;
}

async function startWithKey(remember: boolean, workspace: string): Promise<Page> {
  const page = await freshChooser();
  await page.check('#demo-mode-key');
  await page.selectOption('#demo-vendor', 'claude');
  await keyFieldsRead(page);
  await page.fill('#demo-key-input', KEY);
  if (workspace !== '') {
    // The workspace ID is in a disclosure, closed unless an ID is remembered.
    if (!(await page.isVisible('#demo-workspace-input'))) await page.click('#demo-workspace-field summary');
    await page.fill('#demo-workspace-input', workspace);
  }
  if (remember) await page.check('#demo-remember');
  await page.click('#gate button[type="submit"]');
  await demoShown(page, said(page));
  return page;
}

/** Sends a message and waits for the fake vendor's answer to it. */
async function sayHello(page: Page, text: string): Promise<number> {
  const answer = vendor.length + 1;
  await send(page, text);
  await page.locator('#items', { hasText: `Hello from the fake vendor, answer ${answer}.` }).waitFor({ timeout: 120_000 });
  return answer;
}

test('32.4: the demo agent runs a turn to its end from the static files, under the base path, with no key and nothing beyond the site', { timeout: 300_000 }, async () => {
  const page = await freshChooser();
  assert.equal(await page.isChecked('#demo-mode-scripted'), true, 'the demo agent is the first choice');
  await page.click('#gate button[type="submit"]');
  await demoShown(page, said(page));
  // The session's top bar says the model is scripted, and offers Clear data.
  assert.match(await page.locator('#app > header #demo-scripted-label').innerText(), /^Scripted$/);
  assert.equal(await page.isVisible('#app > header #demo-clear'), true);
  await send(page, 'Show me what you can do.');
  await page.locator('#items', { hasText: DEMO_DONE }).waitFor({ timeout: 180_000 });
  // The program was written, run, changed and run again, with the shell beside the second run in the same
  // reply: the panel shows all three runs, in order, each with what it wrote.
  const runs = await agentRuns(page);
  assert.equal(runs.length, 3, `three runs: ${JSON.stringify(runs)}`);
  assert.match(runs[0] ?? '', /Hello, browser!\n/);
  assert.match(runs[1] ?? '', /Hello, browser! \(7 letters\)/);
  assert.match(runs[2] ?? '', /3:\s+return f"Hello, \{name\}! \(\{len\(name\)\} letters\)"/);
  // Review's Changes are the turn's net change: hello.py was written, then edited, and is one new file.
  const lines = DEMO_PROGRAM.content.split('\n').length - 1;
  await page.locator('#right #review-changes .fwa-section-meta', { hasText: `1 · +${lines} −0` }).waitFor({ timeout: 30_000 });
  // Review's Plan draws the plan by stage: the reader, the agent's own change, then the reviewer, all done.
  await page.locator('#right #review-plan .fwa-section-meta', { hasText: '3/3' }).waitFor({ timeout: 30_000 });
  const stages = await page.locator('#right #review-plan .plan-stage').evaluateAll((items) => items.map((item) => [...item.querySelectorAll('[data-task]')].map((row) => row.getAttribute('data-task')).join(',')));
  assert.deepEqual(stages, ['read-1', 'edit-1', 'check-1']);
  // The memory index the agent reads first does not exist yet: nothing remembered, not a failed step.
  assert.doesNotMatch(await page.locator('#items .fwa-tool-line', { hasText: 'MEMORY.md' }).innerText(), /failed/i);
  assert.ok(demo.asked.every((path) => path.startsWith(BASE_PATH) || path.startsWith('/fwa-test-')), `every file was asked for under the base path: ${demo.asked.filter((path) => !path.startsWith(BASE_PATH)).join(', ')}`);
  assert.deepEqual(vendor, [], 'no model was called');
  assert.deepEqual(demo.problems, []);
  await page.close();
});

test('32.4, 32.2, UI3: on a phone 390 pixels wide, after a turn of the demo agent the conversation is shown with room to read it, the composer stays in view, and only the turn\'s start and end were read out', { timeout: 300_000 }, async () => {
  const page = await freshChooser();
  await page.setViewportSize({ width: 390, height: 800 });
  await page.click('#gate button[type="submit"]');
  await demoShown(page, said(page));
  // What the polite live regions say during the turn: its start and its end, not each reply (32.2).
  await page.evaluate(() => {
    const window = globalThis as unknown as Listened;
    window.fwaSaid = [];
    const observer = new window.MutationObserver(() => {
      for (const region of window.document.querySelectorAll('[aria-live="polite"]')) {
        const text = (region.textContent ?? '').trim();
        if (text !== '' && window.fwaSaid.at(-1) !== text) window.fwaSaid.push(text);
      }
    });
    observer.observe(window.document.body, { subtree: true, childList: true, characterData: true });
  });
  await send(page, 'Show me what you can do.');
  const done = page.locator('#items', { hasText: DEMO_DONE });
  await done.waitFor({ timeout: 180_000 });
  await page.locator('#working').waitFor({ state: 'hidden', timeout: 60_000 });
  const ended = (await page.locator('#items .stopped').last().innerText()).trim();
  // The announcer empties its region and says the words a moment later, so that the same words are read again: wait for them.
  await page.waitForFunction((end) => (globalThis as unknown as Listened).fwaSaid.at(-1) === end, ended, { timeout: 10_000 }).catch(() => undefined);
  const spoken = await page.evaluate(() => (globalThis as unknown as Listened).fwaSaid);
  assert.deepEqual(spoken, ['Message sent', 'Working', ended], 'the message sent, the start of the turn and its end, and none of the replies as they came');
  assert.equal(await page.isVisible('#chat-scroll'), true);
  for (const part of ['#centre', '#chat-scroll']) {
    const box = await page.locator(part).boundingBox();
    assert.ok(box !== null && box.height > 200, `${part} has room to read in: ${JSON.stringify(box)}`);
  }
  // The end of the conversation is reached, with the composer still in the window.
  await page.locator('#items > *').last().scrollIntoViewIfNeeded();
  const last = await page.locator('#items > *').last().boundingBox();
  const composer = await page.locator('#composer').boundingBox();
  assert.ok(last !== null && last.height > 0 && last.y < 800, `the last item is in the window: ${JSON.stringify(last)}`);
  assert.ok(composer !== null && composer.y >= 0 && composer.y + composer.height <= 800 + 1, `the composer is in the window: ${JSON.stringify(composer)}`);
  const overflow = await page.evaluate<number>('document.documentElement.scrollWidth - document.documentElement.clientWidth');
  assert.equal(overflow, 0, 'the page does not scroll sideways');
  assert.deepEqual(demo.problems, []);
  await page.close();
});

test('32.4, K1, UI3: after a turn of the demo agent, a reload shows the same conversation and files, and the next turn, typed with Shift+Enter and sent with Enter, goes on from them', { timeout: 420_000 }, async () => {
  const page = await freshChooser();
  await page.click('#gate button[type="submit"]');
  await demoShown(page, said(page));
  await send(page, 'Show me what you can do.');
  await page.locator('#items', { hasText: DEMO_DONE }).waitFor({ timeout: 180_000 });
  await page.reload();
  // Nothing is asked: the stored session is continued with the demo agent.
  await demoShown(page, said(page));
  await page.locator('#items', { hasText: DEMO_DONE }).waitFor({ timeout: 60_000 });
  assert.equal(await page.isVisible('#app > header #demo-clear'), true, 'Clear data is offered: the session is stored');
  await page.click('#strip-files');
  await page.waitForSelector(`#view-files .entry-name:text-is("${DEMO_PROGRAM.path}")`, { timeout: 60_000 });
  await page.click(`#view-files .entry:has(.entry-name:text-is("${DEMO_PROGRAM.path}"))`);
  await page.locator('.centre-panel:not([hidden]) .file-content', { hasText: DEMO_PROGRAM.after }).waitFor({ timeout: 30_000 });
  // The second turn is the visitor's second message of the same conversation, typed: Shift+Enter starts a new line, Enter sends.
  await page.click('#tab-chat');
  await page.fill('#input', 'Once');
  await page.focus('#input');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('more.');
  assert.equal(await page.inputValue('#input'), 'Once\nmore.', 'Shift+Enter starts a new line and sends nothing');
  await page.keyboard.press('Enter');
  await page.waitForFunction((done) => ((globalThis as unknown as InPage).document.querySelector('#items')?.textContent ?? '').split(done).length === 3, DEMO_DONE, { timeout: 180_000 });
  assert.equal(await page.locator('#items', { hasText: 'Show me what you can do.' }).count(), 1);
  await page.locator('#items .stopped').nth(1).waitFor({ timeout: 60_000 });
  assert.equal((await agentRuns(page)).length, 6, 'the panel holds the runs of both turns');
  assert.deepEqual(demo.problems, []);
  await page.close();
});

test('24.4 on the demo: a key given for the session goes from the browser to the vendor only, and is kept nowhere', { timeout: 300_000 }, async () => {
  const page = await startWithKey(false, '');
  assert.ok(!page.url().includes(KEY), 'the key is not in the address');
  const answer = await sayHello(page, 'Say hello.');
  assert.deepEqual(vendor[answer - 1], { url: 'https://api.anthropic.com/v1/messages', authorization: `Bearer ${KEY}`, direct: 'true', workspace: undefined });
  assert.ok(!(await page.content()).includes(KEY), 'the page does not show the key');
  await page.close();
  // Neither the event log, the stored workspace nor anything else of the origin holds it.
  const kept = await stored(demo.context, demo.origin, KEY);
  assert.ok(kept.files.some((file) => file.startsWith('/fwa-agent/')), 'the agent kept its log in the origin');
  assert.deepEqual(kept.holding, [], 'nothing the origin keeps holds the key');
  // Beside the log, the demo keeps the list of sessions, the session's record and its workspace, and nothing else.
  const local = kept.other.filter((entry) => entry.startsWith('localStorage '));
  assert.deepEqual(kept.other.filter((entry) => !local.includes(entry)), ['indexedDB fwa-demo'], JSON.stringify(kept.other));
  assert.deepEqual(local.map((entry) => entry.slice(0, entry.indexOf('='))).sort(), ['localStorage fwa-demo.home', 'localStorage fwa-demo.session'], JSON.stringify(kept.other));
  const record = local.find((entry) => entry.startsWith('localStorage fwa-demo.session='));
  assert.match(record ?? '', /^localStorage fwa-demo\.session=\{.*"agent":"claude"/);
  assert.match(record ?? '', /"workspace":\{"kind":"Stored"\}/);
  // The next visit cannot continue the session without the key, and asks for it again.
  const again = await demo.open();
  await again.locator('#demo-resume', { hasText: 'Resume with your key' }).waitFor();
  assert.equal(await again.locator('#gate button[type="submit"]').innerText(), 'Continue');
  assert.equal(await again.isChecked('#demo-mode-key'), true);
  assert.equal(await again.isDisabled('#demo-mode-scripted'), true);
  await again.fill('#demo-key-input', KEY);
  await again.click('#gate button[type="submit"]');
  await demoShown(again, said(again));
  await again.locator('#items', { hasText: `answer ${answer}.` }).waitFor({ timeout: 60_000 });
  await again.close();
  assert.deepEqual(demo.problems, []);
});

test("24.4 on the demo: with an OpenAI key, the session talks to OpenAI's Responses API, the key goes to it only, and no other vendor is asked", { timeout: 300_000 }, async () => {
  const page = await freshChooser();
  await page.check('#demo-mode-key');
  await page.selectOption('#demo-vendor', 'openai');
  await keyFieldsRead(page);
  // A workspace ID is Anthropic's: the field is not offered for OpenAI.
  assert.equal(await page.isVisible('#demo-workspace-field'), false);
  await page.fill('#demo-key-input', KEY);
  await page.click('#gate button[type="submit"]');
  await demoShown(page, said(page));
  const before = vendor.length;
  const answer = openai.length + 1;
  await send(page, 'Say hello.');
  await page.locator('#items', { hasText: `Hello from the fake OpenAI, answer ${answer}.` }).waitFor({ timeout: 120_000 });
  assert.deepEqual(openai[answer - 1], { url: 'https://api.openai.com/v1/responses', authorization: `Bearer ${KEY}`, direct: undefined });
  assert.equal(vendor.length, before, 'Anthropic was not asked');
  await page.close();
  const kept = await stored(demo.context, demo.origin, KEY);
  assert.deepEqual(kept.holding, [], 'nothing the origin keeps holds the key');
  const record = kept.other.find((entry) => entry.startsWith('localStorage fwa-demo.session='));
  assert.match(record ?? '', /"agent":"openai"/);
  assert.deepEqual(demo.problems, []);
});

test('24.4 on the demo: a key the visitor asks to be remembered is kept in the one place the host keeps keys, and used again', { timeout: 300_000 }, async () => {
  const first = await startWithKey(true, '');
  const answer = await sayHello(first, 'Say hello.');
  await first.close();
  const kept = await stored(demo.context, demo.origin, KEY);
  assert.deepEqual(kept.holding, ['/fwa-secrets/ANTHROPIC_API_KEY']);

  // The next visit continues the session with the remembered key, asking nothing.
  const again = await demo.open();
  await demoShown(again, said(again));
  await again.locator('#items', { hasText: `answer ${answer}.` }).waitFor({ timeout: 60_000 });
  const next = await sayHello(again, 'Say hello again.');
  assert.deepEqual(
    vendor.slice(answer - 1, next).map((request) => request.authorization),
    [`Bearer ${KEY}`, `Bearer ${KEY}`],
  );
  await again.close();

  // A session that is not whole is never continued: with its record gone, the next visit deletes the rest and says so.
  await inOrigin(`localStorage.removeItem('fwa-demo.session')`);
  const last = await demo.open();
  await last.locator('#demo-notice', { hasText: "Earlier session couldn't resume: its record is missing" }).waitFor();
  // The key is still remembered, and forgetting it from the chooser removes the file.
  await last.check('#demo-mode-key');
  await keyFieldsRead(last);
  assert.equal(await last.getAttribute('#demo-key-input', 'placeholder'), 'Using the saved key');
  await last.click('#demo-forget');
  await last.locator('#demo-key-status', { hasText: 'Key forgotten' }).waitFor();
  await keyFieldsRead(last);
  assert.equal(await last.isVisible('#demo-forget'), false, 'nothing is left to forget');
  assert.equal(await last.getAttribute('#demo-key-input', 'placeholder'), '');
  await last.close();
  const left = await stored(demo.context, demo.origin, KEY);
  assert.deepEqual(left.holding, []);
  assert.ok(!left.files.some((file) => file.startsWith('/fwa-agent/')), 'the log of the session that was not whole is gone');
  assert.deepEqual(left.other, []);
  assert.deepEqual(demo.problems, []);
});

test('24.4 on the demo: a workspace ID given with a Claude key reaches the vendor in its header, and none is sent when none is given', { timeout: 300_000 }, async () => {
  const withId = await startWithKey(false, WORKSPACE_ID);
  const answer = await sayHello(withId, 'Say hello.');
  assert.equal(vendor[answer - 1]?.workspace, WORKSPACE_ID);
  assert.equal(vendor[answer - 1]?.authorization, `Bearer ${KEY}`);
  assert.ok(!withId.url().includes(WORKSPACE_ID), 'the page address does not hold it');
  await withId.close();
  const without = await startWithKey(false, '');
  const second = await sayHello(without, 'Say hello.');
  assert.equal(vendor[second - 1]?.workspace, undefined);
  await without.close();
  assert.deepEqual(demo.problems, []);
});

test('24.4, 32.4: "Clear data" removes the session, the remembered key and its workspace ID, and nothing the demo did not store; the next visit is a new session', { timeout: 300_000 }, async () => {
  const page = await startWithKey(true, WORKSPACE_ID);
  await sayHello(page, 'Say hello.');
  // What other sites of the same origin keep, and the theme the design system keeps for every page of the site.
  await inOrigin(`(async () => {
    localStorage.setItem('fwa.theme', 'dark');
    localStorage.setItem('another-site.setting', 'kept');
    await new Promise((resolve) => { const opening = indexedDB.open('another-site'); opening.onsuccess = () => { opening.result.close(); resolve(); }; });
    await (await navigator.storage.getDirectory()).getFileHandle('another-site.txt', { create: true });
  })()`);
  const before = await stored(demo.context, demo.origin, KEY);
  assert.deepEqual(before.holding, ['/fwa-secrets/ANTHROPIC_API_KEY']);
  assert.ok(before.other.includes(`localStorage fwa-demo.workspace-id=${WORKSPACE_ID}`), JSON.stringify(before.other));

  // The dialog says what goes, and Cancel keeps it all.
  await page.click('#demo-clear');
  const dialog = page.locator('dialog.fwa-dialog');
  assert.match(await dialog.innerText(), /Deletes every session, saved key and setting/);
  await dialog.locator('button[data-value="cancel"]').click();
  assert.equal(await page.isVisible('#app'), true, 'the session goes on');
  await clearStored(page);
  assert.equal(await page.isVisible('#demo-mode-scripted'), true, 'the choice of a new start is shown');
  await page.close();

  const after = await stored(demo.context, demo.origin, KEY);
  assert.deepEqual(after.files, ['/another-site.txt']);
  assert.deepEqual(after.other.sort(), ['indexedDB another-site', 'localStorage another-site.setting=kept', 'localStorage fwa.theme=dark']);
  assert.deepEqual(after.holding, []);

  // The next visit finds nothing to continue.
  const next = await demo.open();
  assert.equal(await next.isChecked('#demo-mode-scripted'), true);
  assert.equal(await next.locator('#demo-notice, #demo-resume').count(), 0, 'nothing of an earlier session is spoken of');
  await next.check('#demo-mode-key');
  await keyFieldsRead(next);
  assert.equal(await next.isVisible('#demo-forget'), false, 'no key is saved');
  assert.equal(await next.getAttribute('#demo-key-input', 'placeholder'), '');
  assert.equal(await next.inputValue('#demo-workspace-input'), '');
  await inOrigin(`(async () => {
    localStorage.removeItem('fwa.theme');
    localStorage.removeItem('another-site.setting');
    indexedDB.deleteDatabase('another-site');
    await (await navigator.storage.getDirectory()).removeEntry('another-site.txt');
  })()`);
  await next.close();
  assert.deepEqual(demo.problems, []);
});
