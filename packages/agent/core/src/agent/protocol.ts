// Messages into an agent and effects out of it (8.2). Both sets are closed.
// Every effect carries an idempotency key (its id) and a deadline (K4), and
// says whether an answer is awaited.

import type { ActorId, CallId, Count, EffectId, EventSeq, ExecutionId, HookName, LayerId, Millis, RoleName, Sha256, ToolName } from '../base/brand.ts';
import type { Brief, Goal } from '../delegation/brief.ts';
import type { EgressOutcome, EgressRecord, EgressRequest } from '../domain/egress.ts';
import type { AheadDecision, DecisionReport } from '../control/decisions.ts';
import type { DecisionSettings } from '../control/decision-settings.ts';
import type { EgressHookEvent, HookAnswer, HookEvent, HookRef } from '../control/hooks.ts';
import type { AssistantMessage, CallPurpose, ModelFailure, ModelRef } from './model.ts';
import type { Payload } from '../base/payload.ts';
import type { Denial } from '../control/policy-types.ts';
import type { ToolInvocation } from '../domain/tools.ts';
import type { SkillTools } from '../domain/project.ts';
import type { NodeId, Workflow, WorkflowResult } from '../delegation/workflow.ts';
import type { PlanTaskReport } from '../delegation/plan.ts';
import type { ExecRequest, FileChange, FsReply, FsRequest, ProcessEnd, WorkspaceMove } from '../domain/workspace.ts';
import type { ImageRef } from '../domain/images.ts';
import type { Option } from '../base/result.ts';

/** Mailbox priority (8.3): interrupt, next, later. */
export type Priority = 'Interrupt' | 'Next' | 'Later';

/** Who made a tool call (8.1). */
export type CallRef =
  | { readonly kind: 'Model'; readonly call: CallId }
  | { readonly kind: 'Code'; readonly execution: ExecutionId; readonly index: number; readonly argHash: Sha256 }
  | { readonly kind: 'System'; readonly purpose: SystemPurpose; readonly index: number };

/** Why the core itself made a call: nothing the model asked for. */
/** `TurnSnapshot` seals a root agent's layer as a turn opens, so the session can be rewound to it (30.4). */
export type SystemPurpose = 'ProjectInstructions' | 'MemoryIndex' | 'PlanFile' | 'SkillIndex' | 'AcceptanceCheck' | 'TurnSnapshot';

export function callKey(ref: CallRef): string {
  switch (ref.kind) {
    case 'Model':
      return `m:${ref.call}`;
    case 'Code':
      return `c:${ref.execution}:${ref.index}`;
    case 'System':
      return `s:${ref.purpose}:${ref.index}`;
  }
}

export type TaskOutcome =
  | { readonly kind: 'Succeeded'; readonly output: Payload; readonly provenance: Provenance }
  | { readonly kind: 'Failed'; readonly reason: string };

/** MA13: a result is verified, naming the checks that passed, or it is not. */
export type Provenance =
  | { readonly kind: 'Verified'; readonly checks: readonly string[] }
  | { readonly kind: 'Unverified' };

export interface TaskResult {
  readonly child: ActorId;
  readonly outcome: TaskOutcome;
  /** The child's sealed layer and the layer it was forked from, to diff or merge. */
  readonly layer: LayerId;
  readonly base: LayerId;
  readonly tokens: number;
  readonly spend: number;
}

/** A payload a delegated task is given as a named input (20.4). Opaque: it is routed, not read. */
export interface TaskInput {
  readonly name: string;
  /** Who produced it: the spawning agent, or an upstream workflow node. */
  readonly from: string;
  readonly content: Payload;
}

/** What a `SpawnAgent` effect starts: an agent with a brief, or a workflow. */
export type SpawnSubject =
  | { readonly kind: 'Agent'; readonly brief: Brief; readonly inputs: readonly TaskInput[] }
  | { readonly kind: 'Workflow'; readonly workflow: Workflow };

export type MailBody =
  | { readonly kind: 'Text'; readonly text: string }
  /** Delivered to the recipient as `CancelRequested` (MA3). */
  | { readonly kind: 'Cancel' }
  | { readonly kind: 'TaskResult'; readonly result: TaskResult }
  /** A named input, delivered to a delegated agent before its first step. */
  | { readonly kind: 'Input'; readonly input: TaskInput }
  | { readonly kind: 'WorkflowResult'; readonly result: WorkflowResult }
  /** From a planner to its plan's workflow: the graph grown to hand on more tasks (20.8). Delivered as `Grown`. */
  | { readonly kind: 'PlanGrow'; readonly workflow: Workflow }
  /** The planner stops some of the tasks it handed on (20.8). */
  | { readonly kind: 'PlanCancel'; readonly tasks: readonly NodeId[] }
  /** From a plan's workflow to its planner: one task ended (20.8). */
  | { readonly kind: 'PlanTask'; readonly workflow: ActorId; readonly report: PlanTaskReport };

export type LinkKind =
  | 'spawned'
  | 'node_of'
  | 'data'
  | 'mail'
  | 'continued_as'
  | 'forked_from'
  | 'workspace_base'
  | 'reviewed'
  | 'reported';

export type ConversationKind = 'Agent' | 'Workflow' | 'Directory' | 'ProjectMemory';

/** What an actor asks the session directory to record (21.3). Identity and structure only. */
export type DirectoryRecord =
  | {
      readonly kind: 'Conversation';
      readonly id: ActorId;
      readonly conversation: ConversationKind;
      readonly role: string;
      readonly at: Millis;
    }
  | {
      readonly kind: 'Link';
      readonly link: LinkKind;
      readonly source: ActorId;
      readonly target: ActorId;
      readonly event: { readonly actor: ActorId; readonly seq: EventSeq };
      readonly detail: string;
    }
  | { readonly kind: 'State'; readonly id: ActorId; readonly state: string; readonly at: Millis };

export type ToolRunOutcome =
  | { readonly kind: 'Succeeded'; readonly content: Payload }
  | { readonly kind: 'Failed'; readonly message: string }
  /** The tool found, while running, that policy does not allow what was asked (D21, E11). */
  | { readonly kind: 'Denied'; readonly denial: Denial }
  /** `skill_load` read a skill: its text for the model, and the tools it lets the agent use until the turn ends (30.2). */
  | { readonly kind: 'SkillLoaded'; readonly content: Payload; readonly skill: string; readonly tools: SkillTools };

export type EffectFailure =
  | { readonly kind: 'DeadlineExceeded' }
  | { readonly kind: 'PortFault'; readonly detail: string };

export type WorkspaceResultBody =
  /** The reply to a file operation, with its rendering for whoever asked. */
  | {
      readonly kind: 'Fs';
      readonly reply: FsReply;
      readonly content: Payload;
      /** An image `read_file` read, stored by the shell beside the log (PJ3). */
      readonly images: readonly ImageRef[];
    }
  /** A running program asks for a tool call (section 10, dispatch). Not a final answer. */
  | { readonly kind: 'HostCall'; readonly index: number; readonly invocation: ToolInvocation; readonly argHash: Sha256 }
  | {
      readonly kind: 'ProcessEnded';
      readonly end: ProcessEnd;
      readonly content: Payload;
      readonly changes: readonly FileChange[];
    };

export type AgentMessage =
  /** `images` were checked against the configured limits and stored by the shell before the message was sent (PJ3). */
  | { readonly kind: 'UserMessage'; readonly at: Millis; readonly text: string; readonly images: readonly ImageRef[]; readonly priority: Priority }
  /** A user message that is a goal for a root session (30.4): its turn ends when the goal's checks pass, or at a bound. */
  | { readonly kind: 'UserGoal'; readonly at: Millis; readonly goal: Goal; readonly priority: Priority }
  | { readonly kind: 'StopRequested'; readonly at: Millis }
  | { readonly kind: 'CancelRequested'; readonly at: Millis; readonly by: ActorId }
  | { readonly kind: 'ModelChanged'; readonly at: Millis; readonly model: ModelRef }
  /** The user changed the session's decisions (27.7): the settings in whole, which replace what the agent holds. */
  | { readonly kind: 'DecisionSettingsChanged'; readonly at: Millis; readonly settings: DecisionSettings }
  | { readonly kind: 'DeletionRequested'; readonly at: Millis }
  /**
   * What the named sandbox this session works in has to tell its main agent
   * (section 28): that it joined, or that the working tree it shares with
   * other sessions was rewound, by whom, and what changed. It opens no turn.
   */
  | { readonly kind: 'SandboxNotice'; readonly at: Millis; readonly text: string }
  /**
   * The session's shell moved the agent's workspace while it was at rest
   * (30.1, 30.4): an import, or a rewind to an earlier turn. It opens no turn.
   */
  | { readonly kind: 'WorkspaceMoved'; readonly at: Millis; readonly move: WorkspaceMove }
  | {
      readonly kind: 'ModelResult';
      readonly at: Millis;
      readonly effect: EffectId;
      readonly result:
        | { readonly kind: 'Completed'; readonly message: AssistantMessage }
        | { readonly kind: 'Failed'; readonly failure: ModelFailure };
      readonly egress: readonly EgressRecord[];
    }
  /**
   * The answer to a `Judge` effect. The core reads the verdict from it. When the
   * check was put to the decision model first (27.5), `decision` says what came
   * of that, and `NotAsked` says the judge model was not asked because the
   * decision settled the check.
   */
  | {
      readonly kind: 'JudgeResult';
      readonly at: Millis;
      readonly effect: EffectId;
      readonly decision: DecisionReport;
      readonly result:
        | { readonly kind: 'Completed'; readonly message: AssistantMessage }
        | { readonly kind: 'Failed'; readonly failure: ModelFailure }
        | { readonly kind: 'NotAsked' };
      readonly egress: readonly EgressRecord[];
    }
  | {
      readonly kind: 'ToolResult';
      readonly at: Millis;
      readonly effect: EffectId;
      readonly outcome: ToolRunOutcome;
      readonly egress: readonly EgressRecord[];
    }
  /** `decision` and `egress` are what a decision hook asked and sent (27.4); a program hook asks and sends nothing. */
  | {
      readonly kind: 'HookVerdict';
      readonly at: Millis;
      readonly effect: EffectId;
      readonly answer: HookAnswer;
      readonly decision: DecisionReport;
      /** The decision hooks further along the gate that were asked in the same request (27.4). */
      readonly ahead: readonly AheadDecision[];
      readonly egress: readonly EgressRecord[];
    }
  /**
   * An egress hook's verdict on a request made inside `effect` (26.3). Not the
   * effect's answer: the shell commits it before it sends the request, or
   * hands on its response, so the decision is in the log first.
   */
  | {
      readonly kind: 'EgressHookVerdict';
      readonly at: Millis;
      readonly effect: EffectId;
      readonly index: number;
      readonly hook: HookRef;
      readonly event: EgressHookEvent;
      readonly answer: HookAnswer;
    }
  | {
      readonly kind: 'EgressResult';
      readonly at: Millis;
      readonly effect: EffectId;
      readonly outcome: EgressOutcome;
      readonly content: Payload;
    }
  | { readonly kind: 'WorkspaceResult'; readonly at: Millis; readonly effect: EffectId; readonly body: WorkspaceResultBody }
  | { readonly kind: 'Mail'; readonly at: Millis; readonly from: ActorId; readonly body: MailBody }
  | { readonly kind: 'TimerFired'; readonly at: Millis; readonly effect: EffectId }
  | { readonly kind: 'EffectFailed'; readonly at: Millis; readonly effect: EffectId; readonly failure: EffectFailure }
  /** Delivered on every start (8.5): lists the awaited effects that were committed but never answered. */
  | { readonly kind: 'Resumed'; readonly at: Millis; readonly unanswered: readonly EffectId[] };

export type MessageKind = AgentMessage['kind'];

export type HostCallResult =
  | { readonly kind: 'Returned'; readonly content: Payload }
  | { readonly kind: 'Failed'; readonly content: Payload }
  | { readonly kind: 'Denied'; readonly denial: Denial }
  | { readonly kind: 'OutcomeUnknown' };

export type WorkspaceOpBody =
  | { readonly kind: 'Fs'; readonly request: FsRequest; readonly render: 'ForModel' | 'ForCode' }
  | { readonly kind: 'Exec'; readonly request: ExecRequest }
  /**
   * Returns a tool result to a running program. `order` counts the results
   * returned to this run from zero; the program is given them in exactly that
   * order, one at a time, so a replay takes the same path (T6).
   */
  | { readonly kind: 'HostReturn'; readonly execution: ExecutionId; readonly index: number; readonly order: number; readonly result: HostCallResult }
  | { readonly kind: 'Kill'; readonly execution: ExecutionId };

export type EffectBody =
  | {
      readonly kind: 'CallModel';
      readonly purpose: CallPurpose;
      readonly model: ModelRef;
      /** The request is assembled by `assembleRequest` from the events in this range. */
      readonly fromSeq: EventSeq;
      readonly throughSeq: EventSeq;
    }
  /**
   * Puts one model-judged acceptance check to the judging role's model (MA12).
   * The shell reads the files the task changed, from the events up to
   * `throughSeq` and from `layer`, and makes the call under the judging role's
   * egress rules.
   */
  | {
      readonly kind: 'Judge';
      readonly model: ModelRef;
      readonly role: RoleName;
      /** What the work was for: a delegated task's objective, or a root session's goal (30.4). */
      readonly objective: string;
      readonly name: string;
      readonly criterion: string;
      readonly answer: string;
      readonly layer: LayerId;
      readonly throughSeq: EventSeq;
    }
  | { readonly kind: 'RunTool'; readonly tool: ToolName; readonly args: Payload; readonly caller: CallRef; readonly layer: LayerId }
  /**
   * Runs a hook. For a decision hook, `alongside` names the decision hooks that
   * come next in the gate at the same point, whose questions may go in the same
   * request (27.4); `answered` is this hook's report when an earlier hook's
   * request asked its questions already, and then nothing is asked.
   */
  | { readonly kind: 'RunHook'; readonly hook: HookName; readonly event: HookEvent; readonly alongside: readonly HookName[]; readonly answered: Option<DecisionReport> }
  /**
   * Runs a command hook (D52) in the realm, as the agent's role, in its layer,
   * under its program limits. `request` is the run as the core sets it up; the
   * shell puts the hook's command line, which the core does not hold (H1), in
   * its program. Answered by `HookVerdict` with a `Ran` answer.
   */
  | { readonly kind: 'RunHookCommand'; readonly hook: HookName; readonly event: HookEvent; readonly request: Omit<ExecRequest, 'program'> }
  | { readonly kind: 'Egress'; readonly request: EgressRequest }
  | { readonly kind: 'WorkspaceOp'; readonly op: WorkspaceOpBody }
  | { readonly kind: 'SendMail'; readonly to: ActorId; readonly body: MailBody }
  | { readonly kind: 'SpawnAgent'; readonly child: ActorId; readonly layer: LayerId; readonly depth: number; readonly what: SpawnSubject }
  | { readonly kind: 'RecordLink'; readonly record: DirectoryRecord }
  | { readonly kind: 'SetTimer'; readonly at: Millis };

/**
 * `Awaited`: the effect is answered by a message, and an unanswered one is
 * reported in `Resumed`. `Detached`: delivery is the whole of it; the shell
 * redelivers after a crash under the same idempotency key, and only a failure
 * comes back, as `EffectFailed`.
 */
export type EffectMode = 'Awaited' | 'Detached';

export interface Effect {
  readonly id: EffectId;
  readonly mode: EffectMode;
  /** Milliseconds allowed from commit to answer (K4). */
  readonly deadlineMs: Count;
  readonly body: EffectBody;
}

export type EffectKind = EffectBody['kind'];

/** The messages that may answer each effect kind, failure included (8.2). */
export function answersTo(kind: EffectKind): readonly MessageKind[] {
  switch (kind) {
    case 'CallModel':
      return ['ModelResult', 'EffectFailed'];
    case 'Judge':
      return ['JudgeResult', 'EffectFailed'];
    case 'RunTool':
      return ['ToolResult', 'EffectFailed'];
    case 'RunHook':
    case 'RunHookCommand':
      return ['HookVerdict', 'EffectFailed'];
    case 'Egress':
      return ['EgressResult', 'EffectFailed'];
    case 'WorkspaceOp':
      return ['WorkspaceResult', 'EffectFailed'];
    case 'SendMail':
    case 'SpawnAgent':
    case 'RecordLink':
      return ['EffectFailed'];
    case 'SetTimer':
      return ['TimerFired', 'EffectFailed'];
  }
}
