// A complete configuration for tests and examples. Every setting is stated;
// there are no defaults to lean on (principle 3).

export interface ExampleOptions {
  readonly provider: 'anthropic' | 'openai';
  readonly model: string;
  readonly tools: readonly string[];
  readonly hooks: readonly { readonly name: string; readonly points: readonly string[]; readonly source: string }[];
  readonly compactionThreshold: number;
  readonly modelTurnsPerUserTurn: number;
}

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
  'web_fetch',
  'recall',
  'self_describe',
  'self_config',
  'self_state',
  'self_events',
  'self_metrics',
  'self_traces',
];

export const DEFAULT_EXAMPLE: ExampleOptions = {
  provider: 'anthropic',
  model: 'claude-opus-5-5',
  tools: ALL_TOOLS,
  hooks: [],
  compactionThreshold: 150_000,
  modelTurnsPerUserTurn: 60,
};

export function exampleConfig(options: ExampleOptions): string {
  const host = options.provider === 'anthropic' ? 'api.anthropic.com' : 'api.openai.com';
  const path = options.provider === 'anthropic' ? '/v1/messages' : '/v1/responses';
  const threshold = (warn: number, stop: number) => ({ warn, stop });
  return JSON.stringify(
    {
      roles: [
        {
          name: 'lead',
          tier: 'lead',
          instructions: 'You are a careful software engineer. Work in small verified steps.',
          tools: options.tools,
          paths: [
            { prefix: '/workspace', access: 'ReadWrite' },
            { prefix: '/memory', access: 'ReadWrite' },
            { prefix: '/self', access: 'Read' },
            { prefix: '/tools', access: 'Read' },
            { prefix: '/.agent/offload', access: 'Read' },
          ],
          model: {
            provider: options.provider,
            model: options.model,
            maxOutputTokens: 16000,
            effort: 'high',
            pricing: { inputPerMillion: 4_000_000, outputPerMillion: 20_000_000, cacheReadPerMillion: 200_000, cacheWritePerMillion: 5_000_000 },
          },
        },
      ],
      rootRole: 'lead',
      sources: [{ source: 'builtin', style: 'Direct' }],
      hooks: options.hooks.map((hook) => ({ ...hook, filter: { tools: { kind: 'Any' }, roles: { kind: 'Any' }, hosts: { kind: 'Any' } } })),
      egress: {
        rules: [{ id: 'model', roles: ['lead'], host, methods: ['POST'], pathPrefix: path }],
        bindings: [{ secret: 'model-key', hosts: [host], attach: { kind: 'Header', header: 'authorization', prefix: 'Bearer ' }, roles: ['lead'] }],
        budgets: {
          perSession: { requests: 2000, bytes: 500_000_000, spend: 50_000_000 },
          perRole: [{ role: 'lead', budget: { requests: 2000, bytes: 500_000_000, spend: 50_000_000 } }],
        },
        maxRedirects: 3,
        maxResponseBytes: 10_000_000,
      },
      secrets: { store: 'Environment', names: [{ id: 'model-key', variable: options.provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY' }] },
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
      deadlines: { callModel: 600_000, runTool: 60_000, runHook: 2_000, egress: 60_000, workspaceOp: 30_000, exec: 180_000, delivery: 10_000 },
      crashLoopLimit: 3,
      modelRetries: 2,
      compaction: { mode: 'SummariseWithRecall', thresholdTokens: options.compactionThreshold, keepRecentRounds: 2 },
      checkpointInterval: 200,
      offloadBytes: 30_000,
      offloadPreviewBytes: 2_000,
      processLimits: { wallMs: 120_000, memoryBytes: 268_435_456, outputBytes: 200_000, hostCalls: 200 },
      filesystem: { pageCacheBytes: 8_388_608, maxFileBytes: 67_108_864, maxLayerDepth: 16 },
      workingDirectory: '/workspace',
      projectInstructions: [],
      reviewer: {
        provider: options.provider,
        model: options.model,
        maxOutputTokens: 16000,
        effort: 'high',
        pricing: { inputPerMillion: 4_000_000, outputPerMillion: 20_000_000, cacheReadPerMillion: 200_000, cacheWritePerMillion: 5_000_000 },
      },
      selfImprovement: { mode: 'off' },
    },
    null,
    2,
  );
}
