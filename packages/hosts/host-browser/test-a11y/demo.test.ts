// The demo's page in Chromium (DESIGN 32.2, 32.4, UI2): the choice of how the
// agent gets its model has no WCAG 2.2 AA violation in either theme, wide or
// at 320 pixels, with the key's fields shown or not; it is crossed and used
// with the keyboard alone, with the focus always shown; and the session the
// demo agent opens, with its "Scripted" badge and "Clear data" in its top bar,
// has no violation either. "Clear data", in the chooser's footer, is reached
// with the keyboard too, and asks first in the design system's dialog, which
// has no violation.
//
// The demo is built and served as GitHub Pages serves it (`demo-support.ts`).

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Page } from 'playwright';
import { describe, violations } from '@fwa/design/a11y-testing';
import { clearIfStored, demoShown, serveDemo } from '../test-browser/demo-support.ts';

const demo = await serveDemo();
after(() => demo.close());

/**
 * Where the focus is, and whether it is drawn: an outline on the element, as the design system draws every focus,
 * or, for one of the two choices, on its row, which is the radio button's label.
 */
const FOCUSED = `(() => {
  const active = document.activeElement;
  if (active === null || active === document.body) return { id: '', tag: 'body', text: '', shown: true };
  const ringed = (element) => {
    if (element === null) return false;
    const style = getComputedStyle(element);
    return style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0;
  };
  const shown = ringed(active) || (active.matches('input[type="radio"]') && ringed(active.closest('label')));
  return { id: active.id, tag: active.tagName.toLowerCase(), text: (active.textContent || '').trim().slice(0, 40), shown };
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
  test(`32.2, 32.4: "Clear data" is in the chooser's footer in the ${scheme} theme at ${width} pixels, is reached and used with the keyboard, and asks first in a dialog with no WCAG 2.2 AA violation`, { timeout: 120_000 }, async () => {
    const page = await demo.open({ colorScheme: scheme, width });
    // With nothing stored, there is nothing to clear and no button; something stored (a workspace ID here) shows it.
    await clearIfStored(page);
    assert.equal(await page.isVisible('#demo-clear'), false, 'nothing is stored, so Clear is not offered');
    await page.evaluate(() => localStorage.setItem('fwa-demo.workspace-id', 'wrkspc_shown'));
    await page.reload();
    await page.waitForSelector('#demo-mode-scripted');
    // Clear is the card's last stop, after Start and "About the demo", and is named by its tooltip.
    assert.equal((await focused(page)).id, 'demo-mode-scripted');
    await page.focus('#gate button[type="submit"]');
    await page.keyboard.press('Tab');
    const onAbout = await focused(page);
    assert.deepEqual([onAbout.tag, onAbout.text, onAbout.shown], ['summary', 'About the demo', true]);
    await page.keyboard.press('Tab');
    const onButton = await focused(page);
    assert.deepEqual([onButton.id, onButton.shown], ['demo-clear', true]);
    assert.equal(await page.getAttribute('#demo-clear', 'aria-label'), null, 'named by its tooltip, not by a second name');
    assert.equal(await page.locator('#demo-clear').evaluate((button) => button.closest('.demo-foot') !== null), true, "it is in the card's footer");
    const box = await page.locator('#demo-clear').boundingBox();
    assert.ok(box !== null && box.width >= 24 && box.height >= 24, `Clear is a target of 24 by 24 at the least: ${JSON.stringify(box)}`);
    // The dialog opens on its least harmful action, keeps the focus in it, and Escape gives it back to the button.
    await page.keyboard.press('Enter');
    const dialog = page.locator('dialog.fwa-dialog');
    await dialog.waitFor();
    assert.match(await dialog.innerText(), /Clear stored data\?[\s\S]*Deletes every session, saved key and setting\./);
    assert.deepEqual(await focused(page), { id: '', tag: 'button', text: 'Cancel', shown: true });
    // The dialog fades in; its colours are checked once it has. Part way in, its text is fainter than it is shown to be read.
    await page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelector('dialog[open]')?.getAnimations().every((animation) => animation.playState === 'finished') === true, undefined, { timeout: 30_000 });
    let found = await violations(page);
    assert.deepEqual(found, [], describe(found));
    await page.keyboard.press('Tab');
    assert.deepEqual(await focused(page), { id: '', tag: 'button', text: 'Clear', shown: true });
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    assert.equal((await focused(page)).id, 'demo-clear');
    // Confirmed, it says what it did, in the gate.
    await page.keyboard.press('Enter');
    await dialog.waitFor();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await page.locator('#demo-notice', { hasText: 'Stored data cleared' }).waitFor({ timeout: 30_000 });
    assert.equal(await page.isVisible('#demo-clear'), false, 'nothing is left to clear');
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
  test(`32.2, 32.4, 1.4.10: at ${width} pixels the demo's chooser, with the key's fields shown, is clear of the theme button, and each of its controls the keyboard reaches is scrolled wholly into the window`, { timeout: 120_000 }, async () => {
    const page = await demo.open({ colorScheme: 'light', width });
    await page.check('#demo-mode-key');
    await page.locator('#demo-key-input').waitFor();
    await page.evaluate('window.scrollTo(0, 0)');
    // Centred in what is left of the window when it fits, and from the top when it does not: never cut off above.
    const form = await page.locator('#gate-form').boundingBox();
    const theme = await page.locator('#gate .fwa-theme-button').boundingBox();
    assert.ok(theme !== null && theme.y < 80 && width - (theme.x + theme.width) < 40, `the theme button is at the top right: ${JSON.stringify(theme)}`);
    const apart = form !== null && theme !== null && (form.y >= theme.y + theme.height || form.x >= theme.x + theme.width || form.x + form.width <= theme.x);
    assert.ok(form !== null && form.y >= 0 && apart, `the chooser's top is in the window, and the theme button covers none of it: ${JSON.stringify({ form, theme })}`);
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
  // Help is behind the info button and three disclosures: the workspace ID, what CORS takes and "About the demo" are closed until opened.
  assert.deepEqual(stops.slice(0, 8), ['#demo-vendor', '#demo-key-info', '#demo-key-input', '#demo-remember', 'summary:Workspace ID', 'summary:Needs CORS; a backend works better', 'button:Start', 'summary:About the demo']);
  // The info button says where the key goes, in its tooltip, which describes the key's field too.
  await page.focus('#demo-key-info');
  const help = await page.locator('#demo-key-info').getAttribute('aria-describedby');
  assert.ok(help !== null && (await page.locator('#demo-key-input').getAttribute('aria-describedby'))?.split(' ').includes(help), 'the key field is described by the tooltip');
  assert.match(await page.locator(`[id="${help}"]`).innerText(), /^Sent only to api\.anthropic\.com\. Use a key with a low spending limit\.$/);
  // The workspace ID opens with Enter, and its field and link are then reached.
  await page.focus('#demo-workspace-field summary');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  assert.equal((await focused(page)).id, 'demo-workspace-input');
  await page.keyboard.press('Tab');
  assert.equal((await focused(page)).text, 'Find your ID');
  // Starting without a key says what is missing, and puts the focus where it is needed.
  await page.focus('#gate button[type="submit"]');
  await page.keyboard.press('Enter');
  await page.locator('#demo-problem', { hasText: 'No API key. Paste one, or choose Scripted demo.' }).waitFor();
  assert.equal((await focused(page)).id, 'demo-key-input');
  assert.equal(await page.getAttribute('#demo-key-input', 'aria-invalid'), 'true');
  // Back to the demo agent, and started with the keyboard.
  await page.focus('#demo-mode-key');
  await page.keyboard.press('ArrowUp');
  assert.equal(await page.isChecked('#demo-mode-scripted'), true);
  assert.equal(await page.isVisible('#demo-key-input'), false);
  await page.focus('#gate button[type="submit"]');
  await page.keyboard.press('Enter');
  await demoShown(page, demo.console);
  // The session's top bar says the model is scripted, and offers Clear data just before the theme button.
  assert.match(await page.locator('#app > header #demo-scripted-label').innerText(), /^Scripted$/);
  const clear = await page.locator('#app > header #demo-clear').boundingBox();
  const theme = await page.locator('#app > header .fwa-theme-button').boundingBox();
  assert.ok(clear !== null && theme !== null && Math.abs(clear.y + clear.height / 2 - (theme.y + theme.height / 2)) < 4 && theme.x - (clear.x + clear.width) < 24 && theme.x > clear.x, `Clear is beside the theme button: ${JSON.stringify({ clear, theme })}`);
  // The empty session says what to do and offers the first message, with no violation either.
  await page.locator('#empty', { hasText: 'No messages yet' }).waitFor({ timeout: 60_000 });
  assert.equal(await page.locator('#suggestion').innerText(), 'Show me what you can do');
  const found = await violations(page);
  assert.deepEqual(found, [], describe(found));
  assert.deepEqual(demo.problems, []);
  await page.close();
});

for (const [scheme, width] of [['light', 1280], ['dark', 390]] as const) {
  test(`32.6, 32.2 on the demo: the list of sessions (\`?sessions\`) has no WCAG 2.2 AA violation in the ${scheme} theme at ${width} pixels, and the keyboard reaches each session, its pin, and the way back`, { timeout: 300_000 }, async () => {
    const page = await demo.open({ colorScheme: scheme, width });
    await clearIfStored(page);
    await page.click('#gate button[type="submit"]');
    await demoShown(page, demo.console);
    await page.goto(`${demo.url}?sessions`);
    await page.waitForSelector('#gate .session-row[data-session="main"]', { timeout: 60_000 });
    const found = await violations(page);
    assert.deepEqual(found, [], describe(found));
    const stops: string[] = [];
    await page.focus('#sessions-new');
    for (let step = 0; step < 5; step += 1) {
      await page.keyboard.press('Tab');
      const now = await focused(page);
      assert.equal(now.shown, true, `the focus is shown on ${JSON.stringify(now)}`);
      stops.push(now.id !== '' ? `#${now.id}` : `${now.tag}:${now.text}`);
    }
    // The session's row reads its name, then when it was last at work.
    assert.deepEqual(stops.map((stop) => (stop.startsWith('button:main') ? 'button:main' : stop)), ['#sessions-refresh', 'button:main', 'button:Pin main', 'a:Back to the demo', '#demo-clear'], stops.join(', '));
    const overflow = await page.evaluate<number>('document.documentElement.scrollWidth - document.documentElement.clientWidth');
    assert.equal(overflow, 0, 'the page does not scroll sideways');
    // Clear data, under the list, leaves the demo's chooser with nothing stored.
    await page.click('#demo-clear');
    await page.click('dialog.fwa-dialog button[data-value="clear"]');
    await page.locator('#demo-notice', { hasText: 'Stored data cleared' }).waitFor({ timeout: 60_000 });
    assert.deepEqual(demo.problems, []);
    await page.close();
  });
}
