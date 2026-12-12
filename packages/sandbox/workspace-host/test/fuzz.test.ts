// A few hundred inputs per fuzz target, with fixed seeds, so that the suite
// catches a parser that starts to throw, hang or lose a round trip. The long
// runs are `pnpm run fuzz`; the targets are in scripts/fuzz.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { describeFinding, fuzz } from '../../../../scripts/fuzz/harness.ts';
import type { Target } from '../../../../scripts/fuzz/harness.ts';
import { shellTargets } from '../../../../scripts/fuzz/targets/shell.ts';

async function noFinding(targets: readonly Target[], name: string, iterations: number): Promise<void> {
  const target = targets.find((one) => one.name === name);
  assert.ok(target !== undefined, `no fuzz target ${name}`);
  for (const seed of [1, 2]) {
    const finding = await fuzz(target, { seed, iterations, slowMs: 10_000 });
    assert.equal(finding, undefined, finding === undefined ? '' : describeFinding(finding));
  }
}

test('T8: any command line parses to a script or a typed error, in bounded time', async () => {
  await noFinding(shellTargets, 'shell.parse', 150);
});

test('T8: any command line runs to an exit status, never an exception, within its limits', async () => {
  await noFinding(shellTargets, 'shell.run', 150);
});

test('T8: any path resolves inside the workspace or is an error, and the path helpers agree with each other', async () => {
  await noFinding(shellTargets, 'paths', 150);
});

test('T8: any glob parses or is a GlobError, and matches as a matcher written from its description does', async () => {
  await noFinding(shellTargets, 'glob', 150);
});
