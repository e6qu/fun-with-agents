// A few hundred inputs per fuzz target, with fixed seeds, so that the suite
// catches a parser that starts to throw, hang or lose a round trip. The long
// runs are `pnpm run fuzz`; the targets are in scripts/fuzz.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { describeFinding, fuzz } from '../../../../scripts/fuzz/harness.ts';
import type { Target } from '../../../../scripts/fuzz/harness.ts';
import { codecTargets } from '../../../../scripts/fuzz/targets/codecs.ts';
import { websocketTargets } from '../../../../scripts/fuzz/targets/websocket.ts';

async function noFinding(targets: readonly Target[], name: string, iterations: number): Promise<void> {
  const target = targets.find((one) => one.name === name);
  assert.ok(target !== undefined, `no fuzz target ${name}`);
  for (const seed of [1, 2]) {
    const finding = await fuzz(target, { seed, iterations, slowMs: 10_000 });
    assert.equal(finding, undefined, finding === undefined ? '' : describeFinding(finding));
  }
}

test('K4: any text read with the realm protocol\'s codecs is a message or a ParseError, and a message read writes back to itself', async () => {
  await noFinding(codecTargets, 'ports.realm', 200);
});

test('any text read with the named-sandbox protocol\'s codecs is a message or a ParseError, and a message read writes back to itself (section 28)', async () => {
  await noFinding(codecTargets, 'host-node.sandbox', 200);
});

test('21.4: any bytes from a client, cut anywhere, are read as the same messages up to the same close or failure, none over the limit, and a frame the server writes reads back', async () => {
  await noFinding(websocketTargets, 'host-node.websocket', 300);
});

test("21.4: any text read with the browser host's, the Cloudflare host's and the wasmtime realm's codecs is a message or a ParseError, and a message read writes back to itself", async () => {
  await noFinding(codecTargets, 'hosts.messages', 200);
});
