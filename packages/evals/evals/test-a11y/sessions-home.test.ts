// The sessions of a server of many (design 32.6), for every reader: the home
// page, the Sessions side bar, and the dialog that names a new session, with
// no WCAG 2.2 AA violation, the keyboard reaching each, and what a pin did
// said to a screen reader.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import type { Page } from 'playwright';
import { client } from '@fwa/codec';
import { none } from '@fwa/core';
import { TARGET_MIN, TARGET_TOUCH, describe, smallTargets, violations } from '@fwa/design/a11y-testing';
import { reply, say, scriptedProvider } from '../src/index.ts';
import { TOKEN, serveHome } from '../test/server-support.ts';

const WAIT_MS = 30_000;

async function noViolations(page: Page, view: string): Promise<void> {
  // Colours are checked as they settle, not while a dialog fades in.
  await page.waitForFunction(() => (globalThis as unknown as { document: { getAnimations(): readonly { readonly playState: string }[] } }).document.getAnimations().every((animation) => animation.playState === 'finished'), undefined, { timeout: WAIT_MS });
  const found = await violations(page);
  assert.equal(found.length, 0, `${view}:\n${describe(found)}`);
}

async function focusedKey(page: Page): Promise<string> {
  return page.evaluate(() => {
    const active = (globalThis as unknown as { document: { activeElement: { id: string; getAttribute(name: string): string | null } | null } }).document.activeElement;
    return active === null ? '' : (active.getAttribute('data-key') ?? active.id);
  });
}

test('32.6, UI2, UI3: axe finds no WCAG 2.2 AA violation on the home page, in the Sessions side bar or in the new-session dialog, light and dark, wide and on a phone; the targets are large enough, the keyboard reaches each row and pin, and a pin is said', async () => {
  const scripted = scriptedProvider('anthropic', [reply(say('Done.')), reply(say('Done.'))]);
  const served = await serveHome('a11y-sessions-home', scripted.provider);
  const browser = await chromium.launch();
  try {
    const post = (path: string, body: string): Promise<Response> => fetch(`${served.base}${path}`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body });
    for (const name of ['first', 'second']) {
      await post('/v3/home', client.homeRequest.encode({ kind: 'NewSession', name, workspace: none }));
      await post(`/sessions/${name}/v3/messages`, client.sendRequest.encode({ text: `Work on the ${name} thing, which takes a long sentence to say so that the title wraps`, images: [], priority: 'Next', trace: none }));
    }
    await post('/v3/home', client.homeRequest.encode({ kind: 'Pin', target: { kind: 'Session', name: 'second' }, pinned: true }));

    for (const scheme of ['light', 'dark'] as const) {
      for (const [width, target] of [[1280, TARGET_MIN], [390, TARGET_TOUCH]] as const) {
        const at = `${scheme}, ${width} pixels`;
        const context = await browser.newContext({ colorScheme: scheme, viewport: { width, height: 800 } });
        const page = await context.newPage();
        const problems: string[] = [];
        page.on('console', (entry) => {
          if (entry.type() === 'error' || entry.type() === 'warning') problems.push(`${entry.type()}: ${entry.text()}`);
        });
        await page.goto(`${served.base}/#token=${TOKEN}`);
        await page.waitForSelector('#home:not([hidden]) #sessions-pinned .session-row', { timeout: WAIT_MS });
        assert.equal(await page.title(), 'Sessions · fun-with-agents');
        assert.equal(await page.evaluate(() => (globalThis as unknown as { document: { activeElement: { className: string } | null } }).document.activeElement?.className), 'home-title', 'the focus starts at the page\'s heading');
        await noViolations(page, `the home page, ${at}`);
        assert.deepEqual(await smallTargets(page, '#home button', target), [], `every control of the home page is at least ${target} pixels, ${at}`);

        // The keyboard: Tab reaches the tools, then each session and its pin, in the order they are listed.
        const order: string[] = [];
        for (let step = 0; step < 8; step += 1) {
          await page.keyboard.press('Tab');
          order.push(await focusedKey(page));
        }
        // The theme button, in the page's header, has no key of its own.
        assert.deepEqual(order.slice(0, 7), ['', 'sessions-new', 'sessions-refresh', 'session:second', 'pin:Session:second', 'session:first', 'pin:Session:first'], `Tab goes through the header, the tools, then each session and its pin, pinned first: ${order.join(', ')}`);

        // The new-session dialog.
        await page.click('#sessions-new');
        await page.waitForSelector('#new-session-name', { timeout: WAIT_MS });
        assert.equal(await focusedKey(page), 'new-session-name', 'the dialog puts the focus in its field');
        await noViolations(page, `the new-session dialog, ${at}`);
        await page.keyboard.press('Escape');

        if (width === 1280) {
          // A pin is said politely, and the pinned row's pin says it is pressed.
          await page.locator('[data-key="pin:Session:first"]').focus();
          await page.keyboard.press('Enter');
          await page.locator('.fwa-announcer', { hasText: 'Pinned first' }).waitFor({ state: 'attached', timeout: WAIT_MS });
          await page.waitForSelector('#sessions-pinned [data-key="pin:Session:first"][aria-pressed="true"]', { timeout: WAIT_MS });
          assert.equal(await focusedKey(page), 'pin:Session:first', 'the focus stays on the pin as the list is drawn again');
          await page.keyboard.press('Enter');
          await page.waitForSelector('#sessions-all [data-key="pin:Session:first"][aria-pressed="false"]', { timeout: WAIT_MS });

          // The side bar of a session's page.
          await page.goto(`${served.base}/sessions/first/`);
          await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
          assert.match(await page.title(), / · first · fun-with-agents$/);
          await page.keyboard.press('Alt+Digit3');
          await page.waitForSelector('#view-sessions [aria-current="page"]', { timeout: WAIT_MS });
          assert.equal(await focusedKey(page), 'session:first', 'Alt+3 puts the focus on the session shown');
          assert.equal(await page.getAttribute('#left', 'aria-label'), 'Sessions');
          await noViolations(page, `the Sessions side bar, ${at}`);
        }
        assert.deepEqual(problems, [], at);
        await context.close();
      }
    }
  } finally {
    await browser.close();
    await served.close();
  }
});
