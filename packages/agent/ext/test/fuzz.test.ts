// A few hundred inputs per fuzz target, with fixed seeds, so that the suite
// catches a parser that starts to throw, hang or lose a round trip. The long
// runs are `pnpm run fuzz`; the targets are in scripts/fuzz.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { describeFinding, fuzz } from '../../../../scripts/fuzz/harness.ts';
import type { Target } from '../../../../scripts/fuzz/harness.ts';
import { networkTargets } from '../../../../scripts/fuzz/targets/network.ts';

async function noFinding(targets: readonly Target[], name: string, iterations: number): Promise<void> {
  const target = targets.find((one) => one.name === name);
  assert.ok(target !== undefined, `no fuzz target ${name}`);
  for (const seed of [1, 2]) {
    const finding = await fuzz(target, { seed, iterations, slowMs: 10_000 });
    assert.equal(finding, undefined, finding === undefined ? '' : describeFinding(finding));
  }
}

test('A5: any answer of an MCP server reads to a value or a typed error, and the headers a tool schema asks for are values a header can carry', async () => {
  await noFinding(networkTargets, 'mcp', 60);
});
