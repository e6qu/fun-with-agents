// The user's terminals in the web client, checked for accessibility in
// Chromium (design 32.5, 32.2, UI2, UI3): axe finds no WCAG 2.2 AA violation
// in the terminal tabs, light, dark and narrow; the keyboard goes through the
// tabs with the arrows, Home and End and on to "New terminal", the panel's
// buttons and the prompt, and is never trapped; and a terminal's output is
// not a live region: the page says in one polite sentence how each command
// ended, and never reads out what it wrote.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';
import { describe, violations } from '@fwa/design/a11y-testing';
import { scriptedProvider } from '../src/index.ts';
import { TOKEN, serve } from '../test/server-support.ts';
import type { Served } from '../test/server-support.ts';

const WAIT_MS = 30_000;

interface InPageElement {
  readonly id: string;
  readonly tagName: string;
  readonly textContent: string | null;
  getAttribute(name: string): string | null;
}

interface InPage {
  readonly document: {
    readonly activeElement: InPageElement | null;
    readonly body: InPageElement;
    querySelector(selector: string): InPageElement | null;
    querySelectorAll(selector: string): ArrayLike<InPageElement>;
  };
  getComputedStyle(element: InPageElement): { readonly outlineStyle: string; readonly outlineWidth: string };
}

let browser: Browser;
let served: Served;

before(async () => {
  served = await serve('web-a11y-terminals', scriptedProvider('anthropic', []).provider);
  browser = await chromium.launch();
});

after(async () => {
  await browser.close();
  await served.close();
});

async function terminalsPage(colorScheme: 'light' | 'dark'): Promise<{ readonly page: Page; readonly problems: string[] }> {
  const page = await browser.newPage({ colorScheme });
  const problems: string[] = [];
  page.on('console', (entry) => {
    if (entry.type() === 'error' || entry.type() === 'warning') problems.push(`${entry.type()}: ${entry.text()}`);
  });
  page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
  await page.goto(`${served.base}/#token=${TOKEN}`);
  await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
  await page.click('#tab-terminal');
  await page.waitForSelector('#terminal [role="tablist"][aria-label="Terminals"]', { timeout: WAIT_MS });
  return { page, problems };
}

/** Opens a terminal if there are fewer than `count`, and runs `command` in the one shown. */
async function ensureTerminals(page: Page, count: number): Promise<void> {
  await page.waitForSelector('#terminal-new:not([aria-disabled])', { timeout: WAIT_MS });
  while ((await page.locator('#terminal [role="tab"]').count()) < count + 1) {
    const before = await page.locator('#terminal [role="tab"]').count();
    await page.click('#terminal-new');
    await page.waitForFunction((wanted) => (globalThis as unknown as InPage).document.querySelectorAll('#terminal [role="tab"]').length === wanted, before + 1, { timeout: WAIT_MS });
  }
}

async function runIn(page: Page, terminal: number, command: string): Promise<void> {
  const runs = await page.locator(`#terminal-panel-${terminal} .fwa-terminal-run`).count();
  await page.locator(`#terminal-panel-${terminal} .fwa-terminal-input`).fill(command);
  await page.locator(`#terminal-panel-${terminal} .fwa-terminal-input`).press('Enter');
  await page.waitForFunction(
    ([panel, wanted]) => {
      const document = (globalThis as unknown as InPage).document;
      const end = document.querySelector(`#terminal-panel-${panel} .fwa-terminal-run:last-child .fwa-terminal-end`);
      return document.querySelectorAll(`#terminal-panel-${panel} .fwa-terminal-run`).length === wanted && end !== null && end.textContent !== 'running…';
    },
    [terminal, runs + 1] as const,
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

async function focusShown(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const window = globalThis as unknown as InPage;
    const active = window.document.activeElement;
    if (active === null || active === window.document.body) return true;
    const style = window.getComputedStyle(active);
    return style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0;
  });
}

test('32.5, 32.2, UI2: axe finds no WCAG 2.2 AA violation in the terminal tabs, light, dark and narrow', async () => {
  for (const scheme of ['light', 'dark'] as const) {
    const { page, problems } = await terminalsPage(scheme);
    await page.waitForSelector('#terminal-new:not([aria-disabled])', { timeout: WAIT_MS });
    await noViolations(page, `the agent's runs beside "New terminal", ${scheme}`);
    await ensureTerminals(page, 2);
    await page.click('#terminal-tab-1');
    await runIn(page, 1, 'echo ready; ls /workspace');
    await runIn(page, 1, 'cat /workspace/missing');
    await page.locator('#terminal-panel-1 .fwa-terminal-input').fill('typed, not run');
    await noViolations(page, `a terminal with runs, ${scheme}`);
    await page.click('#terminal-panel-1 .fwa-terminal-tools button:has-text("Rename")');
    await noViolations(page, `a terminal being renamed, ${scheme}`);
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 360, height: 740 });
    await noViolations(page, `a terminal, narrow, ${scheme}`);
    assert.deepEqual(problems, []);
    await page.close();
  }
});

test('32.5, UI3: the keyboard moves through the terminal tabs with the arrows, Home and End, and goes on to the prompt and out again', async () => {
  const { page, problems } = await terminalsPage('light');
  await ensureTerminals(page, 2);
  await page.click('#terminal-tab-runs');
  await page.focus('#terminal-tab-runs');
  assert.equal(await page.locator('#terminal [role="tab"][tabindex="0"]').count(), 1, 'one terminal tab is in the tab order');
  await page.keyboard.press('ArrowRight');
  assert.equal((await focused(page)).id, 'terminal-tab-1');
  assert.equal(await page.getAttribute('#terminal-tab-1', 'aria-selected'), 'true', 'a tab is chosen as the focus reaches it');
  assert.equal(await page.isVisible('#terminal-panel-1'), true);
  assert.equal(await page.isVisible('#terminal-runs'), false);
  await page.keyboard.press('End');
  assert.equal((await focused(page)).id, 'terminal-tab-2');
  await page.keyboard.press('ArrowRight');
  assert.equal((await focused(page)).id, 'terminal-tab-runs', 'the arrows wrap');
  await page.keyboard.press('End');
  await page.keyboard.press('Home');
  assert.equal((await focused(page)).id, 'terminal-tab-runs');
  await page.keyboard.press('ArrowRight');
  // On from the tabs: "New terminal", the panel's buttons, then the prompt.
  const stops: string[] = [];
  for (let step = 0; step < 8 && !(await focused(page)).text.startsWith('Command for'); step += 1) {
    await page.keyboard.press('Tab');
    const now = await focused(page);
    assert.ok(await focusShown(page), `the focus on ${now.role} "${now.text}" is shown`);
    stops.push(now.text);
  }
  assert.deepEqual(stops, ['New terminal', 'Rename Terminal 1', 'Close terminal', 'Command for Terminal 1']);
  assert.match((await page.getAttribute('#terminal-panel-1 .fwa-terminal-input', 'aria-describedby')) ?? '', /terminal-about-1/, 'the prompt is described by what the terminal can and cannot run');
  // Up, Down and Enter belong to the prompt; Tab leaves it.
  await page.keyboard.type('echo from the keyboard');
  await page.keyboard.press('Enter');
  await page.locator('#terminal-panel-1 .fwa-terminal-run', { hasText: 'from the keyboard' }).locator('.fwa-terminal-end', { hasText: 'exit 0' }).waitFor({ timeout: WAIT_MS });
  assert.equal((await focused(page)).text, 'Command for Terminal 1', 'the focus stays in the prompt after a command');
  await page.keyboard.press('ArrowUp');
  assert.equal(await page.inputValue('#terminal-panel-1 .fwa-terminal-input'), 'echo from the keyboard');
  await page.keyboard.press('Tab');
  assert.notEqual((await focused(page)).text, 'Command for Terminal 1', 'Tab leaves the prompt: the keyboard is not trapped');
  await page.keyboard.press('Shift+Tab');
  assert.equal((await focused(page)).text, 'Command for Terminal 1');
  assert.deepEqual(problems, []);
  await page.close();
});

test('32.5, UI2: a terminal\'s output is not read out as it comes; one polite sentence says how each command ended, without the output', async () => {
  const { page, problems } = await terminalsPage('light');
  await ensureTerminals(page, 1);
  await page.click('#terminal-tab-1');
  assert.equal(await page.getAttribute('#terminal-panel-1 [role="log"]', 'aria-live'), 'off', 'the output is not a live region');
  assert.equal(await page.getAttribute('#terminal-screen', 'aria-live'), null, 'the agent\'s runs stay a polite log, as before');
  await runIn(page, 1, 'seq 1 400');
  const polite = page.locator('.fwa-announcer [aria-live="polite"]');
  await polite.filter({ hasText: 'seq 1 400: exit 0.' }).waitFor({ timeout: WAIT_MS });
  const said = (await polite.textContent()) ?? '';
  assert.equal(said, 'Terminal 1: seq 1 400: exit 0.');
  assert.doesNotMatch(said, /\n|399/, 'the output is not in the announcement');
  assert.equal(await page.textContent('.fwa-announcer [aria-live="assertive"]'), '', 'an ordinary end is not an alert');
  await runIn(page, 1, 'false');
  await polite.filter({ hasText: 'false: exit 1.' }).waitFor({ timeout: WAIT_MS });
  assert.deepEqual(problems, []);
  await page.close();
});
