// A few hundred inputs per fuzz target, with fixed seeds, so that the suite
// catches a parser that starts to throw, hang or lose a round trip. The long
// runs are `pnpm run fuzz`; the targets are in scripts/fuzz.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { describeFinding, fuzz } from '../../../../scripts/fuzz/harness.ts';
import type { Target } from '../../../../scripts/fuzz/harness.ts';
import { codecTargets } from '../../../../scripts/fuzz/targets/codecs.ts';
import { gitTargets } from '../../../../scripts/fuzz/targets/git.ts';

async function noFinding(targets: readonly Target[], name: string, iterations: number): Promise<void> {
  const target = targets.find((one) => one.name === name);
  assert.ok(target !== undefined, `no fuzz target ${name}`);
  for (const seed of [1, 2]) {
    const finding = await fuzz(target, { seed, iterations, slowMs: 10_000 });
    assert.equal(finding, undefined, finding === undefined ? '' : describeFinding(finding));
  }
}

test('24.1: any text read with git\'s codecs is a value or a ParseError, and a value read writes back to itself', async () => {
  await noFinding(codecTargets, 'git.codecs', 150);
});

test('24.1: any delta applies to a base as a reference written from the format applies it, or both refuse it', async () => {
  await noFinding(gitTargets, 'git.delta', 150);
});

test('24.1: any zlib stream inflates to what node\'s zlib gives, or is a typed error, within the limit', async () => {
  await noFinding(gitTargets, 'git.zlib', 150);
});

test('24.1: any pack indexes to objects or is a typed error, in bounded time', async () => {
  await noFinding(gitTargets, 'git.pack', 100);
});

test('24.1: any tree object reads to entries or a typed error, and entries read write back to the same object', async () => {
  await noFinding(gitTargets, 'git.tree', 150);
});

test('24.1: any commit object reads to its tree or a typed error', async () => {
  await noFinding(gitTargets, 'git.commit', 150);
});

test('24.1: any pkt-line stream reads to lines or a typed error, and lines read frame back to the same bytes', async () => {
  await noFinding(gitTargets, 'git.pkt-line', 150);
});
