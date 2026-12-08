// The agent's state: the fold of its events (D6). States are discriminated
// unions, one variant per legal state, each carrying exactly its data (19.1).

import type { ActorId, EffectId, EventSeq, HookName, LayerId, Millis, Sha256, ToolName, WorkspacePath } from '../base/brand.ts';
import type { BudgetShare, Goal } from '../delegation/brief.ts';
import type { AsideThen, Continuation, HookAsked, ModelSwitch, StopReason } from './events.ts';
import type { HookEvent, HookRef } from '../control/hooks.ts';
import type { DecisionSettings } from '../control/decision-settings.ts';
import type { AheadDecision } from '../control/decisions.ts';
import type { ModelRef } from './model.ts';
import type { LoopPattern } from '../domain/params.ts';
import type { Payload } from '../base/payload.ts';
import type { Denial } from '../control/policy-types.ts';
import type { CallRef } from './protocol.ts';
import type { NonEmptyArray, Option } from '../base/result.ts';
import type { TodoItem, ToolInvocation } from '../domain/tools.ts';
import type { SkillScope } from '../domain/project.ts';
import type { PlanRecord } from '../delegation/plan.ts';

/** One hook being awaited, and those still to run after it. */
export interface Gate {
  readonly effect: EffectId;
  readonly current: HookRef;
  readonly rest: readonly HookRef[];
  /** What the hooks of this gate are told; kept so an unanswered hook can be re-issued on recovery. */
  readonly event: HookEvent;
  /** Answers already asked for hooks of this gate not yet reached, `current` among them perhaps (27.4). */
  readonly ahead: readonly AheadDecision[];
  /** What `current`'s request was built from when it was asked: a restart asks it again from this (8.5). */
  readonly asked: HookAsked;
}

export type SlotOutcome =
  | { readonly kind: 'Succeeded'; readonly content: Payload }
  | { readonly kind: 'Failed'; readonly content: Payload }
  | { readonly kind: 'Denied'; readonly denial: Denial }
  | { readonly kind: 'OutcomeUnknown' };

export type SlotStage =
  | { readonly kind: 'Queued' }
  | { readonly kind: 'BeforeHooks'; readonly gate: Gate }
  /** Its hooks allowed it; it runs as soon as ordering permits. */
  | { readonly kind: 'Cleared' }
  /** `nested` holds the calls a running program has made; it doubles as the replay journal (section 10). */
  | {
      readonly kind: 'Running';
      readonly effect: EffectId;
      readonly startedAt: Millis;
      readonly nested: readonly Slot[];
      /** The indices of the nested calls in the order their results were returned to the program; a replay returns them in this order (T6). */
      readonly returns: readonly number[];
    }
  | { readonly kind: 'AfterHooks'; readonly gate: Gate; readonly outcome: SlotOutcome }
  | { readonly kind: 'Done'; readonly outcome: SlotOutcome };

/** One tool call on its way from request to result. */
export interface Slot {
  readonly ref: CallRef;
  readonly invocation: ToolInvocation;
  readonly stage: SlotStage;
}

export type Phase =
  /** Never started: no message has arrived yet. */
  | { readonly kind: 'Idle' }
  /** A turn is open and nothing is in flight on the main line (a hook may be holding it). */
  | { readonly kind: 'Ready' }
  | { readonly kind: 'AwaitingModel'; readonly effect: EffectId; readonly fromSeq: EventSeq }
  | { readonly kind: 'AwaitingTools'; readonly slots: NonEmptyArray<Slot> }
  | { readonly kind: 'Compacting'; readonly effect: EffectId; readonly fromSeq: EventSeq; readonly switchTo: ModelSwitch }
  | { readonly kind: 'Stopped'; readonly reason: StopReason };

export type Hold = { readonly kind: 'NoHold' } | { readonly kind: 'Held'; readonly gate: Gate; readonly then: Continuation };

/** Hooks awaited beside the main line (26.4). */
export interface Aside {
  readonly gate: Gate;
  readonly then: AsideThen;
}

export interface Counters {
  readonly userTurns: number;
  readonly modelTurnsThisUserTurn: number;
  readonly modelTurnsSession: number;
  readonly tokens: number;
  readonly spend: number;
  readonly spawns: number;
  /**
   * The agents this agent's workflows and plans were given to run: each node of
   * a workflow it spawned and each task of its plan handed on. With `spawns`,
   * what `spawnsPerAgent` bounds (R1, 20.8): one plan or workflow is not one
   * agent but as many as it has nodes, and running them at once is the model's
   * choice.
   */
  readonly delegated: number;
  readonly stopDenialsThisUserTurn: number;
  readonly toolDenialsThisUserTurn: number;
  readonly userTurnStartedAt: Millis;
  readonly sessionStartedAt: Millis;
  readonly eventsSinceCheckpoint: number;
  /** Budget set aside for children that have not reported back yet. */
  readonly reservedTokens: number;
  readonly reservedSpend: number;
  readonly filesChangedThisUserTurn: number;
  /** Questions put to the decision service (27.3). Their tokens and cost are part of `tokens` and `spend`, and are also kept apart here. */
  readonly decisions: number;
  readonly decisionTokens: number;
  readonly decisionSpend: number;
  /** For each hook that denied or added context in this user turn, how many times it did: what a decision hook's budget is counted against (27.4). */
  readonly hookActsThisUserTurn: readonly HookActs[];
}

export interface HookActs {
  readonly hook: HookName;
  readonly acts: number;
  /**
   * What the hook denied in this user turn: each call's or brief's hash. A
   * budget counts distinct things done (27.4): one the hook already denied is
   * denied again without spending it, so repeating a denied call until the
   * budget is spent does not get it through.
   */
  readonly denied: readonly Sha256[];
}

/** Whether `hook` already denied `subject` in this user turn. */
export function deniedBefore(counters: Counters, hook: HookName, subject: Sha256): boolean {
  return counters.hookActsThisUserTurn.find((entry) => entry.hook === hook)?.denied.includes(subject) ?? false;
}

/** How many agents this agent has started, itself or through its workflows and plans: what `spawnsPerAgent` bounds. */
export function agentsStarted(counters: Counters): number {
  return counters.spawns + counters.delegated;
}

/** How many times `hook` denied or added context in this user turn. */
export function hookActs(counters: Counters, hook: HookName): number {
  return counters.hookActsThisUserTurn.find((entry) => entry.hook === hook)?.acts ?? 0;
}

/** What one tool call looked like, reduced for loop checks (26.2). */
export interface Fingerprint {
  readonly tool: string;
  readonly args: Sha256;
  readonly result: Sha256;
  readonly ok: boolean;
  readonly polling: boolean;
}

export interface LoopState {
  readonly window: readonly Fingerprint[];
  /** Consecutive model rounds that changed nothing and produced no new distinct result. */
  readonly roundsWithoutProgress: number;
  /** Whether the round in progress has made progress yet. */
  readonly progressThisRound: boolean;
  readonly warned: readonly LoopPattern[];
  /** Recent content hashes per edited file, to see edits reverting. */
  readonly edits: readonly { readonly path: WorkspacePath; readonly hashes: readonly Sha256[] }[];
  /** Calls to polling tools this user turn, per tool; each tool has its own bound (26.2). */
  readonly polls: readonly { readonly tool: string; readonly count: number }[];
  readonly failedBriefs: readonly Sha256[];
}

export type ChildStatus =
  | { readonly kind: 'Running' }
  /** Cancellation was sent; its report, and with it what it used, is still to come. */
  | { readonly kind: 'Cancelling' }
  | { readonly kind: 'Finished'; readonly succeeded: boolean }
  | { readonly kind: 'Cancelled' };

export interface ChildRecord {
  readonly id: ActorId;
  readonly layer: LayerId;
  readonly base: LayerId;
  readonly briefHash: Sha256;
  readonly budget: BudgetShare;
  readonly status: ChildStatus;
}

/**
 * What the agent knows of one file in its layer, for read before write (PJ5):
 * the content it last read or wrote itself, and whether a change it did not
 * make that way has been seen since, and whose.
 */
export interface FileRecord {
  readonly path: WorkspacePath;
  readonly hash: Sha256;
  readonly changed: { readonly kind: 'NotChanged' } | { readonly kind: 'ChangedBy'; readonly tool: string; readonly seq: EventSeq };
}

export interface Epoch {
  readonly index: number;
  /** The first event the model is shown verbatim in this epoch. */
  readonly fromSeq: EventSeq;
  readonly summary: { readonly kind: 'NoSummary' } | { readonly kind: 'Summary'; readonly text: string };
}

/** A model call sent and not yet answered, and the model it was sent to. */
export interface OpenModelCall {
  readonly effect: EffectId;
  readonly model: ModelRef;
}

export interface AgentState {
  /** The sequence number the next event will get. */
  readonly seq: EventSeq;
  readonly phase: Phase;
  readonly hold: Hold;
  /** Hooks awaited beside the main line, oldest first (26.4). They outlive a stop. */
  readonly asides: readonly Aside[];
  readonly epoch: Epoch;
  readonly model: ModelRef;
  /**
   * The model calls not yet answered, each with the model it was sent to (R1): an answer, in time or
   * late, is priced at that model's rates, which need not be the agent's model by the time it comes.
   */
  readonly modelCalls: readonly OpenModelCall[];
  readonly layer: LayerId;
  readonly counters: Counters;
  readonly loop: LoopState;
  readonly todo: readonly TodoItem[];
  /** The plan the agent wrote with the `plan` tool, and how its delegated tasks stand (20.8). Kept across compaction (C6). */
  readonly plan: Option<PlanRecord>;
  readonly loadedTools: readonly ToolName[];
  readonly children: readonly ChildRecord[];
  /** Sequence numbers of the most recent model-call events, oldest first; compaction keeps a tail from one of them. */
  readonly recentRounds: readonly EventSeq[];
  /** Context size as the provider last reported it (9.2 accounting). */
  readonly contextTokens: number;
  /** Set by an interrupting user message; cleared when the next model call is requested. */
  readonly steering: 'None' | 'Interrupted';
  /** The layer most recently sealed by a snapshot; a child is forked from it. */
  readonly lastSealed: LayerId;
  /** `Verifying` while a delegated task's acceptance checks, or a goal's, run (MA12, 30.4). */
  readonly completion: 'Open' | 'Verifying';
  /** The goal of the root session's current turn (30.4); none once the turn has stopped. */
  readonly goal: Option<Goal>;
  /** The text of the latest assistant message; a delegated agent's result is taken from it. */
  readonly lastReply: string;
  /** Whether this epoch's project instructions have been requested (C6). */
  readonly instructions: 'NotLoaded' | 'Loaded';
  /**
   * Input that arrived during a turn and that no model request has included
   * yet (A2). A turn does not end, and a summary does not cut, while this is set.
   */
  readonly unseen: { readonly kind: 'None' } | { readonly kind: 'Since'; readonly seq: EventSeq };
  /** The files the agent has read or written in its layer (PJ5). Emptied when the layer is rewound, or the user moves the workspace. */
  readonly files: readonly FileRecord[];
  /** The user turn whose opening layer was last sealed (30.4): a root agent seals each turn's once. */
  readonly snapshotTurn: number;
  /** When the last turn snapshot was asked for, as logged: what `Interval` measures from (30.4). */
  readonly turnSnapshotAt: Option<Millis>;
  /** The narrowing the skills loaded this turn put on its calls (30.2). It ends with the turn. */
  readonly skills: SkillScope;
  /** What the user changed of the session's decisions over the configuration (27.7): the hooks this agent runs follow it. */
  readonly decisionSettings: DecisionSettings;
}
