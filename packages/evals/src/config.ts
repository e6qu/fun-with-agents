// A complete configuration for tests and examples. Every setting is stated;
// there are no defaults to lean on (principle 3).

export interface ExampleOptions {
  readonly provider: 'anthropic' | 'openai';
  readonly model: string;
  readonly tools: readonly string[];
  readonly hooks: readonly { readonly name: string; readonly points: readonly string[]; readonly source: string }[];
  readonly compactionThreshold: number;
  readonly keepRecentRounds: number;
  /** How a full context is cut down (9.2). A handoff keeps no rounds and writes a plan under /plans. */
  readonly compactionMode: 'SummariseWithRecall' | 'Handoff';
  /** Whether there is a memory directory, /memory, whose index is read at the start of every epoch (C6). */
  readonly memory: 'Directory' | 'NoMemory';
  /** Queries whose results follow the conversation in every turn request (F7), as configuration JSON. */
  readonly injectedFacts: readonly object[];
  readonly modelTurnsPerUserTurn: number;
  /** Files read at the start of every epoch, so they survive compaction (C6). */
  readonly projectInstructions: readonly string[];
  /** Whether the configuration is for the browser host, and then its origins and how it reaches the network (7.3, 24.4). */
  readonly browser: ExampleBrowser;
}

export type ExampleBrowser =
  | { readonly kind: 'NoBrowser' }
  | { readonly kind: 'Browser'; readonly appOrigin: string; readonly sandboxOrigin: string; readonly modelAccess: { readonly kind: 'relay'; readonly origin: string } | { readonly kind: 'local-key' } };

export const ALL_TOOLS = [
  'read_file',
  'write_file',
  'edit_file',
  'list_dir',
  'glob',
  'grep',
  'stat',
  'make_dir',
  'remove',
  'move',
  'snapshot',
  'rewind',
  'todo',
  'run_code',
  'run_python',
  'shell',
  'install',
  'web_fetch',
  'spawn',
  'spawn_workflow',
  'send',
  'wait',
  'cancel',
  'list_agents',
  'diff_child',
  'merge_child',
  'recall',
  'memory_read',
  'memory_write',
  'memory_list',
  'memory_remove',
  'self_describe',
  'self_config',
  'self_state',
  'self_events',
  'self_metrics',
  'self_traces',
  'facts_assert',
  'facts_retract',
  'facts_verify',
  'facts_register',
  'facts_query',
  'facts_neighbours',
  'facts_path',
  'facts_map',
  'facts_search',
  'facts_vocabulary',
  'facts_index',
];

/** The extension tools (A5): deferred tool loading, skills and wasm tool plugins. */
export const EXTENSION_TOOLS = ['tool_search', 'skill_index', 'skill_load', 'plugin_load', 'plugin_call'];

export const DEFAULT_EXAMPLE: ExampleOptions = {
  provider: 'anthropic',
  model: 'claude-opus-5-5',
  tools: ALL_TOOLS,
  hooks: [],
  compactionThreshold: 150_000,
  keepRecentRounds: 2,
  compactionMode: 'SummariseWithRecall',
  memory: 'Directory',
  injectedFacts: [],
  modelTurnsPerUserTurn: 60,
  projectInstructions: [],
  browser: { kind: 'NoBrowser' },
};

const READ_ONLY = ['read_file', 'list_dir', 'glob', 'grep', 'stat', 'facts_query', 'facts_neighbours', 'facts_path', 'facts_map', 'facts_search', 'facts_vocabulary'];

/** The shipped role catalogue (D39, 20.7). */
function catalogue(options: ExampleOptions): object[] {
  const model = {
    provider: options.provider,
    model: options.model,
    maxOutputTokens: 16000,
    effort: 'high',
    pricing: { inputPerMillion: 4_000_000, outputPerMillion: 20_000_000, cacheReadPerMillion: 200_000, cacheWritePerMillion: 5_000_000 },
  };
  const paths = [
    { prefix: '/workspace', access: 'ReadWrite' },
    { prefix: '/memory', access: 'ReadWrite' },
    { prefix: '/plans', access: 'ReadWrite' },
    { prefix: '/self', access: 'Read' },
    { prefix: '/tools', access: 'Read' },
    { prefix: '/.agent/offload', access: 'Read' },
  ];
  const offered = options.memory === 'Directory' ? options.tools : options.tools.filter((tool) => !tool.startsWith('memory_'));
  const role = (name: string, tier: string, instructions: string, tools: readonly string[]) => ({ name, tier, instructions, tools: tools.filter((tool) => offered.includes(tool)), paths, model });
  return [
    role('lead', 'lead', 'You are a careful software engineer. Work in small verified steps. Plan, edit code and give the final answer yourself; hand reading, searching and test running to other roles when that saves effort.', options.tools),
    role('implementer', 'lead', 'Make the one bounded code change your brief describes, inside its write scope, and verify it.', [...READ_ONLY, 'write_file', 'edit_file', 'make_dir', 'remove', 'move', 'run_code', 'run_python', 'shell', 'install', 'todo']),
    role('reviewer', 'lead', 'Review the change described in your brief with fresh eyes. Report findings with a severity; do not fix them.', READ_ONLY),
    role('reader', 'economy', 'Read what your brief names and report exactly what it asks for. Quote; do not guess.', READ_ONLY),
    role('searcher', 'economy', 'Locate the code or facts your brief asks for. Report paths and line numbers.', READ_ONLY),
    role('test-runner', 'economy', 'Run the tests or reproduction your brief describes and report the results exactly.', [...READ_ONLY, 'run_code', 'run_python', 'shell']),
  ];
}

const ROLE_NAMES = ['lead', 'implementer', 'reviewer', 'reader', 'searcher', 'test-runner'];

export function exampleConfig(options: ExampleOptions): string {
  const host = options.provider === 'anthropic' ? 'api.anthropic.com' : 'api.openai.com';
  const path = options.provider === 'anthropic' ? '/v1/messages' : '/v1/responses';
  const threshold = (warn: number, stop: number) => ({ warn, stop });
  return JSON.stringify(
    {
      roles: catalogue(options),
      rootRole: 'lead',
      sources: [{ source: 'builtin', style: 'Direct' }],
      shell: options.tools.includes('shell') ? 'on' : 'off',
      // The release of the interpreter this build pins; its lock file names the wheels.
      pythonWheels: { baseUrl: 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/' },
      hooks: options.hooks.map((hook) => ({ ...hook, filter: { tools: { kind: 'Any' }, roles: { kind: 'Any' }, hosts: { kind: 'Any' } } })),
      egress: {
        rules: [
          { id: 'model', roles: ROLE_NAMES, host, methods: ['POST'], pathPrefix: path },
          { id: 'python-wheels', roles: ['lead', 'implementer'], host: 'cdn.jsdelivr.net', methods: ['GET'], pathPrefix: '/pyodide/v314.0.8/full/' },
        ],
        bindings: [{ secret: 'model-key', hosts: [host], attach: { kind: 'Header', header: 'authorization', prefix: 'Bearer ' }, roles: ROLE_NAMES }],
        budgets: {
          perSession: { requests: 2000, bytes: 500_000_000, spend: 50_000_000 },
          perRole: ROLE_NAMES.map((role) => ({ role, budget: { requests: 2000, bytes: 500_000_000, spend: 50_000_000 } })),
        },
        maxRedirects: 3,
        maxResponseBytes: 10_000_000,
      },
      secrets: {
        // In a browser that holds its own keys they are in the app origin's storage; everywhere else, in the environment of the process that runs the egress proxy.
        store: options.browser.kind === 'Browser' && options.browser.modelAccess.kind === 'local-key' ? 'AppOriginStorage' : 'Environment',
        names: [{ id: 'model-key', variable: options.provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY' }],
      },
      browser: options.browser,
      bounds: {
        modelTurnsPerUserTurn: options.modelTurnsPerUserTurn,
        modelTurnsPerSession: 500,
        toolCallsPerModelTurn: 20,
        wallMsPerUserTurn: 1_800_000,
        wallMsPerSession: 14_400_000,
        tokensPerSession: 20_000_000,
        spendPerSession: 50_000_000,
        spawnsPerAgent: 8,
        spawnDepth: 2,
        stopDenialsPerUserTurn: 3,
      },
      loops: {
        window: 30,
        identicalCall: threshold(3, 6),
        cycle: threshold(3, 6),
        noProgress: threshold(6, 10),
        repeatedFailure: threshold(3, 6),
        editReverting: threshold(2, 4),
        repeatedSpawn: threshold(2, 3),
      },
      deadlines: { callModel: 600_000, runTool: 60_000, runHook: 2_000, egress: 60_000, workspaceOp: 150_000, exec: 180_000, delivery: 10_000 },
      crashLoopLimit: 3,
      modelRetries: 2,
      compaction:
        options.compactionMode === 'Handoff'
          ? { mode: 'Handoff', thresholdTokens: options.compactionThreshold, planDirectory: '/plans' }
          : { mode: 'SummariseWithRecall', thresholdTokens: options.compactionThreshold, keepRecentRounds: options.keepRecentRounds },
      checkpointInterval: 200,
      offloadBytes: 30_000,
      offloadPreviewBytes: 2_000,
      processLimits: { wallMs: 120_000, memoryBytes: 268_435_456, outputBytes: 200_000, hostCalls: 200 },
      processKillGraceMs: 2_000,
      filesystem: { pageCacheBytes: 8_388_608, maxFileBytes: 67_108_864, maxLayerDepth: 16 },
      workingDirectory: '/workspace',
      projectInstructions: options.projectInstructions,
      memory: options.memory === 'Directory' ? { kind: 'Directory', path: '/memory' } : { kind: 'NoMemory' },
      injectedFacts: options.injectedFacts,
      facts: { maxPatterns: 8, maxDepth: 6, maxResults: 200 },
      reviewer: {
        provider: options.provider,
        model: options.model,
        maxOutputTokens: 16000,
        effort: 'high',
        pricing: { inputPerMillion: 4_000_000, outputPerMillion: 20_000_000, cacheReadPerMillion: 200_000, cacheWritePerMillion: 5_000_000 },
      },
      acceptanceJudge: { role: 'reviewer', evidenceBytes: 200_000 },
      selfImprovement: { mode: 'off' },
      extensions: {
        mcp: { servers: [], maxDescriptionBytes: 4_000, maxListPages: 20 },
        skills: { roots: ['/workspace/skills', '/memory/skills'] },
        plugins: { wallMs: 10_000, memoryBytes: 67_108_864, outputBytes: 200_000 },
      },
    },
    null,
    2,
  );
}
