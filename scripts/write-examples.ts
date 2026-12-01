// Writes the example configurations from the same builder the tests use, so
// the examples cannot drift from what is tested.
// Run with: node scripts/write-examples.ts

import { writeFileSync } from 'node:fs';
import { DEFAULT_EXAMPLE, EXTENSION_TOOLS, HOSTED_DECISION_SERVICE, exampleConfig, exampleDecisionHooks } from '../packages/evals/src/fixtures/config.ts';
import type { ExampleDecisionMode } from '../packages/evals/src/fixtures/config.ts';

// Project instructions and the memory index are read at the start of every epoch (C6).
// The shipped configurations also give the lead role the extension tools (A5).
const shipped = { ...DEFAULT_EXAMPLE, tools: [...DEFAULT_EXAMPLE.tools, ...EXTENSION_TOOLS], projectInstructions: ['/workspace/AGENTS.md', '/memory/MEMORY.md'] };
writeFileSync(new URL('../examples/config.claude.json', import.meta.url), `${exampleConfig(shipped)}\n`);
// The same with Claude Haiku 5.5, for cheap live runs.
writeFileSync(new URL('../examples/config.haiku.json', import.meta.url), `${exampleConfig({ ...shipped, model: 'claude-haiku-5-5' })}\n`);
writeFileSync(new URL('../examples/config.openai.json', import.meta.url), `${exampleConfig({ ...shipped, provider: 'openai', model: 'gpt-5.2' })}\n`);
// Self-improvement in the `propose` mode (18.2): the record destination, the repository, the reviewer roles and the egress rules of X7.
writeFileSync(new URL('../examples/config.self-improvement.json', import.meta.url), `${exampleConfig({ ...shipped, selfImprovement: 'propose' })}\n`);
// A decision model (section 27) at the hosted service: three decision hooks and the judge's first question, all in
// "Shadow". Their thresholds are placeholders: fit them on recorded runs with `fwa decisions` before any is set to "Act".
const shadow: ExampleDecisionMode = { kind: 'Shadow' };
writeFileSync(
  new URL('../examples/config.decisions.json', import.meta.url),
  `${exampleConfig({
    ...shipped,
    decisions: { kind: 'On', ...HOSTED_DECISION_SERVICE, hooks: exampleDecisionHooks(shadow, ['web_fetch', 'git_fetch']), decideFirst: { kind: 'On', passAtLeast: 0.9, failAtMost: 0.1, mode: shadow } },
  })}\n`,
);

// The browser host (7.3): the same agent on the development server's two origins, with the two ways
// it can reach the network (24.4). A deployment states its own origins.
const origins = { appOrigin: 'http://127.0.0.1:8787', sandboxOrigin: 'http://127.0.0.1:8788' };
writeFileSync(
  new URL('../examples/config.browser-relay.json', import.meta.url),
  `${exampleConfig({ ...shipped, browser: { kind: 'Browser', ...origins, modelAccess: { kind: 'relay', origin: 'http://127.0.0.1:8789' } } })}\n`,
);
writeFileSync(new URL('../examples/config.browser-local-key.json', import.meta.url), `${exampleConfig({ ...shipped, browser: { kind: 'Browser', ...origins, modelAccess: { kind: 'local-key' } } })}\n`);
