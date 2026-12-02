// The example configurations under `examples/`, as text, from the same builder
// the tests use. `scripts/write-examples.ts` writes them, and a test checks
// that the files are what this makes, so that they cannot drift from what is
// tested.

import { DEFAULT_EXAMPLE, EXTENSION_TOOLS, HOSTED_DECISION_SERVICE, exampleConfig, exampleDecisionHooks } from './config.ts';
import type { ExampleDecisionMode } from './config.ts';

export interface ExampleFile {
  /** The file's name under `examples/`. */
  readonly name: string;
  readonly text: string;
}

export function exampleFiles(): readonly ExampleFile[] {
  // Project instructions and the memory index are read at the start of every epoch (C6).
  // The shipped configurations also give the lead role the extension tools (A5).
  const shipped = { ...DEFAULT_EXAMPLE, tools: [...DEFAULT_EXAMPLE.tools, ...EXTENSION_TOOLS], projectInstructions: ['/workspace/AGENTS.md', '/memory/MEMORY.md'] };
  // A decision model (section 27) at the hosted service: three decision hooks and the judge's first question, all in
  // "Shadow". Their thresholds are placeholders: fit them on recorded runs with `fwa decisions` before any is set to "Act".
  const shadow: ExampleDecisionMode = { kind: 'Shadow' };
  // The browser host (7.3): the same agent on the development server's two origins, with the two ways
  // it can reach the network (24.4). A deployment states its own origins.
  const origins = { appOrigin: 'http://127.0.0.1:8787', sandboxOrigin: 'http://127.0.0.1:8788' };
  const files: readonly (readonly [string, string])[] = [
    ['config.claude.json', exampleConfig(shipped)],
    // The same with Claude Haiku 5.5, for cheap live runs.
    ['config.haiku.json', exampleConfig({ ...shipped, model: 'claude-haiku-5-5' })],
    ['config.openai.json', exampleConfig({ ...shipped, provider: 'openai', model: 'gpt-5.2' })],
    // Self-improvement in the `propose` mode (18.2): the record destination, the repository, the reviewer roles and the egress rules of X7.
    ['config.self-improvement.json', exampleConfig({ ...shipped, selfImprovement: 'propose' })],
    [
      'config.decisions.json',
      exampleConfig({
        ...shipped,
        decisions: { kind: 'On', ...HOSTED_DECISION_SERVICE, hooks: exampleDecisionHooks(shadow, ['web_fetch', 'git_fetch']), decideFirst: { kind: 'On', passAtLeast: 0.9, failAtMost: 0.1, mode: shadow } },
      }),
    ],
    ['config.browser-relay.json', exampleConfig({ ...shipped, browser: { kind: 'Browser', ...origins, modelAccess: { kind: 'relay', origin: 'http://127.0.0.1:8789' } } })],
    ['config.browser-local-key.json', exampleConfig({ ...shipped, browser: { kind: 'Browser', ...origins, modelAccess: { kind: 'local-key' } } })],
  ];
  return files.map(([name, text]) => ({ name, text: `${text}\n` }));
}
