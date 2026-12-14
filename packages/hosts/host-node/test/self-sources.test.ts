import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { packageDirectories } from '../src/session/self-sources.ts';
import { tempDirectory } from './support.ts';

test('D53: Finder metadata beside components and packages does not prevent a session from opening', () => {
  const root = tempDirectory('packages');
  for (const path of ['hosts/node', 'agent/core', 'agent/node_modules', '.cache/data']) mkdirSync(join(root, path), { recursive: true });
  for (const path of ['.DS_Store', 'agent/.DS_Store', 'hosts/README.md']) writeFileSync(join(root, path), '');
  assert.deepEqual(packageDirectories(root), ['agent/core', 'hosts/node']);
});
