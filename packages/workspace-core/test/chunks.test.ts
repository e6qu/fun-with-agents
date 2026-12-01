import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hashBytes, sha256Bytes, toHex } from '@fwa/core';

import {
  CHUNK_SIZE,
  chunkCount,
  chunkLength,
  contentHash,
  digestBytes,
  planRead,
  planReplace,
  planResize,
  planWrite,
} from '../src/index.ts';

const C = CHUNK_SIZE;

function bytes(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 31 + seed + (i >>> 8)) & 255;
  return out;
}

test('chunks are 256 KiB, the last one shorter', () => {
  assert.equal(C, 256 * 1024);
  assert.deepEqual([0, 1, C, C + 1, 3 * C].map(chunkCount), [0, 1, 1, 2, 3]);
  assert.equal(chunkLength(C + 10, 0), C);
  assert.equal(chunkLength(C + 10, 1), 10);
  assert.equal(chunkLength(C + 10, 2), 0);
  assert.equal(chunkLength(2 * C, 1), C);
  assert.equal(chunkLength(0, 0), 0);
});

test('the content hash is SHA-256 over the chunk digests in order', () => {
  assert.equal(contentHash([]), hashBytes(new Uint8Array(0)));
  const a = hashBytes(Uint8Array.of(1));
  const b = hashBytes(Uint8Array.of(2));
  assert.equal(toHex(digestBytes(a)), a);
  const joined = new Uint8Array(64);
  joined.set(sha256Bytes(Uint8Array.of(1)), 0);
  joined.set(sha256Bytes(Uint8Array.of(2)), 32);
  assert.equal(contentHash([a, b]), hashBytes(joined));
  assert.notEqual(contentHash([a, b]), contentHash([b, a]));
});

test('planRead covers the range chunk by chunk and stops at the end of the file', () => {
  const size = 2 * C + 100;
  assert.deepEqual(planRead(size, 10, 20), { length: 20, segments: [{ seq: 0, chunkOffset: 10, outOffset: 0, length: 20 }] });
  assert.deepEqual(planRead(size, C - 5, C + 10), {
    length: C + 10,
    segments: [
      { seq: 0, chunkOffset: C - 5, outOffset: 0, length: 5 },
      { seq: 1, chunkOffset: 0, outOffset: 5, length: C },
      { seq: 2, chunkOffset: 0, outOffset: C + 5, length: 5 },
    ],
  });
  assert.deepEqual(planRead(size, 2 * C + 90, 500), {
    length: 10,
    segments: [{ seq: 2, chunkOffset: 90, outOffset: 0, length: 10 }],
  });
  assert.deepEqual(planRead(size, size, 10), { length: 0, segments: [] });
  assert.deepEqual(planRead(size, size + 50, 10), { length: 0, segments: [] });
  assert.deepEqual(planRead(size, 0, 0), { length: 0, segments: [] });
});

test('planReplace writes only the chunks whose content changed', () => {
  const content = bytes(2 * C + 500, 1);
  const first = planReplace([], content);
  assert.equal(first.size, content.length);
  assert.deepEqual(first.ops.map((op) => [op.kind, op.seq]), [['Put', 0], ['Put', 1], ['Put', 2]]);
  const hashes = first.ops.map((op) => (op.kind === 'Put' ? op.hash : hashBytes(new Uint8Array(0))));
  assert.deepEqual(hashes, [hashBytes(content.subarray(0, C)), hashBytes(content.subarray(C, 2 * C)), hashBytes(content.subarray(2 * C))]);
  assert.equal(first.hash, contentHash(hashes));

  assert.deepEqual(planReplace(hashes, content).ops, [], 'the same content writes nothing');

  const edited = content.slice();
  edited[C + 7] = (edited[C + 7] ?? 0) ^ 0xff;
  const second = planReplace(hashes, edited);
  assert.deepEqual(second.ops.map((op) => [op.kind, op.seq]), [['Put', 1]]);
  assert.notEqual(second.hash, first.hash);

  const shorter = planReplace(hashes, content.subarray(0, C + 3));
  assert.deepEqual(shorter.ops.map((op) => [op.kind, op.seq]), [['Put', 1], ['Drop', 2]]);
  assert.deepEqual(planReplace(hashes, new Uint8Array(0)).ops.map((op) => [op.kind, op.seq]), [['Drop', 0], ['Drop', 1], ['Drop', 2]]);
  assert.equal(planReplace(hashes, new Uint8Array(0)).hash, contentHash([]));
});

test('planReplace hands out views of the content, not copies', () => {
  const content = bytes(C + 10, 2);
  const [first, second] = planReplace([], content).ops;
  assert.ok(first !== undefined && first.kind === 'Put' && first.data.buffer === content.buffer && first.data.length === C);
  assert.ok(second !== undefined && second.kind === 'Put' && second.data.byteOffset === C && second.data.length === 10);
});

test('planResize shrinks by dropping and trimming', () => {
  assert.deepEqual(planResize(100, 100), []);
  assert.deepEqual(planResize(2 * C + 100, C + 10), [{ kind: 'DropFrom', seq: 2 }, { kind: 'Trim', seq: 1, length: 10 }]);
  assert.deepEqual(planResize(2 * C + 100, 2 * C + 50), [{ kind: 'Trim', seq: 2, length: 50 }]);
  assert.deepEqual(planResize(2 * C + 100, 2 * C), [{ kind: 'DropFrom', seq: 2 }]);
  assert.deepEqual(planResize(2 * C + 100, 0), [{ kind: 'DropFrom', seq: 0 }]);
  assert.deepEqual(planResize(C, 5), [{ kind: 'Trim', seq: 0, length: 5 }]);
});

test('planResize grows by padding the last chunk and adding zero chunks', () => {
  assert.deepEqual(planResize(10, 20), [{ kind: 'Pad', seq: 0 }]);
  assert.deepEqual(planResize(10, C), [{ kind: 'Pad', seq: 0 }]);
  assert.deepEqual(planResize(10, C + 5), [{ kind: 'Pad', seq: 0 }, { kind: 'ZeroTail', seq: 1 }]);
  assert.deepEqual(planResize(10, 3 * C + 5), [
    { kind: 'Pad', seq: 0 },
    { kind: 'ZeroChunks', from: 1, to: 3 },
    { kind: 'ZeroTail', seq: 3 },
  ]);
  assert.deepEqual(planResize(C, 3 * C), [{ kind: 'ZeroChunks', from: 1, to: 3 }]);
  assert.deepEqual(planResize(0, 7), [{ kind: 'ZeroTail', seq: 0 }]);
  assert.deepEqual(planResize(0, 2 * C), [{ kind: 'ZeroChunks', from: 0, to: 2 }]);
});

test('planWrite splits a write at chunk boundaries', () => {
  const plan = planWrite(3 * C, C - 10, C + 30);
  assert.equal(plan.newSize, 3 * C);
  assert.deepEqual(plan.grow, []);
  assert.deepEqual(plan.segments, [
    { seq: 0, chunkOffset: C - 10, dataOffset: 0, length: 10, base: 'Existing' },
    { seq: 1, chunkOffset: 0, dataOffset: 10, length: C, base: 'Whole' },
    { seq: 2, chunkOffset: 0, dataOffset: C + 10, length: 20, base: 'Existing' },
  ]);
});

test('planWrite knows which chunks need their old content', () => {
  assert.deepEqual(planWrite(0, 0, 100).segments, [{ seq: 0, chunkOffset: 0, dataOffset: 0, length: 100, base: 'Whole' }]);
  assert.deepEqual(planWrite(100, 100, 50), {
    newSize: 150,
    grow: [],
    segments: [{ seq: 0, chunkOffset: 100, dataOffset: 0, length: 50, base: 'Existing' }],
  });
  assert.deepEqual(planWrite(100, 0, 50).segments, [{ seq: 0, chunkOffset: 0, dataOffset: 0, length: 50, base: 'Existing' }]);
  assert.deepEqual(planWrite(100, 0, 100).segments.map((s) => s.base), ['Whole'], 'overwriting everything loads nothing');
  assert.deepEqual(planWrite(100, 0, 200).segments.map((s) => s.base), ['Whole']);
  assert.deepEqual(planWrite(C, C, 10).segments, [{ seq: 1, chunkOffset: 0, dataOffset: 0, length: 10, base: 'Whole' }]);
  assert.deepEqual(planWrite(C + 5, C + 5, 10).segments.map((s) => s.base), ['Existing']);
});

test('planWrite past the end fills the gap first', () => {
  const plan = planWrite(10, 2 * C + 50, 20);
  assert.equal(plan.newSize, 2 * C + 70);
  assert.deepEqual(plan.grow, [
    { kind: 'Pad', seq: 0 },
    { kind: 'ZeroChunks', from: 1, to: 2 },
    { kind: 'ZeroTail', seq: 2 },
  ]);
  assert.deepEqual(plan.segments, [{ seq: 2, chunkOffset: 50, dataOffset: 0, length: 20, base: 'Existing' }]);
  const aligned = planWrite(10, 2 * C, 20);
  assert.deepEqual(aligned.grow, [{ kind: 'Pad', seq: 0 }, { kind: 'ZeroChunks', from: 1, to: 2 }]);
  assert.deepEqual(aligned.segments.map((s) => [s.seq, s.base]), [[2, 'Whole']]);
});

test('an empty write changes nothing, even past the end', () => {
  assert.deepEqual(planWrite(10, 500, 0), { newSize: 10, grow: [], segments: [] });
});

test('applying a write plan to a model file gives the expected bytes', () => {
  // A small model of what the shell does, to check plans end to end.
  const apply = (file: Uint8Array, offset: number, data: Uint8Array): Uint8Array => {
    const plan = planWrite(file.length, offset, data.length);
    const out = new Uint8Array(plan.newSize);
    out.set(file);
    for (const segment of plan.segments) {
      out.set(data.subarray(segment.dataOffset, segment.dataOffset + segment.length), segment.seq * C + segment.chunkOffset);
    }
    const covered = plan.segments.reduce((sum, segment) => sum + segment.length, 0);
    assert.equal(covered, data.length);
    return out;
  };
  let file: Uint8Array = new Uint8Array(0);
  let expected: Uint8Array = new Uint8Array(0);
  const writes: readonly (readonly [number, number])[] = [[0, 1000], [500, C], [3 * C + 7, 99], [C - 1, 2], [0, 4 * C], [5 * C, 1]];
  for (const [index, [offset, length]] of writes.entries()) {
    const data = bytes(length, index);
    file = apply(file, offset, data);
    const next = new Uint8Array(Math.max(expected.length, offset + length));
    next.set(expected);
    next.set(data, offset);
    expected = next;
    assert.deepEqual(file, expected);
  }
});
