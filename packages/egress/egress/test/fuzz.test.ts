// A few hundred inputs per fuzz target, with fixed seeds, so that the suite
// catches a parser that starts to throw, hang or lose a round trip. The long
// runs are `pnpm run fuzz`; the targets are in scripts/fuzz.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { describeFinding, fuzz } from '../../../../scripts/fuzz/harness.ts';
import type { Target } from '../../../../scripts/fuzz/harness.ts';
import { codecTargets } from '../../../../scripts/fuzz/targets/codecs.ts';
import { egressTargets } from '../../../../scripts/fuzz/targets/egress.ts';
import { networkTargets } from '../../../../scripts/fuzz/targets/network.ts';

async function noFinding(targets: readonly Target[], name: string, iterations: number): Promise<void> {
  const target = targets.find((one) => one.name === name);
  assert.ok(target !== undefined, `no fuzz target ${name}`);
  for (const seed of [1, 2]) {
    const finding = await fuzz(target, { seed, iterations, slowMs: 10_000 });
    assert.equal(finding, undefined, finding === undefined ? '' : describeFinding(finding));
  }
}

test('E3: any URL or redirect location is judged or refused as the WHATWG URL reads it, and a redirect to another host carries no credentials', async () => {
  await noFinding(networkTargets, 'egress.url', 300);
});

test('29.4: any answer from a vendor, streamed or not and cut anywhere, is charged the same whole or in pieces, never other than its usage says', async () => {
  await noFinding(egressTargets, 'egress.usage', 300);
});

test('E5: any body redacted as it streams, cut anywhere, is redacted as it is whole, and holds back less than the longest secret', async () => {
  await noFinding(egressTargets, 'egress.redact', 300);
});

test('24.3: any answer from a token endpoint is a token that can be sent and expires when it can be counted, or the reason it is not', async () => {
  await noFinding(egressTargets, 'egress.exchange', 300);
});

test("E3: any text read with the relay protocol's codecs is a message or a ParseError, and a message read writes back to itself", async () => {
  await noFinding(codecTargets, 'egress.relay', 200);
});
