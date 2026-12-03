// The user's terminals in the demo, checked in Chromium (design 32.5, 32.2,
// 32.4, UI2): the terminal tabs, a terminal with runs and its rename form have
// no WCAG 2.2 AA violation in either theme, wide or at 320 pixels, and nothing
// scrolls sideways.
//
// The demo is built and served as GitHub Pages serves it (`demo-support.ts`).

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Page } from 'playwright';
import { describe, violations } from '@fwa/design/a11y-testing';
import { demoShown, serveDemo } from '../test-browser/demo-support.ts';

const demo = await serveDemo();
after(() => demo.close());

const WAIT_MS = 60_000;

interface InPage {
  readonly document: {
    querySelectorAll(selector: string): { readonly length: number };
    querySelector(selector: string): { readonly textContent: string | null } | null;
  };
}

async function noViolations(page: Page, view: string): Promise<void> {
  const found = await violations(page);
  assert.deepEqual(found, [], `${view}:\n${describe(found)}`);
  const overflow = await page.evaluate<number>('document.documentElement.scrollWidth - document.documentElement.clientWidth');
  assert.equal(overflow, 0, `${view}: the page does not scroll sideways`);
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

test('32.5, 32.2, 32.4: the demo\'s terminal tabs have no WCAG 2.2 AA violation in either theme, wide or at 320 pixels', { timeout: 300_000 }, async () => {
  for (const open of demo.context.pages()) await open.close();
  for (const [scheme, width] of [['light', 1280], ['dark', 320]] as const) {
    const page = await demo.open({ colorScheme: scheme, width });
    // "Clear stored data" is offered only when something is stored.
    if (await page.isVisible('#demo-clear')) {
      await page.click('#demo-clear');
      await page.click('dialog.fwa-dialog button[data-value="clear"]');
      await page.locator('#demo-notice', { hasText: 'was deleted' }).waitFor({ timeout: 30_000 });
    }
    await page.click('#gate button[type="submit"]');
    await demoShown(page, demo.console);
    await page.click('#tab-terminal');
    await page.waitForSelector('#terminal-new:not([aria-disabled])', { timeout: WAIT_MS });
    await noViolations(page, `the agent's runs beside "New terminal", ${scheme}, ${width}`);
    // From the keyboard: at 320 pixels the web client's layout leaves the view a short strip the composer covers.
    await page.focus('#terminal-new');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#terminal-panel-1 .fwa-terminal-input:focus', { timeout: WAIT_MS });
    await runIn(page, 1, 'echo ready; ls /workspace');
    await runIn(page, 1, 'cat /workspace/missing');
    await noViolations(page, `a terminal with runs, ${scheme}, ${width}`);
    await page.focus('#terminal-panel-1 .fwa-terminal-tools button:has-text("Rename")');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#terminal-name-1:focus', { timeout: WAIT_MS });
    await noViolations(page, `a terminal being renamed, ${scheme}, ${width}`);
    await page.keyboard.press('Escape');
    assert.deepEqual(demo.problems, []);
    await page.close();
  }
});
