import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { MAX_LINE_UNITS, readLines } from '../src/interop/json-lines.ts';

test('stdio limits apply to whole lines, including a final chunk with the newline', async () => {
  const full = 'x'.repeat(MAX_LINE_UNITS);
  for (const chunks of [[full + 'x\nnext\n'], [full, 'x\n'], [full, 'x']]) {
    let count = 0;
    await assert.rejects(readLines(Readable.from(chunks), () => count++), /longer/);
    assert.equal(count, 0);
  }
  const lengths: number[] = [];
  await readLines(Readable.from([full, '\r', '\nlast']), (line) => lengths.push(line.length));
  assert.deepEqual(lengths, [MAX_LINE_UNITS, 4]);
});
