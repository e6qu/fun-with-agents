// The reader's shells in the demo, checked in Chromium (design 32.5, 32.2,
// 32.4, UI2): the bottom panel with the agent's runs, a shell with runs and
// its rename dialog have no WCAG 2.2 AA violation in either theme, wide or at
// 320 pixels, and nothing scrolls sideways.
//
// The demo is built and served as GitHub Pages serves it (`demo-support.ts`).

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Page } from 'playwright';
import { describe, violations } from '@fwa/design/a11y-testing';
import { clearIfStored, demoShown, serveDemo } from '../test-browser/demo-support.ts';

const demo = await serveDemo();
after(() => demo.close());

const WAIT_MS = 60_000;

interface InPage {
  readonly document: {
    querySelectorAll(selector: string): ArrayLike<{ readonly textContent: string | null }>;
    getAnimations(): readonly { readonly finished: Promise<unknown> }[];
  };
}

async function noViolations(page: Page, view: string): Promise<void> {
  await page.evaluate(() => Promise.all((globalThis as unknown as InPage).document.getAnimations().map((one) => one.finished)));
  const found = await violations(page);
  assert.deepEqual(found, [], `${view}:\n${describe(found)}`);
  const overflow = await page.evaluate<number>('document.documentElement.scrollWidth - document.documentElement.clientWidth');
  const wide = overflow === 0 ? '' : await page.evaluate<string>('JSON.stringify([...document.querySelectorAll("*")].filter((e) => e.getBoundingClientRect().right > document.documentElement.clientWidth + 1).slice(0, 12).map((e) => e.tagName + "#" + e.id + "." + String(e.className).slice(0, 60) + " " + Math.round(e.getBoundingClientRect().width)))');
  assert.equal(overflow, 0, `${view}: the page does not scroll sideways ${wide}`);
}

async function run(page: Page, command: string): Promise<void> {
  const runs = await page.locator('#shell-panel .fwa-shell-line--command').count();
  const input = page.locator('#shell-panel .fwa-terminal-input');
  await input.fill(command);
  await input.press('Enter');
  await page.waitForFunction(
    (wanted) => {
      const document = (globalThis as unknown as InPage).document;
      const ends = document.querySelectorAll('#shell-panel .fwa-shell-line--end');
      return document.querySelectorAll('#shell-panel .fwa-shell-line--command').length === wanted && ends.length === wanted && ends[ends.length - 1]?.textContent !== 'running';
    },
    runs + 1,
    { timeout: WAIT_MS },
  );
}

test("32.5, 32.2, 32.4: the demo's shells have no WCAG 2.2 AA violation in either theme, wide or at 320 pixels", { timeout: 300_000 }, async () => {
  for (const open of demo.context.pages()) await open.close();
  for (const [scheme, width] of [['light', 1280], ['dark', 320]] as const) {
    const page = await demo.open({ colorScheme: scheme, width });
    await clearIfStored(page);
    await page.click('#gate button[type="submit"]');
    await demoShown(page, demo.console);
    // From the keyboard: Ctrl+` opens the panel on a new shell with the focus at its prompt.
    await page.focus('#input');
    await page.keyboard.press('Control+`');
    await page.waitForSelector('#shell-panel .fwa-terminal-input:focus', { timeout: WAIT_MS });
    await noViolations(page, `the panel on a new shell, ${scheme}, ${width}`);
    await run(page, 'echo ready; ls /workspace');
    await run(page, 'cat /workspace/missing');
    await noViolations(page, `a shell with runs, ${scheme}, ${width}`);
    await page.focus('#shell-tab-1');
    await page.keyboard.press('F2');
    await page.waitForSelector('dialog.fwa-dialog[open] input:focus', { timeout: WAIT_MS });
    await noViolations(page, `a shell being renamed, ${scheme}, ${width}`);
    await page.keyboard.press('Escape');
    // `[open]` goes as the dialog closes; the element goes, and the focus is given back, a task later.
    await page.waitForSelector('dialog.fwa-dialog', { state: 'detached', timeout: WAIT_MS });
    assert.equal(await page.evaluate(() => (globalThis as unknown as { document: { activeElement: { id: string } | null } }).document.activeElement?.id), 'shell-tab-1');
    assert.deepEqual(demo.problems, []);
    await page.close();
  }
});
