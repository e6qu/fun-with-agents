import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hashBytes, sha256Bytes, toHex } from '@fwa/core';

import {
  chunkLengths,
  contentHash,
  cutPoint,
  digestBytes,
  hashContent,
  joinSpans,
  parseChunking,
  planRead,
  planReplace,
  rechunk,
  singleChunkHash,
} from '../src/index.ts';
import type { Chunking, ChunkRow, Span } from '../src/index.ts';

const CHUNKING: Chunking = { minBytes: 256, averageBytes: 1024, maxBytes: 4096 };

/** Bytes that look like text: lines of varying words, so that cuts fall where the content says. */
function text(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  let state = seed >>> 0;
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    const r = state >>> 24;
    out[i] = r % 23 === 0 ? 10 : 97 + (r % 26);
  }
  return out;
}

function rowsOf(chunking: Chunking, content: Uint8Array): ChunkRow[] {
  const rows: ChunkRow[] = [];
  let start = 0;
  for (const length of chunkLengths(chunking, content)) {
    rows.push({ start, length, hash: hashBytes(content.subarray(start, start + length)) });
    start += length;
  }
  return rows;
}

test('chunking settings are checked against each other (S5)', () => {
  assert.ok(parseChunking(256, 1024, 4096).ok);
  const small = parseChunking(10, 1024, 4096);
  assert.ok(!small.ok && /minBytes must be at least 64/.test(small.error));
  const notPower = parseChunking(256, 1000, 4096);
  assert.ok(!notPower.ok && /power of two/.test(notPower.error));
  const disordered = parseChunking(2048, 1024, 4096);
  assert.ok(!disordered.ok && /minBytes < averageBytes < maxBytes/.test(disordered.error));
  const huge = parseChunking(256, 1024, 64 * 1024 * 1024);
  assert.ok(!huge.ok && /maxBytes must be at most/.test(huge.error));
});

test('chunks fall within the minimum and maximum, and gather near the average (S5)', () => {
  const content = text(400_000, 1);
  const lengths = chunkLengths(CHUNKING, content);
  assert.equal(lengths.reduce((a, b) => a + b, 0), content.length);
  for (const length of lengths.slice(0, -1)) {
    assert.ok(length > CHUNKING.minBytes && length <= CHUNKING.maxBytes, `chunk of ${length} bytes`);
  }
  const mean = content.length / lengths.length;
  assert.ok(mean > CHUNKING.averageBytes / 2 && mean < CHUNKING.averageBytes * 2, `mean chunk ${mean}`);
  const zeros = chunkLengths(CHUNKING, new Uint8Array(3 * CHUNKING.maxBytes + 5));
  assert.ok(zeros.every((length) => length <= CHUNKING.maxBytes), 'content without cuts is cut at the maximum');
  assert.deepEqual(chunkLengths(CHUNKING, new Uint8Array(0)), []);
  assert.deepEqual(chunkLengths(CHUNKING, text(CHUNKING.minBytes, 2)), [CHUNKING.minBytes], 'content up to the minimum is one chunk');
});

test('a cut depends only on the bytes before it, so inserting a line changes only the chunks around it (S5)', () => {
  const content = text(200_000, 3);
  const before = rowsOf(CHUNKING, content);
  const middle = 100_000;
  const line = new TextEncoder().encode('an inserted line\n');
  const edited = new Uint8Array(content.length + line.length);
  edited.set(content.subarray(0, middle));
  edited.set(line, middle);
  edited.set(content.subarray(middle), middle + line.length);
  const after = rowsOf(CHUNKING, edited);
  const old = new Set(before.map((row) => row.hash));
  const fresh = after.filter((row) => !old.has(row.hash));
  assert.ok(fresh.length <= 3, `${fresh.length} of ${after.length} chunks are new`);
  assert.ok(fresh.every((row) => row.start + row.length > middle - CHUNKING.maxBytes && row.start < middle + CHUNKING.maxBytes * 2));
});

test('cutPoint looks no further than the maximum, and stops at the end of what it is given (S5)', () => {
  const content = text(10_000, 4);
  assert.equal(cutPoint(CHUNKING, content), cutPoint(CHUNKING, content.subarray(0, CHUNKING.maxBytes)));
  assert.equal(cutPoint(CHUNKING, content.subarray(0, 100)), 100);
  assert.ok(cutPoint(CHUNKING, new Uint8Array(10_000)) <= CHUNKING.maxBytes);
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
  const content = text(20_000, 5);
  assert.equal(hashContent(CHUNKING, content), contentHash(rowsOf(CHUNKING, content).map((row) => row.hash)));
});

test('a file no longer than the minimum has its hash from its one chunk', () => {
  const small = text(CHUNKING.minBytes, 6);
  assert.deepEqual(singleChunkHash(CHUNKING, small.length, hashBytes(small)), { kind: 'Some', value: hashContent(CHUNKING, small) });
  assert.deepEqual(singleChunkHash(CHUNKING, 0, hashBytes(new Uint8Array(0))), { kind: 'Some', value: contentHash([]) });
  assert.equal(singleChunkHash(CHUNKING, CHUNKING.minBytes + 1, hashBytes(small)).kind, 'None');
});

test('planRead takes each overlapping chunk once and leaves gaps to the caller', () => {
  const h = hashBytes(Uint8Array.of(0));
  const rows: ChunkRow[] = [
    { start: 0, length: 100, hash: h },
    { start: 100, length: 50, hash: h },
    { start: 150, length: 300, hash: h },
  ];
  assert.deepEqual(
    planRead(rows, 90, 70).map((s) => [s.row.start, s.chunkOffset, s.outOffset, s.length]),
    [[0, 90, 0, 10], [100, 0, 10, 50], [150, 0, 60, 10]],
  );
  assert.deepEqual(planRead(rows, 400, 100).map((s) => [s.row.start, s.chunkOffset, s.outOffset, s.length]), [[150, 250, 0, 50]]);
  assert.deepEqual(planRead(rows, 0, 0), []);
});

test('planReplace writes only the chunks that are not already in place (S5)', () => {
  const content = text(30_000, 7);
  const first = planReplace(CHUNKING, [], content);
  assert.equal(first.size, content.length);
  assert.equal(first.hash, hashContent(CHUNKING, content));
  assert.deepEqual(first.drop, []);
  const rows = first.put.map((put) => put.row);
  assert.deepEqual(rows, rowsOf(CHUNKING, content));
  assert.ok(first.put.every((put) => put.data.buffer === content.buffer), 'views of the content, not copies');

  const same = planReplace(CHUNKING, rows, content);
  assert.deepEqual([same.put, same.drop], [[], []], 'the same content writes nothing');

  const edited = content.slice();
  edited[15_000] = 33;
  const second = planReplace(CHUNKING, rows, edited);
  assert.ok(second.put.length >= 1 && second.put.length <= 3, `${second.put.length} chunks put`);
  assert.equal(second.put.length, second.drop.length);

  const emptied = planReplace(CHUNKING, rows, new Uint8Array(0));
  assert.deepEqual(emptied.drop, rows);
  assert.equal(emptied.hash, contentHash([]));
});

/** Applies writes to a model file and re-chunks it as the shell does, checking the result is what chunking the whole gives. */
function writeAndRechunk(content: Uint8Array, writes: readonly (readonly [number, Uint8Array])[], size: number): void {
  const rows = rowsOf(CHUNKING, content);
  const stored = content.length;
  const file = new Uint8Array(size);
  file.set(content.subarray(0, Math.min(size, content.length)));
  const dirty: Span[] = [];
  for (const [offset, data] of writes) {
    file.set(data, offset);
    dirty.push({ start: offset, end: offset + data.length });
  }
  if (size > stored) dirty.push({ start: stored, end: size });
  const emitted: ChunkRow[] = [];
  const replaced = rechunk(CHUNKING, size, joinSpans(dirty), {
    chunkStart: (position) => {
      let start = 0;
      for (const row of rows) if (row.start <= position) start = row.start;
      return start;
    },
    isChunkStart: (position) => rows.some((row) => row.start === position),
    bytes: (position, length) => file.slice(position, position + length),
    emit: (start, data) => emitted.push({ start, length: data.length, hash: hashBytes(data) }),
  });
  const kept = rows.filter((row) => !replaced.some((span) => row.start >= span.start && row.start < span.end));
  const result = [...kept, ...emitted].sort((a, b) => a.start - b.start);
  assert.deepEqual(result, rowsOf(CHUNKING, file), 'the chunks are those of the whole content');
  const rewritten = emitted.reduce((sum, row) => sum + row.length, 0);
  const touched = dirty.reduce((sum, span) => sum + span.end - span.start, 0);
  assert.ok(rewritten <= touched + writes.length * 3 * CHUNKING.maxBytes + (size > stored ? 2 * CHUNKING.maxBytes : 0), `re-chunked ${rewritten} bytes`);
}

test('rechunk after writes in place gives the chunks of the whole content, and only near the writes (S5)', () => {
  const content = text(60_000, 8);
  writeAndRechunk(content, [[30_000, text(10, 9)]], content.length);
  writeAndRechunk(content, [[0, text(5000, 10)], [40_000, text(3, 11)]], content.length);
  writeAndRechunk(content, [[59_990, text(100, 12)]], 60_090);
  writeAndRechunk(content, [], 70_000);
  writeAndRechunk(content, [[65_000, text(10, 13)]], 70_000);
  writeAndRechunk(new Uint8Array(0), [[0, text(9000, 14)]], 9000);
  writeAndRechunk(content, [[100, Uint8Array.of(1)], [200, Uint8Array.of(2)], [50_000, Uint8Array.of(3)]], content.length);
});

test('joinSpans orders runs and joins those that touch', () => {
  assert.deepEqual(joinSpans([{ start: 10, end: 20 }, { start: 0, end: 5 }, { start: 20, end: 25 }, { start: 3, end: 4 }, { start: 30, end: 30 }]), [
    { start: 0, end: 5 },
    { start: 10, end: 25 },
  ]);
});

test('cuts are stable across builds: the gear table is fixed (S5)', () => {
  // A change here changes every stored chunk: it needs a new layout version and a migration.
  assert.deepEqual(chunkLengths(CHUNKING, text(20_000, 99)).slice(0, 6), [2079, 816, 1918, 1994, 530, 1177]);
});
