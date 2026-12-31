// The pure parts of a local checkout (design 30.1): unified diffs and patches
// in git's form, and `.gitignore` rules read as git reads them. That `git
// apply` takes the patches is shown with real git in the evals' project tests.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { base85Lines, fileDiff, filePatch, none, oneSidedDiff, some, hashText, isIgnored, manifestChanges, manifestDigest, parseIgnore, quotePath, textOf, unifiedHunks, utf8Encode } from '../src/index.ts';

test('PJ1: a unified diff has git\'s hunks: three lines of context, nearby changes in one hunk, and a last line without a newline marked', () => {
  const before = Array.from({ length: 20 }, (_, index) => `line ${index + 1}\n`).join('');
  const after = before.replace('line 2\n', 'line two\n').replace('line 5\n', 'line five\n').replace('line 18\n', '');
  assert.equal(
    unifiedHunks(before, after),
    [
      '@@ -1,8 +1,8 @@',
      ' line 1',
      '-line 2',
      '+line two',
      ' line 3',
      ' line 4',
      '-line 5',
      '+line five',
      ' line 6',
      ' line 7',
      ' line 8',
      '@@ -15,6 +15,5 @@',
      ' line 15',
      ' line 16',
      ' line 17',
      '-line 18',
      ' line 19',
      ' line 20',
      '',
    ].join('\n'),
  );
  assert.equal(unifiedHunks('a\nb', 'a\nc'), '@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+c\n\\ No newline at end of file\n');
  assert.equal(unifiedHunks('a\n', 'a'), '@@ -1 +1 @@\n-a\n+a\n\\ No newline at end of file\n');
  assert.equal(unifiedHunks('same\n', 'same\n'), '');
  assert.equal(unifiedHunks('', 'new\n'), '@@ -0,0 +1 @@\n+new\n');
});

test('PJ1: a file\'s patch names it as git does: new and deleted files, quoted paths, and binary content as a literal', () => {
  assert.equal(filePatch({ kind: 'Text', path: 'a.txt', before: undefined, after: 'x\n' }), 'diff --git a/a.txt b/a.txt\nnew file mode 100644\n--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1 @@\n+x\n');
  assert.equal(filePatch({ kind: 'Text', path: 'a.txt', before: 'x\n', after: undefined }), 'diff --git a/a.txt b/a.txt\ndeleted file mode 100644\n--- a/a.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n');
  assert.equal(filePatch({ kind: 'Text', path: 'empty', before: undefined, after: '' }), 'diff --git a/empty b/empty\nnew file mode 100644\n');
  assert.equal(quotePath('a/', 'plain name.txt'), 'a/plain name.txt');
  assert.equal(quotePath('a/', 'tab\there'), '"a/tab\\there"');
  assert.equal(quotePath('b/', 'café'), '"b/caf\\303\\251"');
  // Git's base85: four bytes to five characters, each line led by its length.
  assert.equal(base85Lines(new Uint8Array([0, 0, 0, 0])), 'D00000\n');
  assert.deepEqual(base85Lines(new Uint8Array(53)).split('\n').map((line) => line.slice(0, 1)), ['z', 'A', '']);
  const binary = filePatch({ kind: 'Binary', path: 'b.bin', change: 'Modified', beforeId: '1'.repeat(40), afterId: '2'.repeat(40), size: 3, deflated: new Uint8Array([1, 2, 3, 4]) });
  assert.match(binary, /^diff --git a\/b\.bin b\/b\.bin\nindex 1{40}\.\.2{40} 100644\nGIT binary patch\nliteral 3\nD[^\n]{5}\n\n$/);
  assert.equal(textOf(new Uint8Array([0x61, 0, 0x62])), undefined);
  assert.equal(textOf(new Uint8Array([0xff])), undefined);
  assert.equal(textOf(utf8Encode('é\n')), 'é\n');
});

test('PJ1: `.gitignore` rules are read as git reads them: anchoring, directories, negation, `**`, and nested files', () => {
  const top = parseIgnore('', ['# a comment', '', '*.log', '!keep.log', 'build/', '/root-only.txt', 'docs/**/draft.md', 'trailing\\ '].join('\n'));
  assert.equal(isIgnored(top, 'debug.log', false), true);
  assert.equal(isIgnored(top, 'deep/in/debug.log', false), true);
  assert.equal(isIgnored(top, 'keep.log', false), false);
  assert.equal(isIgnored(top, 'build', true), true);
  assert.equal(isIgnored(top, 'build', false), false, 'a rule ending in / is for directories only');
  assert.equal(isIgnored(top, 'src/build', true), true);
  assert.equal(isIgnored(top, 'root-only.txt', false), true);
  assert.equal(isIgnored(top, 'sub/root-only.txt', false), false);
  assert.equal(isIgnored(top, 'docs/draft.md', false), true);
  assert.equal(isIgnored(top, 'docs/a/b/draft.md', false), true);
  assert.equal(isIgnored(top, 'trailing ', false), true);
  // A nested file's rules apply under its directory only, and after the top's.
  const rules = [...top, ...parseIgnore('sub', ['secret.txt', '!important.log', '/local/'].join('\n'))];
  assert.equal(isIgnored(rules, 'sub/secret.txt', false), true);
  assert.equal(isIgnored(rules, 'sub/deeper/secret.txt', false), true);
  assert.equal(isIgnored(rules, 'secret.txt', false), false);
  assert.equal(isIgnored(rules, 'sub/important.log', false), false);
  assert.equal(isIgnored(rules, 'other/important.log', false), true);
  assert.equal(isIgnored(rules, 'sub/local', true), true);
  assert.equal(isIgnored(rules, 'sub/x/local', true), false);
});

test('PJ1: the hash summary of an import does not depend on the order of its files, and a later scan is compared by path', () => {
  const a = { path: 'a.txt', size: 1, hash: hashText('a') };
  const b = { path: 'b/b.txt', size: 1, hash: hashText('b') };
  assert.equal(manifestDigest([a, b]), manifestDigest([b, a]));
  assert.equal(manifestDigest([a, b]), hashText(`${a.hash} a.txt\n${b.hash} b/b.txt\n`));
  assert.deepEqual(manifestChanges([a, b], [{ ...a, hash: hashText('A') }, { path: 'c', size: 0, hash: hashText('') }]), ['a.txt (changed)', 'b/b.txt (removed)', 'c (added)']);
});

test('streamed additions and deletions match every prefix of the full diff and its counts', () => {
  for (const text of ['', 'a', '\n', 'x\n\n', 'a\r\nb', '\ufeffα😀\nlast', '+line\n-line\n\\end']) {
    for (const change of ['Added', 'Removed'] as const) {
      const file = { path: 'a b', change, beforeExecutable: change === 'Removed', afterExecutable: change === 'Added' };
      const bytes = some(utf8Encode(text));
      const full = fileDiff({ ...file, before: change === 'Removed' ? bytes : none, after: change === 'Added' ? bytes : none });
      const lines = text.split('\n').length - Number(text.endsWith('\n') || text.length === 0);
      for (let limit = 0; limit <= full.text.length + 1; limit++) {
        assert.deepEqual(oneSidedDiff(file, text.slice(0, limit), lines, limit), { text: full.text.slice(0, limit), counts: full.counts });
      }
    }
  }
});

test('short patches reconstruct both texts and use the minimum number of line changes', () => {
  // Independent longest-common-subsequence oracle, including duplicate lines
  // and ties. With at most four lines, every nonempty diff is one hunk.
  const inputs: string[][] = [[]];
  for (let length = 1; length <= 4; length++) {
    for (let mask = 0; mask < 2 ** length; mask++) {
      inputs.push(Array.from({ length }, (_, bit) => mask & (1 << bit) ? 'a' : 'b'));
    }
  }
  function longest(a: string[], b: string[]): number {
    if (!a.length || !b.length) return 0;
    if (a[0] === b[0]) return 1 + longest(a.slice(1), b.slice(1));
    return Math.max(longest(a.slice(1), b), longest(a, b.slice(1)));
  }
  for (const a of inputs) for (const b of inputs) {
    const before = a.map(line => line + '\n').join('');
    const after = b.map(line => line + '\n').join('');
    const patch = unifiedHunks(before, after);
    if (before === after) {
      assert.equal(patch, '');
      continue;
    }
    const body = patch.trimEnd().split('\n').slice(1);
    assert.deepEqual(body.filter(line => !line.startsWith('+')).map(line => line.slice(1)), a);
    assert.deepEqual(body.filter(line => !line.startsWith('-')).map(line => line.slice(1)), b);
    assert.equal(body.filter(line => !line.startsWith(' ')).length, a.length + b.length - 2 * longest(a, b));
  }
});

test('the edit distance cap replaces the middle and preserves context and line counts', () => {
  const before = 'start\n' + 'a\n'.repeat(501) + 'end';
  const after = 'start\n' + 'b\n'.repeat(501) + 'end';
  assert.equal(unifiedHunks(before, after), '@@ -1,503 +1,503 @@\n start\n' + '-a\n'.repeat(501) + '+b\n'.repeat(501) + ' end\n\\ No newline at end of file\n');
});
