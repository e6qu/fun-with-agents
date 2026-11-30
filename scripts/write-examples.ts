// Writes the example configurations from the same builder the tests use, so
// the examples cannot drift from what is tested.
// Run with: node scripts/write-examples.ts

import { writeFileSync } from 'node:fs';
import { DEFAULT_EXAMPLE, exampleConfig } from '../packages/evals/src/config.ts';

writeFileSync(new URL('../examples/config.claude.json', import.meta.url), `${exampleConfig(DEFAULT_EXAMPLE)}\n`);
writeFileSync(new URL('../examples/config.openai.json', import.meta.url), `${exampleConfig({ ...DEFAULT_EXAMPLE, provider: 'openai', model: 'gpt-5.2' })}\n`);
