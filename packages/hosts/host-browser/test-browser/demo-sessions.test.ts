// The demo's sessions (DESIGN 32.6, 28.9): the browser keeps many, each with a
// workspace and a log of its own. The Sessions side bar of a session lists
// them, pins them and makes a new one, which the chooser starts as it starts
// the first; `?session=<name>` opens one, a visit without it opens the one
// opened last, and `?sessions` lists them alone. "Clear data" removes them
// all. Served as GitHub Pages serves the demo (`demo-support.ts`).

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Page } from 'playwright';
import { DEMO_DONE, DEMO_PROGRAM } from '../src/web/demo/script.ts';
import { clearIfStored, demoShown, serveDemo } from './demo-support.ts';
import { send, stored } from './support.ts';

const demo = await serveDemo();
after(() => demo.close());

const FIRST = 'Show me what you can do.';

async function turn(page: Page): Promise<void> {
  await send(page, FIRST);
  await page.locator('#items', { hasText: DEMO_DONE }).waitFor({ timeout: 180_000 });
  await page.locator('#working').waitFor({ state: 'hidden', timeout: 60_000 });
}

/** The sessions the side bar lists, in order, as `name` or `name (here)` for the one shown. */
async function listed(page: Page, part: '#sessions-pinned' | '#sessions-all'): Promise<string[]> {
  return page.locator(`#view-sessions ${part} .session-row, #home ${part} .session-row`).evaluateAll((rows) =>
    rows.map((row) => `${row.getAttribute('data-session') ?? ''}${row.querySelector('[aria-current="page"]') === null ? '' : ' (here)'}`),
  );
}

test('32.6, 28.9 on the demo: a second session is made from the side bar and started in a workspace of its own; each continues where it was, pins are kept, the last opened opens first, and Clear data removes every one', { timeout: 600_000 }, async () => {
  for (const open of demo.context.pages()) await open.close();
  const page = await demo.open();
  await clearIfStored(page);
  // With one session, the chooser names none and offers no list.
  assert.equal(await page.locator('#demo-session-line, #demo-all-sessions').count(), 0);
  await page.click('#gate button[type="submit"]');
  await demoShown(page, demo.console);
  await turn(page);

  // The side bar lists the one session, shown here, titled by its first message.
  await page.keyboard.press('Alt+Digit3');
  await page.waitForSelector('#view-sessions [data-session="main"] [aria-current="page"]', { timeout: 30_000 });
  assert.deepEqual(await listed(page, '#sessions-all'), ['main (here)']);
  assert.match(await page.locator('#view-sessions [data-session="main"]').innerText(), /Show me what you can do\./);

  // The name of a session there is is refused, and said; a new one makes the session and opens it.
  await page.click('#view-sessions #sessions-new');
  await page.fill('#new-session-name', 'main');
  await page.keyboard.press('Enter');
  await page.locator('.fwa-announcer', { hasText: 'there is already a session called main' }).waitFor({ state: 'attached', timeout: 30_000 });
  assert.equal(new URL(page.url()).search, '', 'nothing was opened');
  await page.click('#view-sessions #sessions-new');
  await page.fill('#new-session-name', 'second');
  await page.keyboard.press('Enter');
  await page.waitForURL((url) => url.search === '?session=second', { timeout: 30_000 });

  // The chooser starts it, and says which session it is.
  await page.waitForSelector('#demo-mode-scripted', { timeout: 60_000 });
  assert.equal(await page.locator('#demo-session-line').innerText(), 'Session second');
  assert.equal(await page.isVisible('#demo-all-sessions'), true);
  await page.click('#gate button[type="submit"]');
  await demoShown(page, demo.console);
  await page.locator('#empty', { hasText: 'No messages yet' }).waitFor({ timeout: 60_000 });
  // Its workspace is its own: the first session's program is not in it.
  await page.click('#strip-files');
  await page.locator('#view-files').waitFor({ timeout: 30_000 });
  assert.equal(await page.locator(`#view-files .entry-name:text-is("${DEMO_PROGRAM.path}")`).count(), 0, 'the new session starts with an empty workspace');
  await page.click('#tab-chat');
  await turn(page);

  // A reload continues it, not the first.
  await page.reload();
  await demoShown(page, demo.console);
  await page.locator('#items', { hasText: DEMO_DONE }).waitFor({ timeout: 60_000 });
  assert.equal(new URL(page.url()).search, '?session=second');

  // Pinning the first puts it above, and opening it from the side bar shows its own conversation.
  await page.keyboard.press('Alt+Digit3');
  await page.waitForSelector('#view-sessions [data-session="second"] [aria-current="page"]', { timeout: 30_000 });
  await page.locator('#view-sessions [data-key="pin:Session:main"]').click();
  await page.waitForSelector('#view-sessions #sessions-pinned [data-session="main"]', { timeout: 30_000 });
  assert.deepEqual(await listed(page, '#sessions-pinned'), ['main']);
  assert.deepEqual(await listed(page, '#sessions-all'), ['second (here)']);
  await page.locator('#view-sessions [data-key="session:main"]').click();
  await page.waitForURL((url) => url.search === '?session=main', { timeout: 30_000 });
  await demoShown(page, demo.console);
  await page.locator('#items', { hasText: DEMO_DONE }).waitFor({ timeout: 60_000 });
  assert.equal(await page.locator('#items', { hasText: FIRST }).count(), 1, 'one conversation, the first session\'s');

  // A visit without a session named opens the one opened last.
  await page.goto(demo.url);
  await demoShown(page, demo.console);
  await page.keyboard.press('Alt+Digit3');
  await page.waitForSelector('#view-sessions [data-session="main"] [aria-current="page"]', { timeout: 30_000 });

  // Each session's log is a directory of its own.
  const files = (await stored(demo.context, demo.origin, 'nothing-holds-this')).files;
  assert.ok(files.some((path) => path.startsWith('/fwa-agent/')), JSON.stringify(files));
  assert.ok(files.some((path) => path.startsWith('/fwa-agent-second/')), JSON.stringify(files));

  // `?sessions` lists them alone, pinned first, with no session shown; Clear data there removes every one.
  await page.goto(`${demo.url}?sessions`);
  await page.waitForSelector('#gate #sessions-pinned .session-row', { timeout: 60_000 });
  assert.deepEqual(await page.locator('#gate .session-row').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-session'))), ['main', 'second']);
  assert.equal(await page.locator('#gate [aria-current="page"]').count(), 0);
  await page.click('#demo-clear');
  await page.click('dialog.fwa-dialog button[data-value="clear"]');
  await page.locator('#demo-notice', { hasText: 'Stored data cleared' }).waitFor({ timeout: 60_000 });
  assert.equal(new URL(page.url()).search, '', 'the demo\'s own address, the list being gone');
  assert.equal(await page.locator('#demo-session-line, #demo-all-sessions').count(), 0);
  const left = await stored(demo.context, demo.origin, 'nothing-holds-this');
  assert.deepEqual(left.files, []);
  assert.deepEqual(left.other.filter((entry) => entry.includes('fwa-demo') || entry.includes('fwa-agent')), []);
  assert.deepEqual(demo.problems, []);
  await page.close();
});
