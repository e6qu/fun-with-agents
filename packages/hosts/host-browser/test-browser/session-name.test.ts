// A browser holds one session of `fwa-browser serve` for each app origin
// (7.3): the agent's log and workspace are in that origin's storage, whatever
// name the server gives. Served again under another name, the page refuses to
// open what it holds as that session, and says how to go on; served under the
// first name again, the session continues where it was.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { reply, say } from '@fwa/evals';
import { offline, send, settled, startHost } from './support.ts';

const host = await startHost({ access: 'local-key', decisions: { kind: 'Off' }, agent: 'scripted', provider: 'anthropic', configure: () => undefined, upstream: offline });
after(() => host.close());

test('7.3 on the browser: the server restarted under another session name is refused the session the browser holds, saying how to go on; under the first name it continues', { timeout: 300_000 }, async () => {
  const first = await host.open();
  await send(first, JSON.stringify([reply(say('Kept under the first name.'))]));
  await settled(first, 1);
  await first.close();

  await host.serveAs('another');
  const refused = await host.context.newPage();
  await refused.goto(host.app);
  const gate = refused.locator('#gate [role="alert"]', { hasText: "Couldn't open session" });
  await gate.waitFor({ timeout: 120_000 });
  assert.match(
    await gate.innerText(),
    /this browser holds the session "test" for http:\/\/127\.0\.0\.1:\d+, and the server now serves "another"\. Serve "test" again to continue it, or clear this site's data in the browser to start "another"\./,
  );
  assert.equal(await refused.isVisible('#app'), false, 'nothing of the session is shown');
  await refused.close();

  await host.serveAs('test');
  const again = await host.open();
  await again.locator('#items', { hasText: 'Kept under the first name.' }).waitFor({ timeout: 60_000 });
  await again.close();
});
