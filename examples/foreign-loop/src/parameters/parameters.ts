// The agent's parameters, stated in full. This loop has no configuration file
// and no session: it builds the one value `makeAgent` is given, with every
// setting written out, as the session's configuration would (principle 3).

import { ActorId, CONFIGURED_DECISIONS, Count, LayerId, MicroUsd, ModelName, RoleName, SessionId, TokenCount, ToolName, ToolSource, WorkspacePath, unknownShape } from '@fwa/core';
import type { AgentParameters, BrandError, ModelRef, Result, RoleDefinition, ToolDescriptor } from '@fwa/core';

/** A value this file writes out by hand; one that does not parse is a mistake in this file. */
export function must<T>(parsed: Result<T, BrandError>): T {
  if (parsed.ok) return parsed.value;
  throw new Error(`${parsed.error.brand}: ${parsed.error.found}`);
}

const count = (value: number): Count => must(Count.parse(value));
const path = (text: string): WorkspacePath => must(WorkspacePath.parse(text));
const tool = (text: string): ToolName => must(ToolName.parse(text));
const source = must(ToolSource.parse('builtin'));

/** The two tools this loop's workspace can perform: both become `WorkspaceOp` effects with an `Fs` request. */
const TOOLS: readonly ToolDescriptor[] = [
  { name: tool('read_file'), source, description: 'Reads a file.', input: unknownShape, output: unknownShape, access: 'ReadOnly', polling: { kind: 'NotPolling' }, loading: 'Upfront' },
  { name: tool('write_file'), source, description: 'Writes a file.', input: unknownShape, output: unknownShape, access: 'Mutating', polling: { kind: 'NotPolling' }, loading: 'Upfront' },
];

/** The model is a script; its name and prices are only what the core records. */
const MODEL: ModelRef = {
  provider: 'anthropic',
  model: must(ModelName.parse('scripted')),
  maxOutputTokens: count(1_000),
  effort: 'low',
  pricing: { inputPerMillion: must(MicroUsd.parse(0)), outputPerMillion: must(MicroUsd.parse(0)), cacheReadPerMillion: must(MicroUsd.parse(0)), cacheWritePerMillion: must(MicroUsd.parse(0)) },
};

const ROLE: RoleDefinition = {
  name: must(RoleName.parse('lead')),
  tier: 'lead',
  instructions: 'Do what the user asks, with the tools you have.',
  tools: TOOLS.map((descriptor) => descriptor.name),
  paths: [{ prefix: path('/workspace'), access: 'ReadWrite' }],
  model: MODEL,
};

/** The parameters of one root agent working in `/workspace` of layer `layer`. */
export function foreignLoopParameters(layer: string): AgentParameters {
  return {
    identity: { name: 'foreign-loop', version: '0.1.0', commit: 'none', host: 'foreign-loop' },
    session: must(SessionId.parse('foreign')),
    self: must(ActorId.parse('main')),
    directory: must(ActorId.parse('directory')),
    task: { kind: 'Root' },
    role: ROLE,
    catalogue: [ROLE],
    judge: ROLE,
    tools: TOOLS,
    sources: [{ source, style: 'Direct' }],
    hooks: [],
    decisionSettings: CONFIGURED_DECISIONS,
    decisions: { kind: 'Off' },
    bounds: {
      modelTurnsPerUserTurn: count(20),
      modelTurnsPerSession: count(100),
      toolCallsPerModelTurn: count(10),
      wallMsPerUserTurn: count(600_000),
      wallMsPerSession: count(3_600_000),
      tokensPerSession: must(TokenCount.parse(1_000_000)),
      spendPerSession: must(MicroUsd.parse(1_000_000)),
      spawnsPerAgent: count(0),
      spawnDepth: count(0),
      stopDenialsPerUserTurn: count(1),
      toolDenialsPerUserTurn: count(5),
    },
    loops: {
      window: count(20),
      identicalCall: { warn: count(3), stop: count(5) },
      cycle: { warn: count(3), stop: count(5) },
      noProgress: { warn: count(4), stop: count(6) },
      repeatedFailure: { warn: count(3), stop: count(5) },
      editReverting: { warn: count(2), stop: count(4) },
      repeatedSpawn: { warn: count(2), stop: count(3) },
    },
    deadlines: { callModel: count(60_000), runTool: count(30_000), runHook: count(1_000), egress: count(30_000), workspaceOp: count(10_000), exec: count(30_000), delivery: count(5_000) },
    compaction: { mode: 'SummariseWithRecall', thresholdTokens: must(TokenCount.parse(100_000)), keepRecentRounds: count(1) },
    checkpointInterval: count(1_000),
    offloadBytes: count(100_000),
    offloadPreviewBytes: count(1_000),
    processLimits: { wallMs: count(10_000), memoryBytes: count(64_000_000), outputBytes: count(100_000), hostCalls: count(10) },
    layer: must(LayerId.parse(layer)),
    workingDirectory: path('/workspace'),
    projectInstructions: [],
    memory: { kind: 'NoMemory' },
    // This host has no rewind, so its turns are not sealed.
    turnSnapshots: { kind: 'Off' },
    retention: { keepRecent: 8, olderEveryMs: 3_600_000, maxBytes: 1_073_741_824 },
    // Nothing is protected: no project paths, and no proposal checkout (18.4, 30.1).
    protection: { projectRoot: path('/workspace'), projectPaths: [], lineage: [ROLE.name], selfCheckout: { kind: 'None' } },
  };
}
