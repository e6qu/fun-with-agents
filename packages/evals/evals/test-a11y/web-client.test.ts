// The web client as `fwa serve` sends it, checked for accessibility in
// Chromium (DESIGN 32.2, UI2, UI3, the third review's A1 to A15): axe finds no
// WCAG 2.2 AA violation in any part of the workbench, in the light or the dark
// scheme, at 1280 and at 320 pixels, with a tooltip, the hover card, the usage
// popover, a phone's sheet and a dialog shown; the keyboard reaches every
// control in order, shows where the focus is, with a ring of 3:1, and is never
// trapped; F6 moves between the regions and the shortcuts move the focus to
// what they open; the centre's tabs, the agent tree, the file tree, the graph
// and the jump-to box answer the keys of their patterns; the theme button
// cycles the themes and the choice is kept and applied before the first paint,
// under the page's own content security policy; and the checks axe does not
// make hold: target sizes (on a touch screen too), text spacing, text at 200%,
// and no hidden control the keyboard reaches.
//
// The session is a real one, run by the scripted model: a program run, a
// file, and a workflow of two nodes, so that every part has something in it;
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
/** The widths every part is checked at: a desktop, and the narrowest that WCAG 1.4.10 asks a page to reflow to. */
const WIDE = 1280;
const NARROW = 320;
const SEND = '#send';
const THEME = '.topbar .fwa-theme-button';
const SHOWN_PANEL = '.centre-panel:not([hidden])';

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
  closest(selector: string): InPageElement | null;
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
  readonly location: { hash: string };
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
// One close per context, shared: a page's close event and after() both close it, and after() must wait for
// a close the event began before it closes the browser.
const closing = new Map<BrowserContext, Promise<void>>();
function closeContext(context: BrowserContext): Promise<void> {
  const started = closing.get(context);
  if (started !== undefined) return started;
  const close = context.close();
  closing.set(context, close);
  return close;
}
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
  // A snapshot as each turn opens, so that the turns offer a rewind.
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
  for (const context of contexts) await closeContext(context);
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
  const context = await browser.newContext({ colorScheme, viewport: { width: options.width, height: 800 }, hasTouch: options.touch });
  contexts.push(context);
  const page = await context.newPage();
  // A page's context goes with it: an open context keeps its idle connections to the server, and the
  // server holds server.maxConnections at once (C1.2), so contexts kept to the end would fill it.
  page.once('close', () => void closeContext(context));
  const problems: string[] = [];
  page.on('console', (entry) => {
    if (entry.type() === 'error' || entry.type() === 'warning') problems.push(`${entry.type()}: ${entry.text()}`);
  });
  page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
  await page.goto(options.token ? `${served.base}/#token=${TOKEN}` : `${served.base}/`);
  if (options.token) {
    await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
    await page.locator('#items .msg-agent', { hasText: 'The workflow finished.' }).waitFor({ timeout: WAIT_MS });
  }
  return { page, problems };
}

async function noViolations(page: Page, view: string, scheme: string): Promise<void> {
  const found = await violations(page);
  assert.equal(found.length, 0, `${view}, ${scheme}:\n${describe(found)}`);
}

/** Waits until every animation and transition has ended, so that colours are checked as they settle. */
async function settledAnimations(page: Page): Promise<void> {
  await page.waitForFunction(() => (globalThis as unknown as InPage).document.getAnimations().every((animation) => animation.playState === 'finished'), undefined, { timeout: WAIT_MS });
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

/** The region the focus is in, for F6. */
async function region(page: Page): Promise<string> {
  return page.evaluate(() => {
    const active = (globalThis as unknown as InPage).document.activeElement;
    for (const selector of ['header.topbar', '#strip-slot', '#left', '#centre', '#right', '#panel', '#status-slot']) if (active?.closest(selector) != null) return selector;
    return 'none';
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
    if (ringed(active.closest('.composer-box'))) return true; // the message field: the box around it shows the focus
    if (active.matches('input[type="radio"]') && ringed(active.nextElementSibling)) return true;
    const ring = active.querySelector(':scope > .fwa-graph-focus');
    return ring !== null && window.getComputedStyle(ring).stroke !== 'none';
  });
}

/** Whether a tooltip is shown: it is in the top layer while it is. */
async function tooltipShown(page: Page, control: string): Promise<boolean> {
  return page.locator(`${control} .fwa-tooltip`).evaluate((element) => (element as unknown as InPageElement).matches(':popover-open'));
}

/** The agent tree's row for a conversation. */
function agentRow(id: string): string {
  return `#view-agents [role="treeitem"][data-key="${id}"] > .fwa-tree-row`;
}

/** Waits for the page's address to name `hash`. */
async function hashIs(page: Page, hash: string): Promise<void> {
  await page.waitForFunction((wanted) => (globalThis as unknown as InPage).location.hash === wanted, hash, { timeout: WAIT_MS });
}

/** Goes to an address in the page, as a link or a typed address would. */
async function go(page: Page, hash: string): Promise<void> {
  await page.evaluate((wanted) => {
    (globalThis as unknown as InPage).location.hash = wanted;
  }, hash);
  await hashIs(page, hash);
}

/** Opens a centre view by its address, and waits until it has drawn what it read, or why it could not. */
async function openView(page: Page, agent: string, view: 'graph' | 'logs' | 'traces' | 'metrics', shown: string): Promise<void> {
  await go(page, `#agent/${agent}/${view}`);
  await page.waitForSelector(`${SHOWN_PANEL} :is(${shown}, .view-problem)`, { timeout: WAIT_MS });
  assert.equal(await page.locator(`${SHOWN_PANEL} .view-problem`).count(), 0, `the ${view} view read what it shows: ${await page.locator(SHOWN_PANEL).textContent()}`);
}

/** Opens out/notes.txt from the Files side bar: in a tab of its own. */
async function openFile(page: Page): Promise<void> {
  if ((await page.getAttribute('#app', 'data-left')) !== 'files') await page.click('#strip-files');
  await page.waitForSelector('#view-files [data-key="/workspace/out"]', { timeout: WAIT_MS });
  if ((await page.getAttribute('#view-files [data-key="/workspace/out"]', 'aria-expanded')) !== 'true') await page.click('#view-files [data-key="/workspace/out"] > .fwa-tree-row');
  await page.waitForSelector('#view-files [data-key="/workspace/out/notes.txt"]', { timeout: WAIT_MS });
  await page.click('#view-files [data-key="/workspace/out/notes.txt"] > .fwa-tree-row');
  await page.locator(`${SHOWN_PANEL} .view-meta`, { hasText: '6 bytes' }).waitFor({ timeout: WAIT_MS });
}

/** Opens the bottom panel on the first command's runs. */
async function openRuns(page: Page): Promise<void> {
  if ((await page.getAttribute('#app', 'data-panel')) === 'closed') await page.click('#toggle-panel');
  await page.waitForSelector('#run-panel .fwa-run', { timeout: WAIT_MS });
}

test('32.2, UI2, UI3, A1 to A15: axe finds no WCAG 2.2 AA violation in any part of the web client, light or dark, at 1280 and 320 pixels, with a tooltip, the hover card, the usage popover and the phone\'s sheets shown', async () => {
  for (const scheme of ['light', 'dark'] as const) {
    for (const width of [WIDE, NARROW]) {
      const at = `${scheme}, ${width} pixels`;
      const gate = await clientPage(scheme, { ...OPENED, token: false, width });
      await gate.page.waitForSelector('#gate:not([hidden])', { timeout: WAIT_MS });
      assert.equal((await focused(gate.page)).id, 'gate-token', 'the gate puts the focus in its field');
      await noViolations(gate.page, 'the gate', at);
      await gate.page.fill('#gate-token', 'not-the-token');
      await gate.page.click('#gate-form button[type="submit"]');
      await gate.page.locator('#gate-problem', { hasText: 'Wrong token' }).waitFor({ timeout: WAIT_MS });
      assert.equal(await gate.page.getAttribute('#gate-token', 'aria-invalid'), 'true', 'the field refused is marked, and its description says why (WCAG 3.3.1)');
      await noViolations(gate.page, 'the gate saying why', at);
      await gate.page.close();

      const { page, problems } = await clientPage(scheme, { ...OPENED, width });
      assert.equal(await page.evaluate(() => (globalThis as unknown as InPage).matchMedia('(prefers-color-scheme: dark)').matches), scheme === 'dark');
      await noViolations(page, 'the chat', at);
      await page.hover(SEND);
      await page.waitForFunction((control) => (globalThis as unknown as InPage).document.body.querySelector(`${control} .fwa-tooltip`)?.matches(':popover-open') === true, SEND, { timeout: WAIT_MS });
      await noViolations(page, 'the chat, with the tooltip of Send shown', at);
      await page.mouse.move(width / 2, 300);

      await openView(page, 'main', 'graph', '.fwa-graph-node');
      await noViolations(page, 'the session graph', at);
      await openView(page, 'main.w1', 'graph', '.fwa-graph-node');
      await noViolations(page, "a workflow's graph", at);
      await openView(page, 'main', 'logs', '.signals-count');
      await noViolations(page, 'the logs', at);
      await go(page, '#agent/main.w1.build');
      await page.locator('#items .msg-agent', { hasText: 'a.txt written' }).waitFor({ timeout: WAIT_MS });
      await noViolations(page, "a node agent's chat", at);
      await go(page, '#agent/main');
      await page.locator('#items .msg-agent', { hasText: 'The workflow finished.' }).waitFor({ timeout: WAIT_MS });

      if (width === WIDE) {
        await openFile(page);
        await noViolations(page, 'the files, with a file open', at);
        await page.click('#tab-chat');
        await openRuns(page);
        await noViolations(page, 'the panel, on a run', at);
        await page.keyboard.press('Control+Shift+`');
        await page.waitForSelector('#shell-panel .fwa-terminal-input:focus', { timeout: WAIT_MS });
        await noViolations(page, 'the panel, on a shell', at);
        await page.click('#panel-close');
        // The hover card, shown by the keyboard; and the usage popover.
        await page.keyboard.press('Alt+1');
        await page.keyboard.press('ArrowDown');
        await page.waitForSelector('.fwa-hovercard:not([hidden])', { timeout: WAIT_MS });
        await noViolations(page, 'the hover card of an agent', at);
        await page.keyboard.press('Escape');
        await page.click('#status-usage');
        await page.waitForSelector('.usage-popover:not([hidden])', { timeout: WAIT_MS });
        await noViolations(page, 'the usage popover', at);
        await page.keyboard.press('Escape');
      } else {
        // Narrow, as on a phone or at 400% zoom (A7): one surface at a time, and the agents and the rest in sheets.
        assert.equal(await page.isVisible('.phonebar'), true);
        await page.click('#phone-agents');
        await page.waitForSelector('#sheet-agents[open]', { timeout: WAIT_MS });
        await settledAnimations(page);
        await noViolations(page, 'the sheet of agents', at);
        await page.keyboard.press('Escape');
        assert.equal((await focused(page)).id, 'phone-agents', 'Escape closes the sheet and gives the focus back');
        await page.click('.phonebar [data-surface="more"]');
        await page.waitForSelector('#sheet-more[open]', { timeout: WAIT_MS });
        await settledAnimations(page);
        await noViolations(page, 'the More sheet', at);
        await page.keyboard.press('Escape');
        await page.click('.phonebar [data-surface="terminal"]');
        await page.waitForSelector('#run-panel .fwa-run', { timeout: WAIT_MS });
        await noViolations(page, 'the terminal surface', at);
        await page.click('.phonebar [data-surface="changes"]');
        await page.waitForSelector('#right #review-changes', { timeout: WAIT_MS });
        await noViolations(page, 'the changes surface', at);
        await page.click('.phonebar [data-surface="chat"]');
      }
      assert.deepEqual(problems, [], 'the page writes no error or warning');
      await page.close();
    }
  }
});

test('32.2, UI3, A3, A12: the keyboard reaches every control of the client in order, shows the focus there with a ring of 3:1, and is never trapped', async () => {
  const { page, problems } = await clientPage('light', OPENED);
  await page.evaluate(() => (globalThis as unknown as InPage).document.activeElement?.blur());

  // The skip link comes first, and moves the focus past the bars and the side bar, to the chat.
  await page.keyboard.press('Tab');
  assert.equal((await focused(page)).text, 'Skip to content');
  assert.equal(await focusShown(page), true, 'the skip link shows when it has the focus');
  await page.keyboard.press('Enter');
  assert.equal((await focused(page)).id, 'chat-panel');
  await page.evaluate(() => (globalThis as unknown as InPage).document.activeElement?.blur());

  // Forward through the whole page and round to its start; every stop shows the focus, with a ring of 3:1 against what is beside it (WCAG 1.4.11).
  const forward: string[] = [];
  for (let step = 0; step < 90; step += 1) {
    await page.keyboard.press('Tab');
    const now = await focused(page);
    assert.equal(await focusShown(page), true, `the focus is shown on ${JSON.stringify(now)}`);
    const ring = await focusRingContrast(page);
    assert.ok(ring === undefined || ring.ratio >= 3, `the focus ring on ${JSON.stringify(ring)} has a contrast of 3:1`);
    forward.push(now.id !== '' ? `#${now.id}` : `${now.role}:${now.key || now.text.slice(0, 30)}`);
  }
  // The regions in the order they are read: the top bar, the strip, the side bar, the centre, Review and the status bar.
  const order = ['a:Skip to content', '#jump', '#toggle-right', '#strip-agents', '#toggle-panel', 'treeitem:main', '#tab-chat', '#chat-scroll', '#input', '#send', '#status-usage'];
  // The Tab after the blur starts where the focus was, in the chat: one lap is read from the skip link on.
  const lap = forward.slice(Math.max(0, forward.indexOf('a:Skip to content')));
  const where = order.map((stop) => lap.findIndex((reached) => reached === stop || reached.startsWith(stop)));
  for (const [index, stop] of order.entries()) assert.ok((where[index] ?? -1) >= 0, `${stop} is reached, in ${lap.join(' ')}`);
  assert.deepEqual([...where].sort((a, b) => a - b), where, `the stops come in the order ${order.join(', ')}, in ${lap.join(' ')}`);
  assert.ok(lap.lastIndexOf('a:Skip to content') > (where[where.length - 1] ?? 0), 'and round to the start: nothing traps the focus');

  // And back: Shift+Tab leaves the composer as Tab entered it.
  await page.focus('#input');
  await page.keyboard.press('Shift+Tab');
  assert.notEqual((await focused(page)).id, 'input', 'the composer does not keep the focus');
  assert.deepEqual(problems, []);
  await page.close();
});

test('32.2, 32.3: F6 moves between the regions; Alt+1, Alt+2, Ctrl+K and Ctrl+Alt+B move the focus to what they open, and give it back', async () => {
  const { page, problems } = await clientPage('light', OPENED);
  await page.focus('#input');
  const visited: string[] = [];
  for (let step = 0; step < 6; step += 1) {
    await page.keyboard.press('F6');
    visited.push(await region(page));
  }
  assert.deepEqual(visited, ['#right', '#status-slot', 'header.topbar', '#strip-slot', '#left', '#centre'], 'F6 goes round the regions shown, the closed panel left out');
  await page.keyboard.press('Shift+F6');
  assert.equal(await region(page), '#left', 'Shift+F6 goes back');

  // Alt+1 and Alt+2: the side bar's views, with the focus in their trees.
  await page.focus('#input');
  await page.keyboard.press('Alt+2');
  await page.waitForSelector('#view-files [role="treeitem"]', { timeout: WAIT_MS });
  await page.waitForFunction(() => (globalThis as unknown as InPage).document.activeElement?.closest('#view-files') != null, undefined, { timeout: WAIT_MS });
  assert.equal((await focused(page)).role, 'treeitem');
  await page.keyboard.press('Alt+1');
  assert.equal((await focused(page)).role, 'treeitem');
  assert.equal(await page.getAttribute('#left', 'aria-label'), 'Agents');

  // Ctrl+K: the jump-to box, in a dialog, with the focus in it; Escape gives it back.
  await page.focus('#input');
  await page.keyboard.press('Control+k');
  await page.waitForSelector('#palette[open]', { timeout: WAIT_MS });
  assert.equal((await focused(page)).role, 'combobox');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#palette:not([open])', { state: 'attached', timeout: WAIT_MS });
  assert.equal((await focused(page)).id, 'input');

  // Ctrl+Alt+B: Review closes and opens; opened, the focus goes into it, and its button says whether it is open.
  assert.equal(await page.getAttribute('#toggle-right', 'aria-pressed'), 'true');
  await page.keyboard.press('Control+Alt+b');
  assert.equal(await page.getAttribute('#toggle-right', 'aria-pressed'), 'false');
  assert.equal(await page.isHidden('#right'), true);
  await page.keyboard.press('Control+Alt+b');
  assert.equal(await page.getAttribute('#toggle-right', 'aria-pressed'), 'true');
  assert.equal(await region(page), '#right');
  assert.deepEqual(problems, []);
  await page.close();
});

test('32.3, UI3, A2: the centre\'s tabs follow the tabs pattern; each has an address and a page title; Delete closes one', async () => {
  const { page, problems } = await clientPage('light', OPENED);
  assert.equal(await page.title(), 'main · fun-with-agents', 'the page title names the agent (A15)');
  for (const view of ['Graph', 'Logs', 'Metrics']) {
    await page.click('#open-view button[aria-haspopup]');
    await page.click(`#open-view [role="menuitem"][data-id="${view}"]`);
  }
  await hashIs(page, '#agent/main/metrics');
  const tabs = await page.locator('#centre-tabs [role="tab"]').allTextContents();
  assert.equal(tabs.length, 4, tabs.join(', '));
  await page.focus('#tab-chat');
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.getAttribute('#centre-tabs [role="tab"]:nth-child(2)', 'aria-selected'), 'true', 'a tab is shown as the arrows reach it');
  assert.match((await focused(page)).text, /Graph/);
  await hashIs(page, '#agent/main/graph');
  assert.equal(await page.isHidden('#chat-panel'), true);
  await page.keyboard.press('End');
  assert.match((await focused(page)).text, /Metrics/);
  await page.keyboard.press('Home');
  assert.equal((await focused(page)).id, 'tab-chat');
  await page.keyboard.press('ArrowLeft');
  assert.match((await focused(page)).text, /Metrics/, 'the arrows go round');
  assert.equal(await page.getAttribute('#tab-chat', 'tabindex'), '-1', 'one tab is in the tab order');
  // Tab goes from the tabs into the view shown.
  await page.keyboard.press('Delete');
  await page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelectorAll('#centre-tabs [role="tab"]').length === 3, undefined, { timeout: WAIT_MS });
  assert.equal((await focused(page)).role, 'tab', 'the focus stays on the tabs when one is closed');
  assert.match((await focused(page)).text, /Logs/);
  await page.focus('#tab-chat');
  await page.keyboard.press('Delete');
  assert.equal(await page.locator('#tab-chat').count(), 1, 'the chat cannot be closed');
  assert.deepEqual(problems, []);
  await page.close();
});

test('32.3, UI6: the agent tree follows the tree pattern, the breadcrumb leads to the root, and Back and Forward move between addresses', async () => {
  const { page, problems } = await clientPage('light', OPENED);
  const tree = '#view-agents [role="tree"]';
  assert.equal(await page.getAttribute(`${tree} [data-key="main"]`, 'aria-selected'), 'true', 'the agent open is chosen in the tree');
  await page.focus(`${tree} [role="treeitem"][tabindex="0"]`);
  await page.keyboard.press('Home');
  assert.equal((await focused(page)).key, 'main');
  await page.keyboard.press('ArrowDown');
  assert.equal((await focused(page)).key, 'main.w1', 'the workflow is under the agent that started it');
  await page.keyboard.press('ArrowDown');
  assert.equal((await focused(page)).key, 'main.w1.plan', 'and its nodes under it');
  await page.keyboard.press('ArrowLeft');
  assert.equal((await focused(page)).key, 'main.w1', 'Left goes to the parent');
  await page.keyboard.press('ArrowLeft');
  assert.equal(await page.getAttribute(`${tree} [data-key="main.w1"]`, 'aria-expanded'), 'false', 'Left on an open branch closes it');
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.getAttribute(`${tree} [data-key="main.w1"]`, 'aria-expanded'), 'true');
  await page.keyboard.press('End');
  assert.equal((await focused(page)).key, await page.locator(`${tree} [role="treeitem"]`).last().getAttribute('data-key'), 'End goes to the last item');
  assert.notEqual((await focused(page)).key, served.service.info().directory, "the session's log is not an agent, so not in the tree");
  // It is a button under the tree, named in words.
  assert.equal((await page.textContent('#view-agents #open-session-log'))?.trim(), 'Session log');
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  assert.equal((await focused(page)).key, 'main.w1.build');
  await page.keyboard.press('Enter');
  await page.locator('#chat-heading', { hasText: 'main.w1.build' }).waitFor({ state: 'attached', timeout: WAIT_MS });
  assert.equal((await focused(page)).key, 'main.w1.build', 'opening an agent keeps the focus in the tree');
  await hashIs(page, '#agent/main.w1.build');
  assert.equal(await page.title(), 'main.w1.build · fun-with-agents');

  // The breadcrumb: the trail from the root, the agent open marked as the page.
  const crumbs = await page.locator('#crumbs nav[aria-label="Breadcrumb"] button').allTextContents();
  assert.deepEqual(crumbs, ['main', 'main.w1', 'main.w1.build']);
  assert.equal(await page.getAttribute('#crumbs [aria-current="page"]', 'data-key'), 'crumb:main.w1.build');
  await page.focus('#crumbs [data-key="crumb:main.w1"]');
  await page.keyboard.press('Enter');
  await page.locator('#chat-heading', { hasText: /^main\.w1$/ }).waitFor({ state: 'attached', timeout: WAIT_MS });
  await hashIs(page, '#agent/main.w1');

  // Back and Forward, through the History API.
  await page.goBack();
  await hashIs(page, '#agent/main.w1.build');
  await page.locator('#chat-heading', { hasText: 'main.w1.build' }).waitFor({ state: 'attached', timeout: WAIT_MS });
  await page.goForward();
  await page.locator('#chat-heading', { hasText: /^main\.w1$/ }).waitFor({ state: 'attached', timeout: WAIT_MS });

  // Alt+Up: the agent that started this one.
  await page.focus('#chat-scroll');
  await page.keyboard.press('Alt+ArrowUp');
  await page.locator('#chat-heading', { hasText: /^main$/ }).waitFor({ state: 'attached', timeout: WAIT_MS });

  // An address opened afresh shows what it names.
  await go(page, '#agent/main.w1/graph');
  await page.reload();
  await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
  await page.locator('#chat-heading', { hasText: /^main\.w1$/ }).waitFor({ state: 'attached', timeout: WAIT_MS });
  await page.waitForSelector(`${SHOWN_PANEL} .fwa-graph-node`, { timeout: WAIT_MS });
  assert.deepEqual(problems, []);
  await page.close();
});

test('32.2, UI3, A3: the file tree follows the tree pattern: arrows, Home, type-ahead, and Enter to open a file in a tab', async () => {
  const { page, problems } = await clientPage('light', OPENED);
  await page.keyboard.press('Alt+2');
  await page.waitForSelector('#view-files [data-key="/workspace/out"]', { timeout: WAIT_MS });
  await page.focus('#view-files [role="treeitem"][tabindex="0"]');
  await page.keyboard.press('Home');
  assert.equal((await focused(page)).role, 'treeitem');
  await page.keyboard.type('o');
  assert.equal((await focused(page)).key, '/workspace/out', 'a letter moves to the next item that starts with it');
  await page.keyboard.press('ArrowRight');
  await page.waitForSelector('#view-files [data-key="/workspace/out/notes.txt"]', { timeout: WAIT_MS });
  assert.equal(await page.getAttribute('#view-files [data-key="/workspace/out"]', 'aria-expanded'), 'true');
  assert.equal((await focused(page)).key, '/workspace/out', 'opening a directory keeps the focus on it');
  await page.keyboard.press('ArrowRight');
  assert.match((await focused(page)).key, /^\/workspace\/out\//, 'Right on an open directory goes to its first child');
  await page.focus('#view-files [data-key="/workspace/out/notes.txt"]');
  await page.keyboard.press('Enter');
  await page.locator(`${SHOWN_PANEL} .view-meta`, { hasText: '6 bytes' }).waitFor({ timeout: WAIT_MS });
  assert.equal(await page.getAttribute('#view-files [data-key="/workspace/out/notes.txt"]', 'aria-selected'), 'true');
  assert.equal((await focused(page)).key, '/workspace/out/notes.txt', 'the focus stays in the tree when it is drawn again');
  await page.keyboard.press('ArrowLeft');
  assert.equal((await focused(page)).key, '/workspace/out', 'Left goes to the parent');
  await page.keyboard.press('ArrowLeft');
  assert.equal(await page.getAttribute('#view-files [data-key="/workspace/out"]', 'aria-expanded'), 'false', 'Left on an open directory closes it');
  assert.deepEqual(problems, []);
  await page.close();
});

test('32.3, UI5: a workflow\'s graph is its nodes in layers, moved through by the keyboard, each opening its agent, with the focus on the tab shown', async () => {
  const { page, problems } = await clientPage('light', OPENED);
  await openView(page, 'main.w1', 'graph', '.fwa-graph-node');
  // The nodes are drawn as soon as the graph is read, and their states follow it: what they ended as can come a moment later.
  await page.locator(`${SHOWN_PANEL} table .fwa-badge`, { hasText: 'Succeeded' }).first().waitFor({ timeout: WAIT_MS });
  const words = await page.locator(`${SHOWN_PANEL} table .fwa-badge`).allTextContents();
  assert.ok(words.includes('Succeeded'), `the nodes' states are said in words: ${words.join(', ')}`);
  assert.equal(await page.locator(`${SHOWN_PANEL} details.edge`).count(), 1, 'the edge is listed with what it carries');
  await page.click(`${SHOWN_PANEL} details.edge summary`);
  assert.match((await page.textContent(`${SHOWN_PANEL} details.edge pre`)) ?? '', /Write out\/a\.txt\./, 'the edge carries what plan said');
  await page.focus(`${SHOWN_PANEL} .fwa-graph-node[tabindex="0"]`);
  await page.keyboard.press('Home');
  assert.equal((await focused(page)).key, 'node:plan', 'the first layer comes first');
  await page.keyboard.press('End');
  assert.equal((await focused(page)).key, 'node:build');
  assert.ok(await focusShown(page));
  await page.keyboard.press('Enter');
  await page.locator('#chat-heading', { hasText: 'main.w1.build' }).waitFor({ state: 'attached', timeout: WAIT_MS });
  assert.equal((await focused(page)).id, 'tab-chat', 'the box that had the focus is gone: the focus goes to the tab shown, which names the agent');
  assert.deepEqual(problems, []);
  await page.close();
});

test('32.3, UI6: the jump-to box follows the combobox pattern and opens an agent, a workflow node or a file', async () => {
  const { page, problems } = await clientPage('light', OPENED);
  const box = '#palette [role="combobox"]';
  await page.click('#jump');
  await page.waitForSelector('#palette[open]', { timeout: WAIT_MS });
  assert.equal(await page.getAttribute(box, 'aria-expanded'), 'false');
  await page.keyboard.type('build');
  assert.equal(await page.getAttribute(box, 'aria-expanded'), 'true', 'typing lists the matches');
  await page.keyboard.press('ArrowDown');
  const chosen = await page.getAttribute(box, 'aria-activedescendant');
  assert.ok(chosen !== null && chosen !== '');
  assert.equal(await page.textContent(`#${chosen} .fwa-combobox-label`), 'main.w1 › build');
  assert.equal((await focused(page)).role, 'combobox', 'the focus stays in the field');
  await page.keyboard.press('Enter');
  await page.locator('#chat-heading', { hasText: 'main.w1.build' }).waitFor({ state: 'attached', timeout: WAIT_MS });
  await page.waitForSelector('#palette:not([open])', { state: 'attached', timeout: WAIT_MS });
  assert.equal((await focused(page)).id, 'jump', 'the focus goes back to the button that opened it');

  // A workflow opens on its graph.
  await page.keyboard.press('Control+k');
  await page.keyboard.type('main.w1');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.textContent(`#${await page.getAttribute(box, 'aria-activedescendant')} .fwa-combobox-label`), 'main.w1');
  await page.keyboard.press('Enter');
  await hashIs(page, '#agent/main.w1/graph');

  // A file the Files view has read.
  await go(page, '#agent/main');
  await openFile(page);
  await page.click('#tab-chat');
  await page.keyboard.press('Control+k');
  await page.keyboard.type('notes');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await hashIs(page, '#agent/main/file/workspace/out/notes.txt');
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
    // The refusal is text beside the control, in a status, so that it is read out when it appears (WCAG 3.3.1, 4.1.3).
    await page.locator('#attach-problem[role="status"]', { hasText: /^notes\.txt: / }).waitFor({ timeout: WAIT_MS });
    await noViolations(page, 'the composer with an image attached and a file refused', scheme);

    // From the message, Shift+Tab goes to the attach button, then to the image's remove button; each shows the focus.
    await page.focus('#input');
    await page.keyboard.press('Shift+Tab');
    assert.equal((await focused(page)).id, 'attach');
    assert.equal(await focusShown(page), true);
    await page.keyboard.press('Shift+Tab');
    assert.equal((await focused(page)).text, 'Remove dot.png', 'the remove button is named for its image');
    assert.equal(await focusShown(page), true);
    // Enter removes it; the focus, with nothing left to remove, goes to the attach button.
    await page.keyboard.press('Enter');
    assert.equal(await page.isHidden('#attachments'), true);
    assert.equal((await focused(page)).id, 'attach');
    await page.keyboard.press('Tab');
    assert.equal((await focused(page)).id, 'input', 'and on to the message');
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
    assert.ok(box !== null && box.x + box.width >= width - 48 && box.y < 56, `the theme button is at the top right at ${width} pixels: ${JSON.stringify(box)}`);
    assert.equal(await page.evaluate(() => {
      const window = globalThis as unknown as InPage;
      return window.getComputedStyle(window.document.documentElement).colorScheme;
    }), 'light dark');
    assert.equal(await themeName(page), 'Theme: System');
    await page.focus(THEME);
    await page.keyboard.press('Enter');
    assert.equal(await page.getAttribute('html', 'data-theme'), 'light');
    assert.equal(await themeName(page), 'Theme: Light');
    await page.keyboard.press('Space');
    assert.equal(await page.getAttribute('html', 'data-theme'), 'dark');
    assert.equal(await themeName(page), 'Theme: Dark');
    assert.ok(await tooltipShown(page, THEME), 'the tooltip, which says the same, shows while the button has the focus');
    await page.reload();
    // Read before any module has run: the inline script in the head set it.
    assert.equal(await page.evaluate(() => (globalThis as unknown as InPage).document.documentElement.dataset['theme']), 'dark');
    await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
    assert.equal(await themeName(page), 'Theme: Dark');
    await noViolations(page, 'the chat, dark by choice', 'light system');
    await page.focus(THEME);
    await page.keyboard.press('Enter');
    assert.equal(await page.getAttribute('html', 'data-theme'), null);
    assert.equal(await page.evaluate(() => (globalThis as unknown as InPage).localStorage.getItem('fwa.theme')), null);
    assert.equal((await focused(page)).text, 'Theme: System', 'the focus stays on the button');
    assert.deepEqual(problems, [], 'the boot script ran under the policy, with no refusal');
    await page.close();
  }
});

test('32.1, UI3: an icon button\'s tooltip shows when the keyboard reaches it, beside the button and not over it, and Escape hides it with the focus kept', async () => {
  const { page, problems } = await clientPage('light', OPENED);
  assert.equal(await page.isHidden('#working'), true, 'nothing says a turn runs');
  await page.focus('#input');
  for (let step = 0; step < 6 && (await focused(page)).id !== 'send'; step += 1) await page.keyboard.press('Tab');
  assert.equal((await focused(page)).text, 'Send', 'the icon button is named by its tooltip');
  assert.equal(await tooltipShown(page, SEND), true, 'the focus shows the tooltip');
  const [control, tip] = await Promise.all([page.locator(SEND).boundingBox(), page.locator(`${SEND} .fwa-tooltip`).boundingBox()]);
  assert.ok(control !== null && tip !== null);
  assert.ok(tip.y >= control.y + control.height || tip.y + tip.height <= control.y || tip.x >= control.x + control.width || tip.x + tip.width <= control.x, 'the tooltip never covers the button that has the focus (WCAG 2.4.11)');
  await noViolations(page, 'the tooltip of Send', 'light');
  await page.keyboard.press('Escape');
  assert.equal(await tooltipShown(page, SEND), false, 'Escape hides it (WCAG 1.4.13)');
  assert.equal((await focused(page)).text, 'Send', 'and the focus stays on the button');
  assert.deepEqual(problems, []);
  await page.close();
});

test('32.3, 2.5.5: on a phone the surfaces are chosen in a bottom bar, the agents open in a sheet that Escape closes, and on a touch screen the bars and the composer have targets of 44 by 44 pixels', async () => {
  for (const width of [390, NARROW]) {
    const { page, problems } = await clientPage('light', { ...OPENED, width, touch: true });
    assert.equal(await page.evaluate(() => (globalThis as unknown as InPage).matchMedia('(pointer: coarse)').matches), true, 'the page sees a coarse pointer');
    assert.equal(await page.isHidden('#left'), true, 'the side bar does not push the chat aside');
    assert.equal(await page.getAttribute('.phonebar', 'aria-label'), 'Surfaces');
    assert.deepEqual(await smallTargets(page, ':is(.phonebar, .topbar, #composer)', TARGET_TOUCH), []);
    await page.focus('#phone-agents');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#sheet-agents[open]', { timeout: WAIT_MS });
    assert.equal((await focused(page)).key, 'main', 'the sheet opens with the focus on the agent shown');
    assert.deepEqual(await hiddenFocusables(page), []);
    // A branch of the sheet's tree closes and opens again, as in the side bar.
    await page.keyboard.press('ArrowDown');
    assert.equal((await focused(page)).key, 'main.w1');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await page.getAttribute('#sheet-agents [data-key="main.w1"]', 'aria-expanded'), 'false', 'Left on an open branch closes it');
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.getAttribute('#sheet-agents [data-key="main.w1"]', 'aria-expanded'), 'true');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#sheet-agents:not([open])', { state: 'attached', timeout: WAIT_MS });
    assert.equal((await focused(page)).id, 'phone-agents', 'Escape closes it and gives the focus back to its button');
    // The composer stays at the bottom of the window, above the bar.
    const [composer, bar] = await Promise.all([page.locator('#composer').boundingBox(), page.locator('.phonebar').boundingBox()]);
    assert.ok(composer !== null && bar !== null && composer.y > 0 && composer.y + composer.height <= bar.y + 1 && bar.y + bar.height <= 801, `the composer and the bar are in view: ${JSON.stringify({ composer, bar })}`);
    assert.deepEqual(problems, []);
    await page.close();
  }
  for (const width of [1024, WIDE]) {
    const { page, problems } = await clientPage('light', { ...OPENED, width });
    assert.equal(await page.isHidden('.phonebar'), true);
    const [left, centre] = await Promise.all([page.locator('#left').boundingBox(), page.locator('#centre').boundingBox()]);
    assert.ok(left !== null && centre !== null && centre.x >= left.x + left.width - 1, `at ${width} pixels the side bar is at the left of the centre`);
    assert.deepEqual(problems, []);
    await page.close();
  }
});

test('32.3, 1.4.10: the tables of the logs and the metrics keep their headers and numbers whole and scroll sideways in a box the keyboard reaches', async () => {
  const { page, problems } = await clientPage('light', { ...OPENED, width: NARROW });
  for (const [view, label] of [['logs', 'Log records'], ['metrics', 'Metrics']] as const) {
    await openView(page, 'main', view, '.signals-count');
    const box = page.locator(`${SHOWN_PANEL} .fwa-table-scroll`).first();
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
    }, `${SHOWN_PANEL} .fwa-table-scroll :is(thead th, .fwa-numeric)`);
    assert.deepEqual(broken, [], `in the ${view}, no header or number is broken across lines`);
  }
  assert.deepEqual(problems, []);
  await page.close();
});

test('32.2, UI3: targets are 24 by 24 at the least, no hidden control is reached by the keyboard, and text with wider spacing or at 200% is neither cut nor pushed sideways, in every part, light and dark', async () => {
  for (const scheme of ['light', 'dark'] as const) {
    const { page, problems } = await clientPage(scheme, OPENED);
    const parts: readonly (readonly [string, string, () => Promise<void>])[] = [
      ['the chat', '#centre', async () => go(page, '#agent/main')],
      ['the graph', '#centre', async () => openView(page, 'main', 'graph', '.fwa-graph-node')],
      ['a file', '#centre', async () => openFile(page)],
      ['the logs', '#centre', async () => openView(page, 'main', 'logs', '.signals-count')],
      ['the traces', '#centre', async () => openView(page, 'main', 'traces', '.signals-count')],
      ['the metrics', '#centre', async () => openView(page, 'main', 'metrics', '.signals-count')],
      ['the panel', '#panel', async () => {
        await go(page, '#agent/main');
        await openRuns(page);
      }],
    ];
    for (const [name, measured, open] of parts) {
      await page.setViewportSize({ width: WIDE, height: 800 });
      await open();
      assert.deepEqual(await smallTargets(page, '#app', TARGET_MIN), [], `${name}, ${scheme}: every target is 24 by 24 (WCAG 2.5.8)`);
      assert.deepEqual(await hiddenFocusables(page), [], `${name}, ${scheme}: nothing hidden from assistive technology takes the focus`);
      // Wider spacing at both widths; text at 200% at the desktop's width, as WCAG 1.4.4 asks (1.4.10 covers the narrow width).
      for (const [css, what, widths] of [[TEXT_SPACING, 'with the spacing of WCAG 1.4.12', [WIDE, NARROW]], [TEXT_200, 'at 200% (WCAG 1.4.4)', [WIDE]]] as const) {
        const remove = await addStyle(page, css);
        for (const width of widths) {
          await page.setViewportSize({ width, height: 800 });
          // On a phone the panel is a surface of its own, chosen in the bottom bar.
          if (width === NARROW && measured === '#panel') await page.click('.phonebar [data-surface="terminal"]');
          assert.deepEqual(await lostText(page, '#app'), [], `${name}, ${scheme}, ${width} pixels, text ${what}: nothing is cut or pushed sideways`);
          const box = await page.locator(measured).boundingBox();
          assert.ok(box !== null && box.height >= 200, `${name}, ${scheme}, ${width} pixels, text ${what}: the part keeps a height to read in (${JSON.stringify(box)})`);
        }
        await remove();
      }
    }
    // The focus ring in the dark scheme too: every stop of the page, round once.
    await page.setViewportSize({ width: WIDE, height: 800 });
    await go(page, '#agent/main');
    await page.focus('#tab-chat');
    for (let step = 0; step < 50; step += 1) {
      await page.keyboard.press('Tab');
      const ring = await focusRingContrast(page);
      assert.ok(ring === undefined || ring.ratio >= 3, `${scheme}: the focus ring on ${JSON.stringify(ring)} has a contrast of 3:1`);
    }
    assert.deepEqual(problems, []);
    await page.close();
  }
});

test('32.3, UI2: a rewind is asked about in a dialog, with no WCAG 2.2 AA violation light or dark, that gives the focus back to the control that opened it', async () => {
  const { page, problems } = await clientPage('light', OPENED);
  const rewind = page.locator('#review-turns .fwa-row-actions button').filter({ hasText: /^Rewind to turn \d+…$/ }).first();
  await rewind.waitFor({ timeout: WAIT_MS });
  const name = (await rewind.textContent()) ?? '';
  await rewind.focus();
  await page.keyboard.press('Enter');
  await page.waitForSelector('dialog[open]', { timeout: WAIT_MS });
  assert.match((await page.textContent('dialog[open] h2')) ?? '', /^Rewind to turn \d+\?$/);
  assert.equal((await focused(page)).text, 'Cancel', 'the dialog opens on the choice that changes nothing');
  // The dialog fades in; its colours are checked once it has.
  await page.waitForFunction(() => (globalThis as unknown as InPage).document.body.querySelector('dialog[open]')?.getAnimations().every((animation) => animation.playState === 'finished') === true, undefined, { timeout: WAIT_MS });
  await noViolations(page, 'the rewind dialog', 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await settledAnimations(page);
  await noViolations(page, 'the rewind dialog', 'dark');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelectorAll('dialog[open]').length === 0, undefined, { timeout: WAIT_MS });
  assert.equal((await focused(page)).text, name, 'Escape gives the focus back to the rewind button');
  assert.deepEqual(problems, []);
  await page.close();
});

// Last, since it fails a turn of the session the other tests read.
test('32.1, UI2, UI3: the agent\'s prose and a failed turn\'s notice have no WCAG 2.2 AA violation light or dark; the keyboard reaches the link and Retry, which puts the message back without sending it', async () => {
  const { page, problems } = await clientPage('light', OPENED);
  const answer = page.locator('#items .msg-agent', { hasText: 'The workflow finished.' });
  assert.equal(await answer.locator('h4').textContent(), 'What changed');
  assert.equal(await answer.locator('a').getAttribute('rel'), 'noopener noreferrer');
  assert.equal(await answer.locator('a').getAttribute('title'), 'https://example.com/docs');

  // The main agent's script has no reply left: the provider fails the next turn.
  await page.fill('#input', 'Now the tests.');
  await page.keyboard.press('Enter');
  const failed = page.locator('#items .fwa-notice--error', { hasText: 'Provider error' });
  await failed.waitFor({ timeout: WAIT_MS });
  await page.locator('#items .stopped', { hasText: 'Stopped: provider error' }).waitFor({ timeout: WAIT_MS });
  await settled(served.opened, 120_000);
  await failed.locator('summary', { hasText: 'Details' }).click();
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await settledAnimations(page);
    await noViolations(page, 'the agent\'s prose and a failed turn\'s notice', scheme);
  }

  // From the composer back through the chat: the notice's Retry and Details, then the prose's link above.
  await page.fill('#input', '');
  await page.focus('#input');
  const backward: string[] = [];
  for (let step = 0; step < 40; step += 1) {
    await page.keyboard.press('Shift+Tab');
    const now = await focused(page);
    assert.equal(await focusShown(page), true, `the focus is shown on ${JSON.stringify(now)}`);
    backward.push(`${now.role}:${now.text.slice(0, 30)}`);
    if (now.text === 'the documentation') break;
  }
  const retry = backward.indexOf('button:Retry');
  const details = backward.findIndex((stop) => stop.startsWith('summary:Details'));
  const link = backward.indexOf('a:the documentation');
  assert.ok(retry >= 0 && details >= 0 && link > Math.max(retry, details), `the notice's Retry and Details, then the link above them, are reached going back: ${backward.join(' | ')}`);

  const sent = await page.locator('#items .msg-user').count();
  await failed.locator('button', { hasText: 'Retry' }).focus();
  await page.keyboard.press('Enter');
  assert.equal(await page.inputValue('#input'), 'Now the tests.');
  assert.equal((await focused(page)).id, 'input', 'the focus goes to the composer, to send or change the message');
  await page.waitForTimeout(500);
  assert.equal(await page.locator('#items .msg-user').count(), sent, 'nothing was sent');
  assert.deepEqual(problems, []);
  await page.close();
});
