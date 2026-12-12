// A few hundred inputs per fuzz target, with fixed seeds, so that the suite
// catches a parser that starts to throw, hang or lose a round trip. The long
// runs are `pnpm run fuzz`; the targets are in scripts/fuzz.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { describeFinding, fuzz } from '../../../../scripts/fuzz/harness.ts';
import type { Target } from '../../../../scripts/fuzz/harness.ts';
import { codecTargets } from '../../../../scripts/fuzz/targets/codecs.ts';
import { codecTextTargets } from '../../../../scripts/fuzz/targets/codec-text.ts';

async function noFinding(targets: readonly Target[], name: string, iterations: number): Promise<void> {
  const target = targets.find((one) => one.name === name);
  assert.ok(target !== undefined, `no fuzz target ${name}`);
  for (const seed of [1, 2]) {
    const finding = await fuzz(target, { seed, iterations, slowMs: 10_000 });
    assert.equal(finding, undefined, finding === undefined ? '' : describeFinding(finding));
  }
}

test('D23: any text read with the session\'s codecs is a value or a ParseError, and a value read writes back to itself', async () => {
  await noFinding(codecTargets, 'codec.wire', 150);
});

test('D23: any text read with the client protocol\'s codecs is a value or a ParseError, and a value read writes back to itself', async () => {
  await noFinding(codecTargets, 'codec.client', 150);
});

test('OB4: any text read with the OTLP codecs is a value or a ParseError, and a value read writes back to itself', async () => {
  await noFinding(codecTargets, 'codec.otlp', 150);
});

test('X16: any stored text of an older wire version upgrades and reads to a value or a ParseError', async () => {
  await noFinding(codecTextTargets, 'codec.upgrades', 150);
});

test('19.3: any JSON Schema reads to a shape or an error, the shape writes back to a schema that reads to it, and values are checked without a throw', async () => {
  await noFinding(codecTextTargets, 'codec.json-schema', 150);
});

test('30.2: any Markdown file\'s front matter reads to fields or a typed error', async () => {
  await noFinding(codecTextTargets, 'codec.front-matter', 150);
});

test('OB4: any OTLP/JSON line reads to a signal or a ParseError, and a signal read writes back to itself', async () => {
  await noFinding(codecTextTargets, 'codec.otlp-line', 150);
});
