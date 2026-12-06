// The Decisions view of the web client (27.7, 32.2, UI2): axe finds no WCAG
// 2.2 AA violation in it, light and dark, with each card's form opened and a
// refusal shown, and every field of the form has its label.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';
import { describe, violations } from '@fwa/design/a11y-testing';
import { DEFAULT_EXAMPLE, HOSTED_DECISION_SERVICE, exampleConfig, exampleDecisionHooks, scriptedProvider } from '../src/index.ts';
import { TOKEN, serve } from '../test/server-support.ts';
import type { Served } from '../test/server-support.ts';

const WAIT_MS = 30_000;

let browser: Browser;
let served: Served;

before(async () => {
  browser = await chromium.launch();
  served = await serve(
    'a11y-decisions',
    scriptedProvider('anthropic', []).provider,
    undefined,
    exampleConfig({
      ...DEFAULT_EXAMPLE,
      decisions: {
        kind: 'On',
        services: [HOSTED_DECISION_SERVICE],
        hooks: exampleDecisionHooks({ kind: 'Shadow' }, []),
        decideFirst: { kind: 'On', service: HOSTED_DECISION_SERVICE.name, passAtLeast: 0.9, failAtMost: 0.1, mode: { kind: 'Shadow' } },
      },
    }),
  );
});

after(async () => {
  await browser.close();
  await served.close();
});

async function noViolations(page: Page, view: string): Promise<void> {
  const found = await violations(page);
  assert.equal(found.length, 0, `${view}:\n${describe(found)}`);
}

test('27.7, 32.2, UI2: axe finds no WCAG 2.2 AA violation in the Decisions view, light and dark, with its forms open and a refusal shown; each field has a label', async () => {
  for (const scheme of ['light', 'dark'] as const) {
    const context = await browser.newContext({ colorScheme: scheme, viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.goto(`${served.base}/#token=${TOKEN}`);
    await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
    await page.click('#open-view button[aria-haspopup]');
    await page.click('#open-view [role="menuitem"][data-id="Decisions"]');
    const view = page.locator('.centre-panel:not([hidden]) .decisions');
    await view.locator('section[aria-label="Acceptance judge"]').waitFor({ timeout: WAIT_MS });
    await noViolations(page, `the Decisions view, ${scheme}`);

    for (const summary of await view.locator('summary').all()) await summary.click();
    await noViolations(page, `the Decisions view with every form open, ${scheme}`);
    const unlabelled = await view.locator('input, textarea, select').evaluateAll((controls) =>
      controls.filter((control) => control.labels === null || (control.labels.length === 0 && control.closest('label') === null && control.getAttribute('aria-label') === null)).map((control) => control.outerHTML.slice(0, 120)),
    );
    assert.deepEqual(unlabelled, [], 'every field is labelled');

    const own = view.locator('section[aria-label="A question of your own"]');
    await own.getByRole('button', { name: 'Add' }).click();
    await page.locator('.centre-panel:not([hidden]) [role="alert"]', { hasText: /\S/ }).waitFor({ timeout: WAIT_MS });
    await noViolations(page, `the Decisions view saying why a draft is refused, ${scheme}`);
    await context.close();
  }
});
