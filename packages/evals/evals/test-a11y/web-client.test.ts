// The web client as `fwa serve` sends it, checked for accessibility in
// Chromium (DESIGN 32.2, UI2, UI3, the third review's A1 to A15): axe finds no
// WCAG 2.2 AA violation in any view, in the light or the dark scheme; the
// keyboard reaches every control, shows where the focus is and is never
// trapped; the tabs, the graph and the file tree answer the keys of their
// patterns; opening a conversation from another view moves the focus to its
// title; and the theme chosen is kept and applied before the first paint,
// under the page's own content security policy.
//
// The session is a real one, run by the scripted model: a program run, a
// file, and a workflow of two nodes, so that every view has something in it.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';
import { client } from '@fwa/codec';
import { none } from '@fwa/core';
import { describe, violations } from '@fwa/design/a11y-testing';
import { call, reply, say, scriptedProviderByAgent } from '../src/index.ts';
import { TOKEN, serve } from '../test/server-support.ts';
import type { Served } from '../test/server-support.ts';
import { settled } from '../test/support.ts';

const WAIT_MS = 30_000;

/** An element, as the functions run in the page see it. This test is compiled without the DOM's types. */
interface InPageElement {
  readonly id: string;
  readonly tagName: string;
  readonly textContent: string | null;
  readonly nextElementSibling: InPageElement | null;
  readonly dataset: { readonly [name: string]: string | undefined };
  getAttribute(name: string): string | null;
  querySelector(selector: string): InPageElement | null;
  matches(selector: string): boolean;
}

/** The page, as the functions run in it see it. They are functions, not strings: the page's policy allows no `eval`. */
interface InPage {
  readonly document: {
    readonly activeElement: (InPageElement & { blur(): void }) | null;
    readonly body: InPageElement;
    readonly documentElement: InPageElement;
    querySelectorAll(selector: string): { readonly length: number };
  };
  getComputedStyle(element: InPageElement): { readonly outlineStyle: string; readonly outlineWidth: string; readonly stroke: string; readonly colorScheme: string };
  matchMedia(query: string): { readonly matches: boolean };
  readonly localStorage: { getItem(key: string): string | null };
}

const common = {
  context: [{ kind: 'Note', text: 'Part of a two-stage job.' }],
  acceptance: [{ kind: 'ModelJudged', name: 'done', criterion: 'The step is complete.' }],
  step_cap: 5,
  budget: { tokens: 20000, spend_micro_usd: 500000, wall_ms: 60000 },
};

const workflow = {
  nodes: [
    { ...common, id: 'plan', role: 'reader', objective: 'Decide what to write.', boundaries: { kind: 'ReadOnly' }, output: { kind: 'Text' } },
    { ...common, id: 'build', role: 'implementer', objective: 'Write the file.', inputs: ['plan'], boundaries: { kind: 'WriteScope', paths: ['/workspace/out'] }, output: { kind: 'Text' } },
  ],
  edges: [{ from: 'plan', to: 'build', input: 'plan' }],
  inputs: [],
  results: ['build'],
  on_failure: 'cancel_running',
  concurrency: 1,
  budget: { tokens: 100000, spend_micro_usd: 2500000, wall_ms: 300000 },
};

let browser: Browser;
let served: Served;

before(async () => {
  const scripted = scriptedProviderByAgent('anthropic', {
    main: [
      reply(call('m1', 'shell', { command: 'mkdir -p out && printf "alpha\\n" > out/notes.txt && echo ready' })),
      reply(call('m2', 'spawn_workflow', workflow)),
      reply(call('m3', 'wait', { children: ['main.w1'] })),
      reply(say('The workflow finished.')),
    ],
    'main.w1.plan': [reply(say('Write out/a.txt.'))],
    'main.w1.build': [reply(call('b1', 'write_file', { path: 'out/a.txt', content: 'built' })), reply(say('a.txt written'))],
  });
  served = await serve('web-a11y', scripted.provider);
  const sent = await fetch(`${served.base}/v3/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: client.sendRequest.encode({ text: 'Run the build as a workflow.', images: [], priority: 'Next', trace: none }),
  });
  assert.equal(sent.status, 204);
  assert.deepEqual((await settled(served.opened, 120_000)).phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
  browser = await chromium.launch();
});

after(async () => {
  await browser.close();
  await served.close();
});

/** A page of the client in one colour scheme. Every error or warning it writes, a policy refusal among them, fails the test. */
async function clientPage(colorScheme: 'light' | 'dark', withToken = true): Promise<{ readonly page: Page; readonly problems: string[] }> {
  const page = await browser.newPage({ colorScheme });
  const problems: string[] = [];
  page.on('console', (entry) => {
    if (entry.type() === 'error' || entry.type() === 'warning') problems.push(`${entry.type()}: ${entry.text()}`);
  });
  page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
  await page.goto(withToken ? `${served.base}/#token=${TOKEN}` : `${served.base}/`);
  if (withToken) {
    await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
    await page.locator('#items .item.assistant', { hasText: 'The workflow finished.' }).waitFor({ timeout: WAIT_MS });
  }
  return { page, problems };
}

async function noViolations(page: Page, view: string, scheme: string): Promise<void> {
  const found = await violations(page);
  assert.equal(found.length, 0, `${view}, ${scheme}:\n${describe(found)}`);
}

/** What has the focus: its id, role or tag, key and text. */
async function focused(page: Page): Promise<{ readonly id: string; readonly role: string; readonly key: string; readonly text: string }> {
  return page.evaluate(() => {
    const active = (globalThis as unknown as InPage).document.activeElement;
    if (active === null) return { id: '', role: 'none', key: '', text: '' };
    return { id: active.id, role: active.getAttribute('role') ?? active.tagName.toLowerCase(), key: active.getAttribute('data-key') ?? '', text: (active.getAttribute('aria-label') ?? active.textContent ?? '').trim() };
  });
}

/** Whether the focused element shows the focus, with a ring of its own or of the part that draws it. */
async function focusShown(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const window = globalThis as unknown as InPage;
    const active = window.document.activeElement;
    if (active === null || active === window.document.body) return true;
    const ringed = (element: InPageElement | null): boolean => {
      if (element === null) return false;
      const style = window.getComputedStyle(element);
      return style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0;
    };
    if (ringed(active)) return true;
    if (ringed(active.querySelector(':scope > .fwa-tree-row'))) return true;
    if (active.matches('input[type="radio"]') && ringed(active.nextElementSibling)) return true;
    const ring = active.querySelector(':scope > .fwa-graph-focus');
    return ring !== null && window.getComputedStyle(ring).stroke !== 'none';
  });
}

async function openFile(page: Page): Promise<void> {
  await page.click('#tab-files');
  await page.waitForSelector('#tree .entry-name:text-is("out")', { timeout: WAIT_MS });
  await page.click('#tree .entry:has(.entry-name:text-is("out"))');
  await page.waitForSelector('#tree .entry-name:text-is("notes.txt")', { timeout: WAIT_MS });
  await page.click('#tree .entry:has(.entry-name:text-is("notes.txt"))');
  await page.locator('#viewer-title', { hasText: '/workspace/out/notes.txt — 6 B' }).waitFor({ timeout: WAIT_MS });
}

test('32.2, UI2, A1 to A15: axe finds no WCAG 2.2 AA violation in any view of the web client, light or dark', async () => {
  for (const scheme of ['light', 'dark'] as const) {
    const gate = await clientPage(scheme, false);
    await gate.page.waitForSelector('#gate:not([hidden])', { timeout: WAIT_MS });
    assert.equal((await focused(gate.page)).id, 'gate-token', 'the gate puts the focus in its field');
    await noViolations(gate.page, 'the gate', scheme);
    await gate.page.fill('#gate-token', 'not-the-token');
    await gate.page.click('#gate-form button[type="submit"]');
    await gate.page.locator('#gate-problem', { hasText: 'refused that token' }).waitFor({ timeout: WAIT_MS });
    await noViolations(gate.page, 'the gate saying why', scheme);
    await gate.page.close();

    const { page, problems } = await clientPage(scheme);
    assert.equal(await page.evaluate(() => (globalThis as unknown as InPage).matchMedia('(prefers-color-scheme: dark)').matches), scheme === 'dark');
    await noViolations(page, 'the conversation', scheme);

    await page.click('#tab-graph');
    await page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelectorAll('#graph .fwa-graph-node').length >= 4, undefined, { timeout: WAIT_MS });
    await noViolations(page, 'the graph', scheme);

    await openFile(page);
    await noViolations(page, 'the files', scheme);

    await page.click('#tab-terminal');
    await page.waitForSelector('#terminal-screen .run', { timeout: WAIT_MS });
    await noViolations(page, 'the terminal', scheme);

    await page.click('#tab-conversation');
    await page.click('#conversations .conversation:has(.conversation-id:text-is("main.w1"))');
    await page.waitForSelector('#side table', { timeout: WAIT_MS });
    await noViolations(page, 'a workflow, with its nodes', scheme);

    // Narrow, as on a phone or at 400% zoom (A7): the side panel is stacked, not dropped.
    await page.setViewportSize({ width: 360, height: 740 });
    assert.equal(await page.isVisible('#side table'), true);
    await noViolations(page, 'a workflow, narrow', scheme);

    assert.deepEqual(problems, [], 'the page writes no error or warning');
    await page.close();
  }
});

test('32.2, UI3, A3, A12: the keyboard reaches every control of the client, shows the focus there, and is never trapped', async () => {
  const { page, problems } = await clientPage('light');
  await page.evaluate(() => (globalThis as unknown as InPage).document.activeElement?.blur());

  // The skip link comes first, and moves the focus past the conversations.
  await page.keyboard.press('Tab');
  assert.equal((await focused(page)).text, 'Skip to the main content');
  assert.equal(await focusShown(page), true, 'the skip link shows when it has the focus');
  await page.keyboard.press('Enter');
  assert.equal((await focused(page)).id, 'main');

  // Forward through the whole page and round to its start; every stop shows the focus.
  const forward: string[] = [];
  for (let step = 0; step < 80; step += 1) {
    await page.keyboard.press('Tab');
    const now = await focused(page);
    assert.equal(await focusShown(page), true, `the focus is shown on ${JSON.stringify(now)}`);
    forward.push(now.id !== '' ? `#${now.id}` : `${now.role}:${now.key || now.text.slice(0, 30)}`);
  }
  for (const control of ['#tab-conversation', '#input', '#attach', '#priority', '#stop', 'a:Skip to the main content']) assert.ok(forward.includes(control), `${control} is reached, in ${forward.join(' ')}`);
  assert.ok(forward.some((stop) => stop.startsWith('button:main')), 'a conversation in the list is reached');
  assert.ok(forward.some((stop) => /^#fwa-theme-\d+-(light|dark|system)$/.test(stop)), `the theme toggle is reached, in ${forward.join(' ')}`);

  // And back: Shift+Tab leaves the composer as Tab entered it.
  await page.focus('#input');
  await page.keyboard.press('Shift+Tab');
  assert.notEqual((await focused(page)).id, 'input', 'the composer does not keep the focus');
  assert.deepEqual(problems, []);
  await page.close();
});

test('32.2, UI3, A2: the tabs follow the tabs pattern, and the graph opens a conversation with the focus on its title', async () => {
  const { page, problems } = await clientPage('light');
  await page.focus('#tab-conversation');
  await page.keyboard.press('ArrowRight');
  assert.equal((await focused(page)).id, 'tab-graph');
  assert.equal(await page.getAttribute('#tab-graph', 'aria-selected'), 'true');
  assert.equal(await page.isVisible('#graph'), true);
  assert.equal(await page.isHidden('#conversation'), true);
  assert.match(await page.title(), /^The session graph · fun-with-agents$/, 'the page title names the view (A15)');
  await page.keyboard.press('End');
  assert.equal((await focused(page)).id, 'tab-terminal');
  await page.keyboard.press('Home');
  assert.equal((await focused(page)).id, 'tab-conversation');
  await page.keyboard.press('ArrowLeft');
  assert.equal((await focused(page)).id, 'tab-terminal', 'the arrows go round');
  assert.equal(await page.getAttribute('#tab-conversation', 'tabindex'), '-1', 'one tab is in the tab order');

  // The graph: one node in the tab order, the arrows and Home and End move between nodes, Enter opens one.
  await page.click('#tab-graph');
  await page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelectorAll('#graph .fwa-graph-node').length >= 4, undefined, { timeout: WAIT_MS });
  await page.focus('#graph .fwa-graph-node[tabindex="0"]');
  await page.keyboard.press('Home');
  const first = await focused(page);
  await page.keyboard.press('End');
  const last = await focused(page);
  assert.notEqual(first.key, last.key);
  await page.keyboard.press('Home');
  assert.equal((await focused(page)).key, first.key);
  await page.keyboard.press('Enter');
  assert.equal((await focused(page)).id, 'title', 'the focus goes to the title of the conversation opened');
  assert.equal(await page.textContent('#title'), first.key);
  assert.equal(await page.getAttribute('#tab-conversation', 'aria-selected'), 'true');
  assert.match(await page.title(), new RegExp(`^${first.key.replaceAll('.', '\\.')} · fun-with-agents$`));

  // A node's link in a workflow's side panel does the same.
  await page.click('#conversations .conversation:has(.conversation-id:text-is("main.w1"))');
  await page.waitForSelector('#side table', { timeout: WAIT_MS });
  await page.focus('#side [data-key="agent:main.w1.build"]');
  await page.keyboard.press('Enter');
  assert.equal((await focused(page)).id, 'title');
  assert.equal(await page.textContent('#title'), 'main.w1.build');
  assert.deepEqual(problems, []);
  await page.close();
});

test('32.2, UI3, A3: the file tree follows the tree pattern: arrows, Home, type-ahead, and Enter to open a file', async () => {
  const { page, problems } = await clientPage('light');
  await page.click('#tab-files');
  await page.waitForSelector('#tree .entry-name:text-is("out")', { timeout: WAIT_MS });
  await page.focus('#tree [role="treeitem"][tabindex="0"]');
  await page.keyboard.press('Home');
  const top = await focused(page);
  assert.equal(top.role, 'treeitem');
  await page.keyboard.type('o');
  assert.equal((await focused(page)).key, '/workspace/out', 'a letter moves to the next item that starts with it');
  await page.keyboard.press('ArrowRight');
  await page.waitForSelector('#tree .entry-name:text-is("notes.txt")', { timeout: WAIT_MS });
  assert.equal(await page.getAttribute('#tree [data-key="/workspace/out"]', 'aria-expanded'), 'true');
  assert.equal((await focused(page)).key, '/workspace/out', 'opening a directory keeps the focus on it');
  await page.keyboard.press('ArrowRight');
  const child = await focused(page);
  assert.match(child.key, /^\/workspace\/out\//, 'Right on an open directory goes to its first child');
  await page.focus('#tree [data-key="/workspace/out/notes.txt"]');
  await page.keyboard.press('Enter');
  await page.locator('#viewer-title', { hasText: '/workspace/out/notes.txt — 6 B' }).waitFor({ timeout: WAIT_MS });
  assert.equal(await page.getAttribute('#tree [data-key="/workspace/out/notes.txt"]', 'aria-selected'), 'true');
  assert.equal((await focused(page)).key, '/workspace/out/notes.txt', 'the focus stays in the tree when it is drawn again');
  await page.keyboard.press('ArrowLeft');
  assert.equal((await focused(page)).key, '/workspace/out', 'Left goes to the parent');
  await page.keyboard.press('ArrowLeft');
  assert.equal(await page.getAttribute('#tree [data-key="/workspace/out"]', 'aria-expanded'), 'false', 'Left on an open directory closes it');
  assert.deepEqual(problems, []);
  await page.close();
});

/** A PNG of one pixel, so that its thumbnail is drawn. */
const DOT = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

test('32.2, UI2, UI3, PJ3: the composer with images attached and a file refused: axe finds no violation, light or dark, and the keyboard reaches each remove button and is never trapped', async () => {
  for (const scheme of ['light', 'dark'] as const) {
    const { page, problems } = await clientPage(scheme);
    await page.setInputFiles('#attach-input', [
      { name: 'dot.png', mimeType: 'image/png', buffer: DOT },
      { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not a picture') },
    ]);
    await page.locator('#attachments .attachment', { hasText: 'dot.png' }).waitFor({ timeout: WAIT_MS });
    // The refusal is text beside the control, in an alert, so that it is read out when it appears (WCAG 3.3.1, 4.1.3).
    await page.locator('#attach-problem[role="alert"]', { hasText: 'notes.txt was not attached' }).waitFor({ timeout: WAIT_MS });
    await noViolations(page, 'the composer with an image attached and a file refused', scheme);

    // From the message, Tab goes to the attach button, then to the image's remove button; each shows the focus.
    await page.focus('#input');
    await page.keyboard.press('Tab');
    assert.equal((await focused(page)).id, 'attach');
    assert.equal(await focusShown(page), true);
    await page.keyboard.press('Tab');
    assert.match((await focused(page)).text, /Remove dot\.png$/, 'the remove button is named for its image');
    assert.equal(await focusShown(page), true);
    // Enter removes it; the focus, with nothing left to remove, goes back to the attach button.
    await page.keyboard.press('Enter');
    assert.equal(await page.isHidden('#attachments'), true);
    assert.equal((await focused(page)).id, 'attach');
    await page.keyboard.press('Shift+Tab');
    assert.equal((await focused(page)).id, 'input', 'and back to the message');
    assert.deepEqual(problems, []);
    await page.close();
  }
});

test('32.1, UI1: the theme chosen is kept, and applied before the first paint under the page\'s own policy', async () => {
  const { page, problems } = await clientPage('light');
  assert.equal(await page.evaluate(() => {
    const window = globalThis as unknown as InPage;
    return window.getComputedStyle(window.document.documentElement).colorScheme;
  }), 'light dark');
  await page.check('#sidebar .theme-slot input[value="dark"]');
  assert.equal(await page.getAttribute('html', 'data-theme'), 'dark');
  await page.reload();
  // Read before any module has run: the inline script in the head set it.
  assert.equal(await page.evaluate(() => (globalThis as unknown as InPage).document.documentElement.dataset['theme']), 'dark');
  await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
  assert.equal(await page.isChecked('#sidebar .theme-slot input[value="dark"]'), true);
  await noViolations(page, 'the conversation, dark by choice', 'light system');
  await page.check('#sidebar .theme-slot input[value="system"]');
  assert.equal(await page.getAttribute('html', 'data-theme'), null);
  assert.equal(await page.evaluate(() => (globalThis as unknown as InPage).localStorage.getItem('fwa.theme')), null);
  assert.deepEqual(problems, [], 'the boot script ran under the policy, with no refusal');
  await page.close();
});
