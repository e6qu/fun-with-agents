import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LayerId, WorkspacePath, err, hashText, ok } from '@fwa/core';
import type { ExportVersion, Project } from '../src/project/project.ts';
import { REVIEW_PIECE_BYTES } from '../src/project/line-pages.ts';
import { windowDiff } from '../src/project/window.ts';

// Generate only the requested page. Each side has one different letter
// on the first and last lines, separated by over a million empty lines.
test('distant edits retain only active pages and request no complete span', async () => {
  const gap = 5 * REVIEW_PIECE_BYTES;
  const path = '/workspace/file';
  const layer = 'current';
  const base = 'original';
  assert.ok(WorkspacePath.is(path) && LayerId.is(layer) && LayerId.is(base));
  const size = gap + 4;
  const a: ExportVersion = { layer: base, path, size, hash: hashText(base), mode: 0o644 };
  const b: ExportVersion = { layer, path, size, hash: hashText(layer), mode: 0o644 };
  const meta = { path: 'file', change: 'Modified' } as const;
  let reads = 0;
  let reject = false;
  const project: Pick<Project, 'readPiece' | 'readSpan'> = {
    readSpan: async () => assert.fail('requested a whole changed span'),
    readPiece: async (version, offset, length) => {
      assert.ok(offset >= 0 && length > 0 && length <= REVIEW_PIECE_BYTES && offset + length <= size);
      assert.ok(++reads <= 60, 'repeatedly fetched the same pages');
      if (reject && reads > 14) return err('workspace changed during diff');
      const bytes = new Uint8Array(length).fill(10);
      if (offset === 0) bytes[0] = version === a ? 97 : 98;
      if (offset <= size - 2 && offset + length > size - 2) bytes[size - 2 - offset] = version === a ? 120 : 121;
      return ok(bytes);
    },
  };
  const expected = 'diff --git a/file b/file\n--- a/file\n+++ b/file\n' +
    '@@ -1,4 +1,4 @@\n-a\n+b\n \n \n \n' +
    `@@ -${gap - 1},4 +${gap - 1},4 @@\n \n \n \n-x\n+y\n`;
  for (const limit of [Infinity, 0, expected.length - 4]) {
    reads = 0;
    const result = await windowDiff(project, meta, a, b, limit);
    assert.deepEqual(result, ok({ text: expected.slice(0, limit), counts: { kind: 'Text', added: 2, removed: 2 } }));
  }
  reads = 0;
  reject = true;
  const failed = await windowDiff(project, meta, a, b, 0);
  assert.deepEqual(failed, err('workspace changed during diff'));
});
