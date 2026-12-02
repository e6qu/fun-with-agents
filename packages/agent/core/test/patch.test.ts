// apply_patch's parser and hunk applier (PJ4), the image checks (PJ3) and the
// read-before-write records (PJ5): the pure parts, over plain values.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  EventSeq,
  Sha256,
  WorkspacePath,
  applyHunks,
  checkImage,
  describeStaleRecord,
  err,
  guardFor,
  ok,
  parseUnifiedDiff,
  recordFiles,
} from '../src/index.ts';
import type { FileRecord, Hunk, ImageLimits, Result } from '../src/index.ts';
import { must, path } from './support.ts';

const resolve = (text: string): Result<WorkspacePath, string> => {
  const resolved = WorkspacePath.resolve(path('/workspace'), text);
  return resolved.ok ? ok(resolved.value) : err(resolved.error.expected);
};

const hash = (digit: string): Sha256 => must(Sha256.parse(digit.repeat(64)));

function hunksOf(diff: string): readonly Hunk[] {
  const parsed = parseUnifiedDiff(diff, resolve);
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.error);
  const [first] = parsed.value;
  return first.hunks;
}

test('PJ4: a git diff of several files parses into a create, a delete, a rename and a modification', () => {
  const diff = [
    'diff --git a/new.txt b/new.txt',
    'new file mode 100644',
    'index 0000000..e69de29',
    '--- /dev/null',
    '+++ b/new.txt',
    '@@ -0,0 +1,2 @@',
    '+one',
    '+two',
    'diff --git a/gone.txt b/gone.txt',
    'deleted file mode 100644',
    '--- a/gone.txt',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-bye',
    'diff --git a/old/name.txt b/new/name.txt',
    'similarity index 100%',
    'rename from old/name.txt',
    'rename to new/name.txt',
    '--- a/src/main.ts',
    '+++ b/src/main.ts',
    '@@ -1,3 +1,3 @@',
    ' a',
    '-b',
    '+B',
    ' c',
    '',
  ].join('\n');
  const parsed = parseUnifiedDiff(diff, resolve);
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.error);
  assert.deepEqual(
    parsed.value.map((file) => (file.kind === 'Rename' ? [file.kind, file.from, file.to] : [file.kind, file.path])),
    [
      ['Create', '/workspace/new.txt'],
      ['Delete', '/workspace/gone.txt'],
      ['Rename', '/workspace/old/name.txt', '/workspace/new/name.txt'],
      ['Modify', '/workspace/src/main.ts'],
    ],
  );
});

test('PJ4: a patch that names no file, repeats a path, or miscounts a hunk is refused with where it went wrong', () => {
  const none = parseUnifiedDiff('just some text\n', resolve);
  assert.deepEqual(none, err('the patch names no file: expected "--- " and "+++ " lines followed by hunks'));
  const twice = parseUnifiedDiff(['--- a/x', '+++ b/x', '@@ -1 +1 @@', '-a', '+b', '--- a/x', '+++ b/x', '@@ -1 +1 @@', '-b', '+c'].join('\n'), resolve);
  assert.deepEqual(twice, err('/workspace/x appears more than once in the patch; give each file one entry'));
  const short = parseUnifiedDiff(['--- a/x', '+++ b/x', '@@ -1,3 +1,3 @@', ' a', '-b'].join('\n'), resolve);
  assert.ok(!short.ok);
  assert.match(short.error, /ends early: it promises 3 old and 3 new lines, and has 2 and 1/);
  const outside = parseUnifiedDiff(['--- a/../../etc/passwd', '+++ b/../../etc/passwd', '@@ -1 +1 @@', '-a', '+b'].join('\n'), resolve);
  assert.ok(!outside.ok, 'a path that leaves the root is refused by the resolver');
});

test('PJ4: hunks apply where their header says, or nearby when the file has moved, and keep a missing final newline', () => {
  const file = 'header\n1\n2\n3\n4\n5\n6\n7\n8\n9';
  // The header is off by one line (a line was added above since the diff was made).
  const hunks = hunksOf(['--- a/f', '+++ b/f', '@@ -2,2 +2,2 @@', ' 2', '-3', '+three', '@@ -8,2 +8,2 @@', ' 8', '-9', '\\ No newline at end of file', '+nine', '\\ No newline at end of file'].join('\n'));
  assert.deepEqual(applyHunks(file, hunks), ok('header\n1\n2\nthree\n4\n5\n6\n7\n8\nnine'));
});

test('PJ4: a hunk whose lines are not in the file fails, naming the hunk by its place and header', () => {
  const hunks = hunksOf(['--- a/f', '+++ b/f', '@@ -1,2 +1,2 @@', ' a', '-b', '+B', '@@ -5,2 +5,2 @@', ' x', '-y', '+Y'].join('\n'));
  assert.deepEqual(applyHunks('a\nb\nc\n', hunks), err({ hunk: 2, detail: '@@ -5,2 +5,2 @@: its old lines (starting "x") are not in the file' }));
});

test('PJ3: an image is accepted by its bytes, not its name, and refused when too large or of a type not configured', () => {
  const limits: ImageLimits = { mediaTypes: ['image/png'], maxBytes: 64, maxPerMessage: 2 };
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  assert.deepEqual(checkImage(png, limits), ok('image/png'));
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
  assert.deepEqual(checkImage(jpeg, limits), err({ kind: 'TypeNotAccepted', mediaType: 'image/jpeg' }));
  assert.deepEqual(checkImage(new TextEncoder().encode('not an image'), limits), err({ kind: 'NotAnImage' }));
  const large = new Uint8Array(100);
  large.set(png);
  assert.deepEqual(checkImage(large, limits), err({ kind: 'TooLarge', size: 100, limit: 64 }));
});

test('PJ5: a write carries what the agent last saw of the file, or that it saw nothing', () => {
  const file = path('/workspace/a.txt');
  assert.deepEqual(guardFor([], file), { kind: 'Unread' });
  const read = recordFiles([], [{ path: file, hash: hash('1') }], [], 'read_file', must(EventSeq.parse(3)));
  assert.deepEqual(guardFor(read, file), { kind: 'ReadAs', hash: hash('1') });
});

test('PJ5: a change the agent did not see is noted against the call that made it; a removal forgets the file', () => {
  const file = path('/workspace/a.txt');
  const other = path('/workspace/dir/b.txt');
  const known: readonly FileRecord[] = [
    { path: file, hash: hash('1'), changed: { kind: 'NotChanged' } },
    { path: other, hash: hash('2'), changed: { kind: 'NotChanged' } },
  ];
  const changed = recordFiles(known, [], [{ kind: 'Modified', path: file, before: hash('1'), after: hash('3') }], 'run_command', must(EventSeq.parse(9)));
  assert.equal(describeStaleRecord(changed, file), 'your own `run_command` call (event 9) changed it after you read it');
  assert.deepEqual(guardFor(changed, file), { kind: 'ReadAs', hash: hash('1') }, 'the guard still holds what was read, so the workspace refuses');
  assert.equal(describeStaleRecord(known, file), 'it was changed outside this agent (another agent in the same workspace, a merge, or a hook) after you read it');
  const removed = recordFiles(known, [], [{ kind: 'DirectoryRemoved', path: path('/workspace/dir') }], 'run_command', must(EventSeq.parse(10)));
  assert.deepEqual(removed.map((record) => record.path), [file]);
  // A write the agent made shows it the content it wrote: the record is fresh again.
  const rewritten = recordFiles(changed, [{ path: file, hash: hash('4') }], [{ kind: 'Modified', path: file, before: hash('3'), after: hash('4') }], 'write_file', must(EventSeq.parse(11)));
  assert.deepEqual(rewritten.find((record) => record.path === file), { path: file, hash: hash('4'), changed: { kind: 'NotChanged' } });
});
