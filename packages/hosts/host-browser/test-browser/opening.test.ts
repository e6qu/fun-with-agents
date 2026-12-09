// Opening the session fails loudly (principle "fail loudly"): a realm that is
// started and never runs its script, or that runs and never answers, leaves
// the page saying where opening stopped, not at "Opening…" for ever. The
// realm's script is replaced, for each case, by one that behaves so.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RELAY_TOKEN, offline, startHost } from './support.ts';

/** Opens the app with the realm's script replaced by `script`, and returns what the gate says once it says why the session did not open. */
async function gateWithRealm(script: string): Promise<string> {
  const host = await startHost({ access: 'relay', decisions: { kind: 'Off' }, agent: 'scripted', provider: 'anthropic', configure: () => undefined, upstream: offline });
  try {
    await host.context.route(`${host.sandbox}/realm.js`, async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, body: script });
    });
    const page = await host.context.newPage();
    await page.goto(`${host.app}/#secret.relay-token=${RELAY_TOKEN}`);
    await page.locator('#gate', { hasText: "Couldn't open session" }).waitFor({ timeout: 120_000 });
    assert.equal(await page.locator('#app').isHidden(), true);
    return await page.locator('#gate').innerText();
  } finally {
    await host.close();
  }
}

test('7.3 on the browser: a realm whose Worker never runs its script is ended, and the page says so', { timeout: 180_000 }, async () => {
  // It listens, as the realm does, and never says so: as a module Worker whose start message is lost before its script runs.
  const said = await gateWithRealm("self.addEventListener('message', () => undefined);");
  assert.match(said, /the workspace realm ended \(the realm's Worker did not run its script within 30 seconds of being started\)/);
});

test('7.3 on the browser: an agent left waiting for the realm is ended, and the page names the step it was at', { timeout: 180_000 }, async () => {
  // It says it listens, and then answers nothing: nothing else bounds the agent's wait.
  const said = await gateWithRealm("self.addEventListener('message', () => undefined); self.postMessage('fwa-realm-listening');");
  assert.match(said, /nothing happened for 60 seconds while waiting for the workspace realm to say it is ready/);
});
