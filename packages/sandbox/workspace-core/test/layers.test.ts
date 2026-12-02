import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  commonAncestor,
  foldListing,
  owningLayer,
  planRemoval,
  planRewind,
  planSharedRewind,
  planSquash,
  resolveEntry,
} from '../src/index.ts';
import type { LayerShape, StoredEntry, StoredState } from '../src/index.ts';
import { key, millis, p } from './helpers.ts';

type Row = StoredEntry<string>;

const tombstone: StoredState<string> = { kind: 'Tombstone' };
const dir: StoredState<string> = { kind: 'Directory', mode: 0o755, mtime: millis(1) };
const fileOf = (hash: string): StoredState<string> => ({ kind: 'File', mode: 0o644, size: 1, mtime: millis(1), hash });
const row = (layer: number, path: string, state: StoredState<string>): Row => ({ layer: key(layer), path: p(path), state });
const chain = (...keys: number[]) => keys.map(key);

test('lookup takes the topmost row, and a tombstone means absent', () => {
  const rows = [row(1, '/f', fileOf('old')), row(3, '/f', fileOf('new'))];
  assert.deepEqual(resolveEntry(chain(3, 2, 1), rows), { kind: 'Present', layer: 3, node: fileOf('new') });
  assert.deepEqual(resolveEntry(chain(2, 1), rows), { kind: 'Present', layer: 1, node: fileOf('old') });
  assert.deepEqual(resolveEntry(chain(4, 2), rows), { kind: 'Absent' }, 'rows of other layers are ignored');
  assert.deepEqual(resolveEntry(chain(3, 2, 1), [row(1, '/f', fileOf('old')), row(2, '/f', tombstone)]), { kind: 'Absent' });
  assert.deepEqual(
    resolveEntry(chain(3, 2, 1), [row(1, '/f', fileOf('old')), row(2, '/f', tombstone), row(3, '/f', dir)]),
    { kind: 'Present', layer: 3, node: dir },
    'an entry above a tombstone is visible again',
  );
  assert.deepEqual(resolveEntry(chain(3, 2, 1), []), { kind: 'Absent' });
});

test('owningLayer is the topmost layer with any row', () => {
  const rows = [row(1, '/f', fileOf('old')), row(2, '/f', tombstone)];
  assert.deepEqual(owningLayer(chain(3, 2, 1), rows), { kind: 'Some', value: 2 });
  assert.deepEqual(owningLayer(chain(1), rows), { kind: 'Some', value: 1 });
  assert.deepEqual(owningLayer(chain(5, 4), rows), { kind: 'None' });
});

test('removal writes a tombstone only when something below would show through', () => {
  assert.deepEqual(planRemoval(chain(2, 1), [row(2, '/f', fileOf('x'))]), { kind: 'DeleteRow' });
  assert.deepEqual(planRemoval(chain(2, 1), [row(1, '/f', fileOf('x'))]), { kind: 'WriteTombstone' });
  assert.deepEqual(planRemoval(chain(2, 1), [row(2, '/f', fileOf('y')), row(1, '/f', fileOf('x'))]), { kind: 'WriteTombstone' });
  assert.deepEqual(planRemoval(chain(3, 2, 1), [row(3, '/f', fileOf('y')), row(2, '/f', tombstone), row(1, '/f', fileOf('x'))]), { kind: 'DeleteRow' });
  assert.deepEqual(planRemoval(chain(1), [row(1, '/f', fileOf('x'))]), { kind: 'DeleteRow' });
});

test('a listing page merges layers and hides tombstoned paths', () => {
  const rows = [
    row(1, '/a', fileOf('a1')),
    row(2, '/a', fileOf('a2')),
    row(1, '/b', fileOf('b')),
    row(2, '/b', tombstone),
    row(2, '/c', dir),
    row(9, '/d', fileOf('not in the chain')),
  ];
  const page = foldListing(chain(2, 1), rows, 100);
  assert.deepEqual(page.next, { kind: 'Done' });
  assert.deepEqual(page.visible, [
    { path: '/a', layer: 2, node: fileOf('a2') },
    { path: '/c', layer: 2, node: dir },
  ]);
});

test('a full listing page leaves its last path for the next page', () => {
  const rows = [row(1, '/a', fileOf('a')), row(1, '/b', fileOf('b1')), row(2, '/b', fileOf('b2')), row(1, '/c', fileOf('c'))];
  const page = foldListing(chain(2, 1), rows, 4);
  assert.deepEqual(page.visible.map((entry) => entry.path), ['/a', '/b']);
  assert.deepEqual(page.next, { kind: 'More', after: '/b' });
  // A page cut in the middle of a path's rows must not resolve that path from half of them.
  const cut = foldListing(chain(2, 1), rows.slice(0, 2), 2);
  assert.deepEqual(cut.visible.map((entry) => entry.path), ['/a']);
  assert.deepEqual(cut.next, { kind: 'More', after: '/a' });
  assert.throws(() => foldListing(chain(2, 1), [row(1, '/b', fileOf('b1')), row(2, '/b', fileOf('b2'))], 2));
});

test('commonAncestor is the nearest shared layer', () => {
  assert.deepEqual(commonAncestor(chain(5, 3, 2, 1), chain(4, 2, 1)), { kind: 'Some', value: 2 });
  assert.deepEqual(commonAncestor(chain(3, 2, 1), chain(2, 1)), { kind: 'Some', value: 2 });
  assert.deepEqual(commonAncestor(chain(3), chain(4)), { kind: 'None' });
});

const shape = (k: number, sealed: boolean, children: number): LayerShape => ({ key: key(k), sealed, children });

test('a chain within the depth is left alone', () => {
  const layers = [shape(3, false, 0), shape(2, true, 1), shape(1, true, 1)];
  assert.deepEqual(planSquash(layers, 3), { kind: 'Fits' });
  assert.deepEqual(planSquash(layers, 8), { kind: 'Fits' });
});

test('a chain that is too long merges its oldest sealed layers first', () => {
  const layers = [shape(5, false, 0), shape(4, true, 1), shape(3, true, 1), shape(2, true, 1), shape(1, true, 1)];
  assert.deepEqual(planSquash(layers, 4), { kind: 'Squash', merges: [{ upper: 2, lower: 1 }] });
  // Each merge keeps the lower layer's storage, so the next one names it again.
  assert.deepEqual(planSquash(layers, 2), {
    kind: 'Squash',
    merges: [
      { upper: 2, lower: 1 },
      { upper: 3, lower: 1 },
      { upper: 4, lower: 1 },
    ],
  });
});

test('a layer that others fork from is never merged into its child', () => {
  const layers = [shape(5, false, 0), shape(4, true, 1), shape(3, true, 1), shape(2, true, 2), shape(1, true, 1)];
  // 1 may merge into 2 (2 keeps both children); 2 may not merge into 3.
  assert.deepEqual(planSquash(layers, 4), { kind: 'Squash', merges: [{ upper: 2, lower: 1 }] });
  assert.deepEqual(planSquash(layers, 3), {
    kind: 'Squash',
    merges: [
      { upper: 2, lower: 1 },
      { upper: 4, lower: 3 },
    ],
  });
  assert.deepEqual(planSquash(layers, 2), { kind: 'Blocked', by: 1, depth: 5 });
});

test('the writable top layer is never merged', () => {
  assert.deepEqual(planSquash([shape(2, false, 0), shape(1, true, 1)], 1), { kind: 'Blocked', by: 1, depth: 2 });
  const forked = [shape(3, false, 0), shape(2, true, 3), shape(1, true, 2)];
  assert.deepEqual(planSquash(forked, 2), { kind: 'Blocked', by: 1, depth: 3 });
});

test('rewind drops the layers above its target', () => {
  const layers = [shape(4, false, 0), shape(3, true, 1), shape(2, true, 1), shape(1, true, 1)];
  assert.deepEqual(planRewind(layers, key(2)), { kind: 'Drop', layers: [4, 3] });
  assert.deepEqual(planRewind(layers, key(3)), { kind: 'Drop', layers: [4] });
  assert.deepEqual(planRewind(layers, key(4)), { kind: 'NotAnAncestor' });
  assert.deepEqual(planRewind(layers, key(9)), { kind: 'NotAnAncestor' });
});

test('rewind refuses to drop a layer that something else is built on', () => {
  const forkedBetween = [shape(4, false, 0), shape(3, true, 2), shape(2, true, 1), shape(1, true, 1)];
  assert.deepEqual(planRewind(forkedBetween, key(1)), { kind: 'HasChildren', layer: 3 });
  const topHasChild = [shape(3, true, 1), shape(2, true, 1), shape(1, true, 1)];
  assert.deepEqual(planRewind(topHasChild, key(1)), { kind: 'HasChildren', layer: 3 });
  // Forks from the target itself are no obstacle: the target stays.
  const forkedAtTarget = [shape(3, false, 0), shape(2, true, 1), shape(1, true, 4)];
  assert.deepEqual(planRewind(forkedAtTarget, key(1)), { kind: 'Drop', layers: [3, 2] });
});

test('a rewind of a shared working tree keeps, off its chain, the layers another session forked from (section 28)', () => {
  // Layer 3 has a fork of its own besides the layer above it: the tree goes back to 1, and 3 and 2 stay for that fork.
  const forkedBetween = [shape(4, false, 0), shape(3, true, 2), shape(2, true, 1), shape(1, true, 1)];
  assert.deepEqual(planSharedRewind(forkedBetween, key(1)), { kind: 'Restore', dropped: [4], kept: [3, 2] });
  // Nothing forked between: everything above the target goes, as an ordinary rewind would.
  const plain = [shape(4, false, 0), shape(3, true, 1), shape(2, true, 1), shape(1, true, 1)];
  assert.deepEqual(planSharedRewind(plain, key(2)), { kind: 'Restore', dropped: [4, 3], kept: [] });
  assert.deepEqual(planSharedRewind(plain, key(4)), { kind: 'NotAnAncestor' });
  assert.deepEqual(planSharedRewind(plain, key(9)), { kind: 'NotAnAncestor' });
});
