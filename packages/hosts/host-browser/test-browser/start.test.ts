// Section 11 at start, in the browser: the agent opens a session only on the
// app origin its configuration names. What the servers themselves refuse,
// one address for both origins among it, is in `test/start.test.ts`, which
// needs no browser.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { engine } from './engine.ts';
import { observer } from '@fwa/runtime';
import { nodeHost, stderrTelemetry } from '@fwa/host-node';
import { ENTRIES, startBrowserHost } from '../src/node/index.ts';
import { browserConfig, freePort } from './support.ts';

test('section 11 on the browser: served from an origin other than the one the configuration names, the agent refuses to open the session', { timeout: 180_000 }, async () => {
  const [named, served, sandbox] = [await freePort(), await freePort(), await freePort()];
  const origin = (port: number): string => `http://127.0.0.1:${port}`;
  // The configuration names one app origin; the files are served at another.
  const configText = browserConfig({ access: 'local-key', decisions: { kind: 'Off' }, provider: 'anthropic', configure: () => undefined }, { app: origin(named), sandbox: origin(sandbox), relay: '' });
  const host = await startBrowserHost({
    configText,
    session: 'test',
    followQueue: 1000,
    app: { host: '127.0.0.1', port: served },
    sandbox: { host: '127.0.0.1', port: sandbox },
    entries: ENTRIES,
    commit: nodeHost().commit,
    log: observer(stderrTelemetry((line) => process.stderr.write(line), false), 'server', Date.now),
  });
  const browser = await engine.launch();
  try {
    const page = await browser.newPage();
    await page.goto(`${origin(served)}/`);
    await page.locator('#gate', { hasText: 'the configuration says the app origin is' }).waitFor({ timeout: 120_000 });
    assert.ok((await page.locator('#gate').innerText()).includes(`this page is served from ${origin(served)}, and the configuration says the app origin is ${origin(named)}`));
    assert.equal(await page.locator('#app').isHidden(), true);
    // Nothing was asked for and nothing was started: no key, no frame, no realm.
    assert.equal(await page.locator('#gate-form input').count(), 0);
    assert.deepEqual(page.frames().map((frame) => frame.url()), [`${origin(served)}/`]);
  } finally {
    await browser.close();
    await host.close();
  }
});
