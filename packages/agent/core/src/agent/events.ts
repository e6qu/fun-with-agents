// The agent actor's events (8.1). The log of these is the conversation, and
// state is the fold of `apply` over it (D6).

import type { ActorId, EffectId, EventSeq, ExecutionId, HookName, LayerId, Millis, RoleName, Sha256, WorkspacePath } from '../base/brand.ts';
import type { BudgetShare, Goal } from '../delegation/brief.ts';
import type { EgressRecord } from '../domain/egress.ts';
import type { AheadDecision, DecisionFailure, DecisionRecord } from '../control/decisions.ts';
import type { DecisionSettings } from '../control/decision-settings.ts';
import type { EgressHookEvent, HookAnswer, HookEvent, HookRef, StopKind } from '../control/hooks.ts';
import type { AssistantMessage, CallPurpose, ModelFailure, ModelRef, ModelUsage } from './model.ts';
import type { BoundName, LoopPattern } from '../domain/params.ts';
import type { Payload } from '../base/payload.ts';
import type { Denial } from '../control/policy-types.ts';
import type { CallRef, EffectFailure, MailBody, MessageKind, Priority } from './protocol.ts';
import type { AgentState } from './state.ts';
import type { NonEmptyArray, Option } from '../base/result.ts';
import type { Plan, PlanRecord, ReleasedTask } from '../delegation/plan.ts';
import type { TodoItem, ToolInvocation } from '../domain/tools.ts';
import type { FileChange, FileSeen, WorkspaceMove } from '../domain/workspace.ts';
import type { ImageRef } from '../domain/images.ts';
import type { SkillTools } from '../domain/project.ts';

export type StopReason =
  | { readonly kind: 'Completed' }
  /** The agent ended its task as blocked, and says why (Y1). No one is asked; the user reads the reason when they return. */
  | { readonly kind: 'Blocked'; readonly detail: string }
  | { readonly kind: 'UserStopped' }
  | { readonly kind: 'Cancelled'; readonly by: ActorId }
  | { readonly kind: 'LimitReached'; readonly bound: BoundName }
  | { readonly kind: 'LoopDetected'; readonly pattern: LoopPattern }
  | { readonly kind: 'HookFailed'; readonly hook: HookName }
  | { readonly kind: 'Failed'; readonly detail: string }
  | { readonly kind: 'CoreFault'; readonly detail: string }
  | { readonly kind: 'RecoveryFailed'; readonly detail: string };

export function stopKind(reason: StopReason): StopKind {
  return reason.kind;
}

/** Where a hook's verdict is awaited. */
export type GateSite =
  /** Holds the main line; `then` says what the passed gate leads to. */
  | { readonly kind: 'Hold'; readonly then: Continuation }
  | { readonly kind: 'Slot'; readonly ref: CallRef; readonly when: 'Before' | 'After' }
  /**
   * Beside the main line (26.4): the hooks of a user message, a child's end,
   * a compaction that has happened, the session's end and a notification. They
   * can arrive while a hold or a call's hooks are awaited, so they do not take
   * the hold; the next model call waits for them, so what they add is in it.
   */
  | { readonly kind: 'Aside'; readonly then: AsideThen };

/**
 * What a hook's request was built from when it was asked (8.6, H7). It is
 * recorded with the ask, so a hook left unanswered by a restart is asked again
 * as it was, whatever the decision settings (27.7) or the agent's layer are by
 * then.
 */
export type HookAsked =
  /** A program hook, or a hook no longer defined: nothing goes alongside it, and it has the hook deadline. */
  | { readonly kind: 'Program' }
  /**
   * A decision hook: the decision hooks after it asked in the same request
   * (27.4), none when an earlier hook's request answered it; it has the hook
   * deadline and the decision service's.
   */
  | { readonly kind: 'Decision'; readonly alongside: readonly HookName[] }
  /**
   * A command hook (D52), run in the agent's layer as it was when asked. A
   * hook beside the main line can outlast that layer: a snapshot or a spawn
   * the main line makes meanwhile seals it. The hook still runs in it, and
   * reads it as it was sealed; a sealed layer takes no writes, so a write the
   * command makes there fails, and the hook with it (H4).
   */
  | { readonly kind: 'Command'; readonly layer: LayerId }
  /**
   * Logged before event schema 9, which recorded none: the request is built
   * from the state at the time, as it was then.
   */
  | { readonly kind: 'Unrecorded' };

/** What a passed aside leads to. */
export type AsideThen =
  /** The user message the hooks were told of reaches the agent. */
  | { readonly kind: 'Deliver'; readonly text: string; readonly images: readonly ImageRef[]; readonly priority: Priority }
  /** Nothing more: what the hooks add is in the log. */
  | { readonly kind: 'Note' };

export type Continuation =
  | { readonly kind: 'StartTurn' }
  | { readonly kind: 'CallModel' }
  | { readonly kind: 'AfterModel' }
  | { readonly kind: 'Compact' }
  | { readonly kind: 'Stop'; readonly reason: StopReason };

export type ModelSwitch = { readonly kind: 'NoSwitch' } | { readonly kind: 'SwitchTo'; readonly model: ModelRef };

export type AgentError =
  | { readonly kind: 'UnexpectedMessage'; readonly message: MessageKind; readonly phase: string; readonly detail: string }
  | { readonly kind: 'ModelFailed'; readonly failure: ModelFailure }
  | { readonly kind: 'EffectFailed'; readonly effect: EffectId; readonly failure: EffectFailure }
  | { readonly kind: 'HookFailed'; readonly hook: HookName; readonly detail: string }
  | { readonly kind: 'ReplayMismatch'; readonly execution: ExecutionId; readonly index: number }
  | { readonly kind: 'LateAnswer'; readonly effect: EffectId; readonly message: MessageKind }
  /** A model answered a call that was no longer awaited. What the answer cost still counts against the bounds (R1). */
  | { readonly kind: 'LateModelAnswer'; readonly effect: EffectId; readonly usage: ModelUsage }
  /**
   * The decision service gave no usable answer (27.3). `then` says what
   * followed, so the log never leaves it to be guessed: the agent went on as
   * if undecided, or the turn was stopped.
   */
  | { readonly kind: 'DecisionFailed'; readonly effect: EffectId; readonly failure: DecisionFailure; readonly retried: number; readonly then: 'WentOn' | 'Stopped' };

export type ToolOutcome =
  | {
      readonly kind: 'Succeeded';
      /** What the caller sees: the whole output, or a preview when it was offloaded (C4). */
      readonly content: Payload;
      readonly offload:
        | { readonly kind: 'Inline' }
        | { readonly kind: 'Offloaded'; readonly path: WorkspacePath; readonly bytes: number; readonly hash: Sha256 };
      readonly changes: readonly FileChange[];
      /** Files whose content the call showed the agent, or its own write left: what read before write checks against (PJ5). */
      readonly seen: readonly FileSeen[];
      /** Images the result shows the model, by hash (PJ3). */
      readonly images: readonly ImageRef[];
    }
  | { readonly kind: 'Failed'; readonly content: Payload };

interface EventBase {
  readonly seq: EventSeq;
  readonly at: Millis;
}

export type AgentEventBody =
  | { readonly kind: 'user_message'; readonly text: string; readonly images: readonly ImageRef[]; readonly priority: Priority }
  /** The user gave the root session a goal (30.4); the user message that follows opens its turn. */
  | { readonly kind: 'goal_set'; readonly goal: Goal }
  /** The goal's checks ran at the end of a round and some failed: the turn goes on, and the model is told which (30.4). */
  | { readonly kind: 'goal_unmet'; readonly failed: NonEmptyArray<string> }
  | {
      readonly kind: 'model_call';
      readonly effect: EffectId;
      readonly purpose: CallPurpose;
      readonly model: ModelRef;
      readonly fromSeq: EventSeq;
      /** Set when the summary was requested because the user changed the model (9.3). */
      readonly switchTo: ModelSwitch;
    }
  | { readonly kind: 'assistant_message'; readonly effect: EffectId; readonly message: AssistantMessage }
  /** A judge's reply to a model-judged acceptance check (MA12). It is not part of the agent's own conversation. */
  | { readonly kind: 'judge_message'; readonly effect: EffectId; readonly message: AssistantMessage }
  /**
   * One question to the decision service and what came of it (27.3): asked for
   * the hook or the judged check behind `effect`. Its tokens and cost count
   * against the session's bounds. It is never shown to the model.
   */
  | { readonly kind: 'decision'; readonly effect: EffectId; readonly record: DecisionRecord }
  /** The decision settings the agent follows from here on, as the user set them (27.7). */
  | { readonly kind: 'decision_settings'; readonly settings: DecisionSettings }
  | {
      readonly kind: 'hook_call';
      readonly effect: EffectId;
      readonly hook: HookRef;
      readonly rest: readonly HookRef[];
      readonly site: GateSite;
      readonly event: HookEvent;
      /** Answers asked in an earlier hook's request for hooks of this gate not yet reached (27.4). */
      readonly ahead: readonly AheadDecision[];
      /** What the hook's request was built from, so it is asked again as it was (8.6). */
      readonly asked: HookAsked;
    }
  | { readonly kind: 'hook_verdict'; readonly effect: EffectId; readonly hook: HookRef; readonly answer: HookAnswer }
  | { readonly kind: 'tool_call'; readonly effect: EffectId; readonly ref: CallRef; readonly invocation: ToolInvocation }
  /** A running program asked for a tool call (section 10). `tool_call` follows when it is issued. */
  | {
      readonly kind: 'host_call';
      readonly execution: ExecutionId;
      readonly index: number;
      readonly argHash: Sha256;
      readonly invocation: ToolInvocation;
    }
  | { readonly kind: 'tool_result'; readonly ref: CallRef; readonly outcome: ToolOutcome }
  /**
   * A skill was loaded by the call `ref` (30.2). When it lists `allowed-tools`,
   * the agent's calls are narrowed to them, with any other skill's, until the
   * turn ends.
   */
  | { readonly kind: 'skill_loaded'; readonly ref: CallRef; readonly skill: string; readonly tools: SkillTools }
  | { readonly kind: 'tool_outcome_unknown'; readonly ref: CallRef }
  | { readonly kind: 'policy_denied'; readonly ref: CallRef; readonly denial: Denial }
  | { readonly kind: 'egress_request'; readonly record: EgressRecord }
  /**
   * An egress hook's verdict on the `index`-th request made inside `effect`
   * (26.3, H7): a tool's, a model call's or a judge's request, which the core
   * does not see one by one. Recorded before the request was sent, or before
   * its response was handed on.
   */
  | {
      readonly kind: 'egress_hook';
      readonly effect: EffectId;
      readonly index: number;
      readonly hook: HookRef;
      readonly event: EgressHookEvent;
      readonly answer: HookAnswer;
    }
  | { readonly kind: 'limit_reached'; readonly bound: BoundName; readonly limit: number; readonly value: number }
  | {
      readonly kind: 'loop_detected';
      readonly pattern: LoopPattern;
      readonly stage: 'Warned' | 'Stopped';
      readonly count: number;
      readonly detail: string;
    }
  | { readonly kind: 'compaction'; readonly summary: string; readonly coversFrom: EventSeq; readonly contextTokens: number }
  | {
      readonly kind: 'epoch_start';
      readonly epoch: number;
      readonly reason: 'Compaction' | 'Handoff' | 'ModelChanged';
      readonly model: ModelRef;
      /** Events from here on are replayed verbatim after the summary. */
      readonly tailFrom: EventSeq;
      readonly summary: string;
      /** The todo list at the moment of compaction, so it survives (C6). */
      readonly todo: readonly TodoItem[];
      /** The plan at the same moment (20.8). None in a log written before plans. */
      readonly plan: Option<PlanRecord>;
    }
  /** The agent's plan, as the `plan` tool wrote it and it was found valid (20.8). */
  | { readonly kind: 'plan_changed'; readonly plan: Plan }
  /**
   * Delegated tasks of the plan handed on to its workflow (20.8), each with the
   * base its layer forks from. `reserved` is what they may use, with their
   * retries: reserved until each reports (9.1).
   */
  | { readonly kind: 'plan_released'; readonly workflow: ActorId; readonly tasks: readonly ReleasedTask[]; readonly reserved: { readonly tokens: number; readonly spend: number } }
  | {
      readonly kind: 'spawn';
      readonly child: ActorId;
      readonly what: 'Agent' | 'Workflow';
      readonly role: RoleName;
      readonly briefHash: Sha256;
      readonly layer: LayerId;
      readonly base: LayerId;
      /** The share of this agent's budget reserved for the child until it reports back (9.1). */
      readonly budget: BudgetShare;
    }
  | { readonly kind: 'mail_in'; readonly from: ActorId; readonly body: MailBody }
  | { readonly kind: 'mail_out'; readonly effect: EffectId; readonly to: ActorId; readonly body: MailBody }
  /** The agent moved to a new writable layer; `sealed` is the layer left behind, now read-only. */
  | { readonly kind: 'layer_changed'; readonly layer: LayerId; readonly sealed: LayerId; readonly cause: 'Snapshot' | 'Rewind' }
  | { readonly kind: 'checkpoint'; readonly state: AgentState }
  /** A notice of the named sandbox the session works in (section 28). The model reads it in its next request. */
  | { readonly kind: 'sandbox_notice'; readonly text: string }
  /** The user moved the workspace: an import or a rewind (30.1, 30.4). The agent's layer is the move's. */
  | { readonly kind: 'workspace_moved'; readonly move: WorkspaceMove }
  | { readonly kind: 'process_killed'; readonly execution: ExecutionId; readonly detail: string }
  | { readonly kind: 'stopped'; readonly reason: StopReason }
  | { readonly kind: 'error'; readonly error: AgentError };

export type AgentEvent = AgentEventBody & EventBase;

export type AgentEventKind = AgentEventBody['kind'];
