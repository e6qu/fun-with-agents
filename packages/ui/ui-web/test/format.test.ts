// Numbers as the client writes them (DESIGN 32.1): the same text on every
// host, since the pure code reads no locale.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeTokens, formatBytes, formatCompact, formatCount, formatDecimal, formatMs, formatNumber, formatQuantity, formatShare, formatTimes, formatUsage, metaLine } from '../src/pure/index.ts';

test('32.1: counts have a comma between each three digits, and a number that is not finite is refused', () => {
  assert.equal(formatCount(0), '0');
  assert.equal(formatCount(999), '999');
  assert.equal(formatCount(1000), '1,000');
  assert.equal(formatCount(20_000_000), '20,000,000');
  assert.equal(formatCount(-1234), '-1,234');
  assert.equal(formatCount(1234.6), '1,235');
  assert.throws(() => formatCount(Number.NaN), /not a finite number/);
  assert.throws(() => formatCount(Number.POSITIVE_INFINITY), /not a finite number/);
  assert.equal(formatDecimal(1234.5, 3), '1,234.5');
  assert.equal(formatDecimal(0.1 + 0.2, 3), '0.3');
  assert.equal(formatDecimal(2, 3), '2');
  assert.equal(formatDecimal(-0.0001, 3), '0', 'a value that rounds to nothing has no sign');
  assert.equal(formatNumber(12_345.6789), '12,345.679');
});

test('32.1: sizes are in bytes, KB and MB, shares say "under 1%", and repeats are said in words', () => {
  assert.equal(formatBytes(0), '0 bytes');
  assert.equal(formatBytes(1), '1 byte');
  assert.equal(formatBytes(999), '999 bytes');
  assert.equal(formatBytes(1000), '1 KB');
  assert.equal(formatBytes(1500), '1.5 KB');
  assert.equal(formatBytes(15_300_000), '15.3 MB');
  assert.throws(() => formatBytes(-1), /not a size/);
  assert.equal(formatShare(0, 10), '0%');
  assert.equal(formatShare(5, 20_000_000), 'under 1%');
  assert.equal(formatShare(7, 20), '35%');
  assert.throws(() => formatShare(1, 0), /not a limit/);
  assert.equal(formatUsage(1370, 20_000_000), '1,370 / 20M');
  assert.equal(formatCompact(182_200), '182k');
  assert.equal(formatCompact(1_250_000), '1.3M');
  assert.equal(formatCompact(950), '950');
  assert.equal(formatCompact(999_950), '1M', 'a count that rounds to a thousand of its unit is written in the next');
  assert.equal(formatCompact(999_499), '999k');
  assert.equal(formatCompact(9_960), '10k');
  assert.equal(formatCompact(1_999_600_000), '2B');
  assert.equal(formatBytes(999_960), '1 MB', 'a size that rounds to a thousand of its unit is written in the next');
  assert.equal(formatBytes(999_940), '999.9 KB');
  assert.deepEqual([0, 1, 2, 3, 12].map(formatTimes), ['never', 'once', 'twice', 'three times', '12 times']);
});

test('32.1, UI7: a metric is shown in the words of its unit, not the unit\'s code', () => {
  assert.equal(formatQuantity(1200, '{token}'), '1,200 tokens');
  assert.equal(formatQuantity(1, '{token}'), '1 token');
  assert.equal(formatQuantity(2, '{match}'), '2 matches');
  assert.equal(formatQuantity(19_620, '{tokens}'), '19,620 tokens', 'a unit already plural is not made plural again');
  assert.equal(formatQuantity(1, '{tokens}'), '1 token');
  assert.equal(formatQuantity(491, '{model_turns}'), '491 model turns', 'underscores read as spaces');
  assert.equal(formatQuantity(2, '{class}'), '2 classes');
  assert.equal(formatQuantity(15_300_000, 'By'), '15.3 MB');
  assert.equal(formatQuantity(12_300, '{microUSD}'), '$0.0123');
  assert.equal(formatQuantity(2_500_000, '{microUSD}'), '$2.50');
  assert.equal(formatQuantity(1234.5, '{USD}'), '$1,234.50');
  assert.equal(formatQuantity(1.5, 's'), '1.5 s');
  assert.equal(formatQuantity(250, 'ms'), '250 ms');
  assert.equal(formatQuantity(3, '1'), '3');
  assert.equal(formatQuantity(3, ''), '3');
  assert.equal(formatQuantity(5, 'kW'), '5 kW', 'a unit with no words of its own is shown as it is');
  assert.equal(formatMs(250), '250 ms');
  assert.equal(formatMs(1500), '1.5 s');
  assert.equal(formatMs(999.96), '1 s', 'a time that rounds to a thousand ms is written in seconds');
});

test('32.1: the line under a conversation\'s title joins its parts with a dot and leaves out the empty ones', () => {
  assert.equal(metaLine(['main', '', 'Working', '1,370 tokens in, 90 out']), 'main · Working · 1,370 tokens in, 90 out');
  assert.equal(metaLine(['', '']), '');
  assert.equal(describeTokens({ input: 0, output: 0, cacheRead: 0 }), '', 'a conversation that has used no tokens says nothing about them');
  assert.equal(describeTokens({ input: 1370, output: 90, cacheRead: 0 }), '1,370 in · 90 out');
  assert.equal(describeTokens({ input: 1370, output: 90, cacheRead: 1000 }), '1,370 in (1,000 cached) · 90 out');
});
