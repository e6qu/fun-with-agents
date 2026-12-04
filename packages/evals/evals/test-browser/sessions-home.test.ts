// A server of many sessions in the web client (design 32.6): the home page
// lists the sessions, pins them, and makes new ones; a session's page has the
// Sessions side bar, and opens another from it. Pins are kept with the
// sessions, so a second page of the same server shows the same ones.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { none } from '@fwa/core';
import { client } from '@fwa/codec';
import { reply, say, scriptedProvider } from '../src/index.ts';
import { TOKEN, serveHome } from '../test/server-support.ts';

const WAIT_MS = 30_000;

async function ask(base: string, request: client.HomeRequest): Promise<client.HomeAnswer> {
  const response = await fetch(`${base}/v3/home`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: client.homeRequest.encode(request) });
  assert.equal(response.status, 200);
  const parsed = JSON.parse(await response.text()) as client.HomeAnswer;
  return parsed;
}

test('32.6: the home page lists the sessions, pins one so that every page shows it first, makes a new one and opens it; a session page has the Sessions side bar, which opens another', async () => {
  const scripted = scriptedProvider('anthropic', [reply(say('An answer.')), reply(say('An answer.'))]);
  const served = await serveHome('sessions-home', scripted.provider);
  const browser = await chromium.launch();
  try {
    // Two sessions, made and spoken to through the protocol.
    for (const name of ['alpha', 'beta']) {
      const made = await ask(served.base, { kind: 'NewSession', name, workspace: { kind: 'None' } });
      assert.equal(made.kind, 'Done', JSON.stringify(made));
    }
    const refused = await ask(served.base, { kind: 'NewSession', name: '../out', workspace: { kind: 'None' } });
    assert.equal(refused.kind, 'Refused', 'a name that could leave the directory is refused');
    const again = await ask(served.base, { kind: 'NewSession', name: 'alpha', workspace: { kind: 'None' } });
    assert.equal(again.kind, 'Refused', 'a session that exists is not made again');
    const unauthorized = await fetch(`${served.base}/v3/home`, { headers: { authorization: 'Bearer wrong' } });
    assert.equal(unauthorized.status, 401, 'the home answers only to the token');
    // beta is spoken to through its own route, and so is the most recent.
    const sent = await fetch(`${served.base}/sessions/beta/v3/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: client.sendRequest.encode({ text: 'Start beta.', images: [], priority: 'Next', trace: none }),
    });
    assert.equal(sent.status, 204);
    const elsewhere = await fetch(`${served.base}/sessions/nobody/v3/session`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(elsewhere.status, 404, 'a session that is not there is not made by asking for it');

    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const problems: string[] = [];
    page.on('console', (entry) => {
      if (entry.type() === 'error' || entry.type() === 'warning') problems.push(`${entry.type()}: ${entry.text()}`);
    });
    page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));

    // The home page: both sessions, most recent first.
    await page.goto(`${served.base}/#token=${TOKEN}`);
    await page.waitForSelector('#home:not([hidden]) #sessions-all .session-row', { timeout: WAIT_MS });
    assert.equal(await page.locator('#gate').isHidden(), true);
    assert.deepEqual(await page.locator('#sessions-all .session-row').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-session'))), ['beta', 'alpha']);
    assert.equal(await page.locator('#workspaces-new').isHidden(), true, 'a server without --sandboxes offers no workspaces');

    // Pinning alpha puts it first, under Pinned, and says so; the pin is kept with the sessions.
    const pin = page.locator('[data-key="pin:Session:alpha"]');
    assert.equal(await pin.getAttribute('aria-pressed'), 'false');
    await pin.click();
    await page.waitForSelector('#sessions-pinned [data-session="alpha"]', { timeout: WAIT_MS });
    assert.equal(await page.locator('#sessions-pinned [data-key="pin:Session:alpha"]').getAttribute('aria-pressed'), 'true');
    assert.deepEqual(JSON.parse(readFileSync(join(served.directory, 'pins.json'), 'utf8')), { sessions: ['alpha'], workspaces: [] });
    const other = await browser.newPage();
    await other.goto(`${served.base}/#token=${TOKEN}`);
    await other.waitForSelector('#sessions-pinned [data-session="alpha"]', { timeout: WAIT_MS });
    await other.close();

    // A new session, named in the dialog, opens on its own page.
    await page.click('#sessions-new');
    await page.fill('#new-session-name', 'gamma');
    // Enter in the name field does what Create does.
    await page.keyboard.press('Enter');
    await page.waitForURL(/\/sessions\/gamma\/$/, { timeout: WAIT_MS });
    await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });

    // Its page has the Sessions side bar (Alt 3), with gamma marked as the one shown.
    await page.keyboard.press('Alt+Digit3');
    await page.waitForSelector('#view-sessions [data-session="gamma"] [aria-current="page"]', { timeout: WAIT_MS });
    assert.equal(await page.getAttribute('#app', 'data-left'), 'sessions');
    assert.equal(await page.getAttribute('#strip-sessions', 'aria-pressed'), 'true');
    assert.equal(await page.locator('#view-agents').isHidden(), true);

    // Sending to gamma works through its own channel.
    await page.fill('#input', 'Hi');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#items >> text=An answer.', { timeout: WAIT_MS });

    // Opening beta from the side bar goes to its page.
    await page.locator('#view-sessions [data-key="session:beta"]').click();
    await page.waitForURL(/\/sessions\/beta\/$/, { timeout: WAIT_MS });
    await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
    await page.waitForSelector('#items >> text=Start beta.', { timeout: WAIT_MS });

    // The home lists gamma as opened here, with its first message as its title.
    const listed = await fetch(`${served.base}/v3/home`, { headers: { authorization: `Bearer ${TOKEN}` } });
    const home = JSON.parse(await listed.text()) as client.Home;
    const gamma = home.sessions.find((entry) => entry.name === 'gamma');
    assert.equal(gamma?.open, 'Here');
    assert.equal(gamma?.title, 'Hi');
    assert.deepEqual(problems, []);
  } finally {
    await browser.close();
    await served.close();
  }
});
