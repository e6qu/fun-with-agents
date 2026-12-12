import assert from 'node:assert/strict';
import { test } from 'node:test';

import { globAccepts, globCanDescend, globStart, globStep, matchGlob, parseGlob } from '../src/index.ts';
import type { Glob } from '../src/index.ts';

function glob(pattern: string): Glob {
  const parsed = parseGlob(pattern);
  if (!parsed.ok) throw new Error(`pattern ${pattern} did not parse: ${parsed.error.detail}`);
  return parsed.value;
}

function matches(pattern: string, path: string): boolean {
  return matchGlob(glob(pattern), path);
}

function accepted(pattern: string, paths: readonly string[]): readonly string[] {
  return paths.filter((path) => matches(pattern, path));
}

test('* matches within one segment only', () => {
  assert.deepEqual(accepted('*.ts', ['a.ts', '.ts', 'dir/a.ts', 'a.tsx', 'ats']), ['a.ts', '.ts']);
  assert.deepEqual(accepted('a*b*c', ['abc', 'aXbYc', 'abcbc', 'ab', 'a/b/c']), ['abc', 'aXbYc', 'abcbc']);
  assert.deepEqual(accepted('src/*', ['src/a', 'src', 'src/a/b', 'other/a']), ['src/a']);
  assert.ok(matches('*', '.hidden'), 'a leading dot is not special');
  assert.ok(matches('a***b', 'ab'), 'repeated stars inside a segment are one star');
});

test('** as a whole segment matches any number of segments', () => {
  const paths = ['a.ts', 'src/a.ts', 'src/lib/deep/a.ts', 'src/a.js'];
  assert.deepEqual(accepted('**/*.ts', paths), ['a.ts', 'src/a.ts', 'src/lib/deep/a.ts']);
  assert.deepEqual(accepted('src/**', ['src', 'src/a', 'src/a/b', 'srcx', 'x/src']), ['src', 'src/a', 'src/a/b']);
  assert.deepEqual(accepted('a/**/z', ['a/z', 'a/b/z', 'a/b/c/z', 'a/b', 'z']), ['a/z', 'a/b/z', 'a/b/c/z']);
  assert.deepEqual(accepted('**', ['a', 'a/b/c']), ['a', 'a/b/c']);
  assert.deepEqual(accepted('**/**/a', ['a', 'x/a', 'x/y/a', 'x/b']), ['a', 'x/a', 'x/y/a']);
});

test('? matches exactly one character, counted by code point', () => {
  assert.deepEqual(accepted('a?c', ['abc', 'ac', 'abbc', 'a/c', 'a\u{1F600}c']), ['abc', 'a\u{1F600}c']);
  assert.deepEqual(accepted('??', ['ab', 'a', 'abc', '\u{1F600}\u{1F600}']), ['ab', '\u{1F600}\u{1F600}']);
});

test('[...] matches a set, a range or their negation', () => {
  assert.deepEqual(accepted('[abc].txt', ['a.txt', 'd.txt', 'ab.txt']), ['a.txt']);
  assert.deepEqual(accepted('file[0-9].log', ['file1.log', 'filea.log', 'file10.log']), ['file1.log']);
  assert.deepEqual(accepted('[!a-c]x', ['dx', 'ax', 'x']), ['dx']);
  assert.deepEqual(accepted('[^a-c]x', ['dx', 'bx']), ['dx']);
  assert.deepEqual(accepted('[]a]', [']', 'a', 'b']), [']', 'a'], 'a leading ] is a member');
  assert.deepEqual(accepted('[a\\]b]', [']', 'a', 'b', '\\']), [']', 'a', 'b'], 'an escaped ] is a member');
  assert.deepEqual(accepted('[a-]', ['a', '-', 'b']), ['a', '-'], 'a trailing - is a member');
  assert.ok(!matches('[a-z]', '/'), 'a class never matches a separator');
});

test('{a,b} is an alternation that may nest and span segments', () => {
  assert.deepEqual(accepted('*.{ts,js}', ['a.ts', 'a.js', 'a.md']), ['a.ts', 'a.js']);
  assert.deepEqual(accepted('{src,test}/**/*.ts', ['src/a.ts', 'test/x/a.ts', 'lib/a.ts']), ['src/a.ts', 'test/x/a.ts']);
  assert.deepEqual(accepted('a{b,c{d,e}}f', ['abf', 'acdf', 'acef', 'acf']), ['abf', 'acdf', 'acef']);
  assert.deepEqual(accepted('{a/b,c}/d', ['a/b/d', 'c/d', 'a/d']), ['a/b/d', 'c/d']);
  assert.deepEqual(accepted('x{,y}', ['x', 'xy', 'xz']), ['x', 'xy'], 'an alternative may be empty');
  assert.deepEqual(accepted('[{,}]', ['{', ',', '}', 'a']), ['{', ',', '}'], 'braces inside a class are literal');
});

test('a backslash makes the next character literal', () => {
  assert.deepEqual(accepted('a\\*b', ['a*b', 'aXb']), ['a*b']);
  assert.deepEqual(accepted('\\{a,b\\}', ['{a,b}', 'a']), ['{a,b}']);
  assert.deepEqual(accepted('a\\?', ['a?', 'ab']), ['a?']);
});

test('malformed patterns are rejected with a reason', () => {
  for (const pattern of ['', 'a[b', '{a,b', 'a//b', '/a', 'a/', 'a/../b', './a', 'a\\', '[a/b]']) {
    const parsed = parseGlob(pattern);
    assert.equal(parsed.ok, false, `"${pattern}" should not parse`);
    if (!parsed.ok) assert.notEqual(parsed.error.detail, '');
  }
  const many = parseGlob('{a,b}'.repeat(9));
  assert.equal(many.ok, false, '512 alternatives are too many');
});

test('T8: a pattern of many brace groups is read in linear time, and braces nested too deeply are refused', () => {
  const started = performance.now();
  const many = parseGlob('{a}'.repeat(20_000));
  assert.ok(many.ok, 'twenty thousand one-alternative groups are one pattern');
  assert.ok(matchGlob(many.value, 'a'.repeat(20_000)));
  const nested = parseGlob(`${'{'.repeat(32)}a${'}'.repeat(32)}`);
  assert.ok(nested.ok, 'braces nested 32 deep are read');
  assert.ok(performance.now() - started < 5000, `took ${Math.round(performance.now() - started)} ms`);
  const deeper = parseGlob(`${'{'.repeat(10_000)}a${'}'.repeat(10_000)}`);
  assert.equal(deeper.ok, false, 'braces nested ten thousand deep are refused');
  if (!deeper.ok) assert.equal(deeper.error.detail, 'braces nested more than 32 deep');
  const long = parseGlob('a'.repeat(70_000));
  assert.equal(long.ok, false, 'a pattern longer than any path is refused');
  assert.deepEqual(
    accepted('{a,b}{c,{d,e}}', ['ac', 'ad', 'ae', 'bc', 'bd', 'be', 'a', 'cd']),
    ['ac', 'ad', 'ae', 'bc', 'bd', 'be'],
  );
});

test('progress through a pattern says when a subtree can be skipped', () => {
  const pattern = glob('src/*/test/**/*.ts');
  const at = (path: string) => path.split('/').reduce((progress, name) => globStep(pattern, progress, name), globStart(pattern));
  assert.ok(globCanDescend(pattern, at('src')));
  assert.ok(globCanDescend(pattern, at('src/pkg/test/deep/er')));
  assert.ok(!globCanDescend(pattern, at('lib')), 'nothing under lib can match');
  assert.ok(!globCanDescend(pattern, at('src/pkg/lib')), 'nor under src/pkg/lib');
  assert.ok(globAccepts(pattern, at('src/pkg/test/a.ts')));
  assert.ok(!globAccepts(pattern, at('src/pkg/test')));
  const flat = glob('*.md');
  assert.ok(!globCanDescend(flat, globStep(flat, globStart(flat), 'docs')), 'a one-segment pattern never descends');
});
