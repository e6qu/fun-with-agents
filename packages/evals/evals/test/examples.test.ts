import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { exampleFiles } from '../src/fixtures/examples.ts';
import { repository } from './eval-support.ts';

test('12: every example configuration is what the builder the tests use makes; `node scripts/write-examples.ts` writes them', () => {
  const made = exampleFiles();
  // A directory under examples/ is an example package of its own (examples/foreign-loop), not a configuration.
  const files = readdirSync(join(repository, 'examples'), { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name);
  assert.deepEqual(files.sort(), made.map((file) => file.name).sort(), 'no example is written by hand, and none is missing');
  for (const file of made) assert.equal(readFileSync(join(repository, 'examples', file.name), 'utf8'), file.text, `examples/${file.name} differs: run node scripts/write-examples.ts`);
});
