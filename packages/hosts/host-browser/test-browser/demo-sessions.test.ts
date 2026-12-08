// The demo's sessions (DESIGN 32.6, 28.9): the browser keeps many, each with a
// workspace and a log of its own. The Sessions side bar of a session lists
// them, pins them and makes a new one, named for the visitor and started as
// the one before it, in the same document; `?session=<name>` opens one, a
// visit without it opens the one opened last, Back returns to the one before,
// and `?sessions` lists them alone. The top bar starts a session the other
// way. "Clear data" removes them all. Served as GitHub Pages serves the demo
// (`demo-support.ts`).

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
  await demo.closePages();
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

  // New session asks nothing: it is named for the visitor, started as the one before it (scripted), and shown in this document.
  await page.evaluate('window.fwaSameDocument = true');
  await page.click('#view-sessions #sessions-new');
  await page.waitForURL((url) => url.search === '?session=chat-1', { timeout: 30_000 });
  await demoShown(page, demo.console);
  await page.locator('#empty', { hasText: 'No messages yet' }).waitFor({ timeout: 60_000 });
  assert.equal(await page.locator('dialog[open]').count(), 0, 'no dialog asked for a name');
  assert.equal(await page.evaluate('window.fwaSameDocument === true'), true, 'the page was not loaded again');
  assert.equal(await page.locator('#app').count(), 1, 'one session shown');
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
  assert.equal(new URL(page.url()).search, '?session=chat-1');

  // Pinning the first puts it above, and opening it from the side bar shows its own conversation, in this document.
  await page.evaluate('window.fwaSameDocument = true');
  await page.keyboard.press('Alt+Digit3');
  await page.waitForSelector('#view-sessions [data-session="chat-1"] [aria-current="page"]', { timeout: 30_000 });
  await page.locator('#view-sessions [data-key="pin:Session:main"]').click();
  await page.waitForSelector('#view-sessions #sessions-pinned [data-session="main"]', { timeout: 30_000 });
  assert.deepEqual(await listed(page, '#sessions-pinned'), ['main']);
  assert.deepEqual(await listed(page, '#sessions-all'), ['chat-1 (here)']);
  await page.locator('#view-sessions [data-key="session:main"]').click();
  await page.waitForURL((url) => url.search === '?session=main', { timeout: 30_000 });
  await demoShown(page, demo.console);
  await page.locator('#items', { hasText: DEMO_DONE }).waitFor({ timeout: 60_000 });
  assert.equal(await page.locator('#items', { hasText: FIRST }).count(), 1, 'one conversation, the first session\'s');
  assert.equal(await page.evaluate('window.fwaSameDocument === true'), true, 'the page was not loaded again');

  // Back returns to the session shown before, in this document; Forward to this one again.
  await page.goBack();
  await page.waitForURL((url) => url.search === '?session=chat-1', { timeout: 30_000 });
  await demoShown(page, demo.console);
  await page.locator('#items', { hasText: DEMO_DONE }).waitFor({ timeout: 60_000 });
  await page.goForward();
  await page.waitForURL((url) => url.search === '?session=main', { timeout: 30_000 });
  await demoShown(page, demo.console);
  await page.locator('#items', { hasText: DEMO_DONE }).waitFor({ timeout: 60_000 });
  assert.equal(await page.evaluate('window.fwaSameDocument === true'), true, 'Back and Forward did not load the page again');

  // A visit without a session named opens the one opened last.
  await page.goto(demo.url);
  await demoShown(page, demo.console);
  await page.keyboard.press('Alt+Digit3');
  await page.waitForSelector('#view-sessions [data-session="main"] [aria-current="page"]', { timeout: 30_000 });

  // Each session's log is a directory of its own.
  const files = (await stored(demo.context, demo.origin, 'nothing-holds-this')).files;
  assert.ok(files.some((path) => path.startsWith('/fwa-agent/')), JSON.stringify(files));
  assert.ok(files.some((path) => path.startsWith('/fwa-agent-chat-1/')), JSON.stringify(files));

  // `?sessions` lists them alone, pinned first, with no session shown; Clear data there removes every one.
  await page.goto(`${demo.url}?sessions`);
  await page.waitForSelector('#gate #sessions-pinned .session-row', { timeout: 60_000 });
  assert.deepEqual(await page.locator('#gate .session-row').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-session'))), ['main', 'chat-1']);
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

test('32.6 on the demo: the top bar starts a session the other way, in this document; the chooser says what calling the API from the browser takes', { timeout: 600_000 }, async () => {
  await demo.closePages();
  const page = await demo.open();
  await clearIfStored(page);
  await page.click('#gate button[type="submit"]');
  await demoShown(page, demo.console);
  await page.evaluate('window.fwaSameDocument = true');

  // From the scripted demo, the API key: a new session, with the chooser on "Your API key" and the CORS note.
  await page.click('#demo-switch-mode');
  await page.waitForURL((url) => url.search === '?session=chat-1', { timeout: 30_000 });
  await page.waitForSelector('#demo-key-fields:not([hidden])', { timeout: 60_000 });
  assert.equal(await page.isChecked('#demo-mode-key'), true);
  await page.click('#demo-cors summary');
  const note = await page.locator('#demo-cors').innerText();
  assert.match(note, /Access-Control-Allow-Origin/);
  assert.match(note, /anthropic-dangerous-direct-browser-access: true/);
  assert.match(note, /backend/);

  // And back to the scripted demo, which starts at once in a session of its own.
  await page.click('#demo-mode-scripted');
  await page.click('#gate button[type="submit"]');
  await demoShown(page, demo.console);
  assert.equal(await page.locator('#demo-switch-mode').innerText(), 'Use your API key');
  // Back shows the first session, which its address names now that it was started.
  await page.evaluate('history.back()');
  await page.waitForURL((url) => url.search === '?session=main', { timeout: 30_000 });
  await demoShown(page, demo.console);
  assert.equal(await page.evaluate('window.fwaSameDocument === true'), true, 'the page was not loaded again');
  await clearIfStored(page);
  assert.deepEqual(demo.problems, []);
  await page.close();
});

test('32.6 on the demo: Back pressed twice quickly shows the session the address names, with one agent, and nothing of the one passed over or of the one left', { timeout: 600_000 }, async () => {
  await demo.closePages();
  const page = await demo.open();
  await clearIfStored(page);
  await page.click('#gate button[type="submit"]');
  await demoShown(page, demo.console);
  for (const name of ['chat-1', 'chat-2']) {
    await page.keyboard.press('Alt+Digit3');
    await page.waitForSelector('#view-sessions #sessions-new', { timeout: 30_000 });
    await page.click('#view-sessions #sessions-new');
    await page.waitForURL((url) => url.search === `?session=${name}`, { timeout: 30_000 });
    await demoShown(page, demo.console);
  }
  // A dialog of the page shown, still open when the page is left, ends with it.
  await page.focus('#input');
  await page.keyboard.press('Control+`');
  await page.dblclick('#panel [role="tablist"][aria-label="Shells"] [role="tab"]', { timeout: 60_000 });
  await page.waitForSelector('dialog.fwa-dialog[open]', { timeout: 30_000 });
  await page.evaluate('window.fwaSameDocument = true');
  // chat-2, then chat-1, then main, the second Back while the first switch is still under way.
  await page.evaluate('history.back(); setTimeout(() => history.back(), 30)');
  await page.waitForURL((url) => url.search === '?session=main', { timeout: 30_000 });
  const agents = (): string[] => page.workers().map((worker) => worker.url()).filter((url) => url.includes('-agent.js'));
  // The first session's agent is the one told nothing of where its log is.
  const settle = async (log: (url: string) => boolean): Promise<string[]> => {
    for (let waited = 0; !agents().some(log); waited += 250) {
      if (waited > 180_000) throw new Error(`the session's agent did not start, at ${page.url()}: ${agents().join(', ')}`);
      await page.waitForTimeout(250);
    }
    await page.waitForSelector('#app:not([hidden])', { timeout: 180_000 });
    // Long enough for an agent started for a session passed over to have shown itself.
    await page.waitForTimeout(5_000);
    return agents();
  };
  const shown = await settle((url) => !url.includes('log='));
  assert.equal(shown.length, 1, `one agent runs, the first session's: ${shown.join(', ')}`);
  assert.equal(await page.locator('dialog.fwa-dialog').count(), 0, 'the dialog of the session left is closed');
  // The keyboard still belongs to the session shown: its side bar opens.
  await page.keyboard.press('Alt+Digit3');
  await page.waitForSelector('#view-sessions #sessions-new', { timeout: 30_000 });
  // Forward shows chat-1, and only its agent runs.
  await page.evaluate('history.forward()');
  await page.waitForURL((url) => url.search === '?session=chat-1', { timeout: 30_000 });
  const after = await settle((url) => url.includes('log=fwa-agent-chat-1'));
  assert.equal(after.length, 1, `one agent runs, chat-1's: ${after.join(', ')}`);
  assert.equal(await page.evaluate('window.fwaSameDocument === true'), true, 'the page was not loaded again');
  await clearIfStored(page);
  assert.deepEqual(demo.problems, []);
  await page.close();
});
