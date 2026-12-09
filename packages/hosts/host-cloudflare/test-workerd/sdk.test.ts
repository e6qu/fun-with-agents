// The Cloudflare host's shipped agent entry, with the vendors' SDKs (A6, A7),
// in local workerd without Node compatibility (owner's decision of
// 2026-12-01, which asked whether the agent side runs without it too). A
// model call is made by the SDK, through the egress Worker (E10), which
// attaches the key the agent's Worker never holds (24.4). The stand-in for
// the vendor streams the Messages API's events for the key the egress Worker
// holds, and refuses a request when it has no answer left, as a wrong key is
// refused.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { client, parseJson } from '@fwa/codec';
import { KEY, SessionClient, startHost, stops } from './support/host.ts';
import type { Host, LoggedEvent } from './support/host.ts';

let host: Host;

before(async () => {
  host = await startHost('sdk', 'sdk');
});

after(async () => {
  await host?.close();
});

test('A6, E10, 24.4 on Cloudflare: through the vendor\'s SDK, the model answers with a tool call, the tool runs in the facet, and the model\'s answer ends the turn', { timeout: 180_000 }, async () => {
  const before = host.upstream.credentials.length;
  host.upstream.vendor.push({ tool: 'write_file', input: { path: 'hello.txt', content: 'from the vendor\n' } }, { text: 'Wrote hello.txt.' });
  const session = await SessionClient.connect(host.origin(), 'sdk-answered');
  await session.send('Write hello.txt.');
  const log = await session.settled(1, 120_000);
  assert.deepEqual(stops(log), ['Completed']);
  assert.ok(log.some((event) => event.kind === 'assistant_message' && JSON.stringify(event).includes('Wrote hello.txt.')));
  const read = await session.call({ kind: 'File', conversation: await session.main(), path: '/workspace/hello.txt', offset: 0, length: 100 });
  session.close();
  const piece = read.kind === 'Ok' ? parseJson(client.filePiece, read.body) : undefined;
  assert.ok(piece?.ok === true, JSON.stringify(read));
  assert.equal(new TextDecoder().decode(piece.value.bytes), 'from the vendor\n');
  // Two requests, each with the key the egress Worker attached; the second carries the tool's result.
  const credentials = host.upstream.credentials.slice(before);
  assert.equal(credentials.length, 2);
  for (const credential of credentials) assert.match(credential, new RegExp(`^authorization: Bearer ${KEY};`));
  assert.match(JSON.stringify(host.upstream.vendorRequests.at(-1)), /"tool_result"/);
  assert.ok(!JSON.stringify(log).includes(KEY), 'the key is nowhere in the log');
});

test('P4, E10, 24.4, A8 on Cloudflare: the shipped entry loads without Node compatibility, and a model call the vendor refuses is reported as refused', { timeout: 180_000 }, async () => {
  const session = await SessionClient.connect(host.origin(), 'sdk');
  const before = host.upstream.credentials.length;
  await session.send('Say hello.');
  const log = await session.logWhen('the model call to fail', (events) => events.some((event) => event.kind === 'stopped'), 120_000);
  session.close();
  // The SDK sent a placeholder; the egress Worker put the key where the configuration's binding says (24.3).
  const credentials = host.upstream.credentials.slice(before);
  assert.equal(credentials.length, 1, 'the request reached the vendor once');
  assert.match(credentials[0] ?? '', new RegExp(`^authorization: Bearer ${KEY};`));
  assert.doesNotMatch(credentials[0] ?? '', new RegExp(`x-api-key: ${KEY}`), 'the placeholder never became the key elsewhere');
  const records = log.filter((event) => event.kind === 'egress_request').map((event) => event['record'] as { host: string; rule: unknown; role: string });
  assert.deepEqual(
    records.map((record) => [record.host, record.rule]),
    [['api.anthropic.com', { kind: 'Matched', id: 'model' }]],
  );
  const stopped = log.find((event: LoggedEvent) => event.kind === 'stopped')?.['reason'] as { kind: string };
  assert.notEqual(stopped.kind, 'Completed', 'the refused key is reported as it is (A8)');
  assert.ok(!JSON.stringify(log).includes(KEY), 'the key is nowhere in the log');
});
