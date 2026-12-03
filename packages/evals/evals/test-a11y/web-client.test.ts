// The web client as `fwa serve` sends it, checked for accessibility in
// Chromium (DESIGN 32.2, UI2, UI3, the third review's A1 to A15): axe finds no
// WCAG 2.2 AA violation in any view, in the light or the dark scheme, at 1280
// and at 320 pixels, with a tooltip shown, the phone's panel of agents open
// and a dialog open; the keyboard reaches every control in order, shows where
// the focus is, with a ring of 3:1, and is never trapped; the tabs, the
// Activity tab's own tabs, the graph and the file tree answer the keys of
// their patterns; opening a conversation from another view moves the focus to
// its title; the theme button cycles the themes and the choice is kept and
// applied before the first paint, under the page's own content security
// policy; and the checks axe does not make hold: target sizes (on a touch
// screen too), text spacing, text at 200%, and no hidden control the keyboard
// reaches.
//
// The session is a real one, run by the scripted model: a program run, a
// file, and a workflow of two nodes, so that every view has something in it;
// the agent's last reply is Markdown, so that its prose is checked too. The
// last test fails a turn, for the notice that says so.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';
import { client } from '@fwa/codec';
import { none } from '@fwa/core';
import { TARGET_MIN, TARGET_TOUCH, TEXT_200, TEXT_SPACING, addStyle, describe, focusRingContrast, hiddenFocusables, lostText, smallTargets, violations } from '@fwa/design/a11y-testing';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProviderByAgent } from '../src/index.ts';
import { TOKEN, serve } from '../test/server-support.ts';
import type { Served } from '../test/server-support.ts';
import { settled } from '../test/support.ts';

const WAIT_MS = 30_000;
/** The widths every view is checked at: a desktop, and the narrowest that WCAG 1.4.10 asks a page to reflow to. */
const WIDE = 1280;
const NARROW = 320;
const SEND = '#composer button[type="submit"]';
const THEME = '#appbar .fwa-theme-button';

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
    getElementById(id: string): InPageElement | null;
    getAnimations(): readonly { readonly playState: string }[];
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

/** The main agent's last reply: Markdown with a heading, a list, emphasis, a link and code, drawn as prose. */
const PROSE = ['The workflow finished.', '', '## What changed', '', '- **out/a.txt** was _written_ by the build node', '- The plan is in [the documentation](https://example.com/docs)', '', '```sh', 'cat out/a.txt', '```'].join('\n');

let browser: Browser;
/** Every page's context, closed at the end, before the browser is. */
const contexts: BrowserContext[] = [];
let served: Served;

before(async () => {
  const scripted = scriptedProviderByAgent('anthropic', {
    main: [
      reply(call('m1', 'shell', { command: 'mkdir -p out && printf "alpha\\n" > out/notes.txt && echo ready' })),
      reply(call('m2', 'spawn_workflow', workflow)),
      reply(call('m3', 'wait', { children: ['main.w1'] })),
      reply(say(PROSE)),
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
  for (const context of contexts) await context.close();
  await browser.close();
  await served.close();
});

interface PageOptions {
  /** Whether the page is opened with the token, and so past the gate. */
  readonly token: boolean;
  readonly width: number;
  /** A touch screen, whose pointer is coarse. */
  readonly touch: boolean;
}

const OPENED: PageOptions = { token: true, width: WIDE, touch: false };

/** A page of the client in one colour scheme. Every error or warning it writes, a policy refusal among them, fails the test. */
async function clientPage(colorScheme: 'light' | 'dark', options: PageOptions): Promise<{ readonly page: Page; readonly problems: string[] }> {
  const withToken = options.token;
  const context = await browser.newContext({ colorScheme, viewport: { width: options.width, height: 800 }, hasTouch: options.touch });
  contexts.push(context);
  const page = await context.newPage();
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
    // An icon button is named by its tooltip.
    const labelledBy = active.getAttribute('aria-labelledby');
    const label = labelledBy === null ? null : ((globalThis as unknown as InPage).document.getElementById(labelledBy)?.textContent ?? null);
    return { id: active.id, role: active.getAttribute('role') ?? active.tagName.toLowerCase(), key: active.getAttribute('data-key') ?? '', text: (label ?? active.getAttribute('aria-label') ?? active.textContent ?? '').trim() };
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

/** Opens the list of agents where it is a panel (a phone), then chooses an agent in it. */
async function chooseAgent(page: Page, id: string): Promise<void> {
  if ((await page.isVisible('#sidebar-toggle')) && (await page.getAttribute('#sidebar-toggle', 'aria-expanded')) !== 'true') await page.click('#sidebar-toggle');
  await page.click(agentRow(id));
}

/** Whether a tooltip is shown: it is in the top layer while it is. */
async function tooltipShown(page: Page, control: string): Promise<boolean> {
  return page.locator(`${control} .fwa-tooltip`).evaluate((element) => (element as unknown as InPageElement).matches(':popover-open'));
}

test('32.2, UI2, UI3, A1 to A15: axe finds no WCAG 2.2 AA violation in any view of the web client, light or dark, at 1280 and 320 pixels, with a tooltip shown and the phone\'s panel open', async () => {
  for (const scheme of ['light', 'dark'] as const) {
    for (const width of [WIDE, NARROW]) {
      const at = `${scheme}, ${width} pixels`;
      const gate = await clientPage(scheme, { ...OPENED, token: false, width });
      await gate.page.waitForSelector('#gate:not([hidden])', { timeout: WAIT_MS });
      assert.equal((await focused(gate.page)).id, 'gate-token', 'the gate puts the focus in its field');
      await noViolations(gate.page, 'the gate', at);
      await gate.page.fill('#gate-token', 'not-the-token');
      await gate.page.click('#gate-form button[type="submit"]');
      await gate.page.locator('#gate-problem', { hasText: 'That token was not accepted' }).waitFor({ timeout: WAIT_MS });
      assert.equal(await gate.page.getAttribute('#gate-token', 'aria-invalid'), 'true', 'the field refused is marked, and its description says why (WCAG 3.3.1)');
      await noViolations(gate.page, 'the gate saying why', at);
      await gate.page.close();

      const { page, problems } = await clientPage(scheme, { ...OPENED, width });
      assert.equal(await page.evaluate(() => (globalThis as unknown as InPage).matchMedia('(prefers-color-scheme: dark)').matches), scheme === 'dark');
      await noViolations(page, 'the conversation', at);
      await page.hover(SEND);
      await page.waitForFunction((control) => (globalThis as unknown as InPage).document.body.querySelector(`${control} .fwa-tooltip`)?.matches(':popover-open') === true, SEND, { timeout: WAIT_MS });
      await noViolations(page, 'the conversation, with the tooltip of Send shown', at);
      await page.mouse.move(width / 2, 300);

      await page.click('#tab-graph');
      await page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelectorAll('#graph .fwa-graph-node').length >= 4, undefined, { timeout: WAIT_MS });
      await noViolations(page, 'the graph', at);

      await openFile(page);
      await noViolations(page, 'the files, with a directory open', at);

      await page.click('#tab-terminal');
      await page.waitForSelector('#terminal-screen .run', { timeout: WAIT_MS });
      await noViolations(page, 'the terminal', at);

      await page.click('#tab-conversation');
      await chooseAgent(page, 'main.w1');
      await page.waitForSelector('#side table', { timeout: WAIT_MS });
      // Narrow, as on a phone or at 400% zoom (A7): the side panel is stacked, not dropped.
      assert.equal(await page.isVisible('#side table'), true);
      await noViolations(page, 'a workflow, with its nodes', at);

      if (width === NARROW) {
        await page.click('#sidebar-toggle');
        await page.waitForSelector('#sidebar', { state: 'visible', timeout: WAIT_MS });
        await noViolations(page, 'the panel of agents open', at);
        await page.focus('#conversations [role="treeitem"][tabindex="0"]');
        await page.keyboard.press('Escape');
        assert.equal((await focused(page)).id, 'sidebar-toggle');
      }
      assert.deepEqual(problems, [], 'the page writes no error or warning');
      await page.close();
    }
  }
});

test('32.2, UI3, A3, A12: the keyboard reaches every control of the client in order, shows the focus there with a ring of 3:1, and is never trapped', async () => {
  const { page, problems } = await clientPage('light', OPENED);
  await page.evaluate(() => (globalThis as unknown as InPage).document.activeElement?.blur());

  // The skip link comes first, and moves the focus past the bar and the list of agents.
  await page.keyboard.press('Tab');
  assert.equal((await focused(page)).text, 'Skip to the main content');
  assert.equal(await focusShown(page), true, 'the skip link shows when it has the focus');
  await page.keyboard.press('Enter');
  assert.equal((await focused(page)).id, 'main');

  // Forward through the whole page and round to its start; every stop shows the focus, with a ring of 3:1 against what is beside it (WCAG 1.4.11).
  const forward: string[] = [];
  for (let step = 0; step < 80; step += 1) {
    await page.keyboard.press('Tab');
    const now = await focused(page);
    assert.equal(await focusShown(page), true, `the focus is shown on ${JSON.stringify(now)}`);
    const ring = await focusRingContrast(page);
    assert.ok(ring === undefined || ring.ratio >= 3, `the focus ring on ${JSON.stringify(ring)} has a contrast of 3:1`);
    forward.push(now.id !== '' ? `#${now.id}` : `${now.role}:${now.key || now.text.slice(0, 30)}`);
  }
  // The main view's stops, in the order they are read, then round to the skip link, the bar and the list of agents.
  const order = ['#tab-conversation', '#conversation', '#input', '#attach', '#priority', '#stop', 'button:Send', 'a:Skip to the main content', 'button:Theme: ', 'combobox', 'treeitem:main'];
  const where = order.map((stop) => forward.findIndex((reached) => reached === stop || reached.startsWith(stop) || (stop === 'combobox' && reached.startsWith('#fwa-combobox'))));
  for (const [index, stop] of order.entries()) assert.ok((where[index] ?? -1) >= 0, `${stop} is reached, in ${forward.join(' ')}`);
  assert.deepEqual([...where].sort((a, b) => a - b), where, `the stops come in the order ${order.join(', ')}, in ${forward.join(' ')}`);

  // And back: Shift+Tab leaves the composer as Tab entered it.
  await page.focus('#input');
  await page.keyboard.press('Shift+Tab');
  assert.notEqual((await focused(page)).id, 'input', 'the composer does not keep the focus');
  assert.deepEqual(problems, []);
  await page.close();
});

test('32.2, UI3, A2: the tabs follow the tabs pattern, and the graph opens a conversation with the focus on its title', async () => {
  const { page, problems } = await clientPage('light', OPENED);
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
  assert.equal((await focused(page)).id, 'tab-activity');
  await page.keyboard.press('Home');
  assert.equal((await focused(page)).id, 'tab-conversation');
  await page.keyboard.press('ArrowLeft');
  assert.equal((await focused(page)).id, 'tab-activity', 'the arrows go round');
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
  await chooseAgent(page, 'main.w1');
  await page.waitForSelector('#side table', { timeout: WAIT_MS });
  await page.focus('#side [data-key="agent:main.w1.build"]');
  await page.keyboard.press('Enter');
  assert.equal((await focused(page)).id, 'title');
  assert.equal(await page.textContent('#title'), 'main.w1.build');
  assert.deepEqual(problems, []);
  await page.close();
});

test('32.3, UI3, UI6: Turns, Logs, Traces and Metrics are tabs inside the Activity tab, following the tabs pattern, each with an address, and the addresses made before still open them', async () => {
  const { page, problems } = await clientPage('light', OPENED);
  const selected = async (): Promise<readonly (string | null)[]> =>
    Promise.all(['#tab-activity', '#tab-turns', '#tab-logs', '#tab-traces', '#tab-metrics'].map((tab) => page.getAttribute(tab, 'aria-selected')));
  await page.click('#tab-activity');
  await hashIs(page, '#c=main&v=turns');
  assert.deepEqual(await selected(), ['true', 'true', 'false', 'false', 'false'], 'Activity opens on Turns');
  assert.equal(await page.isVisible('#turns'), true);
  assert.equal(await page.getAttribute('#activity > [role="tablist"]', 'aria-label'), 'Activity', 'the inner tabs are named');

  await page.focus('#tab-turns');
  await page.keyboard.press('ArrowRight');
  assert.equal((await focused(page)).id, 'tab-logs');
  assert.deepEqual(await selected(), ['true', 'false', 'true', 'false', 'false']);
  assert.equal(await page.isVisible('#logs'), true);
  assert.equal(await page.isHidden('#turns'), true);
  await hashIs(page, '#c=main&v=logs');
  assert.equal(await page.title(), "The session's logs · fun-with-agents", 'the page title names the part shown (A15)');
  await page.keyboard.press('End');
  assert.equal((await focused(page)).id, 'tab-metrics');
  await page.keyboard.press('Home');
  assert.equal((await focused(page)).id, 'tab-turns');
  await page.keyboard.press('ArrowLeft');
  assert.equal((await focused(page)).id, 'tab-metrics', 'the arrows go round');
  assert.equal(await page.getAttribute('#tab-turns', 'tabindex'), '-1', 'one inner tab is in the tab order');
  await page.keyboard.press('Tab');
  assert.equal((await focused(page)).id, 'metrics', 'Tab goes from the inner tabs into the part shown');
  await hashIs(page, '#c=main&v=metrics');

  // The part last shown is shown again when the tab is chosen again, and Back and Forward move between them.
  await page.click('#tab-conversation');
  await hashIs(page, '#c=main');
  await page.click('#tab-activity');
  await hashIs(page, '#c=main&v=metrics');
  assert.deepEqual(await selected(), ['true', 'false', 'false', 'false', 'true']);
  await page.goBack();
  await hashIs(page, '#c=main');
  assert.equal(await page.getAttribute('#tab-conversation', 'aria-selected'), 'true');
  await page.goForward();
  await hashIs(page, '#c=main&v=metrics');
  assert.equal(await page.getAttribute('#tab-metrics', 'aria-selected'), 'true');

  // An address made before the parts were grouped opens the same part; v=activity opens the first.
  await page.evaluate(() => {
    (globalThis as unknown as { location: { hash: string } }).location.hash = '#c=main&v=traces';
  });
  await page.waitForFunction(() => (globalThis as unknown as InPage).document.getElementById('tab-traces')?.getAttribute('aria-selected') === 'true', undefined, { timeout: WAIT_MS });
  assert.deepEqual(await selected(), ['true', 'false', 'false', 'true', 'false']);
  assert.equal(await page.isVisible('#traces'), true);
  await page.reload();
  await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
  await page.waitForFunction(() => (globalThis as unknown as InPage).document.getElementById('tab-traces')?.getAttribute('aria-selected') === 'true', undefined, { timeout: WAIT_MS });
  assert.equal(await page.getAttribute('#tab-activity', 'aria-selected'), 'true', 'an address opened afresh shows the part it names');
  await page.evaluate(() => {
    (globalThis as unknown as { location: { hash: string } }).location.hash = '#c=main&v=activity';
  });
  await page.waitForFunction(() => (globalThis as unknown as InPage).document.getElementById('tab-turns')?.getAttribute('aria-selected') === 'true', undefined, { timeout: WAIT_MS });
  assert.equal(await page.isVisible('#turns'), true);
  assert.deepEqual(problems, []);
  await page.close();
});

test('32.2, UI3, A3: the file tree follows the tree pattern: arrows, Home, type-ahead, and Enter to open a file', async () => {
  const { page, problems } = await clientPage('light', OPENED);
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
    const { page, problems } = await clientPage(scheme, OPENED);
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

/** The name of the theme button, which its tooltip gives it. */
async function themeName(page: Page): Promise<string> {
  return page.evaluate((selector) => {
    const document = (globalThis as unknown as InPage).document;
    const button = document.body.querySelector(selector);
    return document.getElementById(button?.getAttribute('aria-labelledby') ?? '')?.textContent ?? '';
  }, THEME);
}

test('32.1, UI1: the theme button, at the top right, cycles system, light, dark and system with Enter and Space, and the choice is kept and applied before the first paint under the page\'s own policy', async () => {
  for (const width of [WIDE, NARROW]) {
    const { page, problems } = await clientPage('light', { ...OPENED, width });
    const box = await page.locator(THEME).boundingBox();
    assert.ok(box !== null && box.x + box.width >= width - 48 && box.y < 48, `the theme button is at the top right at ${width} pixels: ${JSON.stringify(box)}`);
    assert.equal(await page.evaluate(() => {
      const window = globalThis as unknown as InPage;
      return window.getComputedStyle(window.document.documentElement).colorScheme;
    }), 'light dark');
    assert.equal(await themeName(page), 'Theme: system. Switch to light');
    await page.focus(THEME);
    await page.keyboard.press('Enter');
    assert.equal(await page.getAttribute('html', 'data-theme'), 'light');
    assert.equal(await themeName(page), 'Theme: light. Switch to dark');
    await page.keyboard.press('Space');
    assert.equal(await page.getAttribute('html', 'data-theme'), 'dark');
    assert.equal(await themeName(page), 'Theme: dark. Switch to system');
    assert.ok(await tooltipShown(page, THEME), 'the tooltip, which says the same, shows while the button has the focus');
    await page.reload();
    // Read before any module has run: the inline script in the head set it.
    assert.equal(await page.evaluate(() => (globalThis as unknown as InPage).document.documentElement.dataset['theme']), 'dark');
    await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
    assert.equal(await themeName(page), 'Theme: dark. Switch to system');
    await noViolations(page, 'the conversation, dark by choice', 'light system');
    await page.focus(THEME);
    await page.keyboard.press('Enter');
    assert.equal(await page.getAttribute('html', 'data-theme'), null);
    assert.equal(await page.evaluate(() => (globalThis as unknown as InPage).localStorage.getItem('fwa.theme')), null);
    assert.equal((await focused(page)).text, 'Theme: system. Switch to light', 'the focus stays on the button');
    assert.deepEqual(problems, [], 'the boot script ran under the policy, with no refusal');
    await page.close();
  }
});

test('32.1, UI3: an icon button\'s tooltip shows when the keyboard reaches it, beside the button and not over it, and Escape hides it with the focus kept; Stop says why it cannot be used while no turn runs', async () => {
  const { page, problems } = await clientPage('light', OPENED);
  // The session's turn has ended: Stop cannot be used, and says why in its name; nothing says a turn runs.
  assert.equal(await page.getAttribute('#stop', 'aria-disabled'), 'true');
  await page.focus('#stop');
  assert.equal((await focused(page)).text, 'Stop: no turn is running');
  assert.equal(await page.isHidden('#working'), true);
  await page.keyboard.press('Tab');
  assert.equal((await focused(page)).text, 'Send', 'the icon button is named by its tooltip');
  assert.equal(await tooltipShown(page, SEND), true, 'the focus shows the tooltip');
  const [control, tip] = await Promise.all([page.locator(SEND).boundingBox(), page.locator(`${SEND} .fwa-tooltip`).boundingBox()]);
  assert.ok(control !== null && tip !== null);
  assert.ok(tip.y >= control.y + control.height || tip.y + tip.height <= control.y, 'the tooltip never covers the button that has the focus (WCAG 2.4.11)');
  await noViolations(page, 'the tooltip of Send', 'light');
  await page.keyboard.press('Escape');
  assert.equal(await tooltipShown(page, SEND), false, 'Escape hides it (WCAG 1.4.13)');
  assert.equal((await focused(page)).text, 'Send', 'and the focus stays on the button');
  assert.deepEqual(problems, []);
  await page.close();
});

test('32.1, UI3: on a phone the list of agents is a panel at the left that a button opens and Escape closes, and elsewhere a sidebar at the left', async () => {
  for (const width of [390, NARROW]) {
    const { page, problems } = await clientPage('light', { ...OPENED, width });
    assert.equal(await page.isVisible('#sidebar-toggle'), true);
    assert.equal(await page.isHidden('#sidebar'), true, 'the list does not push the conversation down');
    assert.equal(await page.getAttribute('#sidebar-toggle', 'aria-expanded'), 'false');
    assert.ok(((await page.locator('#sidebar-toggle').boundingBox())?.x ?? width) < 24, 'the button is at the left of the bar');
    await page.focus('#sidebar-toggle');
    await page.keyboard.press('Enter');
    assert.equal(await page.getAttribute('#sidebar-toggle', 'aria-expanded'), 'true');
    const panel = await page.locator('#sidebar').boundingBox();
    assert.ok(panel !== null && panel.x === 0 && panel.width < width, `the panel is at the left: ${JSON.stringify(panel)}`);
    await noViolations(page, `the panel of agents, ${width} pixels`, 'light');
    assert.deepEqual(await hiddenFocusables(page), []);
    await page.focus('#conversations [role="treeitem"][tabindex="0"]');
    await page.keyboard.press('Escape');
    assert.equal(await page.getAttribute('#sidebar-toggle', 'aria-expanded'), 'false', 'Escape closes it');
    assert.equal((await focused(page)).id, 'sidebar-toggle', 'and gives the focus back to its button');
    await chooseAgent(page, 'main.w1');
    await page.locator('#title', { hasText: /^main\.w1$/ }).waitFor({ timeout: WAIT_MS });
    assert.equal((await focused(page)).id, 'title', 'choosing an agent moves the focus to its title');
    assert.equal(await page.getAttribute('#sidebar-toggle', 'aria-expanded'), 'false', 'and so closes the panel, which then covers nothing');
    assert.deepEqual(problems, []);
    await page.close();
  }
  for (const width of [800, 1024, WIDE]) {
    const { page, problems } = await clientPage('light', { ...OPENED, width });
    assert.equal(await page.isHidden('#sidebar-toggle'), true);
    const [sidebar, main] = await Promise.all([page.locator('#sidebar').boundingBox(), page.locator('#main').boundingBox()]);
    assert.ok(sidebar !== null && main !== null && sidebar.x === 0 && main.x >= sidebar.x + sidebar.width - 1, `at ${width} pixels the list is a sidebar at the left of the views`);
    assert.deepEqual(problems, []);
    await page.close();
  }
});

test('32.1, 2.5.5: on a touch screen the bar, the tabs and the composer have targets of 44 by 44 pixels, and the composer stays in view on a phone', async () => {
  const { page, problems } = await clientPage('light', { ...OPENED, width: 390, touch: true });
  assert.equal(await page.evaluate(() => (globalThis as unknown as InPage).matchMedia('(pointer: coarse)').matches), true, 'the page sees a coarse pointer');
  assert.deepEqual(await smallTargets(page, ':is(#appbar, #main > .tabs, #composer)', TARGET_TOUCH), []);
  // The page scrolls as one on a phone; the composer stays at the bottom of the window.
  await page.evaluate(() => (globalThis as unknown as { scrollTo(x: number, y: number): void }).scrollTo(0, 0));
  const composer = await page.locator('#composer').boundingBox();
  assert.ok(composer !== null && composer.y + composer.height <= 801 && composer.y > 0, `the composer is in view: ${JSON.stringify(composer)}`);
  assert.deepEqual(problems, []);
  await page.close();
});

/** Opens a view's tab, the Activity tab first for its parts, and waits until it has drawn what it read, or why it could not. */
async function openView(page: Page, view: string, shown: string): Promise<void> {
  if (['turns', 'logs', 'traces', 'metrics'].includes(view)) await page.click('#tab-activity');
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

test('32.3, UI4, UI5, UI7: axe finds no WCAG 2.2 AA violation in the details and in each part of Activity (turns, logs, traces and metrics), light, dark, at 1280 and 320 pixels', async () => {
  for (const scheme of ['light', 'dark'] as const) {
    for (const width of [WIDE, NARROW]) {
      const { page, problems } = await clientPage(scheme, { ...OPENED, width });
      const at = `${scheme}, ${width} pixels`;
      await chooseAgent(page, 'main');
      await openView(page, 'details', '#details-layer-heading');
      await noViolations(page, "an agent's details", at);
      await chooseAgent(page, 'main.w1');
      await page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelectorAll('#details .fwa-graph-node').length >= 2, undefined, { timeout: WAIT_MS });
      await noViolations(page, "a workflow's details", at);
      await chooseAgent(page, 'main.w1.build');
      await page.waitForSelector('#details-layer-heading', { timeout: WAIT_MS });
      await noViolations(page, "a node agent's details", at);
      await openView(page, 'turns', 'table');
      await noViolations(page, 'the turns', at);
      await page.click('#turns [data-key^="turn-diff:"]');
      await page.waitForSelector('#turns-diff-heading', { timeout: WAIT_MS });
      await noViolations(page, "a turn's diff", at);
      for (const view of ['logs', 'traces', 'metrics']) {
        await openView(page, view, '.signals-count');
        await noViolations(page, `the ${view}`, at);
      }
      assert.deepEqual(problems, [], 'the page writes no error or warning');
      await page.close();
    }
  }
});

test('32.3, 1.4.10: the tables of Activity keep their headers and numbers whole and scroll sideways in a box the keyboard reaches', async () => {
  const { page, problems } = await clientPage('light', { ...OPENED, width: NARROW });
  for (const [view, label] of [['turns', 'Turns of the main agent'], ['logs', 'Log records'], ['metrics', 'Metrics']] as const) {
    await openView(page, view, view === 'turns' ? 'table' : '.signals-count');
    const box = page.locator(`#${view} .fwa-table-scroll`).first();
    assert.equal(await box.getAttribute('role'), 'region');
    assert.equal(await box.getAttribute('aria-label'), label);
    assert.equal(await box.getAttribute('tabindex'), '0', 'the keyboard can reach it, and scroll it');
    // A header and a number are one line each: none is broken to fit. A text that wraps has a line box at more than one height.
    const broken = await page.evaluate((selector) => {
      interface Cell {
        readonly textContent: string | null;
      }
      interface InPageRange {
        selectNodeContents(node: Cell): void;
        getClientRects(): Iterable<{ readonly top: number; readonly height: number }>;
      }
      const document = (globalThis as unknown as { readonly document: { querySelectorAll(selector: string): Iterable<Cell>; createRange(): InPageRange } }).document;
      const found: string[] = [];
      for (const cell of document.querySelectorAll(selector)) {
        const text = (cell.textContent ?? '').trim();
        if (text === '') continue;
        const range = document.createRange();
        range.selectNodeContents(cell);
        const tops = new Set([...range.getClientRects()].filter((line) => line.height > 0).map((line) => Math.round(line.top)));
        if (tops.size > 1) found.push(text);
      }
      return found;
    }, `#${view} .fwa-table-scroll :is(thead th, .fwa-numeric)`);
    assert.deepEqual(broken, [], `in the ${view}, no header or number is broken across lines`);
  }
  assert.deepEqual(problems, []);
  await page.close();
});

test('32.2, UI3: targets are 24 by 24 at the least, no hidden control is reached by the keyboard, and text with wider spacing or at 200% is neither cut nor pushed sideways, in every view, light and dark', async () => {
  for (const scheme of ['light', 'dark'] as const) {
    const { page, problems } = await clientPage(scheme, OPENED);
    const views: readonly (readonly [string, () => Promise<void>])[] = [
      ['the conversation', async () => page.click('#tab-conversation')],
      ['the graph', async () => {
        await page.click('#tab-graph');
        await page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelectorAll('#graph .fwa-graph-node').length >= 4, undefined, { timeout: WAIT_MS });
      }],
      ['the files', async () => openFile(page)],
      ['the terminal', async () => {
        await page.click('#tab-terminal');
        await page.waitForSelector('#terminal-screen .run', { timeout: WAIT_MS });
      }],
      ['the details', async () => openView(page, 'details', '#details-layer-heading')],
      ['the turns', async () => openView(page, 'turns', 'table')],
      ['the logs', async () => openView(page, 'logs', '.signals-count')],
      ['the traces', async () => openView(page, 'traces', '.signals-count')],
      ['the metrics', async () => openView(page, 'metrics', '.signals-count')],
    ];
    for (const [name, open] of views) {
      await page.setViewportSize({ width: WIDE, height: 800 });
      await open();
      assert.deepEqual(await smallTargets(page, '#app', TARGET_MIN), [], `${name}, ${scheme}: every target is 24 by 24 (WCAG 2.5.8)`);
      assert.deepEqual(await hiddenFocusables(page), [], `${name}, ${scheme}: nothing hidden from assistive technology takes the focus`);
      // Wider spacing at both widths; text at 200% at the desktop's width, as WCAG 1.4.4 asks (1.4.10 covers the narrow width).
      for (const [css, what, widths] of [[TEXT_SPACING, 'with the spacing of WCAG 1.4.12', [WIDE, NARROW]], [TEXT_200, 'at 200% (WCAG 1.4.4)', [WIDE]]] as const) {
        const remove = await addStyle(page, css);
        for (const width of widths) {
          await page.setViewportSize({ width, height: 800 });
          assert.deepEqual(await lostText(page, '#app'), [], `${name}, ${scheme}, ${width} pixels, text ${what}: nothing is cut or pushed sideways`);
          const body = await page.locator('#body').boundingBox();
          assert.ok(body !== null && body.height >= 200, `${name}, ${scheme}, ${width} pixels, text ${what}: the view keeps a height to read in (${JSON.stringify(body)})`);
        }
        await remove();
      }
    }
    // The focus ring in the dark scheme too: every stop of the page, round once.
    await page.setViewportSize({ width: WIDE, height: 800 });
    await page.click('#tab-conversation');
    await page.focus('#tab-conversation');
    for (let step = 0; step < 40; step += 1) {
      await page.keyboard.press('Tab');
      const ring = await focusRingContrast(page);
      assert.ok(ring === undefined || ring.ratio >= 3, `${scheme}: the focus ring on ${JSON.stringify(ring)} has a contrast of 3:1`);
    }
    assert.deepEqual(problems, []);
    await page.close();
  }
});

test('32.3, UI6: the agent tree follows the tree pattern, the breadcrumb leads to the root, and Back and Forward move between addresses', async () => {
  const { page, problems } = await clientPage('light', OPENED);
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
  // The agent opens when its conversation has loaded; the focus moves to its title then.
  await page.locator('#title', { hasText: /^main\.w1$/ }).waitFor({ timeout: WAIT_MS });
  await page.waitForFunction(() => (globalThis as unknown as InPage).document.activeElement?.id === 'title', undefined, { timeout: WAIT_MS });
  assert.equal((await focused(page)).id, 'title');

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
  const { page, problems } = await clientPage('light', OPENED);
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
  const { page, problems } = await clientPage('light', OPENED);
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

test('32.3, UI2: a rewind and a stop are asked about in a dialog, with no WCAG 2.2 AA violation light or dark, that gives the focus back to the control that opened it', async () => {
  const { page, problems } = await clientPage('light', OPENED);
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
  await page.emulateMedia({ colorScheme: 'dark' });
  // The colours change with a short transition; they are checked once it has ended.
  await page.waitForFunction(() => (globalThis as unknown as InPage).document.getAnimations().every((animation) => animation.playState === 'finished'), undefined, { timeout: WAIT_MS });
  await noViolations(page, 'the rewind dialog', 'dark');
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

// Last, since it fails a turn of the session the other tests read.
test('32.1, UI2, UI3: the agent\'s prose and a failed turn\'s notice have no WCAG 2.2 AA violation light or dark; the keyboard reaches the link and Send again, which puts the message back without sending it', async () => {
  const { page, problems } = await clientPage('light', OPENED);
  const answer = page.locator('#items .item.assistant', { hasText: 'The workflow finished.' });
  assert.equal(await answer.locator('h4').textContent(), 'What changed');
  assert.equal(await answer.locator('a').getAttribute('rel'), 'noopener noreferrer');
  assert.equal(await answer.locator('a').getAttribute('title'), 'https://example.com/docs');

  // The main agent's script has no reply left: the provider fails the next turn.
  await page.fill('#input', 'Now the tests.');
  await page.keyboard.press('Enter');
  const failed = page.locator('#items .item.notice', { hasText: 'The model provider returned an error' });
  await failed.waitFor({ timeout: WAIT_MS });
  await page.locator('#items .item.stopped', { hasText: 'Stopped: the model provider failed.' }).waitFor({ timeout: WAIT_MS });
  await settled(served.opened, 120_000);
  await failed.locator('summary', { hasText: 'Details' }).click();
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForFunction(() => (globalThis as unknown as InPage).document.getAnimations().every((animation) => animation.playState === 'finished'), undefined, { timeout: WAIT_MS });
    await noViolations(page, 'the agent\'s prose and a failed turn\'s notice', scheme);
  }

  // From the composer back through the conversation: the notice's Send again and Details, then the prose's link above.
  await page.fill('#input', '');
  await page.focus('#input');
  const backward: string[] = [];
  for (let step = 0; step < 30; step += 1) {
    await page.keyboard.press('Shift+Tab');
    const now = await focused(page);
    assert.equal(await focusShown(page), true, `the focus is shown on ${JSON.stringify(now)}`);
    backward.push(`${now.role}:${now.text.slice(0, 30)}`);
    if (now.text === 'the documentation') break;
  }
  const again = backward.indexOf('button:Send again');
  const details = backward.findIndex((stop) => stop.startsWith('summary:Details'));
  const link = backward.indexOf('a:the documentation');
  assert.ok(again >= 0 && details >= 0 && link > Math.max(again, details), `the notice's Send again and Details, then the link above them, are reached going back: ${backward.join(' | ')}`);

  const sent = await page.locator('#items .item.user').count();
  await failed.locator('button', { hasText: 'Send again' }).focus();
  await page.keyboard.press('Enter');
  assert.equal(await page.inputValue('#input'), 'Now the tests.');
  assert.equal((await focused(page)).id, 'input', 'the focus goes to the composer, to send or change the message');
  await page.waitForTimeout(500);
  assert.equal(await page.locator('#items .item.user').count(), sent, 'nothing was sent');
  assert.deepEqual(problems, []);
  await page.close();
});
