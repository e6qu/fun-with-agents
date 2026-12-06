// The parts of the sandbox parameters (3.14, 25.2) the core needs in order to
// decide. They are parsed once at start, handed to the core as data, and are
// immutable: no message, effect or tool carries a change to them (L3).

import type { ActorId, Count, LayerId, MicroUsd, RoleName, SessionId, TokenCount, ToolName, WorkspacePath } from '../base/brand.ts';
import type { Brief } from '../delegation/brief.ts';
import type { HookDefinition } from '../control/hooks.ts';
import type { DecisionSettings } from '../control/decision-settings.ts';
import type { ModelRef } from '../agent/model.ts';
import type { TaskInput } from '../agent/protocol.ts';
import type { ToolDescriptor, ToolSourceStyle } from './tools.ts';
import type { ProcessLimits, Retention } from './workspace.ts';
import type { ProtectionParameters } from '../control/protected-zones.ts';
import { WorkspacePath as WorkspacePathBrand } from '../base/brand.ts';
import { err, none, ok, some } from '../base/result.ts';
import type { Option, Result } from '../base/result.ts';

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
  /** Tool calls denied by policy or by a hook in one user turn: past it, the agent is probing a gate it cannot pass (R1). */
  readonly toolDenialsPerUserTurn: Count;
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
  | 'ToolDenialsPerUserTurn'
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

/**
 * How a full context is cut down (C3, 9.2). Each mode has only the settings it uses:
 * a handoff keeps no rounds, and a summary with recall writes no plan file.
 */
export type CompactionSettings =
  | {
      readonly mode: 'SummariseWithRecall';
      /** Context size, from provider-reported usage, at which compaction starts (C3). */
      readonly thresholdTokens: TokenCount;
      /** Model rounds kept verbatim after the summary. */
      readonly keepRecentRounds: Count;
    }
  | {
      readonly mode: 'Handoff';
      readonly thresholdTokens: TokenCount;
      /**
       * Where plans are written. Each agent has its own file here, named by its id,
       * so the plans of a parent and its children never meet in a merge.
       */
      readonly planDirectory: WorkspacePath;
    };

/** The plan file of the agent `self`. An actor id is letters, digits, dot, dash and underscore: a file name. */
export function planFilePath(planDirectory: WorkspacePath, self: ActorId): WorkspacePath {
  const joined = WorkspacePathBrand.resolve(planDirectory, `${self}.md`);
  if (!joined.ok) throw new Error(`agent ${self} has no plan file under ${planDirectory}`);
  return joined.value;
}

export type CompactionMode = CompactionSettings['mode'];

/** The file in the memory directory that is shown at the start of every epoch (C6). */
export const MEMORY_INDEX = 'MEMORY.md';

/** Whether the agent keeps notes in the workspace that outlive compaction (C6). */
export type MemorySetting =
  | { readonly kind: 'NoMemory' }
  | { readonly kind: 'Directory'; readonly path: WorkspacePath };

/** The path of the memory index. The directory is a normalised path, so joining a plain name to it is one too. */
export function memoryIndexPath(directory: WorkspacePath): WorkspacePath {
  const joined = WorkspacePathBrand.resolve(directory, MEMORY_INDEX);
  if (!joined.ok) throw new Error(`the memory index has no path under ${directory}`);
  return joined.value;
}

/**
 * What the core needs to know of the decision service (27.3): how long one
 * decision may take, and whether a judged check is put to it first. Both only
 * lengthen a deadline; what a decision may do is not decided here.
 */
export type DecisionParameters =
  | { readonly kind: 'Off' }
  /**
   * `deadlineMs`: the longest a decision of any configured service may take,
   * which an effect that may ask one (a decision hook, or a judged check the
   * user may have put to a decision model first) is given beyond its own.
   */
  | { readonly kind: 'On'; readonly deadlineMs: Count };

export interface Identity {
  readonly name: string;
  readonly version: string;
  readonly commit: string;
  readonly host: string;
}

export type Task =
  | { readonly kind: 'Root' }
  | { readonly kind: 'Delegated'; readonly parent: ActorId; readonly brief: Brief; readonly depth: number; readonly inputs: readonly TaskInput[] };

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
  /** The role whose model judges model-judged acceptance checks (MA12). It is in the lead tier. */
  readonly judge: RoleDefinition;
  /** Every tool in the host manifest (P7). A role's `tools` selects from these. */
  readonly tools: readonly ToolDescriptor[];
  readonly sources: readonly ToolSourceStyle[];
  readonly hooks: readonly HookDefinition[];
  /**
   * What the user had changed of the session's decisions when this agent was
   * made (27.7): nothing for the main agent, whose log holds every change; for
   * a delegated agent, the settings in effect when it was spawned. Later
   * changes reach every agent as messages.
   */
  readonly decisionSettings: DecisionSettings;
  readonly decisions: DecisionParameters;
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
  /** The memory directory, whose index is read at the start of every epoch (C6). */
  readonly memory: MemorySetting;
  /** When a root agent seals its layer as a turn opens, so the user can rewind to that turn (30.4). */
  readonly turnSnapshots: TurnSnapshots;
  /** How the workspace thins and bounds the turn snapshots it keeps (6.3). */
  readonly retention: Retention;
  /** What no tool and no program of this agent may change, whatever its role's paths allow (18.4, 30.1). */
  readonly protection: ProtectionParameters;
}

/**
 * Which turns are snapshotted as they open (30.4): none, every one, or a turn
 * opened at least `minIntervalMs` after the last turn snapshot was asked for.
 */
export type TurnSnapshots = { readonly kind: 'Off' } | { readonly kind: 'EachTurn' } | { readonly kind: 'Interval'; readonly minIntervalMs: number };

/**
 * Whether the turn that opened at `turnOpenedAt` is snapshotted. Both times
 * are logged ones, the turn's opening input and the last turn snapshot's call,
 * so a replay of the log decides every turn as it was decided first (X16).
 */
export function turnSnapshotDue(mode: TurnSnapshots, turnOpenedAt: number, lastSnapshotAt: Option<number>): boolean {
  switch (mode.kind) {
    case 'Off':
      return false;
    case 'EachTurn':
      return true;
    case 'Interval':
      return lastSnapshotAt.kind === 'None' || turnOpenedAt - lastSnapshotAt.value >= mode.minIntervalMs;
  }
}

export function findRole(catalogue: readonly RoleDefinition[], name: RoleName): Option<RoleDefinition> {
  const found = catalogue.find((role) => role.name === name);
  return found === undefined ? none : some(found);
}

function narrowerAccess(a: PathRule['access'], b: PathRule['access']): PathRule['access'] {
  return a === 'ReadWrite' && b === 'ReadWrite' ? 'ReadWrite' : 'Read';
}

/** The path rules both sets allow: never more than either (MA3). */
export function intersectPaths(parent: readonly PathRule[], child: readonly PathRule[]): readonly PathRule[] {
  const out: PathRule[] = [];
  const add = (rule: PathRule): void => {
    if (!out.some((existing) => existing.prefix === rule.prefix && existing.access === rule.access)) out.push(rule);
  };
  for (const outer of parent) {
    for (const inner of child) {
      const access = narrowerAccess(outer.access, inner.access);
      if (WorkspacePathBrand.within(inner.prefix, outer.prefix)) add({ prefix: inner.prefix, access });
      else if (WorkspacePathBrand.within(outer.prefix, inner.prefix)) add({ prefix: outer.prefix, access });
    }
  }
  return out;
}

export type ChildParametersError = { readonly kind: 'RoleNotInCatalogue'; readonly role: RoleName };

/**
 * A child's parameters: the intersection of its parent's and its brief's (L4).
 * Its tools and paths are those of its catalogue role that its parent also
 * holds; nothing here can widen anything for anyone.
 */
export function childParameters(
  parent: AgentParameters,
  child: ActorId,
  brief: Brief,
  layer: LayerId,
  depth: number,
  /** Who the child reports to: its parent, or the workflow it is a node of. */
  reportTo: ActorId,
  inputs: readonly TaskInput[],
  /** The session's decision settings when the child was spawned (27.7). */
  decisionSettings: DecisionSettings,
): Result<AgentParameters, ChildParametersError> {
  const role = findRole(parent.catalogue, brief.role.role);
  if (role.kind === 'None') return err({ kind: 'RoleNotInCatalogue', role: brief.role.role });
  const narrowed: RoleDefinition = {
    name: role.value.name,
    tier: role.value.tier,
    instructions: role.value.instructions,
    tools: role.value.tools.filter((tool) => parent.role.tools.includes(tool) && !brief.role.withoutTools.includes(tool)),
    paths: intersectPaths(parent.role.paths, role.value.paths),
    // MA16: which model serves a role is configuration alone.
    model: role.value.model,
  };
  // An entry for any role above the child still binds it: a child never writes what an ancestor could not.
  const protection = { ...parent.protection, lineage: [...parent.protection.lineage, narrowed.name] };
  return ok({ ...parent, self: child, task: { kind: 'Delegated', parent: reportTo, brief, depth, inputs }, role: narrowed, layer, protection, decisionSettings });
}
