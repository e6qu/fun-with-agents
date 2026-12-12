// The example configurations under `examples/`, as text, from the same builder
// the tests use. `scripts/write-examples.ts` writes them, and a test checks
// that the files are what this makes, so that they cannot drift from what is
// tested.

import { REALM_SECTIONS, RELAY_SECTIONS } from '@fwa/runtime';
import { DEFAULT_EXAMPLE, EXTENSION_TOOLS, HOSTED_DECISION_SERVICE, OTHER_DECISION_SERVICES, exampleConfig, exampleDecisionHooks, exampleSections } from './config.ts';
import type { ExampleDecisionMode, ExampleDecisions } from './config.ts';
import { EXAMPLE_HOOKS } from './example-hooks.ts';

export interface ExampleFile {
  /** The file's name under `examples/`. */
  readonly name: string;
  readonly text: string;
}

export function exampleFiles(): readonly ExampleFile[] {
  // Project instructions and the memory index are read at the start of every epoch (C6). AGENTS.md is found by
  // name from the working directory up to /workspace (30.2); the user's /name commands are in /workspace/prompts.
  // The shipped configurations also give the lead role the extension tools (A5).
  // The Node-host files seal the agent's layer when a root turn opens, at most once every five minutes, so that
  // `fwa rewind` has a point to go back to (30.4, 6.3). A regression case that counts the events opening a turn
  // states its own setting.
  const shipped = {
    ...DEFAULT_EXAMPLE,
    tools: [...DEFAULT_EXAMPLE.tools, ...EXTENSION_TOOLS],
    projectInstructions: ['/memory/MEMORY.md'],
    instructionFiles: { kind: 'WalkUp', names: ['AGENTS.md'], root: '/workspace' },
    promptTemplates: { kind: 'Directory', path: '/workspace/prompts' },
    turnSnapshots: { kind: 'Interval', minIntervalMs: 300_000 },
  } as const;
  // The browser host has no `fwa rewind`, so its files take no snapshots.
  const inBrowser = { ...shipped, turnSnapshots: { kind: 'Off' } } as const;
  // A decision model (section 27) at the hosted service: three decision hooks and the judge's first question, all in
  // "Shadow". Their thresholds are placeholders: fit them on recorded runs with `fwa decisions` before any is set to "Act".
  const shadow: ExampleDecisionMode = { kind: 'Shadow' };
  // The browser host (7.3): the same agent on the development server's two origins, with the two ways
  // it can reach the network (24.4). A deployment states its own origins.
  const origins = { appOrigin: 'http://127.0.0.1:8787', sandboxOrigin: 'http://127.0.0.1:8788' };
  const browserRelay = { ...inBrowser, browser: { kind: 'Browser', ...origins, modelAccess: { kind: 'relay', origin: 'http://127.0.0.1:8789' } } } as const;
  const files: readonly (readonly [string, string])[] = [
    ['config.claude.json', exampleConfig(shipped)],
    // The same with Claude Haiku 5.5, for cheap live runs.
    ['config.haiku.json', exampleConfig({ ...shipped, model: 'claude-haiku-5-5' })],
    ['config.openai.json', exampleConfig({ ...shipped, provider: 'openai', model: 'gpt-5.2' })],
    // The same, paid for by a ChatGPT plan (Sign in with ChatGPT): `fwa login chatgpt --sign-in <file>` writes the file and
    // prints the client ID OpenAI issued, which replaces this placeholder.
    [
      'config.chatgpt.json',
      exampleConfig({
        ...shipped,
        provider: 'openai',
        model: 'gpt-5.2',
        modelAccess: { kind: 'ChatGptSignIn', clientId: 'client-id-printed-by-fwa-login-chatgpt', file: '/home/you/.config/fwa/chatgpt-sign-in.json' },
      }),
    ],
    // Self-improvement in the `propose` mode (18.2): the record destination, the repository, the reviewer roles and the egress rules of X7.
    ['config.self-improvement.json', exampleConfig({ ...shipped, selfImprovement: 'propose' })],
    [
      'config.decisions.json',
      // The example of hooks: beside the decision hooks, one hook of each kind section 26.4 added. They are kept out of
      // the other files, whose agent the evaluation's recorded regression cases replay event for event.
      exampleConfig({
        ...shipped,
        extraHooks: EXAMPLE_HOOKS,
        decisions: {
          kind: 'On',
          services: [HOSTED_DECISION_SERVICE],
          hooks: exampleDecisionHooks(shadow, ['web_fetch', 'git_fetch']),
          decideFirst: { kind: 'On', service: HOSTED_DECISION_SERVICE.name, passAtLeast: 0.9, failAtMost: 0.1, mode: shadow },
        },
      }),
    ],
    // Every kind of decision service (27.2), each asked by some hook: System One, OpenAI's Decisions API, Claude Haiku 5.5 told
    // to answer in the decision schema, a zero-shot classifier and an open model on Hugging Face's router. All in "Shadow".
    ['config.decision-models.json', exampleConfig({ ...shipped, decisions: everyDecisionModel(shadow) })],
    ['config.browser-relay.json', exampleConfig(browserRelay)],
    ['config.browser-local-key.json', exampleConfig({ ...inBrowser, browser: { kind: 'Browser', ...origins, modelAccess: { kind: 'local-key' } } })],
    // The parts used alone (29.2), each with its own sections only: what `fwa sandbox create` makes a named sandbox with,
    // and what `fwa relay` beside config.browser-relay.json is started with.
    ['sandbox.json', exampleSections(shipped, REALM_SECTIONS)],
    ['relay.json', exampleSections(browserRelay, RELAY_SECTIONS)],
  ];
  return files.map(([name, text]) => ({ name, text: `${text}\n` }));
}

/** The decision hooks, each asking another kind of service, and the judge's first question asking OpenAI's decision model. */
function everyDecisionModel(mode: ExampleDecisionMode): ExampleDecisions {
  const services = [HOSTED_DECISION_SERVICE, ...OTHER_DECISION_SERVICES];
  const askedBy: { readonly [hook: string]: string } = { 'destructive-command': 'haiku', 'instruction-screen': 'nli', 'answer-check': 'luna', 'request-reach': 'open', 'report-check': HOSTED_DECISION_SERVICE.name };
  const hooks = exampleDecisionHooks(mode, ['web_fetch', 'git_fetch']).map((hook) => ({ ...hook, service: askedBy[hook.name] ?? HOSTED_DECISION_SERVICE.name }));
  return { kind: 'On', services, hooks, decideFirst: { kind: 'On', service: 'luna', passAtLeast: 0.9, failAtMost: 0.1, mode } };
}
