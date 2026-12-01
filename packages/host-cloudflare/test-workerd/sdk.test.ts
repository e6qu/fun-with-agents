// The Cloudflare host's shipped agent entry, with the vendors' SDKs (A6, A7),
// in local workerd without Node compatibility (owner's decision of
// 2026-12-01, which asked whether the agent side runs without it too). A
// model call is made by the SDK, through the egress Worker (E10), which
// attaches the key the agent's Worker never holds (24.4). The stand-in for
// the vendor refuses every key, which is as far as a test without the
// vendor's network can see.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { KEY, SessionClient, startHost } from './support/host.ts';
import type { Host, LoggedEvent } from './support/host.ts';

let host: Host;

before(async () => {
  host = await startHost('sdk', 'sdk');
});

after(async () => {
  await host?.close();
});

test('P4, E10, 24.4 on Cloudflare: the shipped entry loads without Node compatibility, and a model call leaves through the egress Worker with the key it attaches', { timeout: 180_000 }, async () => {
  const client = await SessionClient.connect(host.origin(), 'sdk');
  await client.send('Say hello.');
  const log = await client.logWhen('the model call to fail', (events) => events.some((event) => event.kind === 'stopped'), 120_000);
  client.close();
  // The SDK sent a placeholder; the egress Worker put the key where the configuration's binding says (24.3).
  assert.equal(host.upstream.credentials.length, 1, 'the request reached the vendor once');
  assert.match(host.upstream.credentials[0] ?? '', new RegExp(`^authorization: Bearer ${KEY};`));
  assert.doesNotMatch(host.upstream.credentials[0] ?? '', new RegExp(`x-api-key: ${KEY}`), 'the placeholder never became the key elsewhere');
  const records = log.filter((event) => event.kind === 'egress_request').map((event) => event['record'] as { host: string; rule: unknown; role: string });
  assert.deepEqual(
    records.map((record) => [record.host, record.rule]),
    [['api.anthropic.com', { kind: 'Matched', id: 'model' }]],
  );
  const stopped = log.find((event: LoggedEvent) => event.kind === 'stopped')?.['reason'] as { kind: string };
  assert.notEqual(stopped.kind, 'Completed', 'the refused key is reported as it is (A8)');
  assert.ok(!JSON.stringify(log).includes(KEY), 'the key is nowhere in the log');
});
