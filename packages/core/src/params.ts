// The parts of the sandbox parameters (3.14, 25.2) the core needs in order to
// decide. They are parsed once at start, handed to the core as data, and are
// immutable: no message, effect or tool carries a change to them (L3).

import type { ActorId, Count, LayerId, MicroUsd, RoleName, SessionId, TokenCount, ToolName, WorkspacePath } from './brand.ts';
import type { Brief } from './brief.ts';
import type { HookDefinition } from './hooks.ts';
import type { ModelRef } from './model.ts';
import type { ToolDescriptor, ToolSourceStyle } from './tools.ts';
import type { ProcessLimits } from './workspace.ts';
import { none, some } from './result.ts';
import type { Option } from './result.ts';

export type Tier = 'lead' | 'economy';

export interface PathRule {
  readonly prefix: WorkspacePath;
  readonly access: 'Read' | 'ReadWrite';
}

/** A role (20.2): instructions, permitted tools and paths, tier, and the model that serves it (MA16). */
export interface RoleDefinition {
  readonly name: RoleName;
  readonly tier: Tier;
  readonly instructions: string;
  readonly tools: readonly ToolName[];
  readonly paths: readonly PathRule[];
  readonly model: ModelRef;
}

/** Hard bounds (R1). Each is configured; none has a default. */
export interface RunBounds {
  readonly modelTurnsPerUserTurn: Count;
  readonly modelTurnsPerSession: Count;
  readonly toolCallsPerModelTurn: Count;
  readonly wallMsPerUserTurn: Count;
  readonly wallMsPerSession: Count;
  readonly tokensPerSession: TokenCount;
  readonly spendPerSession: MicroUsd;
  readonly spawnsPerAgent: Count;
  readonly spawnDepth: Count;
  readonly stopDenialsPerUserTurn: Count;
}

export type BoundName =
  | 'ModelTurnsPerUserTurn'
  | 'ModelTurnsPerSession'
  | 'ToolCallsPerModelTurn'
  | 'WallTimePerUserTurn'
  | 'WallTimePerSession'
  | 'TokensPerSession'
  | 'SpendPerSession'
  | 'SpawnsPerAgent'
  | 'SpawnDepth'
  | 'StopDenialsPerUserTurn'
  | 'Polls'
  | 'HostCallsPerRun';

export type LoopPattern =
  | 'IdenticalCall'
  | 'Cycle'
  | 'NoProgress'
  | 'RepeatedFailure'
  | 'EditReverting'
  | 'RepeatedSpawn';

/** Two thresholds per pattern (R5): warn at the first, stop at the second. */
export interface LoopThreshold {
  readonly warn: Count;
  readonly stop: Count;
}

export interface LoopChecks {
  /** How many recent calls are examined. */
  readonly window: Count;
  readonly identicalCall: LoopThreshold;
  readonly cycle: LoopThreshold;
  readonly noProgress: LoopThreshold;
  readonly repeatedFailure: LoopThreshold;
  readonly editReverting: LoopThreshold;
  readonly repeatedSpawn: LoopThreshold;
}

/** Deadlines per effect kind, in milliseconds (K4). */
export interface EffectDeadlines {
  readonly callModel: Count;
  readonly runTool: Count;
  readonly runHook: Count;
  readonly egress: Count;
  readonly workspaceOp: Count;
  readonly exec: Count;
  readonly delivery: Count;
}

export type CompactionMode = 'SummariseWithRecall' | 'Handoff';

export interface CompactionSettings {
  readonly mode: CompactionMode;
  /** Context size, from provider-reported usage, at which compaction starts (C3). */
  readonly thresholdTokens: TokenCount;
  /** Model rounds kept verbatim after the summary. */
  readonly keepRecentRounds: Count;
}

export interface Identity {
  readonly name: string;
  readonly version: string;
  readonly commit: string;
  readonly host: string;
}

export type Task =
  | { readonly kind: 'Root' }
  | { readonly kind: 'Delegated'; readonly parent: ActorId; readonly brief: Brief; readonly depth: number };

export interface AgentParameters {
  readonly identity: Identity;
  readonly session: SessionId;
  readonly self: ActorId;
  readonly directory: ActorId;
  readonly task: Task;
  /** This agent's role, already narrowed for its task. */
  readonly role: RoleDefinition;
  /** The role catalogue, for spawning (20.2). */
  readonly catalogue: readonly RoleDefinition[];
  /** Every tool in the host manifest (P7). A role's `tools` selects from these. */
  readonly tools: readonly ToolDescriptor[];
  readonly sources: readonly ToolSourceStyle[];
  readonly hooks: readonly HookDefinition[];
  readonly bounds: RunBounds;
  readonly loops: LoopChecks;
  readonly deadlines: EffectDeadlines;
  readonly compaction: CompactionSettings;
  /** A checkpoint event is emitted after this many events (K8). */
  readonly checkpointInterval: Count;
  /** Tool output above this many bytes is written to a file (C4). */
  readonly offloadBytes: Count;
  /** How much of an offloaded output stays in context as a preview. */
  readonly offloadPreviewBytes: Count;
  readonly processLimits: ProcessLimits;
  /** The writable layer this agent starts in. */
  readonly layer: LayerId;
  /** Where the agent works; relative paths in tool calls resolve against it. */
  readonly workingDirectory: WorkspacePath;
  /** Read at the start of every epoch so they survive compaction (C6). */
  readonly projectInstructions: readonly WorkspacePath[];
}

export function findRole(catalogue: readonly RoleDefinition[], name: RoleName): Option<RoleDefinition> {
  const found = catalogue.find((role) => role.name === name);
  return found === undefined ? none : some(found);
}
