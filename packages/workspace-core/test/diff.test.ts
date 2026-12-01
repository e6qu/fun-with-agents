import assert from 'node:assert/strict';
import { test } from 'node:test';

import { computeDiff, fileChanges, planMerge, sameState } from '../src/index.ts';
import type { MergePlan, PathChange } from '../src/index.ts';
import { absent, change, directory, file, h, key, p } from './helpers.ts';

test('states are the same when content and mode agree, whatever the layer and time', () => {
  assert.ok(sameState(absent, absent));
  assert.ok(sameState(file('a', 1), file('a', 5)));
  assert.ok(!sameState(file('a'), file('b')));
  assert.ok(!sameState(file('a', 1, 0o644), file('a', 1, 0o755)));
  assert.ok(sameState(directory(1), directory(3)));
  assert.ok(!sameState(directory(1, 0o755), directory(1, 0o700)));
  assert.ok(!sameState(directory(), file('a')));
  assert.ok(!sameState(absent, directory()));
});

test('computeDiff keeps real changes, in path order', () => {
  const diff = computeDiff([
    change('/z', absent, file('z')),
    change('/copied-up', file('same', 1), file('same', 2)),
    change('/a/b', file('old'), absent),
    change('/a', directory(), directory()),
    change('/a.txt', file('1'), file('2')),
    change('/tombstone-over-nothing', absent, absent),
  ]);
  assert.deepEqual(diff.map((item) => item.path), ['/a.txt', '/a/b', '/z']);
});

test('fileChanges reports each kind of change', () => {
  assert.deepEqual(fileChanges(change('/f', absent, file('x'))), [{ kind: 'Added', path: '/f', hash: h('x') }]);
  assert.deepEqual(fileChanges(change('/f', file('x'), absent)), [{ kind: 'Removed', path: '/f', before: h('x') }]);
  assert.deepEqual(fileChanges(change('/f', file('x'), file('y'))), [
    { kind: 'Modified', path: '/f', before: h('x'), after: h('y') },
  ]);
  assert.deepEqual(fileChanges(change('/d', absent, directory())), [{ kind: 'DirectoryAdded', path: '/d' }]);
  assert.deepEqual(fileChanges(change('/d', directory(), absent)), [{ kind: 'DirectoryRemoved', path: '/d' }]);
  assert.deepEqual(fileChanges(change('/x', file('x'), directory())), [
    { kind: 'Removed', path: '/x', before: h('x') },
    { kind: 'DirectoryAdded', path: '/x' },
  ]);
  assert.deepEqual(fileChanges(change('/x', directory(), file('x'))), [
    { kind: 'DirectoryRemoved', path: '/x' },
    { kind: 'Added', path: '/x', hash: h('x') },
  ]);
  assert.deepEqual(fileChanges(change('/d', directory(1, 0o755), directory(1, 0o700))), []);
});

function conflicts(plan: MergePlan): readonly string[] {
  return plan.kind === 'Conflict' ? plan.paths : [];
}

test('a merge without overlap applies every change of the child', () => {
  const child: readonly PathChange[] = [
    change('/new', absent, directory(7)),
    change('/new/f', absent, file('f', 7)),
    change('/edit', file('1', 1), file('2', 8)),
    change('/gone', file('g', 1), absent),
    change('/mode', directory(1, 0o755), directory(7, 0o700)),
  ];
  const into: readonly PathChange[] = [change('/other', absent, file('o', 3))];
  const plan = planMerge(child, into);
  assert.equal(plan.kind, 'Apply');
  if (plan.kind !== 'Apply') return;
  assert.deepEqual(plan.steps, [
    { kind: 'PutFile', path: p('/edit'), from: key(8) },
    { kind: 'Remove', path: p('/gone') },
    { kind: 'PutDirectory', path: p('/mode'), mode: 0o700, mtime: 1 },
    { kind: 'PutDirectory', path: p('/new'), mode: 0o755, mtime: 1 },
    { kind: 'PutFile', path: p('/new/f'), from: key(7) },
  ]);
  assert.deepEqual(plan.changes.map((item) => [item.kind, item.path]), [
    ['Modified', '/edit'],
    ['Removed', '/gone'],
    ['DirectoryAdded', '/new'],
    ['Added', '/new/f'],
  ]);
});

test('merging nothing, or into nothing changed, is not a conflict', () => {
  assert.deepEqual(planMerge([], [change('/a', absent, file('a'))]), { kind: 'Apply', steps: [], changes: [] });
  const plan = planMerge([change('/a', absent, file('a', 4))], []);
  assert.deepEqual(plan.kind === 'Apply' ? plan.steps : [], [{ kind: 'PutFile', path: p('/a'), from: key(4) }]);
});

test('the same path changed differently on both sides is a conflict', () => {
  assert.deepEqual(conflicts(planMerge([change('/f', file('0'), file('child'))], [change('/f', file('0'), file('main'))])), ['/f']);
  assert.deepEqual(conflicts(planMerge([change('/f', file('0'), file('child'))], [change('/f', file('0'), absent)])), ['/f']);
  assert.deepEqual(conflicts(planMerge([change('/f', file('0'), absent)], [change('/f', file('0'), file('main'))])), ['/f']);
  assert.deepEqual(conflicts(planMerge([change('/f', absent, file('x'))], [change('/f', absent, directory())])), ['/f']);
  assert.deepEqual(conflicts(planMerge([change('/f', absent, file('x', 1, 0o644))], [change('/f', absent, file('x', 1, 0o755))])), ['/f']);
});

test('a conflict fails the whole merge: the plan holds no step at all', () => {
  const plan = planMerge(
    [change('/fine', absent, file('ok')), change('/b', file('0'), file('child')), change('/a', file('0'), file('child'))],
    [change('/a', file('0'), file('main')), change('/b', file('0'), file('main')), change('/also-fine', absent, file('ok'))],
  );
  assert.deepEqual(plan, { kind: 'Conflict', paths: [p('/a'), p('/b')] });
});

test('the same change on both sides is not a conflict and is not applied twice', () => {
  const plan = planMerge(
    [change('/out', absent, directory(7)), change('/out/c', absent, file('c', 7)), change('/same', absent, file('s', 7)), change('/del', file('d'), absent)],
    [change('/out', absent, directory(3)), change('/out/m', absent, file('m', 3)), change('/same', absent, file('s', 3)), change('/del', file('d'), absent)],
  );
  assert.equal(plan.kind, 'Apply');
  if (plan.kind === 'Apply') assert.deepEqual(plan.steps, [{ kind: 'PutFile', path: p('/out/c'), from: key(7) }]);
});

test('leaving something under a directory the other side removed is a conflict', () => {
  const removedDir = [change('/d', directory(1), absent), change('/d/old', file('o', 1), absent)];
  // The child adds beneath a directory that the target removed.
  assert.deepEqual(conflicts(planMerge([change('/d/new', absent, file('n'))], removedDir)), ['/d/new']);
  assert.deepEqual(conflicts(planMerge([change('/d/sub', absent, directory()), change('/d/sub/deep', absent, file('n'))], removedDir)), ['/d/sub', '/d/sub/deep']);
  // The child removed a directory that the target added to.
  assert.deepEqual(conflicts(planMerge(removedDir, [change('/d/new', absent, file('n'))])), ['/d/new']);
  // The other side turned the directory into a file.
  assert.deepEqual(
    conflicts(planMerge([change('/d/new', absent, file('n'))], [change('/d', directory(1), file('now a file')), change('/d/old', file('o', 1), absent)])),
    ['/d/new'],
  );
  // Removing beneath a removed directory is fine: both want it gone.
  const plan = planMerge([change('/d/old', file('o', 1), absent)], removedDir);
  assert.deepEqual(plan, { kind: 'Apply', steps: [], changes: [] });
  // A directory whose mode alone changed is still a directory.
  assert.equal(planMerge([change('/d/new', absent, file('n'))], [change('/d', directory(1, 0o755), directory(3, 0o700))]).kind, 'Apply');
});
