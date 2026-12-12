// The bottom panel of the web client, checked for accessibility in Chromium
// (design 32.5, 32.2, UI2, UI3): axe finds no WCAG 2.2 AA violation in the
// panel with the agent's runs and two shells, in the rename dialog, or on a
// phone, light and dark; the Shells tabs answer the arrows, Home, End and F2;
// Tab goes from the tabs to "New shell", the panel's tools, the output and the
// prompt, shows the focus at each, and is never trapped; and a shell's output
// is not a live region: the page says in one polite sentence how each command
// ended, and never reads out what it printed.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';
import { client } from '@fwa/codec';
import { none } from '@fwa/core';
import { describe, focusRingContrast, violations } from '@fwa/design/a11y-testing';
import { call, reply, say, scriptedProvider } from '../src/index.ts';
import { TOKEN, serve } from '../test/server-support.ts';
import type { Served } from '../test/server-support.ts';
import { settled } from '../test/support.ts';

const WAIT_MS = 30_000;
const SHELL_TABS = '#panel [role="tablist"][aria-label="Shells"] [role="tab"]';
const RUN_TABS = '#panel [role="tablist"][aria-label="Runs"] [role="tab"]';

interface InPageElement {
  readonly id: string;
  readonly tagName: string;
  readonly className: unknown;
  readonly textContent: string | null;
  getAttribute(name: string): string | null;
  closest(selector: string): InPageElement | null;
}

interface InPage {
  readonly document: {
    readonly activeElement: InPageElement | null;
    readonly body: InPageElement;
    querySelectorAll(selector: string): ArrayLike<InPageElement>;
    getAnimations(): readonly { readonly playState: string }[];
  };
  getComputedStyle(element: InPageElement): { readonly outlineStyle: string; readonly outlineWidth: string };
}

let browser: Browser;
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
const sessions: Served[] = [];

before(async () => {
  browser = await chromium.launch();
});

after(async () => {
  for (const context of contexts) await closeContext(context);
  await browser.close();
  for (const served of sessions) await served.close();
});

/** A session for each test, so that its shells are numbered from 1. The agent runs one program, so that the panel has a run beside the shells. */
async function session(name: string): Promise<Served> {
  const scripted = scriptedProvider('anthropic', [reply(call('m1', 'shell', { command: 'echo built' })), reply(say('Done.'))]);
  const served = await serve(name, scripted.provider);
  sessions.push(served);
  const sent = await fetch(`${served.base}/v3/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: client.sendRequest.encode({ text: 'Build it.', images: [], priority: 'Next', trace: none }),
  });
  assert.equal(sent.status, 204);
  await settled(served.opened);
  return served;
}

/** Waits until no animation runs, so that axe measures the colours as they end up (a dialog fades in). */
async function settledAnimations(page: Page): Promise<void> {
  await page.waitForFunction(() => (globalThis as unknown as InPage).document.getAnimations().every((animation) => animation.playState === 'finished'), undefined, { timeout: WAIT_MS });
}

async function panelPage(served: Served, colorScheme: 'light' | 'dark'): Promise<{ readonly page: Page; readonly problems: string[] }> {
  const context = await browser.newContext({ colorScheme, viewport: { width: 1280, height: 800 } });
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
  await page.goto(`${served.base}/#token=${TOKEN}`);
  await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
  await page.locator('#items .msg-agent', { hasText: 'Done.' }).waitFor({ timeout: WAIT_MS });
  return { page, problems };
}

/** Opens the panel on a shell, from the composer, with the focus at its prompt. */
async function openShell(page: Page): Promise<void> {
  await page.focus('#input');
  await page.keyboard.press('Control+`');
  await page.waitForSelector('#shell-panel .fwa-terminal-input:focus', { timeout: WAIT_MS });
}

/** A second shell, made with Ctrl+Shift+`, and shown. */
async function newShell(page: Page): Promise<void> {
  const before = await page.locator(SHELL_TABS).count();
  await page.keyboard.press('Control+Shift+`');
  await page.waitForFunction((wanted) => (globalThis as unknown as InPage).document.querySelectorAll('#panel [role="tablist"][aria-label="Shells"] [role="tab"]').length === wanted, before + 1, { timeout: WAIT_MS });
  await page.waitForSelector('#shell-panel .fwa-terminal-input:focus', { timeout: WAIT_MS });
}

/** Runs a command in the shell shown and waits for its end. */
async function run(page: Page, command: string): Promise<void> {
  const ends = await page.locator('#shell-panel .fwa-shell-line--end').count();
  const input = page.locator('#shell-panel .fwa-terminal-input');
  await input.fill(command);
  await input.press('Enter');
  await page.waitForFunction(
    (wanted) => {
      const found = (globalThis as unknown as InPage).document.querySelectorAll('#shell-panel .fwa-shell-line--end');
      return found.length === wanted && found[found.length - 1]?.textContent !== 'running';
    },
    ends + 1,
    { timeout: WAIT_MS },
  );
}

async function noViolations(page: Page, view: string): Promise<void> {
  const found = await violations(page);
  assert.equal(found.length, 0, `${view}:\n${describe(found)}`);
}

async function focused(page: Page): Promise<{ readonly id: string; readonly role: string; readonly text: string }> {
  return page.evaluate(() => {
    const active = (globalThis as unknown as InPage).document.activeElement;
    if (active === null) return { id: '', role: 'none', text: '' };
    return { id: active.id, role: active.getAttribute('role') ?? active.tagName.toLowerCase(), text: (active.getAttribute('aria-label') ?? active.textContent ?? '').trim() };
  });
}

/** The element with the focus shows a ring, or the tab strip's own. */
async function focusShown(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const window = globalThis as unknown as InPage;
    const active = window.document.activeElement;
    if (active === null || active === window.document.body) return true;
    const style = window.getComputedStyle(active);
    return style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0;
  });
}

test('32.5, 32.2, UI2: axe finds no WCAG 2.2 AA violation in the panel with runs and shells, in the rename dialog, or on a phone, light and dark', async () => {
  const served = await session('web-a11y-panel');
  for (const scheme of ['light', 'dark'] as const) {
    const { page, problems } = await panelPage(served, scheme);
    await openShell(page);
    await run(page, 'echo ready; ls /workspace');
    await run(page, 'cat /workspace/missing');
    await newShell(page);
    await page.locator('#shell-panel .fwa-terminal-input').fill('typed, not run');
    await noViolations(page, `the panel on a shell, ${scheme}`);
    await page.locator(RUN_TABS).first().click();
    await page.waitForSelector('#run-panel .fwa-run', { timeout: WAIT_MS });
    await noViolations(page, `the panel on the agent's run, ${scheme}`);
    await page.locator(SHELL_TABS).first().click();
    await page.keyboard.press('F2');
    await page.locator('dialog[open]', { hasText: 'Rename shell' }).waitFor({ timeout: WAIT_MS });
    await settledAnimations(page);
    await noViolations(page, `a shell being renamed, ${scheme}`);
    await page.keyboard.press('Escape');
    await page.waitForSelector('dialog.fwa-dialog', { state: 'detached', timeout: WAIT_MS });
    await page.setViewportSize({ width: 390, height: 800 });
    await page.click('.phonebar [data-surface="terminal"]');
    await page.waitForSelector('#panel', { state: 'visible', timeout: WAIT_MS });
    await noViolations(page, `the panel on a phone, ${scheme}`);
    assert.deepEqual(problems, []);
    await page.close();
  }
});

test('32.5, UI3: the Shells tabs answer the arrows, Home, End and F2; Tab goes on to New shell, the tools, the output and the prompt, with the focus shown, and out again', async () => {
  const { page, problems } = await panelPage(await session('web-a11y-shell-keys'), 'light');
  await openShell(page);
  await newShell(page);
  await newShell(page);
  await page.locator(SHELL_TABS).first().click();
  assert.equal(await page.locator(`${SHELL_TABS}[tabindex="0"]`).count(), 1, 'one shell tab is in the tab order');
  assert.equal(await page.locator(`${RUN_TABS}[tabindex="0"]`).count(), 1, 'and one run tab: each strip is a tab stop of its own');

  // The arrows choose as they move (automatic activation), and wrap; Home and End go to the ends.
  await page.keyboard.press('ArrowRight');
  assert.equal((await focused(page)).id, 'shell-tab-2');
  assert.equal(await page.getAttribute('#shell-tab-2', 'aria-selected'), 'true', 'a tab is chosen as the focus reaches it');
  assert.equal(await page.getAttribute('#shell-panel', 'aria-labelledby'), 'shell-tab-2', 'the panel is labelled by the tab shown');
  await page.keyboard.press('End');
  assert.equal((await focused(page)).id, 'shell-tab-3');
  await page.keyboard.press('ArrowRight');
  assert.equal((await focused(page)).id, 'shell-tab-1', 'the arrows wrap');
  await page.keyboard.press('End');
  await page.keyboard.press('Home');
  assert.equal((await focused(page)).id, 'shell-tab-1');
  assert.equal(await page.getAttribute('#shell-tab-1', 'aria-keyshortcuts'), 'F2');

  // F2 renames; Escape cancels and gives the focus back to the tab.
  await page.keyboard.press('F2');
  const dialog = page.locator('dialog[open]', { hasText: 'Rename shell' });
  await dialog.waitFor({ timeout: WAIT_MS });
  assert.equal((await focused(page)).text, 'Name', 'the focus is in the name field');
  await page.keyboard.press('Escape');
  // `[open]` goes as the dialog closes; the element goes, and the focus is given back, a task later. Wait for that.
  await page.locator('dialog.fwa-dialog', { hasText: 'Rename shell' }).waitFor({ state: 'detached', timeout: WAIT_MS });
  assert.equal((await focused(page)).id, 'shell-tab-1', 'the focus goes back to the tab');
  // On from the tabs: New shell, the panel's tools, the shell's output, then its prompt; each shows the focus.
  const stops: string[] = [];
  for (let step = 0; step < 8 && (await focused(page)).text !== 'Command: sh 1'; step += 1) {
    await page.keyboard.press('Tab');
    const now = await focused(page);
    assert.ok(await focusShown(page), `the focus on ${now.role} "${now.text}" is shown`);
    const ring = await focusRingContrast(page);
    assert.ok(ring === undefined || ring.ratio >= 3, `the ring on ${JSON.stringify(ring)} has a contrast of 3:1`);
    stops.push(now.id === '' || now.id.startsWith('fwa-') ? now.text : `#${now.id}`);
  }
  assert.deepEqual(stops, ['#new-shell', '#panel-max', '#panel-close', 'Output: sh 1', 'Command: sh 1']);

  // Enter and Up belong to the prompt; Tab leaves it, and Shift+Tab comes back.
  await page.keyboard.type('echo from the keyboard');
  await page.keyboard.press('Enter');
  await page.locator('#shell-panel .fwa-shell-line--end', { hasText: 'exit 0' }).waitFor({ timeout: WAIT_MS });
  assert.equal((await focused(page)).text, 'Command: sh 1', 'the focus stays in the prompt after a command');
  await page.keyboard.press('ArrowUp');
  assert.equal(await page.inputValue('#shell-panel .fwa-terminal-input'), 'echo from the keyboard');
  await page.keyboard.press('Tab');
  assert.notEqual((await focused(page)).text, 'Command: sh 1', 'Tab leaves the prompt: the keyboard is not trapped');
  await page.keyboard.press('Shift+Tab');
  assert.equal((await focused(page)).text, 'Command: sh 1');
  assert.deepEqual(problems, []);
  await page.close();
});

test("32.5, UI2: a shell's output is not read out as it comes; one polite sentence says how each command ended, without the output", async () => {
  const { page, problems } = await panelPage(await session('web-a11y-shell-said'), 'light');
  await openShell(page);
  assert.equal(await page.getAttribute('#shell-panel .fwa-shell-log', 'aria-live'), 'off', 'the output is not a live region');
  assert.equal(await page.getAttribute('#shell-panel .fwa-shell-log', 'role'), 'log');
  await run(page, 'seq 1 400');
  const said = (): Promise<readonly string[]> => page.$$eval('[aria-live="polite"]', (regions) => regions.map((region) => region.textContent ?? ''));
  await page.waitForFunction(() => [...((globalThis as unknown as InPage).document.querySelectorAll('[aria-live="polite"]') as unknown as Iterable<InPageElement>)].some((region) => region.textContent === 'sh 1: seq 1 400, exit 0'), undefined, { timeout: WAIT_MS });
  for (const text of await said()) assert.doesNotMatch(text, /\n|399/, 'the output is not in the announcement');
  const alerts = await page.$$eval('[aria-live="assertive"]', (regions) => regions.map((region) => region.textContent ?? ''));
  assert.ok(alerts.every((text) => text === ''), 'an ordinary end is not an alert');
  await run(page, 'false');
  await page.waitForFunction(() => [...((globalThis as unknown as InPage).document.querySelectorAll('[aria-live="polite"]') as unknown as Iterable<InPageElement>)].some((region) => region.textContent === 'sh 1: false, exit 1'), undefined, { timeout: WAIT_MS });
  assert.deepEqual(problems, []);
  await page.close();
});
