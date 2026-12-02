import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WorkspacePath, err, parseUnifiedDiff, utf8Encode } from '@fwa/core';
import type { FilePair } from '@fwa/core';
import { diffAnswer, diffTool } from '../src/index.ts';
import type { DiffChoice } from '../src/index.ts';

const text = (value: string) => ({ kind: 'Some' as const, value: utf8Encode(value) });
const NONE = { kind: 'None' as const };

function pairs(): readonly FilePair[] {
  return [
    { path: 'a.txt', change: 'Modified', before: text('1\n2\n'), after: text('1\ntwo\n') },
    { path: 'img.png', change: 'Added', before: NONE, after: { kind: 'Some', value: Uint8Array.of(0x89, 0x50, 0, 0xff) } },
    { path: '.env', change: 'Added', before: NONE, after: text('SECRET=1\n') },
    { path: 'private/notes.txt', change: 'Added', before: NONE, after: text('mine\n') },
    { path: 'old.txt', change: 'Removed', before: text('gone\n'), after: NONE },
  ];
}

const choose = (path: string): DiffChoice => (path === '.env' ? 'Hidden' : path.startsWith('private/') ? 'Unreadable' : 'Shown');

test('30.3: a patch from diff names binary, hidden and unreadable files only in its notes, and stays one the apply_patch parser takes', () => {
  const answer = diffAnswer('Patch', { maxFiles: 10, maxBytes: 10_000 }, choose);
  for (const pair of pairs()) answer.visit(pair);
  const patch = answer.render('the import');
  assert.equal(
    patch,
    [
      '# Changes in your layer since the import: 3 files, 1 line added, 2 removed.',
      '# 1 binary file, named and not shown:',
      '#   img.png (added)',
      '# 1 changed file is hidden by project.protectedPaths and not shown.',
      '# 1 changed file is outside the paths your role may read and not shown.',
      'diff --git a/a.txt b/a.txt',
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1,2 +1,2 @@',
      ' 1',
      '-2',
      '+two',
      'diff --git a/old.txt b/old.txt',
      '--- a/old.txt',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-gone',
      '',
    ].join('\n'),
  );
  assert.ok(!patch.includes('SECRET') && !patch.includes('.env') && !patch.includes('mine'));
  const root = WorkspacePath.parse('/workspace');
  assert.ok(root.ok);
  const parsed = parseUnifiedDiff(patch, (path) => {
    const resolved = WorkspacePath.resolve(root.value, path);
    return resolved.ok ? resolved : err(`not a path: ${path}`);
  });
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.error);
  assert.deepEqual(
    parsed.value.map((file) => file.kind),
    ['Modify', 'Delete'],
  );
});

test('30.3: past diff.maxFiles or diff.maxBytes a file is listed with its counts, not shown; the totals count every file', () => {
  const answer = diffAnswer('Stat', { maxFiles: 1, maxBytes: 10_000 }, () => 'Shown');
  for (const pair of pairs()) answer.visit(pair);
  assert.equal(
    answer.render('turn 2 opened'),
    [
      '# Changes in your layer since turn 2 opened: 5 files, 3 lines added, 2 removed.',
      "# 4 of them left out, past this tool's bounds (diff.maxFiles 1, diff.maxBytes 10000); narrow with paths, or ask for Stat:",
      '#   img.png (added, binary)',
      '#   .env (added, +1 -0)',
      '#   private/notes.txt (added, +1 -0)',
      '#   old.txt (removed, +0 -1)',
      ' a.txt | 2 +-',
      ' 5 files changed, 3 insertions(+), 2 deletions(-)',
      '',
    ].join('\n'),
  );
  const bytes = diffAnswer('Patch', { maxFiles: 10, maxBytes: 1 }, () => 'Shown');
  bytes.visit(pairs()[0]!);
  assert.equal(bytes.render('Base'), "# Changes in your layer since Base: 1 file, 1 line added, 1 removed.\n# 1 of them left out, past this tool's bounds (diff.maxFiles 10, diff.maxBytes 1); narrow with paths, or ask for Stat:\n#   a.txt (modified, +1 -1)\n");
  assert.equal(diffAnswer('Stat', { maxFiles: 1, maxBytes: 1 }, () => 'Shown').render('Base'), '# No changes to show in your layer since Base.\n');
});

test('30.3: diff reads only, and its description says when to call it and what each `against` means', () => {
  assert.equal(diffTool.descriptor.access, 'ReadOnly');
  const description = diffTool.descriptor.description;
  for (const part of ['before you say a task is done', 'merge', 'Base is where your layer started', 'Turn n', 'Snapshot is a snapshot you took']) assert.ok(description.includes(part), part);
});
