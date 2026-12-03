// The demo's page in Chromium (DESIGN 32.2, 32.4, UI2): the choice of how the
// agent gets its model has no WCAG 2.2 AA violation in either theme, wide or
// at 320 pixels, with the key's fields shown or not; it is crossed and used
// with the keyboard alone, with the focus always shown; and the session the
// demo agent opens, with its label, has no violation either. The header's
// "Clear stored data" is reached with the keyboard too, and asks first in the
// design system's dialog, which has no violation.
//
// The demo is built and served as GitHub Pages serves it (`demo-support.ts`).

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Page } from 'playwright';
import { describe, violations } from '@fwa/design/a11y-testing';
import { demoShown, serveDemo } from '../test-browser/demo-support.ts';

const demo = await serveDemo();
after(() => demo.close());

/** Where the focus is, and whether it is drawn: an outline on the element, as the design system draws every focus. */
const FOCUSED = `(() => {
  const active = document.activeElement;
  if (active === null || active === document.body) return { id: '', tag: 'body', text: '', shown: true };
  const style = getComputedStyle(active);
  return { id: active.id, tag: active.tagName.toLowerCase(), text: (active.textContent || '').trim().slice(0, 40), shown: style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0 };
})()`;

/** The page, as a function run in it sees it: this test is compiled without the DOM's types, and the page's policy runs no text as a script. */
interface InPage {
  readonly document: { querySelector(selector: string): { getAnimations(): readonly { readonly playState: string }[] } | null };
}

interface Focused {
  readonly id: string;
  readonly tag: string;
  readonly text: string;
  readonly shown: boolean;
}

function focused(page: Page): Promise<Focused> {
  return page.evaluate<Focused>(FOCUSED);
}

/** Removes what an earlier test stored, as a visitor does: the header's button, then the dialog's. */
async function clearStored(page: Page): Promise<void> {
  await page.click('#demo-clear');
  await page.click('dialog.fwa-dialog button[data-value="clear"]');
  await page.locator('#demo-notice', { hasText: 'was deleted' }).waitFor({ timeout: 30_000 });
}

for (const scheme of ['light', 'dark'] as const) {
  for (const width of [1280, 320]) {
    test(`32.2, 32.4: the demo's choice has no WCAG 2.2 AA violation in the ${scheme} theme at ${width} pixels, with or without the key's fields, and nothing scrolls sideways`, { timeout: 120_000 }, async () => {
      const page = await demo.open({ colorScheme: scheme, width });
      for (const mode of ['scripted', 'key']) {
        await page.check(`#demo-mode-${mode}`);
        assert.equal(await page.isVisible('#demo-key-input'), mode === 'key');
        const found = await violations(page);
        assert.deepEqual(found, [], describe(found));
        const overflow = await page.evaluate<number>('document.documentElement.scrollWidth - document.documentElement.clientWidth');
        assert.equal(overflow, 0, 'the page does not scroll sideways');
      }
      assert.deepEqual(demo.problems, []);
      await page.close();
    });
  }
}

for (const [scheme, width] of [['light', 1280], ['dark', 320]] as const) {
  test(`32.2, 32.4: "Clear stored data" is at the top right in the ${scheme} theme at ${width} pixels, is reached and used with the keyboard, and asks first in a dialog with no WCAG 2.2 AA violation`, { timeout: 120_000 }, async () => {
    const page = await demo.open({ colorScheme: scheme, width });
    // With nothing stored, there is nothing to clear and no button; something stored (a workspace ID here) shows it.
    if (await page.isVisible('#demo-clear')) await clearStored(page);
    assert.equal(await page.isVisible('#demo-clear'), false, 'nothing is stored, so Clear is not offered');
    await page.evaluate(() => localStorage.setItem('fwa-demo.workspace-id', 'wrkspc_shown'));
    await page.reload();
    await page.waitForSelector('#demo-mode-scripted');
    // The header comes before the gate: the theme button is the stop before the first choice, and Clear the one before it.
    assert.equal((await focused(page)).id, 'demo-mode-scripted');
    await page.keyboard.press('Shift+Tab');
    const onTheme = await focused(page);
    assert.match(onTheme.text, /^Theme: /, 'the theme button is named by its tooltip');
    assert.equal(onTheme.shown, true);
    await page.keyboard.press('Shift+Tab');
    const onButton = await focused(page);
    assert.deepEqual([onButton.id, onButton.shown], ['demo-clear', true]);
    const box = await page.locator('#demo-clear').boundingBox();
    const theme = await page.locator('.demo-header .fwa-theme-button').boundingBox();
    assert.ok(theme !== null && theme.y < 80 && width - (theme.x + theme.width) < 40, `the theme button is at the top right: ${JSON.stringify(theme)}`);
    assert.ok(box !== null && theme !== null && Math.abs(box.y - theme.y) < 8 && theme.x - (box.x + box.width) < 24, `Clear is beside it: ${JSON.stringify(box)}`);
    // The dialog opens on its least harmful action, keeps the focus in it, and Escape gives it back to the button.
    await page.keyboard.press('Enter');
    const dialog = page.locator('dialog.fwa-dialog');
    await dialog.waitFor();
    assert.match(await dialog.innerText(), /This deletes everything this demo stored in this browser/);
    assert.deepEqual(await focused(page), { id: '', tag: 'button', text: 'Cancel', shown: true });
    // The dialog fades in; its colours are checked once it has. Part way in, its text is fainter than it is shown to be read.
    await page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelector('dialog[open]')?.getAnimations().every((animation) => animation.playState === 'finished') === true, undefined, { timeout: 30_000 });
    let found = await violations(page);
    assert.deepEqual(found, [], describe(found));
    await page.keyboard.press('Tab');
    assert.deepEqual(await focused(page), { id: '', tag: 'button', text: 'Clear stored data', shown: true });
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    assert.equal((await focused(page)).id, 'demo-clear');
    // Confirmed, it says what it did, in the gate.
    await page.keyboard.press('Enter');
    await dialog.waitFor();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await page.locator('#demo-notice', { hasText: 'was deleted' }).waitFor({ timeout: 30_000 });
    found = await violations(page);
    assert.deepEqual(found, [], describe(found));
    const overflow = await page.evaluate<number>('document.documentElement.scrollWidth - document.documentElement.clientWidth');
    assert.equal(overflow, 0, 'the page does not scroll sideways');
    assert.deepEqual(demo.problems, []);
    await page.close();
  });
}

/** Where the focused element is in the window. */
const FOCUSED_BOX = `(() => {
  const box = document.activeElement.getBoundingClientRect();
  return { top: box.top, bottom: box.bottom, height: window.innerHeight };
})()`;

for (const width of [1440, 390]) {
  test(`32.2, 32.4, 1.4.10: at ${width} pixels the demo's chooser, with the key's fields shown, starts below the header, and each of its controls the keyboard reaches is scrolled wholly into the window`, { timeout: 120_000 }, async () => {
    const page = await demo.open({ colorScheme: 'light', width });
    await page.check('#demo-mode-key');
    await page.locator('#demo-key-input').waitFor();
    await page.evaluate('window.scrollTo(0, 0)');
    // Centred in what is left of the window when it fits, and from the top when it does not: never cut off above.
    const form = await page.locator('#gate-form').boundingBox();
    const header = await page.locator('.demo-header').boundingBox();
    assert.ok(form !== null && header !== null && form.y >= header.y + header.height, `the chooser's top is below the header, where it can be read: ${JSON.stringify({ form, header })}`);
    await page.focus('#demo-mode-key');
    for (let step = 0; step < 6; step += 1) {
      await page.keyboard.press('Tab');
      const now = await focused(page);
      const box = await page.evaluate<{ readonly top: number; readonly bottom: number; readonly height: number }>(FOCUSED_BOX);
      assert.ok(box.top >= 0 && box.bottom <= box.height, `${JSON.stringify(now)} is wholly in the window: ${JSON.stringify(box)}`);
    }
    assert.deepEqual(demo.problems, []);
    await page.close();
  });
}

test('32.2: the demo is chosen and started with the keyboard alone, with the focus shown at every stop', { timeout: 300_000 }, async () => {
  const page = await demo.open();
  // The gate puts the focus on its first choice.
  assert.equal((await focused(page)).id, 'demo-mode-scripted');
  // The arrow keys move the choice, as radio buttons do; the key's fields appear with it.
  await page.keyboard.press('ArrowDown');
  assert.equal((await focused(page)).id, 'demo-mode-key');
  assert.equal(await page.isChecked('#demo-mode-key'), true);
  await page.locator('#demo-key-input').waitFor();
  const stops: string[] = [];
  for (let step = 0; step < 10; step += 1) {
    await page.keyboard.press('Tab');
    const now = await focused(page);
    assert.equal(now.shown, true, `the focus is shown on ${JSON.stringify(now)}`);
    stops.push(now.id !== '' ? `#${now.id}` : `${now.tag}:${now.text}`);
  }
  assert.deepEqual(stops.slice(0, 8), ['#demo-vendor', '#demo-key-input', '#demo-workspace-input', 'a:platform.claude.com/settings/workspaces', '#demo-remember', 'button:Start the demo', 'a:Project site', 'a:Documentation']);
  // Starting without a key says what is missing, and puts the focus where it is needed.
  await page.focus('#gate button[type="submit"]');
  await page.keyboard.press('Enter');
  await page.locator('#demo-problem', { hasText: 'Paste an API key' }).waitFor();
  assert.equal((await focused(page)).id, 'demo-key-input');
  // Back to the demo agent, and started with the keyboard.
  await page.focus('#demo-mode-key');
  await page.keyboard.press('ArrowUp');
  assert.equal(await page.isChecked('#demo-mode-scripted'), true);
  assert.equal(await page.isVisible('#demo-key-input'), false);
  await page.focus('#gate button[type="submit"]');
  await page.keyboard.press('Enter');
  await demoShown(page, demo.console);
  assert.match(await page.locator('#demo-scripted-label').innerText(), /not a real model/);
  // The empty session says what to do and offers the first message, with no violation either.
  await page.locator('#empty', { hasText: 'No messages yet.' }).waitFor({ timeout: 60_000 });
  assert.equal(await page.locator('#suggestion').innerText(), 'Show me what you can do');
  const found = await violations(page);
  assert.deepEqual(found, [], describe(found));
  assert.deepEqual(demo.problems, []);
  await page.close();
});
