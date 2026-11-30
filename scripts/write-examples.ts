// Writes the example configurations from the same builder the tests use, so
// the examples cannot drift from what is tested.
// Run with: node scripts/write-examples.ts

import { writeFileSync } from 'node:fs';
import { DEFAULT_EXAMPLE, EXTENSION_TOOLS, exampleConfig } from '../packages/evals/src/config.ts';

// Project instructions and the memory index are read at the start of every epoch (C6).
// The shipped configurations also give the lead role the extension tools (A5).
const shipped = { ...DEFAULT_EXAMPLE, tools: [...DEFAULT_EXAMPLE.tools, ...EXTENSION_TOOLS], projectInstructions: ['/workspace/AGENTS.md', '/memory/MEMORY.md'] };
writeFileSync(new URL('../examples/config.claude.json', import.meta.url), `${exampleConfig(shipped)}\n`);
writeFileSync(new URL('../examples/config.openai.json', import.meta.url), `${exampleConfig({ ...shipped, provider: 'openai', model: 'gpt-5.2' })}\n`);
