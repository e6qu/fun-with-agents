// A few hundred inputs per fuzz target, with fixed seeds, so that the suite
// catches a parser that starts to throw, hang or lose a round trip. The long
// runs are `pnpm run fuzz`; the targets are in scripts/fuzz.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { describeFinding, fuzz } from '../../../../scripts/fuzz/harness.ts';
import type { Target } from '../../../../scripts/fuzz/harness.ts';
import { pythonTargets } from '../../../../scripts/fuzz/targets/python.ts';

async function noFinding(targets: readonly Target[], name: string, iterations: number): Promise<void> {
  const target = targets.find((one) => one.name === name);
  assert.ok(target !== undefined, `no fuzz target ${name}`);
  for (const seed of [1, 2]) {
    const finding = await fuzz(target, { seed, iterations, slowMs: 10_000 });
    assert.equal(finding, undefined, finding === undefined ? '' : describeFinding(finding));
  }
}

test('S10: any bytes read as a zip or a wheel give its entries or an error, the same to both readers, with paths that stay inside and no more bytes than each entry says', async () => {
  await noFinding(pythonTargets, 'python.zip', 200);
});

test('S10: an archive written is read back with the names and contents it was written with', async () => {
  await noFinding(pythonTargets, 'python.zip-round-trip', 300);
});

test('S10: any version, specifier, requirement, marker, metadata, wheel name, pyproject.toml or index page is read or refused, never thrown, and a version or specifier read writes back to itself', async () => {
  await noFinding(pythonTargets, 'python.metadata', 300);
});
