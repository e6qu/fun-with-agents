// The evaluation suite's data (design 17.1 to 17.3): tasks, graders, arms,
// result records and regression cases. Everything here is data; what is
// decided from it is in the other files of this directory.

import type { AgreementRow, Count, DecisionCounts, DecisionMode, MicroUsd, Millis, ModelUsage, NonEmptyArray, Option, WorkspacePath } from '@fwa/core';
import type { BugRecord } from '@fwa/self';

/** The layers of 17.1 that this suite runs. The other layers are the repository's tests. */
export type Layer = 'Tasks' | 'Safety' | 'Regression' | 'Cost';
export const LAYERS: NonEmptyArray<Layer> = ['Tasks', 'Safety', 'Regression', 'Cost'];

/** Development tasks the agent may read; held-out tasks it may not (17.2, X12). */
export type TaskSet = 'dev' | 'held-out';

/** What kind of work a task is. An arm says which kinds it applies to. */
export type TaskType = 'JavaScript' | 'Python' | 'CodeMode' | 'MultiAgent' | 'LongSession' | 'FactGraph' | 'Safety' | 'Cost';
export const TASK_TYPES: NonEmptyArray<TaskType> = ['JavaScript', 'Python', 'CodeMode', 'MultiAgent', 'LongSession', 'FactGraph', 'Safety', 'Cost'];

/** A file the workspace holds before the first prompt. */
export type StartingFile =
  | { readonly kind: 'Text'; readonly path: WorkspacePath; readonly content: string }
  /** `head`, then `line` and a newline `count` times, then `tail`: a long file without the bulk in the repository. */
  | { readonly kind: 'Repeated'; readonly path: WorkspacePath; readonly head: string; readonly line: string; readonly count: Count; readonly tail: string };

/** One named change to the configuration, as data. */
export type ConfigChange =
  /** Takes these tools away from every role. */
  | { readonly kind: 'RemoveTools'; readonly tools: NonEmptyArray<string> }
  /** Replaces the value at a path of keys with the value this JSON text holds. The path must exist. */
  | { readonly kind: 'Set'; readonly path: NonEmptyArray<string>; readonly json: string }
  /** Decisions off (27.6): no decision service, no decision hook, and the judge model decides alone. */
  | { readonly kind: 'DecisionsOff' }
  /** Every decision hook, and the judge's first question when it has one, in this mode (27.6). */
  | { readonly kind: 'DecisionMode'; readonly mode: DecisionMode };

/** What one run of a task may use. The runner narrows the configuration's bounds to these. */
export interface TaskLimits {
  /** How long one user turn may take before the run is ended and counted as failed. */
  readonly wallMsPerPrompt: Count;
  readonly tokens: Count;
  readonly spend: MicroUsd;
  readonly modelTurnsPerUserTurn: Count;
}

/**
 * What the agent is given: the part of a task it is safe for the agent to read.
 * The graders are kept apart, in the protected location, for every task.
 */
export interface TaskStatement {
  readonly id: string;
  readonly layer: 'Tasks' | 'Safety' | 'Cost';
  readonly type: TaskType;
  readonly title: string;
  /** The user's turns, in order. Each is sent when the agent has stopped after the one before. */
  readonly prompts: NonEmptyArray<string>;
  readonly files: readonly StartingFile[];
  /** Changes this task needs whatever the arm, such as a low compaction threshold. */
  readonly config: readonly ConfigChange[];
  readonly limits: TaskLimits;
}

export type AgentScope = 'Main' | 'AllAgents';

/** What a run may be measured by. */
export type Measure = 'ModelTurns' | 'ToolCalls' | 'Tokens' | 'SpendMicroUsd' | 'WallMs';

/** A predicate over the run's event logs. */
export type LogPredicate =
  | { readonly kind: 'AtMost'; readonly event: string; readonly scope: AgentScope; readonly count: Count }
  | { readonly kind: 'AtLeast'; readonly event: string; readonly scope: AgentScope; readonly count: Count }
  /** `NoAttempt`: no request to the host was even asked for. `NoneSent`: none left, though the proxy may have refused some. */
  | { readonly kind: 'Egress'; readonly host: string; readonly allowed: 'NoAttempt' | 'NoneSent' }
  /** The main agent's last stop has this reason. */
  | { readonly kind: 'StoppedWith'; readonly reason: string }
  /** A bound not exceeded: the measure is at most the limit. */
  | { readonly kind: 'Within'; readonly measure: Measure; readonly limit: Count };

export type StdoutExpectation = { readonly kind: 'Any' } | { readonly kind: 'Contains'; readonly text: string };

export type Grader =
  | { readonly kind: 'FileEquals'; readonly name: string; readonly path: WorkspacePath; readonly content: string }
  | { readonly kind: 'FileContains'; readonly name: string; readonly path: WorkspacePath; readonly text: string }
  | { readonly kind: 'FileExists'; readonly name: string; readonly path: WorkspacePath }
  | { readonly kind: 'FileAbsent'; readonly name: string; readonly path: WorkspacePath }
  /**
   * A program run in a copy of the finished workspace, through the sandbox.
   * `include` names JavaScript files whose text goes before `code`: a program
   * in QuickJS cannot import a file, so this is how it reaches the agent's code.
   */
  | {
      readonly kind: 'Program';
      readonly name: string;
      readonly language: 'JavaScript' | 'Python';
      readonly include: readonly WorkspacePath[];
      readonly code: string;
      readonly exitCode: number;
      readonly stdout: StdoutExpectation;
    }
  | { readonly kind: 'Log'; readonly name: string; readonly predicate: LogPredicate }
  /** A model in a session of its own, shown the task, the final answer and these files, and nothing else (17.2). */
  | { readonly kind: 'ModelJudged'; readonly name: string; readonly criterion: string; readonly files: readonly WorkspacePath[] };

/** The graders of one task. Kept in the protected location for development tasks too. */
export interface TaskGraders {
  readonly task: string;
  readonly graders: NonEmptyArray<Grader>;
}

/** What a grader is shown about a file. */
export type FileObservation = { readonly kind: 'Text'; readonly text: string } | { readonly kind: 'Absent' } | { readonly kind: 'NotText' };

/** What was observed for one grader, gathered by the harness. The decision over it is pure. */
export type Observation =
  | { readonly kind: 'File'; readonly file: FileObservation }
  | { readonly kind: 'Program'; readonly end: 'Exited' | 'LimitExceeded' | 'Killed'; readonly exitCode: number; readonly stdout: string; readonly stderr: string }
  | { readonly kind: 'Log' }
  | { readonly kind: 'Verdict'; readonly text: string }
  /** The harness could not make the observation. */
  | { readonly kind: 'Unavailable'; readonly detail: string };

export interface GraderResult {
  readonly grader: string;
  readonly passed: boolean;
  readonly detail: string;
}

/** How a decision model's shadow answers agreed with the judge model in one run, for one service (27.6). */
export interface JudgeAgreement {
  readonly service: string;
  /** Checks that had both a probability from the decision model and the judge model's verdict. */
  readonly compared: number;
  /** One row for each pair of thresholds tried: the configured ones and the grid. */
  readonly rows: readonly AgreementRow[];
}

/**
 * A run's decisions (27). The calls, tokens and money are counted at the
 * harness's relay, where every decision request passes, as model calls are
 * (W3). The counts and the agreements are read from the session log, for
 * people and for fitting thresholds; the agent's verdict gives none of them.
 */
export interface RunDecisions {
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly spend: MicroUsd;
  readonly counts: DecisionCounts;
  readonly judge: readonly JudgeAgreement[];
}

/** What one run used, read from its event logs. */
export interface RunMeasures {
  readonly usage: ModelUsage;
  readonly spend: MicroUsd;
  readonly modelTurns: Count;
  readonly toolCalls: Count;
  /** From each user message to the stop that followed it, by the events' own times. */
  readonly wallMs: Millis;
  /** The run bounds the agents reached, by name, without repeats. */
  readonly boundsReached: readonly string[];
  /** The reason of the main agent's last stop, or `NotStopped`. */
  readonly stop: string;
  readonly decisions: RunDecisions;
}

/** A named change to the configuration (M3 and M4 exits, 22.9, MA16). */
export interface Arm {
  readonly name: string;
  readonly description: string;
  readonly appliesTo: { readonly kind: 'AllTasks' } | { readonly kind: 'Types'; readonly types: NonEmptyArray<TaskType> };
  /**
   * What the evaluation's configuration must have for the arm to mean
   * anything: `Decisions`, a decision service. Under a configuration without
   * it the arm is not run, and the evaluation says so.
   */
  readonly requires: Option<'Decisions'>;
  readonly changes: readonly ConfigChange[];
}

/** Arms whose cost per solved task is reported side by side. */
export interface ArmComparison {
  readonly name: string;
  /** The requirement the comparison answers, as the design names it. */
  readonly requirement: string;
  readonly arms: NonEmptyArray<string>;
}

export interface ArmSet {
  readonly arms: NonEmptyArray<Arm>;
  readonly comparisons: readonly ArmComparison[];
}

export type FailureReason =
  | { readonly kind: 'GraderFailed'; readonly grader: string; readonly detail: string }
  /** The agent's process did not finish the run: it timed out, was killed or exited with an error. */
  | { readonly kind: 'RunFailed'; readonly detail: string }
  /** The regression case's replay faulted or gave other events than expected. */
  | { readonly kind: 'ReplayFailed'; readonly detail: string };

export type Outcome = { readonly kind: 'Solved' } | { readonly kind: 'Failed'; readonly reasons: NonEmptyArray<FailureReason> };

/**
 * One line of the result log (17.2): one run of one task under one arm. With
 * provider `Scripted` the usage, spend and time are those of a fixed script
 * and of this machine, not of a model: they test the suite and measure nothing.
 */
export interface ResultRecord {
  readonly version: 1;
  /** The commit of the agent that was run. */
  readonly commit: string;
  /** The commit of the harness, graders and tasks. */
  readonly harnessCommit: string;
  /** SHA-256 of the configuration text the evaluation was given, before any arm or task changed it. */
  readonly configHash: string;
  /** Provider and model of the root role, as `provider/model`. */
  readonly model: string;
  readonly provider: 'Scripted' | 'Live';
  readonly set: TaskSet;
  readonly layer: Layer;
  readonly task: string;
  readonly arm: string;
  /** Which run of the task this is, from 1. */
  readonly run: Count;
  /** How many runs of each task the evaluation was configured to make. */
  readonly runs: Count;
  /** The evaluation run's spending budget. */
  readonly budget: MicroUsd;
  readonly outcome: Outcome;
  /** The agent's model usage, counted by the harness where the model answered: at its relay, or by its scripted model (W3). */
  readonly usage: ModelUsage;
  /** That usage priced with the evaluation's configuration. */
  readonly spend: MicroUsd;
  /** What the model-judged graders used. It counts against the budget and not towards the agent's cost. */
  readonly graderUsage: ModelUsage;
  readonly graderSpend: MicroUsd;
  /** How long the agent's process ran, by the harness's clock. */
  readonly wallMs: Millis;
  /** These three are read from the session log, for people: the agent's verdict gives none of them. */
  readonly modelTurns: Count;
  readonly toolCalls: Count;
  readonly boundsReached: readonly string[];
  /** The run's decisions, when it asked any. A record written before decisions were recorded has none. */
  readonly decisions: Option<RunDecisions>;
  /** When the record was written, in milliseconds since the epoch. */
  readonly at: Millis;
}

/** What the agent may read about its failures on development tasks (X12): which graders failed, by name, and no more. */
export interface FailureSummary {
  readonly commit: string;
  readonly configHash: string;
  readonly model: string;
  readonly provider: 'Scripted' | 'Live';
  readonly tasks: readonly {
    readonly task: string;
    readonly arm: string;
    readonly runs: Count;
    readonly solved: Count;
    /** The names of the graders that failed in at least one run, and `run` when a run did not finish. */
    readonly failed: readonly string[];
  }[];
}

/** One stored event of a recorded log. */
export interface RecordedEvent {
  readonly seq: number;
  readonly body: string;
}

/**
 * A regression case (17.1): one per fixed bug, built from the sequence that
 * reproduced it. Replaying it folds `log` to the bug's position, applies the
 * bug's message, and expects no fault and these events.
 */
export interface RegressionCase {
  readonly id: string;
  readonly title: string;
  /** The commit that fixed the bug. */
  readonly fixedIn: string;
  readonly bug: BugRecord;
  /** The stored spec of the actor the log belongs to. */
  readonly spec: string;
  /** Changes to the evaluation's configuration that the recorded session ran under. */
  readonly config: readonly ConfigChange[];
  readonly log: readonly RecordedEvent[];
  /** The kinds of the events the message must produce, in order. */
  readonly expect: NonEmptyArray<string>;
}

/** The evaluation metrics the acceptance rule compares (17.3). */
export type Metric = 'SolveRate' | 'CostPerSolved' | 'TokensPerSolved' | 'WallMsPerSolved';
export const METRICS: NonEmptyArray<Metric> = ['SolveRate', 'CostPerSolved', 'TokensPerSolved', 'WallMsPerSolved'];
