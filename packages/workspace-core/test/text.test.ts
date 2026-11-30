import assert from 'node:assert/strict';
import { test } from 'node:test';

import { concatBytes, utf8Decode, utf8Encode } from '@fwa/core';

import {
  ancestorsOf,
  applyEdit,
  childPath,
  comparePaths,
  compileGrep,
  grepEnd,
  grepFeed,
  grepStart,
  lineScanStart,
  lineTotal,
  rebasePath,
  relativePath,
  scanLines,
} from '../src/index.ts';
import type { GrepSettings, LineScan } from '../src/index.ts';
import { p } from './helpers.ts';

test('edit replaces one occurrence only when there is exactly one', () => {
  assert.deepEqual(applyEdit('a b c', 'b', 'X', 'ExactlyOne'), { kind: 'Edited', text: 'a X c', replacements: 1 });
  assert.deepEqual(applyEdit('a b b', 'b', 'X', 'ExactlyOne'), { kind: 'Ambiguous', matches: 2 });
  assert.deepEqual(applyEdit('a b c', 'z', 'X', 'ExactlyOne'), { kind: 'NoMatch' });
  assert.deepEqual(applyEdit('a b c', '', 'X', 'All'), { kind: 'EmptyFind' });
});

test('edit All replaces every occurrence, without overlap and literally', () => {
  assert.deepEqual(applyEdit('a b b', 'b', 'X', 'All'), { kind: 'Edited', text: 'a X X', replacements: 2 });
  assert.deepEqual(applyEdit('aaaa', 'aa', 'b', 'All'), { kind: 'Edited', text: 'bb', replacements: 2 });
  assert.deepEqual(applyEdit('aaa', 'aa', 'b', 'ExactlyOne'), { kind: 'Edited', text: 'ba', replacements: 1 });
  assert.deepEqual(applyEdit('x', 'x', '$&$1$$', 'All'), { kind: 'Edited', text: '$&$1$$', replacements: 1 });
  assert.deepEqual(applyEdit('a.c abc', 'a.c', '-', 'All'), { kind: 'Edited', text: '- abc', replacements: 1 });
  assert.deepEqual(applyEdit('line\n', 'z', '', 'All'), { kind: 'NoMatch' });
});

function settings(pattern: string, caseSensitive = true, maxLineLength = 100): GrepSettings {
  const matcher = compileGrep(pattern, caseSensitive);
  if (!matcher.ok) throw new Error(matcher.error.detail);
  return { matcher: matcher.value, path: p('/f'), maxLineLength };
}

test('grep reports matching lines with their numbers', () => {
  const s = settings('o');
  const step = grepFeed(s, grepStart, 'one\ntwo\nthree\nfour\n', 10);
  assert.deepEqual(step.matches, [
    { path: '/f', line: 1, text: 'one' },
    { path: '/f', line: 2, text: 'two' },
    { path: '/f', line: 4, text: 'four' },
  ]);
  assert.deepEqual(step.progress, { carry: '', lines: 4 });
  assert.equal(step.room, 'Left');
});

test('grep assembles lines across pieces and tests the unterminated last line', () => {
  const s = settings('^needle here$');
  const first = grepFeed(s, grepStart, 'x\nneedle', 10);
  assert.deepEqual(first.matches, []);
  const second = grepFeed(s, first.progress, ' he', 10);
  const third = grepFeed(s, second.progress, 're\nlast needle', 10);
  assert.deepEqual(third.matches, [{ path: '/f', line: 2, text: 'needle here' }]);
  const tail = settings('last');
  assert.deepEqual(grepEnd(tail, third.progress, 10).matches, [{ path: '/f', line: 3, text: 'last needle' }]);
  assert.deepEqual(grepEnd(tail, grepStart, 10).matches, []);
});

test('grep honours case, line endings, line length and the room left', () => {
  assert.deepEqual(grepFeed(settings('ABC', false), grepStart, 'xabcx\n', 10).matches.length, 1);
  assert.deepEqual(grepFeed(settings('ABC', true), grepStart, 'xabcx\n', 10).matches.length, 0);
  assert.deepEqual(grepFeed(settings('end$'), grepStart, 'the end\r\n', 10).matches, [{ path: '/f', line: 1, text: 'the end' }]);
  assert.deepEqual(grepFeed(settings('a', true, 3), grepStart, 'abcdef\n', 10).matches, [{ path: '/f', line: 1, text: 'abc' }]);
  const full = grepFeed(settings('a'), grepStart, 'a1\na2\na3\n', 2);
  assert.deepEqual([full.matches.length, full.room], [2, 'Full']);
  const exact = grepFeed(settings('a'), grepStart, 'a1\na2\nb3\n', 2);
  assert.deepEqual([exact.matches.length, exact.room], [2, 'Left'], 'room runs out only when a further match exists');
  assert.deepEqual(grepFeed(settings('a'), grepStart, 'a\n', 0).room, 'Full');
});

test('an invalid grep pattern is reported, not thrown', () => {
  const bad = compileGrep('(unclosed', true);
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.notEqual(bad.error.detail, '');
});

function selectLines(content: string, from: number, count: number, pieceSize: number): { readonly text: string; readonly total: number } {
  const bytes = utf8Encode(content);
  let scan: LineScan = lineScanStart;
  for (let offset = 0; offset < bytes.length; offset += pieceSize) {
    scan = scanLines(scan, bytes.subarray(offset, offset + pieceSize), from, count);
  }
  const decoded = utf8Decode(concatBytes(scan.parts));
  return { text: decoded.kind === 'Text' ? decoded.text : '<not text>', total: lineTotal(scan) };
}

test('line ranges are the same however the content is cut into pieces', () => {
  const content = 'one\ntwo\n\nfour\nfive';
  for (const pieceSize of [1, 2, 3, 5, 7, 1000]) {
    assert.deepEqual(selectLines(content, 1, 1, pieceSize), { text: 'one\n', total: 5 });
    assert.deepEqual(selectLines(content, 2, 3, pieceSize), { text: 'two\n\nfour\n', total: 5 });
    assert.deepEqual(selectLines(content, 5, 1, pieceSize), { text: 'five', total: 5 });
    assert.deepEqual(selectLines(content, 4, 100, pieceSize), { text: 'four\nfive', total: 5 });
    assert.deepEqual(selectLines(content, 6, 1, pieceSize), { text: '', total: 5 });
    assert.deepEqual(selectLines(content, 2, 0, pieceSize), { text: '', total: 5 });
    assert.deepEqual(selectLines(content, 1, 100, pieceSize), { text: content, total: 5 });
  }
});

test('line totals count a last line without a line break, and no phantom line after one', () => {
  assert.equal(selectLines('', 1, 1, 4).total, 0);
  assert.equal(selectLines('a', 1, 1, 4).total, 1);
  assert.equal(selectLines('a\n', 1, 1, 4).total, 1);
  assert.equal(selectLines('a\nb', 1, 1, 1).total, 2);
  assert.equal(selectLines('\n\n\n', 1, 1, 2).total, 3);
});

test('path helpers', () => {
  assert.deepEqual(relativePath(p('/a'), p('/a/b/c')), { kind: 'Some', value: 'b/c' });
  assert.deepEqual(relativePath(p('/'), p('/a/b')), { kind: 'Some', value: 'a/b' });
  assert.deepEqual(relativePath(p('/a'), p('/a')), { kind: 'Some', value: '' });
  assert.deepEqual(relativePath(p('/a'), p('/ab')), { kind: 'None' });
  assert.deepEqual(childPath(p('/'), 'x'), { kind: 'Some', value: '/x' });
  assert.deepEqual(childPath(p('/a'), 'x/y'), { kind: 'Some', value: '/a/x/y' });
  assert.deepEqual(childPath(p('/a'), '..'), { kind: 'None' });
  assert.deepEqual(rebasePath(p('/a/b/c'), p('/a'), p('/x/y')), { kind: 'Some', value: '/x/y/b/c' });
  assert.deepEqual(rebasePath(p('/a'), p('/a'), p('/x')), { kind: 'Some', value: '/x' });
  assert.deepEqual(rebasePath(p('/b'), p('/a'), p('/x')), { kind: 'None' });
  assert.deepEqual(rebasePath(p(`/a/${'n'.repeat(200)}`), p('/a'), p(`/${'d'.repeat(250)}`.repeat(16))), { kind: 'None' }, 'too long');
  assert.deepEqual(ancestorsOf(p('/a/b/c')), ['/a/b', '/a']);
  assert.deepEqual(ancestorsOf(p('/a')), []);
  assert.deepEqual(ancestorsOf(p('/')), []);
});

test('path order is code point order, as the store sorts UTF-8', () => {
  const sorted = ['/a/b', '/a.txt', '/a', '/\u{1F600}', '/�', '/ab', '/a-b'].sort(comparePaths);
  const byBytes = [...sorted].sort((x, y) => Buffer.compare(Buffer.from(x, 'utf8'), Buffer.from(y, 'utf8')));
  assert.deepEqual(sorted, byBytes);
  assert.deepEqual(sorted, ['/a', '/a-b', '/a.txt', '/a/b', '/ab', '/�', '/\u{1F600}']);
  assert.equal(comparePaths('/a', '/a'), 0);
});
