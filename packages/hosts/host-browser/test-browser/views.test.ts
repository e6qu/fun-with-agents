// The views of 32.3 on the browser host's pages: the same web client as on a
// server, over messages to the agent's Worker instead of HTTP. After a turn
// that writes a file, the write's +N −M opens its diff in a tab beside the
// chat, with an address that Back and Forward follow; "+" opens a view as
// another tab; Alt+W closes the tab shown; the usage popover says what the
// session spent; the hover card says who an agent is; and the Decisions view
// says why there is nothing to change when the configuration names no
// decision service.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Page } from 'playwright';
import { call, reply, say } from '@fwa/evals';
import { offline, send, settled, startHost } from './support.ts';

const WAIT_MS = 60_000;

interface InPage {
  readonly document: {
    readonly activeElement: { readonly id: string; getAttribute(name: string): string | null } | null;
    querySelector(selector: string): { getAttribute(name: string): string | null } | null;
  };
  readonly location: { readonly hash: string };
}

const host = await startHost({ access: 'local-key', decisions: { kind: 'Off' }, agent: 'scripted', provider: 'anthropic', configure: () => undefined, upstream: offline });
after(() => host.close());

const hash = (page: Page): Promise<string> => page.evaluate(() => (globalThis as unknown as InPage).location.hash);
const chatShown = (page: Page): Promise<unknown> =>
  page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelector('#tab-chat')?.getAttribute('aria-selected') === 'true', undefined, { timeout: WAIT_MS });

test('32.3 on the browser: a diff and a view open as tabs beside the chat with addresses, Alt+W closes them, and the usage popover, the hover card and the Decisions view say what they say on a server', { timeout: 300_000 }, async () => {
  const page = await host.open();
  await page.setViewportSize({ width: 1440, height: 900 });
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
  await send(page, JSON.stringify([reply(call('w1', 'write_file', { path: 'greet.py', content: 'print("hello")\n' })), reply(say('Done.'))]));
  await settled(page, 1);
  await page.locator('#items .msg-agent', { hasText: 'Done.' }).waitFor({ timeout: WAIT_MS });

  // +N −M on the write opens its diff in a tab beside the chat, with an address.
  await page.locator('#items .fwa-tool-stat').first().click();
  const selected = '#centre-tabs [role="tab"][aria-selected="true"]';
  await page.locator(selected, { hasText: 'greet.py' }).waitFor({ timeout: WAIT_MS });
  await page.waitForSelector('.centre-panel:not([hidden]) .fwa-diff', { timeout: WAIT_MS });
  assert.match(await hash(page), /^#agent\/main\/diff\/.*greet\.py$/);
  await page.goBack();
  await chatShown(page);
  await page.goForward();
  await page.locator(selected, { hasText: 'greet.py' }).waitFor({ timeout: WAIT_MS });

  // "+" opens a view as another tab: the graph of the session's agents.
  await page.click('#open-view button[aria-haspopup]');
  await page.click('#open-view [role="menuitem"][data-id="Graph"]');
  await page.locator(selected, { hasText: 'Graph' }).waitFor({ timeout: WAIT_MS });
  assert.equal(await hash(page), '#agent/main/graph');
  await page.waitForSelector('.centre-panel:not([hidden]) .fwa-graph-node', { timeout: WAIT_MS });

  // The Decisions view, asked over messages: the configuration names no decision service, and it says so.
  await page.click('#open-view button[aria-haspopup]');
  await page.click('#open-view [role="menuitem"][data-id="Decisions"]');
  await page.locator(selected, { hasText: 'Decisions' }).waitFor({ timeout: WAIT_MS });
  await page.locator('.centre-panel:not([hidden])', { hasText: 'Decisions are off' }).waitFor({ timeout: WAIT_MS });
  assert.equal(await page.locator('#centre-tabs [role="tab"]').count(), 4);

  // Alt+W closes the tab shown, and the one before it is shown; the chat stays.
  await page.keyboard.press('Alt+w');
  await page.locator(selected, { hasText: 'Graph' }).waitFor({ timeout: WAIT_MS });
  await page.keyboard.press('Alt+w');
  await page.locator(selected, { hasText: 'greet.py' }).waitFor({ timeout: WAIT_MS });
  await page.keyboard.press('Alt+w');
  await chatShown(page);
  await page.keyboard.press('Alt+w');
  assert.equal(await page.locator('#centre-tabs [role="tab"]').count(), 1);

  // The usage popover: the agent's tokens and cost (with one agent, no total); Escape gives the focus back.
  await page.waitForSelector('#status-usage:not([hidden])', { timeout: WAIT_MS });
  await page.click('#status-usage');
  const popover = page.locator('.usage-popover');
  await popover.waitFor({ state: 'visible', timeout: WAIT_MS });
  const rows = await popover.locator('tbody tr').allTextContents();
  assert.equal(rows.length, 1, rows.join(' | '));
  assert.match(rows[0] ?? '', /^main\d+\$\d/);
  await page.keyboard.press('Escape');
  await popover.waitFor({ state: 'hidden', timeout: WAIT_MS });
  assert.equal(await page.evaluate(() => (globalThis as unknown as InPage).document.activeElement?.id ?? ''), 'status-usage');

  // The hover card: who the agent is, on the pointer resting on its row; it goes when the pointer leaves.
  const card = page.locator('.fwa-hovercard');
  await page.hover('#left [role="treeitem"][data-key="main"] > .fwa-tree-row');
  await card.waitFor({ state: 'visible', timeout: WAIT_MS });
  assert.match((await card.textContent()) ?? '', /main/);
  assert.match((await card.textContent()) ?? '', /Role\s*\S+/);
  await page.mouse.move(700, 450);
  await card.waitFor({ state: 'hidden', timeout: WAIT_MS });
  assert.deepEqual(problems, []);
  await page.close();
});
