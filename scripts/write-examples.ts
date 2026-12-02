// Writes the example configurations from the same builder the tests use.
// `packages/evals/evals/test/examples.test.ts` fails when a file differs from what
// this writes, so the examples cannot drift from what is tested.
// Run with: node scripts/write-examples.ts

import { writeFileSync } from 'node:fs';
import { exampleFiles } from '../packages/evals/evals/src/fixtures/examples.ts';

for (const file of exampleFiles()) writeFileSync(new URL(`../examples/${file.name}`, import.meta.url), file.text);
