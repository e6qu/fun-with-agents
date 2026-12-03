// The demo's page in Chromium (DESIGN 32.2, 32.4, UI2): the choice of how the
// agent gets its model has no WCAG 2.2 AA violation in either theme, wide or
// at 320 pixels, with the key's fields shown or not; it is crossed and used
// with the keyboard alone, with the focus always shown; and the session the
// demo agent opens, with its label, has no violation either.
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
  for (let step = 0; step < 8; step += 1) {
    await page.keyboard.press('Tab');
    const now = await focused(page);
    assert.equal(now.shown, true, `the focus is shown on ${JSON.stringify(now)}`);
    stops.push(now.id !== '' ? `#${now.id}` : `${now.tag}:${now.text}`);
  }
  assert.deepEqual(stops.slice(0, 6), ['#demo-vendor', '#demo-key-input', '#demo-remember', 'button:Start the demo', 'a:Project site', 'a:Documentation']);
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
  const found = await violations(page);
  assert.deepEqual(found, [], describe(found));
  assert.deepEqual(demo.problems, []);
  await page.close();
});
