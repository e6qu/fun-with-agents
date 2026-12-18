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

test('stdio decodes split UTF-8 but never rewrites malformed bytes in a tool argument', async () => {
  const valid = Buffer.from('{"name":"📁"}\n');
  const malformed = Buffer.concat([Buffer.from('{"name":"'), Buffer.from([255]), Buffer.from('"}\n')]);
  for (const chunks of [[Buffer.concat([valid, malformed])], [valid.subarray(0, 10), valid.subarray(10), malformed]]) {
    const lines: string[] = [];
    await assert.rejects(readLines(Readable.from(chunks), (line) => lines.push(line)), /utf-8/i);
    assert.deepEqual(lines, ['{"name":"📁"}']);
  }
  await assert.rejects(readLines(Readable.from([Buffer.from([226])]), () => assert.fail()), /utf-8/i);
});
