// The Decisions view of the web client (27.7), driven in Chromium (or the
// engine FWA_BROWSER names) against a real server whose configuration has a
// decision service and one hook: the user turns the hook off, writes a
// question of their own, is told why a draft is refused, and undoes every
// change. Each change is the session's, which the test reads beside the page.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { engine } from './engine.ts';
import type { Page } from 'playwright';
import { DEFAULT_EXAMPLE, HOSTED_DECISION_SERVICE, exampleConfig, exampleDecisionHooks, scriptedProvider } from '../src/index.ts';
import { TOKEN, serve } from '../test/server-support.ts';

const WAIT_MS = 30_000;

const CONFIG = exampleConfig({
  ...DEFAULT_EXAMPLE,
  decisions: {
    kind: 'On',
    services: [HOSTED_DECISION_SERVICE],
    hooks: exampleDecisionHooks({ kind: 'Act', whenUnavailable: 'Undecided' }, []).filter((hook) => hook.name === 'destructive-command'),
    decideFirst: { kind: 'Off' },
  },
});

async function openDecisions(page: Page, base: string): Promise<void> {
  await page.goto(`${base}/#token=${TOKEN}`);
  await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
  await page.click('#open-view button[aria-haspopup]');
  await page.click('#open-view [role="menuitem"][data-id="Decisions"]');
  await page.locator('.centre-panel:not([hidden]) section[aria-label="Hook destructive-command"]').waitFor({ timeout: WAIT_MS });
}

const hookCard = (page: Page, name: string) => page.locator(`.centre-panel:not([hidden]) section[aria-label="Hook ${name}"]`);

test('27.7: in the Decisions view the user turns a hook off, writes a question of their own, is told why a draft is refused, and undoes every change', async () => {
  const served = await serve('web-decisions', scriptedProvider('anthropic', []).provider, undefined, CONFIG);
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const problems: string[] = [];
    page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
    await openDecisions(page, served.base);
    const gate = hookCard(page, 'destructive-command');
    assert.match(await gate.locator('h3').innerText(), /destructive-command\s*Acts/);
    assert.match(await gate.innerText(), /As configured/);

    // Turned off: the card says so, and so does the session.
    await gate.locator('summary').click();
    await gate.getByRole('button', { name: 'Turn off' }).click();
    await gate.locator('h3', { hasText: 'Off' }).waitFor({ timeout: WAIT_MS });
    assert.deepEqual(served.opened.session.decisions().hooks.map((hook) => [hook.spec.name, hook.on]), [['destructive-command', false]]);

    // A question of the user's own, written in the form and added in shadow.
    const own = page.locator('.centre-panel:not([hidden]) section[aria-label="A question of your own"]');
    await own.locator('summary').click();
    await own.getByLabel('Name').fill('no-writes');
    await own.getByLabel('Tools').fill('write_file');
    await own.getByLabel('Question').fill('The state is one tool call. Decide whether it writes a file.');
    await own.getByLabel('What "yes" means').fill('The call writes a file.');
    await own.getByLabel('What "no" means').fill('The call writes nothing.');
    await own.getByLabel('What a "yes" tells the model').fill('The user asked that no file be written.');

    // A threshold no probability can reach is refused, saying why, before the session is asked.
    await own.getByLabel('Yes at least').fill('1.5');
    await own.getByRole('button', { name: 'Add' }).click();
    await page.locator('.centre-panel:not([hidden]) [role="alert"]', { hasText: /1\.5/ }).waitFor({ timeout: WAIT_MS });
    assert.equal(served.opened.session.decisions().hooks.length, 1, 'nothing was added');

    await own.getByLabel('Yes at least').fill('0.9');
    await own.getByRole('button', { name: 'Add' }).click();
    const written = hookCard(page, 'no-writes');
    await written.waitFor({ timeout: WAIT_MS });
    assert.match(await written.innerText(), /Written in this session/);
    assert.match(await written.locator('h3').innerText(), /no-writes\s*Shadow/);
    const added = served.opened.session.decisions().hooks.find((hook) => hook.spec.name === 'no-writes');
    assert.deepEqual([added?.origin, added?.spec.mode.kind, added?.spec.points], ['Written', 'Shadow', ['BeforeToolCall']]);

    // The change holds over a reload: it is the session's, not the page's.
    await page.reload();
    await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
    await hookCard(page, 'no-writes').waitFor({ timeout: WAIT_MS });

    // Undo every change: the configuration's hook, on, and nothing else.
    await page.getByRole('button', { name: 'Undo every change' }).click();
    await hookCard(page, 'no-writes').waitFor({ state: 'detached', timeout: WAIT_MS });
    await hookCard(page, 'destructive-command').locator('h3', { hasText: 'Acts' }).waitFor({ timeout: WAIT_MS });
    assert.deepEqual(served.opened.session.decisions().settings.hooks, []);
    assert.deepEqual(problems, []);
  } finally {
    await browser.close();
    await served.close();
  }
});
