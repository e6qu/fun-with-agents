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
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProviderByAgent } from '../src/index.ts';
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
  getAnimations(): readonly { readonly playState: string }[];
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
  readonly location: { readonly hash: string };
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
  // A snapshot as each turn opens, so that the turns view offers a rewind.
  served = await serve('web-a11y', scripted.provider, undefined, exampleConfig({ ...DEFAULT_EXAMPLE, turnSnapshots: { kind: 'EachTurn' } }));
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
  assert.ok(forward.some((stop) => stop.startsWith('treeitem:main')), `an agent in the tree is reached, in ${forward.join(' ')}`);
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
  assert.equal((await focused(page)).id, 'tab-details');
  await page.keyboard.press('ArrowRight');
  assert.equal((await focused(page)).id, 'tab-graph');
  assert.equal(await page.getAttribute('#tab-graph', 'aria-selected'), 'true');
  assert.equal(await page.isVisible('#graph'), true);
  assert.equal(await page.isHidden('#conversation'), true);
  assert.match(await page.title(), /^The session graph · fun-with-agents$/, 'the page title names the view (A15)');
  await page.keyboard.press('End');
  assert.equal((await focused(page)).id, 'tab-metrics');
  await page.keyboard.press('Home');
  assert.equal((await focused(page)).id, 'tab-conversation');
  await page.keyboard.press('ArrowLeft');
  assert.equal((await focused(page)).id, 'tab-metrics', 'the arrows go round');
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

/** Opens a view's tab and waits until it has drawn what it read, or why it could not. */
async function openView(page: Page, view: string, shown: string): Promise<void> {
  await page.click(`#tab-${view}`);
  await page.waitForSelector(`#${view} :is(${shown}, .view-problem)`, { timeout: WAIT_MS });
  assert.equal(await page.locator(`#${view} .view-problem`).count(), 0, `the ${view} view read what it shows: ${await page.locator(`#${view}`).textContent()}`);
}

/** The agent tree's row for a conversation. */
function agentRow(id: string): string {
  return `#conversations [role="treeitem"][data-key="${id}"] > .conversation`;
}

/** Waits for the page's address to name `hash`. */
async function hashIs(page: Page, hash: string): Promise<void> {
  await page.waitForFunction((wanted) => (globalThis as unknown as InPage).location.hash === wanted, hash, { timeout: WAIT_MS });
}

test('32.3, UI4, UI5, UI7: axe finds no WCAG 2.2 AA violation in the details, turns, logs, traces and metrics views, light, dark and narrow', async () => {
  for (const scheme of ['light', 'dark'] as const) {
    const { page, problems } = await clientPage(scheme);
    const check = async (narrow: string): Promise<void> => {
      await page.click(agentRow('main'));
      await openView(page, 'details', '#details-layer-heading');
      await noViolations(page, `an agent's details${narrow}`, scheme);
      await page.click(agentRow('main.w1'));
      await page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelectorAll('#details .fwa-graph-node').length >= 2, undefined, { timeout: WAIT_MS });
      await noViolations(page, `a workflow's details${narrow}`, scheme);
      await page.click(agentRow('main.w1.build'));
      await page.waitForSelector('#details-layer-heading', { timeout: WAIT_MS });
      await noViolations(page, `a node agent's details${narrow}`, scheme);
      await openView(page, 'turns', 'table');
      await noViolations(page, `the turns${narrow}`, scheme);
      await page.click('#turns [data-key^="turn-diff:"]');
      await page.waitForSelector('#turns-diff-heading', { timeout: WAIT_MS });
      await noViolations(page, `a turn's diff${narrow}`, scheme);
      for (const view of ['logs', 'traces', 'metrics']) {
        await openView(page, view, '.signals-count');
        await noViolations(page, `the ${view}${narrow}`, scheme);
      }
    };
    await check('');
    // Narrow, as on a phone or at 400% zoom (A7).
    await page.setViewportSize({ width: 360, height: 740 });
    await page.click('#tab-conversation');
    await check(', narrow');
    assert.deepEqual(problems, [], 'the page writes no error or warning');
    await page.close();
  }
});

test('32.3, UI6: the agent tree follows the tree pattern, the breadcrumb leads to the root, and Back and Forward move between addresses', async () => {
  const { page, problems } = await clientPage('light');
  assert.equal(await page.getAttribute('#conversations [data-key="main"]', 'aria-selected'), 'true', 'the agent open is chosen in the tree');
  await page.focus('#conversations [role="treeitem"][tabindex="0"]');
  await page.keyboard.press('Home');
  assert.equal((await focused(page)).key, 'main');
  await page.keyboard.press('ArrowDown');
  assert.equal((await focused(page)).key, 'main.w1', 'the workflow is under the agent that started it');
  await page.keyboard.press('ArrowDown');
  assert.equal((await focused(page)).key, 'main.w1.plan', 'and its nodes under it');
  await page.keyboard.press('ArrowLeft');
  assert.equal((await focused(page)).key, 'main.w1', 'Left goes to the parent');
  await page.keyboard.press('ArrowLeft');
  assert.equal(await page.getAttribute('#conversations [data-key="main.w1"]', 'aria-expanded'), 'false', 'Left on an open branch closes it');
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.getAttribute('#conversations [data-key="main.w1"]', 'aria-expanded'), 'true');
  await page.keyboard.press('End');
  assert.equal((await focused(page)).key, await page.locator('#conversations [role="treeitem"]').last().getAttribute('data-key'), 'End goes to the last item');
  assert.notEqual((await focused(page)).key, 'main.w1.build', "the graph's own log is last");
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  assert.equal((await focused(page)).key, 'main.w1.build');
  await page.keyboard.press('Enter');
  assert.equal((await focused(page)).id, 'title', 'opening an agent moves the focus to its title');
  assert.equal(await page.textContent('#title'), 'main.w1.build');
  await hashIs(page, '#c=main.w1.build');

  // The breadcrumb: the trail from the root, the agent open marked as the page.
  const crumbs = await page.locator('#trail nav[aria-label="Breadcrumb"] a').allTextContents();
  assert.deepEqual(crumbs, ['main', 'main.w1', 'main.w1.build']);
  assert.equal(await page.getAttribute('#trail a[aria-current="page"]', 'data-key'), 'crumb:main.w1.build');
  await page.focus('#trail [data-key="crumb:main.w1"]');
  await page.keyboard.press('Enter');
  assert.equal((await focused(page)).id, 'title');
  assert.equal(await page.textContent('#title'), 'main.w1');

  // A tab is an address too.
  await page.click('#tab-details');
  await hashIs(page, '#c=main.w1&v=details');

  // Back and Forward, through the History API, with the focus on the title each time.
  await page.goBack();
  await hashIs(page, '#c=main.w1');
  assert.equal(await page.getAttribute('#tab-conversation', 'aria-selected'), 'true');
  await page.goBack();
  await page.locator('#title', { hasText: 'main.w1.build' }).waitFor({ timeout: WAIT_MS });
  assert.equal((await focused(page)).id, 'title', 'Back moves the focus to the title of what it shows');
  await page.goForward();
  await page.locator('#title', { hasText: /^main\.w1$/ }).waitFor({ timeout: WAIT_MS });
  await page.goForward();
  await hashIs(page, '#c=main.w1&v=details');
  assert.equal(await page.getAttribute('#tab-details', 'aria-selected'), 'true');

  // An address opened afresh shows what it names.
  await page.reload();
  await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
  await page.locator('#title', { hasText: /^main\.w1$/ }).waitFor({ timeout: WAIT_MS });
  assert.equal(await page.getAttribute('#tab-details', 'aria-selected'), 'true');
  assert.deepEqual(problems, []);
  await page.close();
});

test('32.3, UI6: the jump-to box follows the combobox pattern and opens an agent, a workflow node or a file', async () => {
  const { page, problems } = await clientPage('light');
  const box = '#jump [role="combobox"]';
  await page.focus(box);
  assert.equal(await page.getAttribute(box, 'aria-expanded'), 'false');
  await page.keyboard.type('build');
  assert.equal(await page.getAttribute(box, 'aria-expanded'), 'true', 'typing lists the matches');
  assert.equal(await page.getAttribute(box, 'aria-activedescendant'), null, 'no match is chosen before the arrows choose one');
  await page.keyboard.press('ArrowDown');
  const chosen = await page.getAttribute(box, 'aria-activedescendant');
  assert.ok(chosen !== null && chosen !== '');
  assert.equal(await page.textContent(`#${chosen} .fwa-combobox-label`), 'build in main.w1');
  assert.equal((await focused(page)).role, 'combobox', 'the focus stays in the field');
  await page.keyboard.press('Escape');
  assert.equal(await page.getAttribute(box, 'aria-expanded'), 'false', 'Escape closes the list');
  assert.equal(await page.inputValue(box), 'build', 'and keeps what was typed');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.getAttribute(box, 'aria-expanded'), 'true', 'Down opens the list again on its first match');
  await page.keyboard.press('Enter');
  assert.equal((await focused(page)).id, 'title', 'what is opened has the focus on its title');
  assert.equal(await page.textContent('#title'), 'main.w1.build');

  // A workflow opens in its details.
  await page.focus(box);
  await page.keyboard.type('main.w1');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.textContent(`#${await page.getAttribute(box, 'aria-activedescendant')} .fwa-combobox-label`), 'main.w1');
  await page.keyboard.press('Enter');
  assert.equal(await page.textContent('#title'), 'main.w1');
  assert.equal(await page.getAttribute('#tab-details', 'aria-selected'), 'true');

  // A file the Files view has read.
  await page.click(agentRow('main'));
  await openFile(page);
  await page.focus(box);
  await page.keyboard.type('notes');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.locator('#viewer-title', { hasText: '/workspace/out/notes.txt — 6 B' }).waitFor({ timeout: WAIT_MS });
  assert.equal(await page.getAttribute('#tab-files', 'aria-selected'), 'true');
  assert.deepEqual(problems, []);
  await page.close();
});

test('32.3, UI5: a workflow is a graph of its nodes in layers, moved through by the keyboard, each opening its agent', async () => {
  const { page, problems } = await clientPage('light');
  await page.click(agentRow('main.w1'));
  await page.click('#tab-details');
  await page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelectorAll('#details .fwa-graph-node').length >= 2, undefined, { timeout: WAIT_MS });
  const words = await page.locator('#details section[aria-labelledby="details-nodes"] table .fwa-badge').allTextContents();
  assert.ok(words.includes('Succeeded'), `the nodes' states are said in words: ${words.join(', ')}`);
  assert.equal(await page.locator('#details details.edge').count(), 1, 'the edge is listed with what it carries');
  await page.click('#details details.edge summary');
  assert.match((await page.textContent('#details details.edge pre')) ?? '', /Write out\/a\.txt\./, 'the edge carries what plan said');
  await page.focus('#details .fwa-graph-node[tabindex="0"]');
  await page.keyboard.press('Home');
  assert.equal((await focused(page)).key, 'node:plan', 'the first layer comes first');
  await page.keyboard.press('End');
  assert.equal((await focused(page)).key, 'node:build');
  assert.ok(await focusShown(page));
  await page.keyboard.press('Enter');
  assert.equal((await focused(page)).id, 'title', "a node opens its agent, with the focus on the agent's title");
  assert.equal(await page.textContent('#title'), 'main.w1.build');
  assert.deepEqual(problems, []);
  await page.close();
});

test('32.3: a rewind and a stop are asked about in a dialog that gives the focus back to the control that opened it', async () => {
  const { page, problems } = await clientPage('light');
  await openView(page, 'turns', 'table');
  const rewind = page.locator('#turns [data-key^="turn-rewind:"]').first();
  assert.equal(await rewind.count(), 1, 'a kept turn can be rewound to');
  const key = await rewind.getAttribute('data-key');
  await rewind.focus();
  await page.keyboard.press('Enter');
  await page.waitForSelector('dialog[open]', { timeout: WAIT_MS });
  assert.equal((await focused(page)).text, 'Keep the turns', 'the dialog opens on the choice that changes nothing');
  // The dialog fades in; its colours are checked once it has.
  await page.waitForFunction(() => (globalThis as unknown as InPage).document.body.querySelector('dialog[open]')?.getAnimations().every((animation) => animation.playState === 'finished') === true, undefined, { timeout: WAIT_MS });
  await noViolations(page, 'the rewind dialog', 'light');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelectorAll('dialog[open]').length === 0, undefined, { timeout: WAIT_MS });
  assert.equal((await focused(page)).key, key, 'Escape gives the focus back to the rewind button');
  assert.equal(await page.locator('#turns [data-key^="turn-rewind:"]').count(), 1, 'nothing was rewound');

  await page.click(agentRow('main.w1.build'));
  await openView(page, 'details', '#details-layer-heading');
  assert.equal(await page.getAttribute('#details-cancel', 'aria-disabled'), 'true', 'an agent that has stopped cannot be stopped');
  assert.match((await page.textContent('#details-cancel-why')) ?? '', /^Not now: /, 'and the page says why');
  assert.match((await page.textContent('#details')) ?? '', /Merge state/, "the agent's layer and whether its parent merged it are shown");
  assert.deepEqual(problems, []);
  await page.close();
});
