// A session: its actors and the performing of their effects through the ports
// (8.3 step 5). Everything here is mechanical. No tool is chosen, no result
// interpreted, and nothing is retried by a different route.

import { ActorId, CONFIGURED_DECISIONS, Count, EventSeq, ExecutionId, JUDGE_QUESTION, absurd, budgetedMode, canResumeAfter, deniedBefore, effectiveDecideFirst, hookActs, hookSubject, probeStep, promptPending, currentRequest, reportOutcome, reportRecords, sameDecisionSettings, checkImage, describeImageRefusal, err, hashBytes, ok, octetPayload, assembleJudgeRequest, assembleRequest, changedFiles, decisionHookAnswer, describeFsError, evidenceText, childParameters, directoryActor, hookDecisionState, judgeDecisionState, judgeStep, makeWorkflow, currentWorkflow, utf8Decode, agentHalt, haltedWorkflowGrowth, nodeAgents, workflowHalt, hiddenPatterns, invocationHash, makeAgent, jsonPayload, MicroUsd, none, programAccess, some, stopExchange, textPayload, toolDefinitions, toolOutcomeFor, usageCost } from '@fwa/core';
import type {
  DecisionHookSpec,
  DecisionMode,
  DecisionOutcome,
  YesNoQuestion,
  YesNoThresholds,
  DecisionSettings,
  HookName,
  InjectedData,
  MailBody,
  TaskResult,
  UnrecordedChild,
  WorkflowEvent,
  WorkflowHaltReason,
  WorkflowMessage,
  WorkflowParameters,
  WorkflowState,
  AgentEvent,
  AgentMessage,
  AgentParameters,
  AgentState,
  AssistantMessage,
  AheadDecision,
  DecisionRecord,
  NonEmptyArray,
  DecisionServiceName,
  DecisionReport,
  DirectoryEvent,
  DirectoryMessage,
  DirectoryState,
  Effect,
  EffectId,
  EgressOutcome,
  EgressRecord,
  ExecRequest,
  FsReply,
  FsRequest,
  HookAnswer,
  ImageMediaType,
  ImageRef,
  Payload,
  HookEvent,
  HookSubject,
  Identity,
  JudgeFile,
  IndexedLanguage,
  LayerId,
  ModelFailure,
  ModelRef,
  ModelRequest,
  Option,
  Goal,
  Priority,
  Result,
  RoleName,
  SessionId,
  Signal,
  SignalAttribute,
  SignalQuery,
  SpanStatus,
  StateMaterial,
  StopReason,
  ToolDefinition,
  ToolInvocation,
  ToolRunOutcome,
  TypecheckTarget,
  TraceContext,
  WorkspacePath,
} from '@fwa/core';
import { client, conformsTo, parseJson, wire } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import { gatedEgress } from '@fwa/egress';
import type { EgressProxy } from '@fwa/egress';
import { coreFaultRecord, evaluationFailureRecord, reportedBug, reportedImprovement, selfRecordCodec } from '@fwa/self';
import type { AutomaticLimit, EvaluationFailureSummary, Reproduction, SelfRecord, SourceEntry } from '@fwa/self';
import { renderFsReplyForCode, renderFsReplyForModel, renderProcessForModel, renderResponseForCode, renderResponseForModel } from '@fwa/tools';
import type { CallContext, DiffHost, FactsPort, GitHost, IndexHost, IndexerRun, InstallHost, NpmHost, ParseContext, ToolHost, ToolRegistry, TypecheckHost } from '@fwa/tools';
import { factErrorCodec, queryOutputCodec } from '@fwa/facts/pure';
import { actorSpec } from './actor-spec.ts';
import { chooseModel, modelOffer } from './model-choice.ts';
import type { ModelOffer } from './model-choice.ts';
import { configShown, eventShown, stateShown } from './self-view.ts';
import { agentParameters, decideFirstThresholds, decisionService, hiddenDecisionSettings, publicConfigJson } from '../config/config.ts';
import type { Config } from '../config/config.ts';
import { applyDecisionChange, decisionsView } from './decision-changes.ts';
import { askYesNos } from '../decisions/ask.ts';
import type { AskTogether, YesNoAsk } from '../decisions/ask.ts';
import type { ActorRecord, Decisions, Hooks, ModelProvider, PackageInstaller, ProcessResult, Store, StoredEvent, Telemetry, Timers, Workspace } from '@fwa/ports';
import type { TraceBook } from '../observability/trace-book.ts';
import { correlation } from '../observability/observer.ts';
import { SessionSignals } from './session-signals.ts';
import type { EffectSpan } from './session-signals.ts';
import { ActorRunner } from './runner.ts';
import { egressHookGate, hasEgressHooks } from './egress-hooks.ts';
import type { EvaluationPort } from '../improve/evaluation.ts';
import { keepRecord, readRecords, recordReport } from '../improve/record-book.ts';
import { createImprovement } from '../improve/service.ts';
import type { Improvement } from '../improve/service.ts';
import type { ImproveHost } from '../improve/tools.ts';
import type { ActorBinding } from './runner.ts';
import { Project } from '../project/project.ts';
import { ownChanges } from '../project/own-diff.ts';
import { Terminals } from '../terminal/terminals.ts';

export type SessionNotice =
  | { readonly kind: 'Event'; readonly actor: ActorId; readonly event: AgentEvent }
  | { readonly kind: 'DirectoryEvent'; readonly event: DirectoryEvent }
  | { readonly kind: 'WorkflowEvent'; readonly actor: ActorId; readonly event: WorkflowEvent }
  /** Streamed model text. Shown to clients, never persisted (8.1). */
  | { readonly kind: 'Delta'; readonly actor: ActorId; readonly text: string }
  | { readonly kind: 'Fault'; readonly actor: ActorId; readonly detail: string };

/**
 * What a tool run by a session is given: the built-in tools' hosts, and the
 * ports an extension tool works through (A5). A tool has nothing else: its
 * outbound requests go through this egress proxy and its programs run in this
 * workspace realm.
 */
export type SessionToolHost = ToolHost &
  IndexHost &
  TypecheckHost &
  InstallHost &
  GitHost &
  NpmHost &
  ImproveHost &
  DiffHost & {
    readonly workspace: Workspace;
    readonly config: Config;
  };

export interface SessionDeps {
  readonly config: Config;
  readonly identity: Identity;
  readonly session: SessionId;
  readonly store: Store;
  readonly timers: Timers;
  readonly telemetry: Telemetry;
  /** Which span each effect in flight runs in, for what sends requests on its behalf (OB2). */
  readonly traces: TraceBook;
  readonly workspace: Workspace;
  readonly hooks: Hooks;
  /**
   * The decision services (27.2), one port for each the configuration names,
   * under its name. Empty when `decisions` is "Off": the configuration then has
   * no decision point to ask one.
   */
  readonly decisions: ReadonlyMap<DecisionServiceName, Decisions>;
  readonly egress: EgressProxy;
  readonly providers: readonly ModelProvider[];
  readonly tools: ToolRegistry<SessionToolHost>;
  /**
   * The tools a program's `tools` object offers (section 10). The realm is
   * untrusted, and a program that leaves its interpreter can ask for any tool
   * by name on the realm's channel: a call for one not named here is refused.
   */
  readonly callableFromCode: readonly string[];
  /** Installs Python packages for the `install` tool (S10). */
  readonly packages: PackageInstaller;
  /** The project memory (D31): on the agent side, never in the sandbox. */
  readonly facts: FactsPort;
  /** The self-manifest in brief, as JSON text; the whole of it is in `/self/manifest.json` (X1, X4). */
  readonly manifest: string;
  /** The agent's own source as the manifest lists it (X2): what a proposal is checked out from and compared against. */
  readonly sources: readonly SourceEntry[];
  /** Where a proposal's evaluation evidence comes from (17.3). Required when `selfImprovement.mode` is `propose`. */
  readonly evaluation: Option<EvaluationPort>;
  /** The writable layer a new session's main agent starts in. */
  readonly initialLayer: LayerId;
  readonly notify: (notice: SessionNotice) => void;
}

/** What a viewer of an agent's files may ask of its workspace (21.4): nothing that writes. */
export type WorkspaceView =
  | { readonly kind: 'List'; readonly path: WorkspacePath }
  | { readonly kind: 'Read'; readonly path: WorkspacePath; readonly offset: number; readonly length: number };

function count(value: number): Count {
  if (Count.is(value)) return value;
  throw new Error(`not a count: ${String(value)}`);
}

/** A record a user asks the session to keep (18.1), as the client protocol carries it. */
export type UserRecord = client.RecordRequest;

/** What became of a record handed to the session. */
export interface RecordReceipt {
  readonly id: string;
  /** False when the same record was already held: it was counted, not stored again. */
  readonly stored: boolean;
}

function actorId(text: string): ActorId {
  if (ActorId.is(text)) return text;
  throw new Error(`not an actor id: ${text}`);
}

export const MAIN_AGENT = actorId('main');
export const DIRECTORY = actorId('directory');

/** As many metric points as `self_metrics` sums at once. */
const METRIC_READ = 100_000;

/** A decision hook to ask, with the mode its budget for the user turn leaves it (27.4). */
interface HookAsk {
  readonly spec: DecisionHookSpec;
  readonly mode: DecisionMode;
  readonly budget: 'Within' | 'Spent';
}

function priorityOfAgentMessage(message: AgentMessage): Priority {
  switch (message.kind) {
    case 'UserMessage':
    case 'UserGoal':
      return message.priority;
    case 'StopRequested':
    case 'CancelRequested':
    case 'DeletionRequested':
    case 'Resumed':
      return 'Interrupt';
    case 'ModelChanged':
      return 'Later';
    case 'DecisionSettingsChanged':
      return 'Next';
    case 'SandboxNotice':
      return 'Next';
    case 'WorkspaceMoved':
      // Ahead of any message that waited while the workspace moved: the turn it opens is in the moved files.
      return 'Interrupt';
    case 'ModelResult':
    case 'JudgeResult':
    case 'ToolResult':
    case 'HookVerdict':
    case 'EgressHookVerdict':
    case 'EgressResult':
    case 'WorkspaceResult':
    case 'Mail':
    case 'EffectFailed':
      return 'Next';
  }
}

/** How a hook's answer ends its span. */
function hookStatus(answer: HookAnswer): SpanStatus {
  switch (answer.kind) {
    case 'Verdict':
    case 'Rewritten':
      return { kind: 'Ok' };
    // A command hook that ran answered, whatever its exit status says (D52); one that did not end is an error.
    case 'Ran':
      return answer.end.kind === 'Exited' ? { kind: 'Ok' } : { kind: 'Error', message: answer.end.kind };
    case 'Threw':
    case 'Malformed':
    case 'TimedOut':
    case 'Unavailable':
      return { kind: 'Error', message: answer.kind };
  }
}

/** How a tool's outcome ends its span: a skill that was loaded is a tool that succeeded (30.2). */
function toolStatus(outcome: ToolRunOutcome): SpanStatus {
  switch (outcome.kind) {
    case 'Succeeded':
    case 'SkillLoaded':
      return { kind: 'Ok' };
    case 'Failed':
      return { kind: 'Error', message: outcome.message };
    case 'Denied':
      return { kind: 'Error', message: `denied: ${outcome.denial.kind}` };
  }
}

function retryable(failure: ModelFailure): boolean {
  return failure.kind === 'ProviderError' && (failure.status === 0 || failure.status === 408 || failure.status === 429 || failure.status >= 500);
}

export class Session {
  private readonly deps: SessionDeps;
  private readonly agents = new Map<string, { readonly runner: ActorRunner<AgentState, AgentMessage, AgentEvent>; readonly parameters: AgentParameters }>();
  private readonly workflows = new Map<string, { readonly runner: ActorRunner<WorkflowState, WorkflowMessage, WorkflowEvent>; readonly parameters: WorkflowParameters }>();
  private readonly directory: ActorRunner<DirectoryState, DirectoryMessage, DirectoryEvent>;
  private readonly observe: SessionSignals;
  private readonly aborts = new Map<string, AbortController>();
  /**
   * Effects that passed their deadline while still performed, until performing them ends. One that expires
   * before its request has a controller (a judge still reading its files) is seen here, so the request is not sent.
   */
  private readonly expired = new Set<string>();
  private readonly toolHost: SessionToolHost;
  /** `None` in the `off` mode: then no tool, no automatic record and no retrospective exists (X10). */
  private readonly improve: Option<Improvement>;
  /** Imports, diffs and rewinds of the main agent's workspace (30.1, 30.4). */
  readonly project: Project;
  /** Settles once a workspace move that a crash cut short is finished; at once when there was none. */
  private recovered: Promise<void> = Promise.resolve();
  /** The decision settings last sent to the main agent and not yet in its log (27.7): a change made after it is made over them. */
  private decisionsSent: DecisionSettings | undefined;
  /** The user's terminals (32.5), made the first time a client asks for them. */
  private userTerminals: Promise<Terminals> | undefined;

  constructor(deps: SessionDeps) {
    this.deps = deps;
    this.observe = new SessionSignals({ telemetry: deps.telemetry, session: deps.session, now: () => deps.timers.now(), traces: deps.traces, userTurn: () => this.userTurn() });
    this.improve = this.makeImprovement();
    for (const role of deps.config.roles) {
      if (!deps.providers.some((provider) => provider.name === role.model.provider)) {
        throw new Error(`role "${role.name}" is served by provider "${role.model.provider}", which this host has no adapter for`);
      }
    }
    this.directory = new ActorRunner(this.directoryBinding(), {
      store: deps.store,
      timers: deps.timers,
      perform: async () => undefined,
      committed: (_actor, events) => {
        for (const event of events) deps.notify({ kind: 'DirectoryEvent', event });
      },
      expired: () => undefined,
      faulted: (actor, detail) => deps.notify({ kind: 'Fault', actor, detail }),
      crashLoopLimit: deps.config.crashLoopLimit,
    });
    this.toolHost = this.makeToolHost();
    this.project = new Project({
      store: deps.store,
      workspace: deps.workspace,
      timers: deps.timers,
      workingDirectory: deps.config.workingDirectory,
      state: () => this.agent(MAIN_AGENT).runner.state,
      events: () => this.read(MAIN_AGENT, 0, this.logEnd(MAIN_AGENT) - 1),
      post: (message) => this.agent(MAIN_AGENT).runner.post(message),
      hold: () => this.agent(MAIN_AGENT).runner.hold(),
      release: () => this.agent(MAIN_AGENT).runner.release(),
      observe: () => this.observe.forActor(MAIN_AGENT),
    });
  }

  /** Starts every actor of the session. Starting is recovering (K2). */
  start(): void {
    const { store } = this.deps;
    this.directory.start();
    if (store.getActor(MAIN_AGENT).kind === 'None') {
      store.putActor({ id: MAIN_AGENT, kind: 'Agent', spec: actorSpec.encode({ kind: 'Root', layer: this.deps.initialLayer }), createdAt: this.deps.timers.now() });
    }
    // A child's parameters are narrowed from its parent's, so a parent is adopted first. The order is
    // taken from the specs, not from creation times, which a clock that stepped back would reorder.
    const records = new Map(store.listActors().map((record) => [record.id, record]));
    const created: { start(): void }[] = [];
    const adopted = new Set<string>();
    const adoptInOrder = (record: ActorRecord): void => {
      if (adopted.has(record.id) || (record.kind !== 'Agent' && record.kind !== 'Workflow')) return;
      adopted.add(record.id);
      const spec = parseJson(actorSpec, record.spec);
      if (!spec.ok) throw new Error(`actor "${record.id}": its stored spec does not parse at ${spec.error.path}`);
      const parent = spec.value.kind === 'Child' ? records.get(spec.value.parent) : spec.value.kind === 'Workflow' ? records.get(spec.value.spawner) : undefined;
      if (parent !== undefined) adoptInOrder(parent);
      created.push(record.kind === 'Agent' ? this.adopt(record) : this.adoptWorkflow(record));
    };
    for (const record of records.values()) adoptInOrder(record);
    // 30.4: a move of the workspace that a crash cut short is finished before the main agent takes a message.
    const unfinished = this.project.unfinished();
    if (unfinished) this.agent(MAIN_AGENT).runner.hold();
    for (const runner of created) runner.start();
    // 27.7: an agent that had not taken a change when the session last ended takes it now.
    this.shareDecisionSettings(this.stateOf(MAIN_AGENT).decisionSettings);
    if (unfinished) {
      this.recovered = this.project.recover();
      // Said where every fault is said; the agent stays held, and the next start tries again.
      this.recovered.catch((cause: unknown) =>
        this.deps.notify({ kind: 'Fault', actor: MAIN_AGENT, detail: `an import or rewind could not be finished: ${cause instanceof Error ? cause.message : String(cause)}` }),
      );
    }
  }

  /** Settles once `start` has finished what it recovers; rejects, naming the cause, when it could not. */
  settled(): Promise<void> {
    return this.recovered;
  }

  /** Builds the runner for a stored agent. Its parameters are recomputed from configuration and its spec. */
  private adopt(record: ActorRecord): ActorRunner<AgentState, AgentMessage, AgentEvent> {
    const { store, config } = this.deps;
    const spec = parseJson(actorSpec, record.spec);
    if (!spec.ok) throw new Error(`actor "${record.id}": its stored spec does not parse at ${spec.error.path}`);
    let parameters: AgentParameters;
    if (spec.value.kind === 'Root') {
      const role = config.roles.find((candidate) => candidate.name === config.rootRole);
      if (role === undefined) throw new Error(`rootRole "${config.rootRole}" is not in the role catalogue`);
      parameters = agentParameters(config, this.deps.tools.descriptors, {
        identity: this.deps.identity,
        session: this.deps.session,
        self: record.id,
        directory: DIRECTORY,
        task: { kind: 'Root' },
        role,
        layer: spec.value.layer,
        // The main agent's log holds every change the user made (27.7).
        decisionSettings: CONFIGURED_DECISIONS,
      });
    } else {
      // L4: a child's parameters are the intersection of its parent's and its brief's.
      if (spec.value.kind !== 'Child') throw new Error(`actor "${record.id}" is stored as an agent but its spec is a ${spec.value.kind}`);
      // A workflow holds no grants of its own: its nodes are narrowed from the agent that spawned it (20.2).
      const workflow = this.workflows.get(spec.value.parent);
      const granting = workflow === undefined ? spec.value.parent : workflow.parameters.spawner;
      const settings = spec.value.decisions.kind === 'Some' ? spec.value.decisions.value : CONFIGURED_DECISIONS;
      const narrowed = childParameters(this.agent(granting).parameters, record.id, spec.value.brief, spec.value.layer, spec.value.depth, spec.value.parent, spec.value.inputs, settings);
      if (!narrowed.ok) throw new Error(`actor "${record.id}": role "${narrowed.error.role}" is not in the role catalogue`);
      parameters = narrowed.value;
      this.observe.beginInTraceparent(record.id, spec.value.trace);
    }
    const runner = new ActorRunner(this.agentBinding(parameters), {
      store,
      timers: this.deps.timers,
      perform: (actor, effect) => this.perform(actor, effect).finally(() => this.expired.delete(effect.id)),
      committed: (actor, events) => {
        for (const event of events) {
          this.deps.notify({ kind: 'Event', actor, event });
          if (this.improve.kind === 'Some') {
            // 18.1: errors and killed processes become records. This runs after the event is committed.
            this.improve.value.observed(actor, event);
            // 17.4: the retrospective, when the root agent has finished a turn, at the configured cadence.
            if (event.kind === 'stopped' && event.reason.kind === 'Completed' && actor === MAIN_AGENT) this.improve.value.turnCompleted(this.agent(actor).runner.state.counters.userTurns);
          }
          // 27.7: the user changes the main agent's settings; every other agent follows what it committed.
          if (event.kind === 'decision_settings' && actor === MAIN_AGENT) {
            if (this.decisionsSent !== undefined && sameDecisionSettings(this.decisionsSent, event.settings)) this.decisionsSent = undefined;
            this.shareDecisionSettings(event.settings);
          }
          if (event.kind === 'stopped') {
            this.observe.stopped(actor, event.reason, parameters, this.agent(actor).runner.state, this.deps.timers.now());
            this.afterStop(actor);
          }
        }
      },
      expired: (_actor, effect) => this.abandon(effect),
      faulted: (actor, detail, message) => this.recordFault(actor, detail, message),
      crashLoopLimit: config.crashLoopLimit,
    });
    this.agents.set(record.id, { runner, parameters });
    return runner;
  }

  /** Builds the runner for a stored workflow (D25): a pure actor with its own log. */
  private adoptWorkflow(record: ActorRecord): ActorRunner<WorkflowState, WorkflowMessage, WorkflowEvent> {
    const { store, config, timers } = this.deps;
    const spec = parseJson(actorSpec, record.spec);
    if (!spec.ok) throw new Error(`actor "${record.id}": its stored spec does not parse at ${spec.error.path}`);
    if (spec.value.kind !== 'Workflow') throw new Error(`actor "${record.id}" is stored as a workflow but its spec is a ${spec.value.kind}`);
    const parameters: WorkflowParameters = {
      self: record.id,
      spawner: spec.value.spawner,
      workflow: spec.value.workflow,
      start: spec.value.start,
      depth: spec.value.depth,
      deadlines: { workspaceOp: config.deadlines.workspaceOp, delivery: config.deadlines.delivery },
    };
    // Its nodes continue the trace it was spawned in (OB2).
    this.observe.beginInTraceparent(record.id, spec.value.trace);
    const runner = new ActorRunner<WorkflowState, WorkflowMessage, WorkflowEvent>(
      {
        id: record.id,
        actor: makeWorkflow(parameters),
        messages: wire.workflowMessage,
        events: wire.workflowEvent,
        eventVersion: wire.EVENT_SCHEMA_VERSION,
        eventUpgrades: wire.EVENT_UPGRADES,
        describe: (event) => ({ seq: event.seq, at: event.at, kind: event.kind }),
        checkpointKind: none,
        priorityOf: (message) => (message.kind === 'CancelRequested' || message.kind === 'Resumed' ? 'Interrupt' : 'Next'),
        resumed: (at, unanswered) => ({ kind: 'Resumed', at, unanswered }),
        effectFailed: (at, effect, failure) => ({ kind: 'EffectFailed', at, effect, failure }),
        halt: (next, at, reason, state) => workflowHalt(parameters, state, next, at, reason, this.unrecordedChildren(record.id, new Set(state.nodes.flatMap((node) => nodeAgents(record.id, node))))),
      },
      {
        store,
        timers,
        perform: (actor, effect) => this.performForWorkflow(actor, effect),
        committed: (actor, events) => {
          for (const event of events) this.deps.notify({ kind: 'WorkflowEvent', actor, event });
        },
        expired: () => undefined,
        faulted: (actor, detail) => this.deps.notify({ kind: 'Fault', actor, detail }),
        crashLoopLimit: config.crashLoopLimit,
      },
    );
    this.workflows.set(record.id, { runner, parameters });
    return runner;
  }

  /** A workflow's effects: forking node layers, starting node agents, mail, and directory records. */
  private async performForWorkflow(actor: ActorId, effect: Effect): Promise<void> {
    const found = this.workflows.get(actor);
    if (found === undefined) throw new Error(`there is no workflow "${actor}" in this session`);
    const { timers, workspace } = this.deps;
    const body = effect.body;
    switch (body.kind) {
      case 'WorkspaceOp': {
        if (body.op.kind !== 'Fs') throw new Error('a workflow asks the workspace only to fork layers');
        const reply = await workspace.fs(body.op.request);
        found.runner.answer(effect.id, { kind: 'LayerForked', at: timers.now(), effect: effect.id, reply }, true);
        return;
      }
      case 'SpawnAgent':
        this.spawn(actor, body);
        return;
      case 'SendMail':
        this.route(actor, body.to, body.body, some(effect.id));
        return;
      case 'RecordLink':
        this.record(actor, effect.id, body.record);
        return;
      case 'CallModel':
      case 'Judge':
      case 'RunTool':
      case 'RunHook':
      case 'Egress':
        // D25: a workflow makes no model calls and runs no tools.
        throw new Error(`a workflow cannot ask for a ${body.kind} effect`);
    }
  }

  /** Creates and starts the actor a `SpawnAgent` effect names. Delivery is at least once: an existing actor is left alone. */
  private spawn(parent: ActorId, body: Extract<Effect['body'], { kind: 'SpawnAgent' }>): void {
    if (this.agents.has(body.child) || this.workflows.has(body.child)) return;
    const createdAt = this.deps.timers.now();
    if (body.what.kind === 'Workflow') {
      const record: ActorRecord = {
        id: body.child,
        kind: 'Workflow',
        spec: actorSpec.encode({ kind: 'Workflow', spawner: parent, workflow: body.what.workflow, start: body.layer, depth: body.depth, trace: this.observe.spawnTrace(parent) }),
        createdAt,
      };
      this.deps.store.putActor(record);
      this.adoptWorkflow(record).start();
      return;
    }
    const record: ActorRecord = {
      id: body.child,
      kind: 'Agent',
      // 27.7: the child starts with the settings the main agent holds, which every agent follows.
      spec: actorSpec.encode({ kind: 'Child', parent, brief: body.what.brief, layer: body.layer, depth: body.depth, inputs: body.what.inputs, trace: this.observe.spawnTrace(parent), decisions: some(this.stateOf(MAIN_AGENT).decisionSettings) }),
      createdAt,
    };
    this.deps.store.putActor(record);
    // Starting is recovering (K2): the child's first message is `Resumed`, and it begins from its brief.
    this.adopt(record).start();
  }

  /**
   * Delivers mail to an agent or a workflow, committing it to the recipient's
   * mailbox (K3). When the mail is a sender's effect, the effect is settled in
   * the same transaction: after a crash it is either delivered and settled, or
   * neither, so redelivery on recovery never delivers it twice.
   */
  private route(from: ActorId, to: ActorId, mail: MailBody, settles: Option<EffectId>): void {
    const { store } = this.deps;
    const at = this.deps.timers.now();
    const workflow = this.workflows.get(to);
    if (workflow !== undefined && workflow.runner.isHalted) {
      // A halted workflow takes nothing more; its spawner was told when it halted. Tasks a planner adds to its
      // plan are reported failed, in the transaction that settles the planner's mail: exactly once.
      const reports = mail.kind === 'PlanGrow' && from === workflow.parameters.spawner ? haltedWorkflowGrowth(workflow.parameters, workflow.runner.state, mail.workflow) : [];
      const planner = reports.length > 0 ? this.agent(from).runner : undefined;
      store.transaction(() => {
        for (const body of reports) planner?.post({ kind: 'Mail', at, from: to, body });
        if (settles.kind === 'Some') store.settleEffect(from, settles.value);
      });
      if (planner !== undefined) {
        this.observe.mailbox(from, store.mailboxDepth(from));
        planner.wake();
      }
      return;
    }
    if (workflow !== undefined) {
      let message: WorkflowMessage;
      if (mail.kind === 'Cancel') message = { kind: 'CancelRequested', at, by: from };
      else if (mail.kind === 'TaskResult') message = { kind: 'NodeReported', at, from, result: this.checked(from, mail.result) };
      // Only the planner grows its plan's workflow (20.8).
      else if (mail.kind === 'PlanGrow' && from === workflow.parameters.spawner) message = { kind: 'Grown', at, workflow: mail.workflow };
      else if (mail.kind === 'PlanCancel' && from === workflow.parameters.spawner) message = { kind: 'CancelNodes', at, nodes: mail.tasks };
      else throw new Error(`a workflow cannot be sent ${mail.kind}: nodes exchange data only along declared edges (MA8)`);
      store.transaction(() => {
        workflow.runner.post(message);
        if (settles.kind === 'Some') store.settleEffect(from, settles.value);
      });
      workflow.runner.wake();
      return;
    }
    const recipient = this.agent(to).runner;
    let message: AgentMessage;
    if (mail.kind === 'Cancel') message = { kind: 'CancelRequested', at, by: from };
    else if (mail.kind === 'TaskResult') message = { kind: 'Mail', at, from, body: { kind: 'TaskResult', result: this.checked(from, mail.result) } };
    else message = { kind: 'Mail', at, from, body: mail };
    store.transaction(() => {
      recipient.post(message);
      if (settles.kind === 'Some') store.settleEffect(from, settles.value);
    });
    this.observe.mailbox(to, store.mailboxDepth(to));
    recipient.wake();
  }

  /** Gives the directory a record, settling the sender's effect in the same transaction. */
  private record(from: ActorId, effect: EffectId, record: Extract<Effect['body'], { kind: 'RecordLink' }>['record']): void {
    const { store, timers } = this.deps;
    store.transaction(() => {
      this.directory.post({ kind: 'Record', at: timers.now(), record });
      store.settleEffect(from, effect);
    });
    this.directory.wake();
  }

  /** Abandons the work behind an effect nobody waits for any more: an in-flight model call or request is aborted. */
  private abandon(effect: EffectId): void {
    this.expired.add(effect);
    const controller = this.aborts.get(effect);
    if (controller === undefined) return;
    this.aborts.delete(effect);
    controller.abort();
  }

  /**
   * The children the session started for `parent` that its state does not
   * record (`known`): after K7 the state is only what the readable part of
   * its log rebuilt. Each with the share its spawner set aside.
   */
  private unrecordedChildren(parent: ActorId, known: ReadonlySet<string>): readonly UnrecordedChild[] {
    return this.deps.store.listActors().flatMap((record): UnrecordedChild[] => {
      if (known.has(record.id)) return [];
      const spec = parseJson(actorSpec, record.spec);
      if (!spec.ok) throw new Error(`actor "${record.id}": its stored spec does not parse at ${spec.error.path}`);
      if (spec.value.kind === 'Child' && spec.value.parent === parent) return [{ id: record.id, tokens: spec.value.brief.budget.tokens, spend: spec.value.brief.budget.spend }];
      if (spec.value.kind === 'Workflow' && spec.value.spawner === parent) return [{ id: record.id, tokens: spec.value.workflow.budget.tokens, spend: spec.value.workflow.budget.spend }];
      return [];
    });
  }

  /** A stopped agent's in-flight requests are abandoned: nothing will take their answers. */
  private afterStop(actor: ActorId): void {
    for (const [effect, controller] of [...this.aborts]) {
      if (!effect.startsWith(`${actor}#`)) continue;
      this.aborts.delete(effect);
      controller.abort();
    }
  }

  /** MA9: a result whose output does not parse to the shape its brief declared is a failure. */
  private checked(from: ActorId, result: TaskResult): TaskResult {
    const sender = this.agents.get(from);
    if (sender === undefined || sender.parameters.task.kind !== 'Delegated' || result.outcome.kind !== 'Succeeded') return result;
    const decoded = utf8Decode(result.outcome.output.bytes);
    const conforming = decoded.kind === 'Text' ? conformsTo(sender.parameters.task.brief.output, decoded.text) : conformsTo(sender.parameters.task.brief.output, '');
    if (conforming.ok) return result;
    return { ...result, outcome: { kind: 'Failed', reason: `its output does not have the declared shape: at ${conforming.error.path}, expected ${conforming.error.expected}, found ${conforming.error.found}` } };
  }

  /** Every agent of the session, in creation order. */
  agentIds(): readonly ActorId[] {
    return [...this.agents.values()].map(({ parameters }) => parameters.self);
  }

  /** K6, X5: a fault in the core is recorded as a bug with the message that reproduces it. */
  private recordFault(actor: ActorId, detail: string, message: string): void {
    const { store, timers } = this.deps;
    const position = store.lastSeq(actor);
    const record = coreFaultRecord(this.deps.identity, actor, timers.now(), position.kind === 'Some' ? position.value : -1, message, detail);
    // A core fault is recorded in every mode, and never dropped for being one too many.
    keepRecord(store, record, { kind: 'Unlimited' });
    this.observe.fault(actor, detail);
    this.deps.notify({ kind: 'Fault', actor, detail });
  }

  /** The self-improvement service of this session, or none in the `off` mode. */
  private makeImprovement(): Option<Improvement> {
    const { config, store } = this.deps;
    const settings = config.selfImprovement;
    if (settings.mode === 'off') return none;
    if (settings.mode === 'propose' && this.deps.evaluation.kind === 'None') {
      throw new Error('selfImprovement.mode is "propose" and this host was given no source of evaluation evidence; a proposal cannot be submitted without it (X13)');
    }
    return some(
      createImprovement({
        settings,
        identity: this.deps.identity,
        store,
        workspace: this.deps.workspace,
        egress: this.deps.egress,
        evaluation: this.deps.evaluation,
        sources: this.deps.sources,
        now: () => this.deps.timers.now(),
        agents: () => this.agentIds(),
        events: (agent) => this.read(agent, 0, Number.MAX_SAFE_INTEGER),
        createdAt: (agent) => {
          const record = store.getActor(agent);
          return record.kind === 'Some' ? some(record.value.createdAt) : none;
        },
      }),
    );
  }

  /** How many automatic records are stored: the configured bound, or none where no automatic record is made. */
  private recordLimit(): AutomaticLimit {
    const settings = this.deps.config.selfImprovement;
    return settings.mode === 'off' ? { kind: 'Unlimited' } : { kind: 'AtMost', records: settings.records.maxAutomatic };
  }

  private keep(record: SelfRecord): RecordReceipt {
    const filing = keepRecord(this.deps.store, record, this.recordLimit());
    return filing.kind === 'Store' ? { id: record.id, stored: true } : { id: filing.counted, stored: false };
  }

  /** The bug records this session holds (18.1), one JSON text each. Improvement candidates are not among them. */
  bugs(): readonly string[] {
    return readRecords(this.deps.store)
      .filter((record) => record.kind === 'Bug')
      .map((record) => selfRecordCodec.encode(record));
  }

  /** Every record this session holds (18.1): how often each was seen, whether it was filed, and the record. One JSON text each. */
  records(): readonly string[] {
    return recordReport(this.deps.store);
  }

  /**
   * 18.1: a record made by a user, through the client protocol or the CLI.
   * Every field is marked as the user's. It is kept in every mode: keeping a
   * record locally sends nothing anywhere.
   */
  recordFromUser(input: UserRecord): RecordReceipt {
    const { identity, timers } = this.deps;
    if (input.kind === 'Bug') {
      const reproduction: Reproduction = { kind: 'Description', text: input.reproduction };
      const report = { summary: input.summary, expected: input.expected, actual: input.actual, severity: input.severity, component: input.component, reproduction };
      return this.keep(reportedBug(identity, timers.now(), report, 'user', 'user_reported', 'user_reported'));
    }
    return this.keep(reportedImprovement(identity, timers.now(), { summary: input.summary, rationale: input.rationale, component: input.component, evidence: input.evidence, suggestedDiff: none }, 'user', 'user_reported'));
  }

  /** 18.1: a record made from a failed evaluation task, as the evaluation suite summarises it. */
  recordEvaluationFailure(failure: EvaluationFailureSummary): RecordReceipt {
    return this.keep(evaluationFailureRecord(this.deps.identity, this.deps.timers.now(), failure));
  }

  // The client side (A2, G4).
  /** A goal for the main agent (30.4): its turn ends when the goal's checks pass, or at a bound. */
  sendGoal(goal: Goal, priority: Priority): Result<null, string> {
    const allowed = this.messageAllowed(MAIN_AGENT);
    if (allowed.kind === 'NotNow') return err(allowed.reason);
    // A goal comes from no traced request: its turn starts a trace of its own (OB2).
    this.observe.beginIn(MAIN_AGENT, none);
    this.agent(MAIN_AGENT).runner.deliver({ kind: 'UserGoal', at: this.deps.timers.now(), goal, priority });
    this.observe.mailbox(MAIN_AGENT, this.deps.store.mailboxDepth(MAIN_AGENT));
    return ok(null);
  }

  /** A message from no traced request: its turn starts a trace of its own. */
  send(text: string, priority: Priority): Result<null, string> {
    return this.sendIn(none, text, priority);
  }

  /** `trace` is the span of the client request that sent the message: the turn it starts continues it (OB2). */
  sendIn(trace: Option<TraceContext>, text: string, priority: Priority): Result<null, string> {
    return this.sendWithImages(trace, text, [], priority);
  }

  private deliverUserMessage(trace: Option<TraceContext>, text: string, images: readonly ImageRef[], priority: Priority): void {
    this.observe.beginIn(MAIN_AGENT, trace);
    this.agent(MAIN_AGENT).runner.deliver({ kind: 'UserMessage', at: this.deps.timers.now(), text, images, priority });
    this.observe.mailbox(MAIN_AGENT, this.deps.store.mailboxDepth(MAIN_AGENT));
  }

  /** The main agent's user turn: the turn of the session every signal names (OB1). */
  private userTurn(): number {
    const main = this.agents.get(MAIN_AGENT);
    return main === undefined ? 0 : main.runner.state.counters.userTurns;
  }

  /**
   * A user message with images (PJ3). Each is checked by its bytes against the
   * configured limits, and nothing is sent when one fails; the error says
   * which and why. The log records each by hash; the bytes are kept once.
   * `trace` is as for `sendIn`.
   */
  sendWithImages(trace: Option<TraceContext>, text: string, images: readonly Uint8Array[], priority: Priority): Result<null, string> {
    // K6/K7: a halted runner cannot even log a refusal. Do not retain orphaned images or mail.
    const allowed = this.messageAllowed(MAIN_AGENT);
    if (allowed.kind === 'NotNow') return err(allowed.reason);
    const limits = this.deps.config.images;
    if (images.length > limits.maxPerMessage) return err(`a message may carry at most ${limits.maxPerMessage} images; this one has ${images.length}`);
    const accepted: { readonly mediaType: ImageMediaType; readonly bytes: Uint8Array }[] = [];
    for (const [index, bytes] of images.entries()) {
      const checked = checkImage(bytes, limits);
      if (!checked.ok) return err(`image ${index + 1}: ${describeImageRefusal(checked.error)}`);
      accepted.push({ mediaType: checked.value, bytes });
    }
    const refs = accepted.map((image) => this.keepImage(MAIN_AGENT, image.mediaType, image.bytes));
    this.deliverUserMessage(trace, text, refs, priority);
    return ok(null);
  }

  private keepImage(actor: ActorId, mediaType: ImageMediaType, bytes: Uint8Array): ImageRef {
    const hash = hashBytes(bytes);
    this.deps.store.putBlob(actor, hash, bytes);
    const kept = this.observe.forActor(actor);
    kept.count('fwa.images.kept', '{image}', 1, [['fwa.image.media_type', mediaType]]);
    kept.count('fwa.images.bytes', 'By', bytes.length, [['fwa.image.media_type', mediaType]]);
    return { mediaType, hash, size: bytes.length };
  }

  /** The bytes of an image a request names. They were kept when it was first shown, so a missing one is a broken store. */
  private imageBytes(image: ImageRef): Uint8Array {
    const kept = this.deps.store.getBlob(image.hash);
    if (kept.kind === 'None') {
      const detail = `the store has no bytes for the image ${image.hash} that a request names`;
      this.observe.root.error(detail, [['fwa.image.hash', image.hash]]);
      throw new Error(detail);
    }
    return kept.value;
  }

  /**
   * `read_file` of a whole image file shows the model the image (PJ3): its
   * bytes are kept like a user's, and the text result says what was shown. An
   * image the limits refuse is read as any other binary file.
   */
  private shownImage(actor: ActorId, request: FsRequest, reply: FsReply): Option<{ readonly content: Payload; readonly image: ImageRef }> {
    if (request.kind !== 'Read' || request.range.kind !== 'Whole' || reply.kind !== 'ReadDone') return none;
    const checked = checkImage(reply.content.bytes, this.deps.config.images);
    if (!checked.ok) return none;
    const image = this.keepImage(actor, checked.value, reply.content.bytes);
    return some({ content: textPayload(`${request.path}: an image (${checked.value}) of ${image.size} bytes, shown to you with this result.`), image });
  }

  stop(): void {
    if (this.agent(MAIN_AGENT).runner.isHalted) return;
    this.agent(MAIN_AGENT).runner.deliver({ kind: 'StopRequested', at: this.deps.timers.now() });
  }

  // What a person may ask of any agent or workflow (32.3).
  /**
   * The main agent takes messages during a turn and between resumable turns.
   * A delegated agent takes them only while it runs.
   */
  messageAllowed(actor: ActorId): client.Allowed {
    const kind = this.conversationKind(actor);
    if (kind.kind === 'None') return { kind: 'NotNow', reason: `this session has no conversation "${actor}"` };
    if (kind.value === 'Directory') return { kind: 'NotNow', reason: 'the session directory is a record of links, not an agent' };
    if (kind.value === 'Workflow') return { kind: 'NotNow', reason: "a workflow takes no messages: send one to a node's agent while it runs" };
    const runner = this.agent(actor).runner;
    if (runner.isHalted) return { kind: 'NotNow', reason: 'the agent was halted' };
    const phase = runner.state.phase;
    if (actor === MAIN_AGENT) {
      if (phase.kind === 'Stopped' && !canResumeAfter(phase.reason)) return { kind: 'NotNow', reason: `this session has ended (${phase.reason.kind}) and takes no more messages` };
      return { kind: 'Allowed' };
    }
    if (phase.kind === 'Idle' || phase.kind === 'Stopped') return { kind: 'NotNow', reason: 'this agent is not running, and a delegated agent is not started again by a message' };
    return { kind: 'Allowed' };
  }

  /** Whether `actor` can be stopped now: an agent while it runs, a workflow while its nodes run. */
  cancelAllowed(actor: ActorId): client.Allowed {
    const kind = this.conversationKind(actor);
    if (kind.kind === 'None') return { kind: 'NotNow', reason: `this session has no conversation "${actor}"` };
    switch (kind.value) {
      case 'Directory':
        return { kind: 'NotNow', reason: 'the session directory is a record of links, and runs nothing' };
      case 'Workflow': {
        const status = this.workflowStatus(actor);
        if (status === 'Running') return { kind: 'Allowed' };
        return { kind: 'NotNow', reason: status === 'Finished' ? 'the workflow has finished' : status === 'Halted' ? 'the workflow was halted' : 'the workflow has not started' };
      }
      case 'Agent': {
        // A halted agent takes no more messages, whatever its state was when it halted (K6, K7).
        if (this.agent(actor).runner.isHalted) return { kind: 'NotNow', reason: 'the agent was halted' };
        const state = this.stateOf(actor);
        if (state.phase.kind !== 'Idle' && state.phase.kind !== 'Stopped') return { kind: 'Allowed' };
        if (promptPending(state) && (state.phase.kind === 'Idle' || canResumeAfter(state.phase.reason))) return { kind: 'Allowed' };
        return { kind: 'NotNow', reason: 'nothing is running' };
      }
    }
  }

  /**
   * A user message to one agent (32.3). The main agent takes it as `sendIn`
   * and `sendWithImages` do. Another agent takes it while it runs, into the
   * turn under way, as the main agent takes a message sent while it works; it
   * passes the agent's own message hooks (26.4). A message changes nothing
   * of the agent's role, grants, policy or sandbox.
   */
  sendTo(actor: ActorId, trace: Option<TraceContext>, text: string, images: readonly Uint8Array[], priority: Priority): Result<null, string> {
    if (actor === MAIN_AGENT) return this.sendWithImages(trace, text, images, priority);
    const allowed = this.messageAllowed(actor);
    if (allowed.kind === 'NotNow') return err(allowed.reason);
    if (images.length > 0) return err('images may be sent only to the main agent');
    this.agent(actor).runner.deliver({ kind: 'UserMessage', at: this.deps.timers.now(), text, images: [], priority });
    this.observe.mailbox(actor, this.deps.store.mailboxDepth(actor));
    return ok(null);
  }

  /**
   * Stops an agent that runs, as `stop` stops the main agent: a delegated
   * agent reports to its parent that it was stopped. A workflow that runs
   * cancels its running nodes and starts no more (20.3). Refused, with the
   * reason, when there is nothing to stop.
   */
  cancel(actor: ActorId): Result<null, string> {
    const allowed = this.cancelAllowed(actor);
    if (allowed.kind === 'NotNow') return err(allowed.reason);
    const at = this.deps.timers.now();
    const workflow = this.workflows.get(actor);
    // The workflow records no one as asking; the user is no actor, so it is named as asking itself.
    if (workflow !== undefined) workflow.runner.deliver({ kind: 'CancelRequested', at, by: actor });
    else this.agent(actor).runner.deliver({ kind: 'StopRequested', at });
    return ok(null);
  }

  /** What one agent or workflow is, for a viewer (32.3): its task, what it used and may use, and what may be asked of it now. */
  agentInfo(actor: ActorId): Result<client.AgentInfo, string> {
    const workflow = this.workflows.get(actor);
    if (workflow !== undefined) {
      const state = workflow.runner.state;
      const parameters = workflow.parameters;
      return ok({
        kind: 'Workflow',
        id: actor,
        spawner: parameters.spawner,
        workflow: parameters.workflow,
        start: parameters.start,
        status: this.workflowStatus(actor),
        tokens: state.tokens,
        spend: state.spend,
        cancel: this.cancelAllowed(actor),
      });
    }
    const found = this.agents.get(actor);
    if (found === undefined) return err(actor === DIRECTORY ? 'the session directory is a record of links, not an agent' : `this session has no agent "${actor}"`);
    const { parameters } = found;
    const state = found.runner.state;
    const bounds = parameters.bounds;
    const task = parameters.task;
    const own =
      task.kind === 'Delegated'
        ? { tokens: task.brief.budget.tokens, spend: task.brief.budget.spend, modelTurns: task.brief.stepCap, wallMs: task.brief.budget.wallMs }
        : { tokens: bounds.tokensPerSession, spend: bounds.spendPerSession, modelTurns: bounds.modelTurnsPerSession, wallMs: bounds.wallMsPerSession };
    const counters = state.counters;
    return ok({
      kind: 'Agent',
      id: actor,
      role: parameters.role.name,
      model: state.model,
      phase: state.phase.kind,
      task: task.kind === 'Delegated' ? { kind: 'Delegated', parent: task.parent, brief: task.brief } : { kind: 'Root' },
      usage: { tokens: counters.tokens, spend: counters.spend, modelTurns: counters.modelTurnsSession, reservedTokens: counters.reservedTokens, reservedSpend: counters.reservedSpend },
      // As the core counts what is left (26.1): the brief's share, within the session's bounds.
      limits: {
        tokens: Math.min(own.tokens, bounds.tokensPerSession),
        spend: Math.min(own.spend, bounds.spendPerSession),
        modelTurns: Math.min(own.modelTurns, bounds.modelTurnsPerSession),
        wallMs: Math.min(own.wallMs, bounds.wallMsPerSession),
      },
      layer: state.layer,
      children: state.children.map((child) => ({
        id: child.id,
        status: child.status.kind === 'Finished' ? (child.status.succeeded ? 'Succeeded' : 'Failed') : child.status.kind,
        layer: child.layer,
        base: child.base,
        budget: { tokens: child.budget.tokens, spend: child.budget.spend, wallMs: child.budget.wallMs },
      })),
      message: this.messageAllowed(actor),
      cancel: this.cancelAllowed(actor),
    });
  }

  /**
   * The layer an agent was forked from (32.3): the base its parent recorded
   * when it started it, or, for a workflow node's agent, the workflow's start
   * or the layer of the node it builds on, as the workflow forked it.
   */
  private agentBase(actor: ActorId): Result<LayerId, string> {
    const task = this.agent(actor).parameters.task;
    if (task.kind === 'Root') return err('the main agent was not forked from another layer: its changes are shown turn by turn, under Turns');
    const parentAgent = this.agents.get(task.parent);
    if (parentAgent !== undefined) {
      const record = parentAgent.runner.state.children.find((child) => child.id === actor);
      return record === undefined ? err(`${task.parent} keeps no record of starting ${actor}`) : ok(record.base);
    }
    const workflow = this.workflows.get(task.parent);
    if (workflow === undefined) throw new Error(`the parent "${task.parent}" of ${actor} is neither an agent nor a workflow of this session`);
    // The node's base as the workflow forked it: its start, or the layer of the base node when the agent started.
    const succeeded = new Map<string, LayerId>();
    for (const entry of this.readConversation(task.parent, 0, Number.MAX_SAFE_INTEGER)) {
      if (entry.kind !== 'Workflow') continue;
      const event = entry.event;
      if (event.kind === 'node_succeeded') succeeded.set(event.node, event.layer);
      if (event.kind === 'node_started' && event.agent === actor) {
        // A plan's workflow may have grown since it was spawned (20.8): the node is in the graph as it is now.
        const spec = currentWorkflow(workflow.parameters.workflow, workflow.runner.state).nodes.find((node) => node.id === event.node);
        if (spec === undefined) throw new Error(`workflow ${task.parent} started ${actor} for a node it does not have, "${event.node}"`);
        if (spec.base.kind === 'Start') return ok(workflow.parameters.start);
        if (spec.base.kind === 'Layer') return ok(spec.base.layer);
        const base = succeeded.get(spec.base.node);
        return base === undefined ? err(`node ${event.node} was started before its base node ${spec.base.node} succeeded`) : ok(base);
      }
    }
    return err(`workflow ${task.parent} has no record of starting ${actor}`);
  }

  /** An agent's layer against its base, as a unified diff of the files under the working directory: what `fwa diff` shows, for one agent (32.3). */
  async agentLayer(actor: ActorId): Promise<Result<client.LayerDiff, string>> {
    const kind = this.conversationKind(actor);
    if (kind.kind === 'None' || kind.value !== 'Agent') return err(kind.kind === 'None' ? `this session has no agent "${actor}"` : `"${actor}" is not an agent, and has no layer of its own`);
    const layer = this.stateOf(actor).layer;
    const base = this.agentBase(actor);
    if (!base.ok) return ok({ kind: 'NoBase', conversation: actor, layer, reason: base.error });
    const diff = await this.project.unified(layer, base.value);
    if (!diff.ok) return err(diff.error);
    const complete = diff.value.length <= client.MAX_TURN_DIFF_CHARS;
    return ok({ kind: 'Diff', conversation: actor, layer, base: base.value, diff: complete ? diff.value : diff.value.slice(0, client.MAX_TURN_DIFF_CHARS), complete });
  }

  /**
   * The main agent's model, and those it may be switched to (9.3): the ones the
   * roles name, of any provider this host has an adapter for, the main agent's
   * role may reach under its egress rules, and has a key bound for.
   */
  modelChoices(): { readonly current: ModelRef; readonly choices: readonly ModelRef[] } {
    return { current: this.stateOf(MAIN_AGENT).model, choices: this.modelOffer().choices };
  }

  /** The models the roles name, split by whether the main agent may be switched to each, with the reason when not. */
  modelOffer(): ModelOffer {
    const { config, providers } = this.deps;
    return modelOffer(config.roles, { adapters: providers.map((provider) => provider.name), role: this.agent(MAIN_AGENT).parameters.role.name, rules: config.egress.rules, bindings: config.egress.bindings });
  }

  /**
   * Switches the main agent to the model the configuration names `name`, by its
   * bare name or as `provider/model` (9.3). Only the user can: no tool reaches
   * this. It is made between turns, and is an event in the agent's log, so it
   * replays. It changes the model, and with it maybe the provider, and nothing
   * else: the role, its grants, its egress rules and its sandbox stay. A switch
   * after the first turn has the model in use summarize the conversation, a
   * model call that ends with a stop of its own. The new model starts from that
   * summary and is sent nothing its predecessor said, reasoning included.
   */
  changeModel(name: string): Result<ModelRef, string> {
    const allowed = this.messageAllowed(MAIN_AGENT);
    if (allowed.kind === 'NotNow') return err(allowed.reason);
    // The core refuses a switch while a turn runs with an error in the log; refused here, the user is told why instead.
    const state = this.stateOf(MAIN_AGENT);
    if (promptPending(state) || (state.phase.kind !== 'Idle' && state.phase.kind !== 'Stopped')) return err('the model can be changed only between turns: wait for this one to end, or stop it');
    const chosen = chooseModel(this.modelOffer(), name);
    if (!chosen.ok) return chosen;
    this.agent(MAIN_AGENT).runner.deliver({ kind: 'ModelChanged', at: this.deps.timers.now(), model: chosen.value });
    return chosen;
  }

  /** The session's decisions as the user sees them (27.7): the hooks the agents ask, of which service, and the judge's setting. */
  decisions(): client.DecisionsView {
    return decisionsView(this.deps.config, this.decisionsSent ?? this.stateOf(MAIN_AGENT).decisionSettings);
  }

  /**
   * Makes one change to the session's decisions (27.7). Only the user can: no
   * tool reaches this. The main agent records it, so it replays, and every
   * other agent follows what the main agent recorded; a child spawned later
   * starts with it. It may be made during a turn: a hook is asked as the
   * settings are when it is called.
   */
  changeDecisions(change: client.DecisionChange): Result<client.DecisionsView, string> {
    if (this.agent(MAIN_AGENT).runner.isHalted) return err('the main agent was halted');
    const changed = applyDecisionChange(this.deps.config, this.decisionsSent ?? this.stateOf(MAIN_AGENT).decisionSettings, change);
    if (!changed.ok) return changed;
    this.decisionsSent = changed.value;
    this.agent(MAIN_AGENT).runner.deliver({ kind: 'DecisionSettingsChanged', at: this.deps.timers.now(), settings: changed.value });
    return ok(decisionsView(this.deps.config, changed.value));
  }

  /** Tells every agent but the main one, still running, of the settings the main agent recorded, unless it holds them already. */
  private shareDecisionSettings(settings: DecisionSettings): void {
    for (const [id, { runner }] of this.agents) {
      if (id === MAIN_AGENT || runner.state.phase.kind === 'Stopped' || sameDecisionSettings(runner.state.decisionSettings, settings)) continue;
      runner.deliver({ kind: 'DecisionSettingsChanged', at: this.deps.timers.now(), settings });
    }
  }

  /** The signals a query picks from what this session's telemetry keeps (design 31). */
  signals(query: SignalQuery): Promise<readonly Signal[]> {
    return this.deps.telemetry.read(query);
  }

  /** A notice of the named sandbox this session works in, for its main agent, whose tree it is (section 28). */
  noteSandbox(text: string): void {
    this.agent(MAIN_AGENT).runner.deliver({ kind: 'SandboxNotice', at: this.deps.timers.now(), text });
  }

  stateOf(actor: ActorId): AgentState {
    return this.agent(actor).runner.state;
  }

  /** The tools an agent's next model request offers it, as the core builds them: what `fwa mcp serve` lists to its client (29.3). */
  toolsOffered(actor: ActorId): readonly ToolDefinition[] {
    const agent = this.agent(actor);
    return toolDefinitions(agent.parameters, agent.runner.state.loadedTools);
  }

  /** A workflow's status. One halted after a recovery that could not rebuild its state is halted all the same (K7). */
  private workflowStatus(actor: ActorId): WorkflowState['status'] {
    const found = this.workflows.get(actor);
    if (found === undefined) throw new Error(`there is no workflow "${actor}" in this session`);
    return found.runner.isHalted ? 'Halted' : found.runner.state.status;
  }

  /** A workflow's own record: its node states (G1, 21.1). */
  workflowState(actor: ActorId): WorkflowState {
    const found = this.workflows.get(actor);
    if (found === undefined) throw new Error(`there is no workflow "${actor}" in this session`);
    return found.runner.state;
  }

  directoryState(): DirectoryState {
    return this.directory.state;
  }

  /** Any range of one conversation, parsed (G4). */
  read(actor: ActorId, from: number, through: number): readonly AgentEvent[] {
    return this.deps.store.readEvents(actor, from, through).map((stored) => {
      const parsed = parseJson(wire.agentEvent, wire.upgradedEventText(stored.body, stored.version));
      if (!parsed.ok) throw new Error(`log of ${actor}: event ${stored.seq} does not parse at ${parsed.error.path}`);
      return parsed.value;
    });
  }

  /** Which program this session runs in (X4). */
  identity(): Identity {
    return this.deps.identity;
  }

  /** What images a user message may carry (PJ3): clients are told, to refuse others before sending. */
  imageLimits(): Config['images'] {
    return this.deps.config.images;
  }

  /** Where the user's prompt templates are kept (30.2): `project/templates.ts` reads them for chat and for clients. */
  promptTemplates(): Config['promptTemplates'] {
    return this.deps.config.promptTemplates;
  }

  /** The kind of the conversation `actor`, when this session has one by that name (21.4). */
  conversationKind(actor: ActorId): Option<'Agent' | 'Workflow' | 'Directory'> {
    if (actor === DIRECTORY) return some('Directory');
    if (this.agents.has(actor)) return some('Agent');
    if (this.workflows.has(actor)) return some('Workflow');
    return none;
  }

  /** The sequence number the next event of `actor` will have. */
  logEnd(actor: ActorId): number {
    const last = this.deps.store.lastSeq(actor);
    return last.kind === 'Some' ? last.value + 1 : 0;
  }

  /** Any range of any conversation, each event parsed as the kind its conversation is (G4, 21.4). */
  readConversation(actor: ActorId, from: number, through: number): readonly client.ConversationEvent[] {
    const kind = this.conversationKind(actor);
    if (kind.kind === 'None') throw new Error(`there is no conversation "${actor}" in this session`);
    const parse = <T>(codec: Codec<T>, stored: StoredEvent): T => {
      // X16: an event written by an earlier version is read as this version writes it.
      const parsed = parseJson(codec, wire.upgradedEventText(stored.body, stored.version));
      if (!parsed.ok) throw new Error(`log of ${actor}: event ${stored.seq} does not parse at ${parsed.error.path}`);
      return parsed.value;
    };
    const stored = this.deps.store.readEvents(actor, from, through);
    switch (kind.value) {
      case 'Agent':
        return stored.map((entry) => ({ kind: 'Agent', event: parse(wire.agentEvent, entry) }));
      case 'Workflow':
        return stored.map((entry) => ({ kind: 'Workflow', event: parse(wire.workflowEvent, entry) }));
      case 'Directory':
        return stored.map((entry) => ({ kind: 'Directory', event: parse(wire.directoryEvent, entry) }));
    }
  }

  /**
   * For a viewer of an agent's files (21.4): one directory listed, or bytes of
   * one file read, in the layer the agent works in at this moment. Only these
   * two requests can be made here, so nothing a viewer asks writes. The
   * answer comes from the realm and was parsed as untrusted input.
   */
  viewWorkspace(actor: ActorId, view: WorkspaceView): Promise<FsReply> {
    const layer = this.agent(actor).runner.state.layer;
    switch (view.kind) {
      case 'List':
        return this.deps.workspace.fs({ kind: 'List', layer, path: view.path, depth: count(1) });
      case 'Read':
        return this.deps.workspace.fs({ kind: 'Read', layer, path: view.path, range: { kind: 'Bytes', offset: view.offset, length: view.length } });
    }
  }

  /**
   * The user's terminals (32.5, D58): the realm's shell in the main agent's
   * layer, with the root role's program access and the program limits. They
   * are made on first use. Their module is imported as the session's others
   * are: the browser's agent is one bundled script, where loading it later
   * kept nothing out of the script and made the bundler wrap every module it
   * shares with the session, which cost the Worker more heap than the module
   * itself. Nothing here is reachable from a tool or a model.
   */
  terminals(): Promise<Terminals> {
    this.userTerminals ??= Promise.resolve().then(
      () =>
        new Terminals({
          store: this.deps.store,
          workspace: this.deps.workspace,
          now: () => this.deps.timers.now(),
          refusal: this.deps.config.userShell === 'on' ? none : some('the session\'s configuration sets "userShell" to "off"'),
          place: () => {
            const main = this.agent(MAIN_AGENT);
            return { layer: main.runner.state.layer, workingDirectory: main.parameters.workingDirectory, limits: main.parameters.processLimits, access: programAccess(main.parameters) };
          },
        }),
    );
    return this.userTerminals;
  }

  private agent(actor: ActorId): { readonly runner: ActorRunner<AgentState, AgentMessage, AgentEvent>; readonly parameters: AgentParameters } {
    const found = this.agents.get(actor);
    if (found === undefined) throw new Error(`there is no agent "${actor}" in this session`);
    return found;
  }

  private agentBinding(parameters: AgentParameters): ActorBinding<AgentState, AgentMessage, AgentEvent> {
    const zero = this.deps.timers.now();
    return {
      id: parameters.self,
      actor: makeAgent(parameters, zero),
      messages: wire.agentMessage,
      events: wire.agentEvent,
      eventVersion: wire.EVENT_SCHEMA_VERSION,
      eventUpgrades: wire.EVENT_UPGRADES,
      describe: (event) => ({ seq: event.seq, at: event.at, kind: event.kind }),
      checkpointKind: some('checkpoint'),
      priorityOf: priorityOfAgentMessage,
      resumed: (at, unanswered) => ({ kind: 'Resumed', at, unanswered }),
      effectFailed: (at, effect, failure) => ({ kind: 'EffectFailed', at, effect, failure }),
      halt: (next, at, reason, state) => agentHalt(parameters, state, next, at, reason, this.unrecordedChildren(parameters.self, new Set(state.children.map((child) => child.id)))),
    };
  }

  private directoryBinding(): ActorBinding<DirectoryState, DirectoryMessage, DirectoryEvent> {
    return {
      id: DIRECTORY,
      actor: directoryActor,
      messages: wire.directoryMessage,
      events: wire.directoryEvent,
      eventVersion: wire.EVENT_SCHEMA_VERSION,
      eventUpgrades: wire.EVENT_UPGRADES,
      describe: (event) => ({ seq: event.seq, at: event.at, kind: event.kind }),
      checkpointKind: none,
      priorityOf: () => 'Next',
      resumed: (at, unanswered) => ({ kind: 'Resumed', at, unanswered }),
      effectFailed: (at, effect, failure) => ({ kind: 'EffectFailed', at, effect, failure }),
      // The directory reports to nobody: its fault is recorded (K6), and nothing waits on it.
      halt: () => ({ events: [], effects: [] }),
    };
  }

  /** Ends an effect's span, after the egress hops made for it so far have their own (E8, OB3). */
  private endSpan(span: EffectSpan, effect: EffectId, records: readonly EgressRecord[], status: SpanStatus, attributes: readonly SignalAttribute[]): void {
    this.observe.egressUpTo(effect, records);
    span.end(status, attributes);
  }

  /**
   * Runs the work of an effect in its span. A port that throws ends the span
   * as an error before the throw goes on (the runner makes the effect's
   * failure of it), so no span is left open and the trace book forgets the
   * effect.
   */
  private async inSpan<T>(span: EffectSpan, effect: EffectId, records: readonly EgressRecord[], work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (cause) {
      this.endSpan(span, effect, records, { kind: 'Error', message: cause instanceof Error ? cause.message : String(cause) }, []);
      throw cause;
    }
  }

  /** The signal that ends the request behind an effect when its deadline passes or its agent stops. */
  private signalFor(effect: EffectId): AbortSignal {
    const controller = new AbortController();
    // Nobody waits for it any more: the signal is aborted already, and nothing is kept for `abandon` to find.
    if (this.expired.has(effect)) {
      controller.abort();
      return controller.signal;
    }
    this.aborts.set(effect, controller);
    return controller.signal;
  }

  private async perform(actor: ActorId, effect: Effect): Promise<void> {
    const { runner, parameters } = this.agent(actor);
    const { timers, workspace, tools } = this.deps;
    const body = effect.body;
    const started = timers.now();
    const parseContext: ParseContext = { workingDirectory: parameters.workingDirectory, memory: parameters.memory };

    switch (body.kind) {
      case 'CallModel': {
        const records: EgressRecord[] = [];
        const result = await this.callModel(actor, effect.id, body, parameters, records);
        runner.answer(effect.id, { kind: 'ModelResult', at: timers.now(), effect: effect.id, result: result.ok ? { kind: 'Completed', message: result.value } : { kind: 'Failed', failure: result.error }, egress: records }, true);
        return;
      }

      case 'Judge': {
        const records: EgressRecord[] = [];
        const span = this.observe.begin(effect.id, `judge ${body.name}`, 'Internal', [['fwa.check.name', body.name]], []);
        const judged = await this.inSpan(span, effect.id, records, () => this.judge(actor, effect.id, body, parameters, records));
        this.endSpan(span, effect.id, records, judged.result.kind === 'Failed' ? { kind: 'Error', message: judged.result.failure.kind } : { kind: 'Ok' }, [['fwa.outcome', judged.result.kind]]);
        runner.answer(effect.id, { kind: 'JudgeResult', at: timers.now(), effect: effect.id, decision: judged.decision, result: judged.result, egress: records }, true);
        return;
      }

      case 'RunTool': {
        const tool = tools.find(body.tool);
        const span = this.observe.begin(effect.id, `execute_tool ${body.tool}`, 'Internal', [['gen_ai.operation.name', 'execute_tool'], ['gen_ai.tool.name', body.tool]], correlation({ toolCall: effect.id }));
        // E8: what the tool sent through the egress proxy is logged with its result.
        const records: EgressRecord[] = [];
        const egress = this.egressFor(actor, effect.id, parameters, { kind: 'Tool', name: body.tool });
        const run = async (): Promise<ToolRunOutcome> => {
          if (tool === undefined || tool.kind !== 'Agent') return { kind: 'Failed', message: `"${body.tool}" is not a tool this host can run` };
          const call: CallContext = {
            agent: actor,
            role: parameters.role.name,
            caller: body.caller,
            layer: body.layer,
            at: timers.now(),
            seq: seqOfEffect(effect.id),
            effect: effect.id,
            parameters,
            signal: this.signalFor(effect.id),
            recordEgress: (record) => records.push(record),
            fetch: egress.fetchFor(parameters.role.name, { kind: 'Tool', effect: effect.id }, (record) => records.push(record)),
            egress: { request: egress.request, handOut: (asked, signal) => this.deps.egress.handOut(asked, signal) },
          };
          try {
            return await tool.run(body.args, this.toolHost, call);
          } finally {
            this.aborts.delete(effect.id);
          }
        };
        const outcome = await this.inSpan(span, effect.id, records, run);
        this.observe.toolCall(span, body.tool, outcome.kind, started);
        this.endSpan(span, effect.id, records, toolStatus(outcome), [['fwa.outcome', outcome.kind]]);
        runner.answer(effect.id, { kind: 'ToolResult', at: timers.now(), effect: effect.id, outcome, egress: records }, true);
        return;
      }

      case 'RunHook': {
        // 26.3: a hook is a sealed function or a question to the decision service. The core does not tell them apart; this does.
        const hook = this.decisionHookFor(actor, body.hook);
        const span = this.observe.begin(effect.id, `hook ${body.hook}`, 'Internal', [['fwa.hook.name', body.hook], ['fwa.hook.point', body.event.point]], []);
        if (hook.kind === 'Gone') {
          // 27.7: the user turned the hook off, or removed it, after the call was made: nothing is asked, and nothing is changed.
          const answer: HookAnswer = { kind: 'Verdict', verdict: { kind: 'Allow' } };
          this.endSpan(span, effect.id, [], hookStatus(answer), [['fwa.outcome', answer.kind]]);
          runner.answer(effect.id, { kind: 'HookVerdict', at: timers.now(), effect: effect.id, answer, decision: { kind: 'NoDecision' }, ahead: [], egress: [] }, true);
          return;
        }
        if (hook.kind === 'Decision') {
          if (body.answered.kind === 'Some') {
            // 27.4: asked in an earlier hook's request at this gate, and recorded with it. Nothing is asked again.
            const report = body.answered.value;
            const [first] = reportRecords(report);
            const answer: HookAnswer = report.kind === 'NoDecision' || first === undefined ? { kind: 'Verdict', verdict: { kind: 'Allow' } } : decisionHookAnswer(first.mode, reportOutcome(report), hook.spec.onYes);
            this.endSpan(span, effect.id, [], hookStatus(answer), [['fwa.outcome', answer.kind], ['fwa.decision.asked', 'Ahead']]);
            runner.answer(effect.id, { kind: 'HookVerdict', at: timers.now(), effect: effect.id, answer, decision: { kind: 'NoDecision' }, ahead: [], egress: [] }, true);
            return;
          }
          const records: EgressRecord[] = [];
          const counters = this.stateOf(actor).counters;
          // 27.4: past its budget for the user turn, a hook is asked in shadow: recorded, and it does nothing.
          // A budget counts distinct calls: one this hook already denied is asked about in its own mode, and denied again.
          const subject = hookSubject(body.event);
          const budgeted = (spec: DecisionHookSpec) => budgetedMode(spec, hookActs(counters, spec.name), subject.kind === 'Some' && deniedBefore(counters, spec.name, subject.value));
          const own: HookAsk = { spec: hook.spec, ...budgeted(hook.spec) };
          // The decision hooks next at this gate that ask the same service are asked in the same request.
          const others: HookAsk[] = body.alongside.flatMap((name) => {
            const next = this.decisionHookFor(actor, name);
            return next.kind === 'Decision' && next.spec.service === hook.spec.service ? [{ spec: next.spec, ...budgeted(next.spec) }] : [];
          });
          // The controller `decide` registered is removed however this ends: reading the records can throw after the answer came.
          const [decided, ...further] = await this.inSpan(span, effect.id, records, () => this.decideHooks(actor, effect.id, [own, ...others], body.event, parameters, records)).finally(() => this.aborts.delete(effect.id));
          const ahead: AheadDecision[] = others.flatMap((other, index) => {
            const report = further[index]?.report;
            return report === undefined ? [] : [{ hook: other.spec.name, report }];
          });
          // DM4: what the answer does is the core's to say, and it can only deny or add context.
          const answer = decisionHookAnswer(own.mode, decided.outcome, hook.spec.onYes);
          this.endSpan(span, effect.id, records, hookStatus(answer), [['fwa.outcome', answer.kind], ['fwa.decision.budget', own.budget], ['fwa.decision.hooks', 1 + ahead.length]]);
          runner.answer(effect.id, { kind: 'HookVerdict', at: timers.now(), effect: effect.id, answer, decision: decided.report, ahead, egress: records }, true);
          return;
        }
        const output = await this.inSpan(span, effect.id, [], () => this.deps.hooks.run(body.hook, body.event, effect.deadlineMs));
        if (output.kind === 'TimedOut' && this.expired.has(effect.id)) {
          // K4 has answered it already, as timed out: the runner, which keeps the same deadline, says only that again.
          this.endSpan(span, effect.id, [], hookStatus(output), [['fwa.outcome', output.kind]]);
          return;
        }
        // D51: new arguments are parsed here with the tool's own parser, so the log holds both calls and the core checks the parsed one.
        const event = body.event;
        const answer: HookAnswer =
          output.kind !== 'Rewrite'
            ? output
            : event.point !== 'BeforeToolCall'
              ? { kind: 'Malformed', detail: `a hook at ${event.point} returned Rewrite; only a hook at BeforeToolCall may rewrite a call` }
              : { kind: 'Rewritten', reason: output.reason, arguments: output.arguments, original: event.invocation, rewritten: tools.parse(event.invocation.tool, output.arguments, parseContext) };
        this.endSpan(span, effect.id, [], hookStatus(answer), [['fwa.outcome', answer.kind]]);
        runner.answer(effect.id, { kind: 'HookVerdict', at: timers.now(), effect: effect.id, answer, decision: { kind: 'NoDecision' }, ahead: [], egress: [] }, true);
        return;
      }

      case 'RunHookCommand': {
        // D52: a program run of the agent's own, in its layer, as its role, under the program limits; the shell is the realm's (T8).
        const hook = this.deps.config.hooks.find((candidate) => candidate.name === body.hook);
        if (hook === undefined || hook.kind !== 'Command') throw new Error(`there is no command hook named "${body.hook}"`);
        const limits = hook.timeout.kind === 'Seconds' ? { ...body.request.limits, wallMs: count(Math.min(body.request.limits.wallMs, hook.timeout.seconds * 1000)) } : body.request.limits;
        const quoted = wire.hookEvent.encode(body.event).replaceAll("'", "'\\''");
        const request: ExecRequest = { ...body.request, limits, program: { kind: 'Shell', command: `FWA_HOOK_EVENT='${quoted}'\n${hook.command}` } };
        const span = this.observe.begin(effect.id, `hook ${body.hook}`, 'Internal', [['fwa.hook.name', body.hook], ['fwa.hook.point', body.event.point], ['fwa.program', 'Shell']], correlation({ realmRun: request.execution }));
        const result = await this.inSpan(span, effect.id, [], () =>
          workspace.exec(
            request,
            (call) => {
              // The realm's shell calls no tools; a call that came anyway is refused, never run as the hook.
              workspace.hostReturn(request.execution, call.index, call.index, { kind: 'Failed', content: textPayload('a command hook cannot call tools') });
            },
            { trace: some(span.context), started: () => runner.workStarted(effect.id) },
          ),
        );
        const answer: HookAnswer = { kind: 'Ran', end: result.end, stdout: octetPayload(result.stdout), stderr: octetPayload(result.stderr), changes: result.changes };
        this.observe.realmRun(span, 'Shell', result.end.kind, started);
        this.endSpan(span, effect.id, [], hookStatus(answer), [['fwa.outcome', answer.kind], ['fwa.process.end', result.end.kind]]);
        runner.answer(effect.id, { kind: 'HookVerdict', at: timers.now(), effect: effect.id, answer, decision: { kind: 'NoDecision' }, ahead: [], egress: [] }, true);
        return;
      }

      case 'Egress': {
        const span = this.observe.begin(effect.id, `egress ${body.request.method}`, 'Internal', [['http.request.method', body.request.method], ['server.address', body.request.url.host]], []);
        let outcome: EgressOutcome;
        try {
          outcome = await this.inSpan(span, effect.id, [], () => this.deps.egress.request(body.request, this.signalFor(effect.id)));
        } finally {
          this.aborts.delete(effect.id);
        }
        const forCode = body.request.caller.kind === 'Sandbox';
        const content =
          outcome.kind === 'Responded'
            ? forCode
              ? renderResponseForCode(outcome.response)
              : renderResponseForModel(outcome.response)
            : textPayload('');
        this.endSpan(span, effect.id, outcome.records, outcome.kind === 'Responded' ? { kind: 'Ok' } : { kind: 'Error', message: outcome.kind === 'Denied' ? `denied: ${outcome.denial.kind}` : outcome.detail }, [['fwa.outcome', outcome.kind]]);
        runner.answer(effect.id, { kind: 'EgressResult', at: timers.now(), effect: effect.id, outcome, content }, true);
        return;
      }

      case 'WorkspaceOp': {
        const op = body.op;
        switch (op.kind) {
          case 'Fs': {
            const reply = await workspace.fs(op.request);
            if (effect.mode === 'Detached') {
              if (reply.kind === 'FsFailed') throw new Error(`workspace write failed: ${reply.error.kind}`);
              return;
            }
            const shown = op.render === 'ForModel' ? this.shownImage(actor, op.request, reply) : none;
            const content = shown.kind === 'Some' ? shown.value.content : op.render === 'ForCode' ? renderFsReplyForCode(reply) : renderFsReplyForModel(reply);
            const images = shown.kind === 'Some' ? [shown.value.image] : [];
            runner.answer(effect.id, { kind: 'WorkspaceResult', at: timers.now(), effect: effect.id, body: { kind: 'Fs', reply, content, images } }, true);
            return;
          }
          case 'Exec': {
            const span = this.observe.begin(effect.id, `execute_code ${op.request.program.kind}`, 'Internal', [['fwa.program', op.request.program.kind]], correlation({ realmRun: op.request.execution }));
            // What the program sends through the relay is made in this span (OB2).
            const running = this.observe.run(op.request.execution, span.context);
            let result: ProcessResult;
            try {
              result = await this.inSpan(span, effect.id, [], () => workspace.exec(op.request, (call) => {
              // The request comes from the untrusted realm and is parsed like any other input (19.2).
              const invocation: ToolInvocation = this.deps.callableFromCode.includes(call.tool)
                ? tools.parse(call.tool, call.args, parseContext)
                : { kind: 'Invalid', tool: call.tool, args: call.args, problem: `the tool "${call.tool}" cannot be called from code` };
              runner.answer(
                effect.id,
                { kind: 'WorkspaceResult', at: timers.now(), effect: effect.id, body: { kind: 'HostCall', index: call.index, invocation, argHash: invocationHash(invocation) } },
                false,
              );
              }, { trace: some(span.context), started: () => runner.workStarted(effect.id) }));
            } finally {
              running();
            }
            const content = renderProcessForModel(result.end, result.stdout, result.stderr, result.value);
            this.observe.realmRun(span, op.request.program.kind, result.end.kind, started);
            this.endSpan(span, effect.id, [], result.end.kind === 'Exited' && result.end.code === 0 ? { kind: 'Ok' } : { kind: 'Error', message: result.end.kind === 'Exited' ? `exit code ${result.end.code}` : result.end.kind }, [['fwa.process.end', result.end.kind]]);
            runner.answer(effect.id, { kind: 'WorkspaceResult', at: timers.now(), effect: effect.id, body: { kind: 'ProcessEnded', end: result.end, content, changes: result.changes } }, true);
            return;
          }
          case 'HostReturn':
            workspace.hostReturn(op.execution, op.index, op.order, op.result);
            return;
          case 'Kill':
            workspace.kill(op.execution, 'Ask');
            return;
        }
        return;
      }

      case 'SendMail':
        this.route(actor, body.to, body.body, some(effect.id));
        return;

      case 'RecordLink':
        this.record(actor, effect.id, body.record);
        return;

      case 'SpawnAgent':
        this.spawn(actor, body);
        return;

      default:
        absurd(body);
    }
  }

  private async callModel(
    actor: ActorId,
    effect: EffectId,
    body: Extract<Effect['body'], { kind: 'CallModel' }>,
    parameters: AgentParameters,
    records: EgressRecord[],
  ): Promise<Result<AssistantMessage, ModelFailure>> {
    const events = this.read(actor, body.fromSeq, body.throughSeq);
    const injected = body.purpose === 'Turn' ? this.injectedFacts() : [];
    const request = assembleRequest(parameters, { purpose: body.purpose, model: body.model, loadedTools: body.tools, events, injected });
    const egress = this.egressFor(actor, effect, parameters, { kind: 'NoTool' });
    return this.ask(request, parameters.role.name, effect, egress, { workingDirectory: parameters.workingDirectory, memory: parameters.memory }, records, (text) => this.deps.notify({ kind: 'Delta', actor, text }));
  }

  /**
   * Puts one model-judged acceptance check to the judge (MA12). The judge is
   * shown the files the task changed, as they are in its layer now, up to the
   * configured number of bytes in all; it is not shown the task's conversation.
   *
   * When the configuration says so, the check is put to the decision model
   * first, over the same material (27.5). A check that settles is not put to
   * the judge model: that call not made is the saving.
   */
  private async judge(
    actor: ActorId,
    effect: EffectId,
    body: Extract<Effect['body'], { kind: 'Judge' }>,
    parameters: AgentParameters,
    records: EgressRecord[],
  ): Promise<{ readonly decision: DecisionReport; readonly result: Extract<AgentMessage, { kind: 'JudgeResult' }>['result'] }> {
    const files: JudgeFile[] = [];
    let left: number = this.deps.config.acceptanceJudge.evidenceBytes;
    for (const path of changedFiles(this.read(actor, 0, body.throughSeq))) {
      if (left <= 0) {
        files.push({ kind: 'NotShown', path, why: 'the limit on what a judge is shown was reached' });
        continue;
      }
      const reply = await this.deps.workspace.fs({ kind: 'Read', layer: body.layer, path, range: { kind: 'Bytes', offset: 0, length: left } });
      if (reply.kind === 'FsFailed') {
        files.push(reply.error.kind === 'NotFound' ? { kind: 'Gone', path } : { kind: 'NotShown', path, why: describeFsError(reply.error) });
        continue;
      }
      if (reply.kind !== 'ReadDone') throw new Error(`the workspace answered a read of ${path} with ${reply.kind}`);
      const text = evidenceText(reply.content.bytes, reply.coverage.kind === 'Whole');
      if (text.kind === 'None') {
        files.push({ kind: 'NotShown', path, why: `${reply.info.size} bytes that are not text` });
        continue;
      }
      files.push({ kind: 'Shown', path, content: text.value, totalBytes: reply.info.size });
      left -= text.value.bytes.length;
    }
    // An effect that passed its deadline while the files were read is waited for by nobody: no model is asked for it.
    if (this.expired.has(effect)) return { decision: { kind: 'NoDecision' }, result: { kind: 'NotAsked' } };
    const material = { objective: body.objective, name: body.name, criterion: body.criterion, answer: body.answer, files };
    // 27.7: as the user set it in this session, or as configured.
    const first = effectiveDecideFirst(this.deps.config.acceptanceJudge.decideFirst, this.stateOf(actor).decisionSettings);
    let decision: DecisionReport = { kind: 'NoDecision' };
    if (first.kind === 'On') {
      const [record] = await this.decide(
        effect,
        first.service,
        { state: judgeDecisionState(material), asks: [{ use: { kind: 'Judge', check: body.name }, mode: first.mode, thresholds: decideFirstThresholds(first), question: JUDGE_QUESTION, budget: 'Within' }], cacheKey: this.cacheKey(actor) },
        records,
      );
      decision = { kind: 'Asked', record };
      // The same pure function the core reads the record with says whether the judge model is still to be asked.
      // An effect abandoned at its deadline is waited for by nobody: the judge is not asked for it either.
      const abandoned = !this.aborts.delete(effect) || this.expired.has(effect);
      if (abandoned || judgeStep(record).kind !== 'AskJudge') return { decision, result: { kind: 'NotAsked' } };
    }
    const request = assembleJudgeRequest({ model: body.model, ...material });
    // The judge's words are not the agent's: nothing of them is streamed into its conversation.
    const egress = this.egressFor(actor, effect, parameters, { kind: 'NoTool' });
    const result = await this.ask(request, body.role, effect, egress, { workingDirectory: parameters.workingDirectory, memory: parameters.memory }, records, () => undefined);
    return { decision, result: result.ok ? { kind: 'Completed', message: result.value } : { kind: 'Failed', failure: result.error } };
  }

  /**
   * Puts yes/no questions about one state to the decision service, in one
   * request, for the effect that needs them, and returns a record for each
   * (27.3). The cost is counted against the egress budget of the role that
   * asked.
   */
  private async decide(effect: EffectId, name: DecisionServiceName, together: AskTogether, records: EgressRecord[]): Promise<NonEmptyArray<DecisionRecord>> {
    const { config, timers, egress } = this.deps;
    const service = decisionService(config.decisions, name);
    const port = this.deps.decisions.get(name);
    if (service === undefined || port === undefined) throw new Error(`a decision was asked of the decision service "${name}", and this session has none of that name`);
    const use = together.asks[0].use.kind;
    const span = this.observe.begin(effect, `decision ${use}`, 'Internal', [['gen_ai.request.model', service.model], ['fwa.decision.use', use], ['fwa.decision.mode', together.asks[0].mode.kind], ['fwa.decision.questions', together.asks.length]], []);
    // The controller stays registered until the answer is handed on, so `abandon` is seen by whoever asked.
    const signal = this.signalFor(effect);
    let asked: NonEmptyArray<DecisionRecord>;
    try {
      asked = await askYesNos({ decisions: port, timers, service }, together, { effect, signal, record: (entry) => records.push(entry) });
    } catch (cause) {
      // Nobody is handed the answer, so nobody would remove the controller.
      this.aborts.delete(effect);
      this.endSpan(span, effect, records, { kind: 'Error', message: cause instanceof Error ? cause.message : String(cause) }, []);
      throw cause;
    }
    let inputTokens = 0;
    for (const record of asked) {
      egress.recordSpend(service.role, record.cost);
      span.observer.count('fwa.cost', '{microUSD}', record.cost, [['gen_ai.request.model', service.model], ['fwa.decision.use', record.use.kind]]);
      inputTokens += record.usage.inputTokens;
    }
    this.endSpan(span, effect, records, { kind: 'Ok' }, [['gen_ai.usage.input_tokens', inputTokens], ['fwa.decision.outcome', asked[0].outcome.kind]]);
    return asked;
  }

  /**
   * The key a decision service may keep an agent's requests' cache under
   * (27.3): the same for every request of one agent in one session, and made
   * of nothing that names anyone.
   */
  private cacheKey(actor: ActorId): Option<string> {
    return some(`fwa-${hashBytes(new TextEncoder().encode(`${this.deps.session}/${actor}`)).slice(0, 32)}`);
  }

  /**
   * What the hook an agent called is, as its decision settings have it now
   * (27.7): a decision hook as the user set it or as configured, a hook of
   * another kind, or none, when the user turned it off or removed it since.
   */
  private decisionHookFor(actor: ActorId, name: HookName): { readonly kind: 'Decision'; readonly spec: DecisionHookSpec } | { readonly kind: 'Other' } | { readonly kind: 'Gone' } {
    const settings = this.stateOf(actor).decisionSettings;
    const set = settings.hooks.find((spec) => spec.name === name);
    if (set !== undefined) return { kind: 'Decision', spec: set };
    const configured = this.deps.config.hooks.find((candidate) => candidate.name === name);
    if (configured === undefined || settings.off.includes(name)) return { kind: 'Gone' };
    return configured.kind === 'Decision' ? { kind: 'Decision', spec: configured } : { kind: 'Other' };
  }

  /**
   * Asks decision hooks' questions about the event they were called for
   * (27.4): each hook's own, then its probes, all in one request about the
   * same state. The services answer every question apart, so each is asked,
   * and each hook's rule is applied to its own answers. Returns a report for
   * each hook, in the order given.
   */
  private async decideHooks(
    actor: ActorId,
    effect: EffectId,
    hooks: NonEmptyArray<HookAsk>,
    event: HookEvent,
    parameters: AgentParameters,
    records: EgressRecord[],
  ): Promise<NonEmptyArray<{ readonly report: DecisionReport; readonly outcome: DecisionOutcome }>> {
    const state = hookDecisionState(event, this.stateMaterial(actor, effect, event, parameters));
    if (state.kind !== 'Some') throw new Error(`the decision hook "${hooks[0].spec.name}" was run at ${event.point}, and there is no state to ask about there`);
    const asksOf = ({ spec, mode, budget }: HookAsk): NonEmptyArray<YesNoAsk> => {
      const ask = (probe: Option<string>, question: YesNoQuestion, thresholds: YesNoThresholds): YesNoAsk => ({ use: { kind: 'Hook', hook: spec.name, point: event.point, onYes: spec.onYes.kind, probe }, mode, thresholds, question, budget });
      // With further questions, the hook's own goes under the hook's name, so each row of a report is one question.
      return [ask(spec.probes.length === 0 ? none : some(spec.name), spec.question, spec.thresholds), ...spec.probes.map((probe) => ask(some(probe.name), probe.question, probe.thresholds))];
    };
    const [firstHook, ...restHooks] = hooks;
    const [firstAsk, ...restAsks] = asksOf(firstHook);
    const asked = await this.decide(effect, firstHook.spec.service, { state: state.value, asks: [firstAsk, ...restAsks, ...restHooks.flatMap((hook) => asksOf(hook))], cacheKey: this.cacheKey(actor) }, records);
    let at = 0;
    const reportOf = ({ spec }: HookAsk): { readonly report: DecisionReport; readonly outcome: DecisionOutcome } => {
      const total = spec.probes.length + 1;
      const [first, ...rest] = asked.slice(at, at + total);
      at += total;
      if (first === undefined) throw new Error('the decision service returned fewer records than questions were asked');
      if (spec.probes.length === 0) return { report: { kind: 'Asked', record: first }, outcome: first.outcome };
      const own: NonEmptyArray<DecisionRecord> = [first, ...rest];
      const settled = probeStep(spec.rule, own.map((record) => record.outcome), total);
      if (settled.kind !== 'Settled') throw new Error('every question was asked, and the rule is not settled');
      return { report: { kind: 'Probed', records: own, outcome: settled.outcome }, outcome: settled.outcome };
    };
    return [reportOf(firstHook), ...restHooks.map(reportOf)];
  }

  /**
   * What the log holds about a hook's event that the event itself does not
   * carry: a tool call's result, or the request and the answer a stop is
   * checked against. It is read from the events up to the hook's call, so a
   * question asked again after a restart is asked about the same thing.
   */
  private stateMaterial(actor: ActorId, effect: EffectId, event: HookEvent, parameters: AgentParameters): StateMaterial {
    if (event.point !== 'BeforeToolCall' && event.point !== 'BeforeSpawn' && event.point !== 'AfterToolCall' && event.point !== 'BeforeStop' && event.point !== 'SubagentStop') return { kind: 'None' };
    const near = seqOfEffect(effect);
    const call = this.read(actor, near, near + 1).find((entry) => entry.kind === 'hook_call' && entry.effect === effect);
    if (call === undefined || call.kind !== 'hook_call') throw new Error(`the log of ${actor} has no hook_call for ${effect}`);
    if (event.point === 'BeforeToolCall' || event.point === 'BeforeSpawn') {
      // A call is judged against what was asked for, and against what the tool says it does (27.2).
      const tool = event.point === 'BeforeToolCall' ? event.invocation.tool : undefined;
      const description = this.deps.tools.descriptors.find((descriptor) => descriptor.name === tool)?.description ?? '';
      return { kind: 'Request', request: currentRequest(parameters.task, this.read(actor, 0, call.seq)), description };
    }
    if (event.point === 'BeforeStop') return stopExchange(parameters.task, this.read(actor, 0, call.seq));
    if (event.point === 'SubagentStop') {
      // The report is recorded in the same step as the hook's call, just before it.
      const reported = [...this.read(actor, Math.max(0, call.seq - 64), call.seq)]
        .reverse()
        .find((entry) => entry.kind === 'mail_in' && ((entry.body.kind === 'TaskResult' && entry.body.result.child === event.child) || (entry.body.kind === 'WorkflowResult' && entry.body.result.workflow === event.child)));
      if (reported === undefined || reported.kind !== 'mail_in' || (reported.body.kind !== 'TaskResult' && reported.body.kind !== 'WorkflowResult')) {
        throw new Error(`the log of ${actor} has no report of ${event.child} before the hook_call for ${effect}`);
      }
      return { kind: 'ChildReport', report: reported.body };
    }
    if (call.site.kind !== 'Slot') throw new Error(`the hook_call for ${effect} is at ${event.point} and names no tool call`);
    // The result is a few events back as a rule; look there first, then further.
    for (let span = 64; ; span *= 8) {
      const from = Math.max(0, call.seq - span);
      const outcome = toolOutcomeFor(call.site.ref, this.read(actor, from, call.seq));
      if (outcome.kind === 'Some') return { kind: 'ToolResult', outcome: outcome.value };
      if (from === 0) throw new Error(`the log of ${actor} has no result for the tool call that ${effect} follows`);
    }
  }

  /**
   * F7: runs the queries named in configuration against the fact graph as it is now.
   * A query that fails is shown as its error, where its rows would have been: the
   * same answer the query tool gives, and the model can act on it.
   */
  private injectedFacts(): readonly InjectedData[] {
    return this.deps.config.injectedFacts.map(({ name, query }) => {
      const result = this.deps.facts.query(query);
      return result.ok
        ? { name, content: jsonPayload(queryOutputCodec.encode(result.value)) }
        : { name: `${name} (the query failed)`, content: jsonPayload(factErrorCodec.encode(result.error)) };
    });
  }

  /**
   * The way out for the requests an agent's effect makes (26.3): the proxy,
   * with the deployment's egress hooks asked about each request when any
   * attaches to an egress point. The session's own roles (filing a record, the
   * repository role, the decision service) do not come through here.
   */
  private egressFor(actor: ActorId, effect: EffectId, parameters: AgentParameters, tool: HookSubject['tool']): Pick<EgressProxy, 'request' | 'fetchFor'> {
    const { egress, hooks, timers } = this.deps;
    if (!hasEgressHooks(parameters.hooks)) return egress;
    const { runner } = this.agent(actor);
    return gatedEgress(
      egress,
      egressHookGate({
        hooks,
        definitions: parameters.hooks,
        deadlineMs: parameters.deadlines.runHook,
        agent: actor,
        effect,
        tool,
        recorded: () =>
          this.read(actor, seqOfEffect(effect), Number.MAX_SAFE_INTEGER).flatMap((event) =>
            event.kind === 'egress_hook' && event.effect === effect ? [{ effect, index: event.index, hook: event.hook, event: event.event, answer: event.answer }] : [],
          ),
        commit: (verdict) => runner.answer(effect, { kind: 'EgressHookVerdict', at: timers.now(), ...verdict }, false),
      }),
    );
  }

  /** Sends one request to its provider, under `role`'s egress rules, repeating it only as principle 2 allows. */
  private async ask(
    request: ModelRequest,
    role: RoleName,
    effect: EffectId,
    via: Pick<EgressProxy, 'fetchFor'>,
    parseContext: ParseContext,
    records: EgressRecord[],
    onDelta: (text: string) => void,
  ): Promise<Result<AssistantMessage, ModelFailure>> {
    const { timers, egress, tools, config } = this.deps;
    const body = { model: request.model };
    const provider = this.deps.providers.find((candidate) => candidate.name === body.model.provider);
    if (provider === undefined) return { ok: false, error: { kind: 'UnsupportedCapability', capability: `provider ${body.model.provider}` } };
    const proxied = via.fetchFor(role, { kind: 'Model', effect }, (record) => records.push(record));
    // One signal for the call and its repeats: once nobody waits for the answer, nothing more is sent.
    const signal = this.signalFor(effect);
    let retried = 0;
    try {
      for (;;) {
        const started = timers.now();
        const span = this.observe.begin(effect, `chat ${body.model.model}`, 'Client', [['gen_ai.operation.name', 'chat'], ['gen_ai.system', body.model.provider], ['gen_ai.request.model', body.model.model], ['fwa.retried', retried]], []);
        let streaming = true;
        let published = false;
        const result = await this.inSpan(span, effect, records, () =>
          provider.call(request, {
            idempotencyKey: effect,
            signal,
            fetch: proxied,
            parseToolCall: (name, args) => tools.parse(name, args, parseContext),
            onDelta: (text) => {
              // Internal summaries and stale callbacks must never appear in a later answer.
              if (!streaming || signal.aborted || request.purpose !== 'Turn' || text === '') return;
              published = true;
              onDelta(text);
            },
            image: (image) => this.imageBytes(image),
          }),
        ).finally(() => { streaming = false; });
        if (result.ok) {
          const cost = microUsd(usageCost(result.value.usage, body.model.pricing));
          this.observe.modelCall(span, body.model.provider, body.model.model, started, some({ input: result.value.usage.input, output: result.value.usage.output, costMicroUsd: cost }), none);
          this.endSpan(span, effect, records, { kind: 'Ok' }, [['gen_ai.usage.input_tokens', result.value.usage.input], ['gen_ai.usage.output_tokens', result.value.usage.output]]);
          egress.recordSpend(role, cost);
          return result;
        }
        this.observe.modelCall(span, body.model.provider, body.model.model, started, none, some(result.error.kind));
        this.endSpan(span, effect, records, { kind: 'Error', message: result.error.kind }, [['error.type', result.error.kind]]);
        // Principle 2: the identical request may be repeated a bounded number of
        // times under the same idempotency key. Nothing else is tried.
        const failure: Result<AssistantMessage, ModelFailure> = result.error.kind === 'ProviderError' ? { ok: false, error: { ...result.error, retried } } : result;
        // Clients cannot retract a partial stream. Retrying now would concatenate two answers.
        if (published || signal.aborted || !retryable(result.error) || retried >= config.modelRetries) return failure;
        retried++;
        // Once nobody waits for the answer, the wait ends and the request is not repeated.
        await new Promise<void>((resolve) => {
          const aborted = (): void => {
            cancel();
            resolve();
          };
          const cancel = timers.after(500 * 2 ** (retried - 1), () => {
            signal.removeEventListener('abort', aborted);
            resolve();
          });
          signal.addEventListener('abort', aborted, { once: true });
        });
        if (signal.aborted) return failure;
      }
    } finally {
      this.aborts.delete(effect);
    }
  }

  /**
   * A program a tool call runs has started: the call's deadline counts from here (K4). A call made from
   * a running program has no deadline of its own; that program's is already running.
   */
  private callStarted(call: CallContext): void {
    if (call.caller.kind !== 'Code') this.agent(call.agent).runner.workStarted(call.effect);
  }

  /**
   * Runs a code indexer in the sandbox for a `facts_index` call (22.7, D35):
   * a program like any other, with the caller's own path rules and process
   * limits. A call made from a running program names that program, which
   * waits for the answer.
   */
  private async runIndexer(call: CallContext, language: IndexedLanguage, files: readonly WorkspacePath[]): Promise<IndexerRun> {
    const { workspace } = this.deps;
    const { parameters } = this.agent(call.agent);
    const execution = `${call.effect}.index`;
    if (!ExecutionId.is(execution)) throw new Error(`cannot form an execution id from "${execution}"`);
    // Once nobody waits for the call, the run is ended and what it found is not used.
    const signal = call.signal;
    // A signal that has already fired does not fire again for a listener added now.
    if (signal.aborted) return { kind: 'Abandoned' };
    signal.addEventListener('abort', () => workspace.kill(execution, 'Ask'), { once: true });
    const result = await workspace.exec(
      {
        execution,
        layer: call.layer,
        cwd: parameters.workingDirectory,
        program: { kind: 'Index', language, files, within: call.caller.kind === 'Code' ? some(call.caller.execution) : none },
        limits: parameters.processLimits,
        seed: { time: call.at, random: 0 },
        access: programAccess(parameters),
      },
      // An indexer has no tools. One that asks for a tool is not the indexer.
      () => workspace.kill(execution, 'Ask'),
      { trace: this.deps.traces.get(call.effect), started: () => this.callStarted(call) },
    );
    if (signal.aborted) return { kind: 'Abandoned' };
    return { kind: 'Ended', end: result.end, value: result.value, stderr: result.stderr };
  }

  /**
   * Runs the type checker in the sandbox for a `typecheck` call (30.3): a
   * program like any other, with the caller's own path rules, and the time and
   * memory of the configuration's `typecheck` section in place of a program's.
   * It runs in the call's span (OB2); a checker that ends without its answer is
   * logged there as a warning, for an operator, besides what the model is told.
   */
  private async runTypecheck(call: CallContext, target: TypecheckTarget): Promise<IndexerRun> {
    const { workspace, config } = this.deps;
    const { parameters } = this.agent(call.agent);
    const execution = `${call.effect}.typecheck`;
    if (!ExecutionId.is(execution)) throw new Error(`cannot form an execution id from "${execution}"`);
    const signal = call.signal;
    if (signal.aborted) return { kind: 'Abandoned' };
    signal.addEventListener('abort', () => workspace.kill(execution, 'Ask'), { once: true });
    const limits = config.typecheck;
    const trace = this.deps.traces.get(call.effect);
    const result = await workspace.exec(
      {
        execution,
        layer: call.layer,
        cwd: parameters.workingDirectory,
        program: { kind: 'Typecheck', target, maxFiles: limits.maxFiles, maxDiagnostics: limits.maxDiagnostics },
        limits: { ...parameters.processLimits, wallMs: limits.wallMs, memoryBytes: limits.memoryBytes },
        seed: { time: call.at, random: 0 },
        access: programAccess(parameters),
      },
      // The checker has no tools. One that asks for a tool is not the checker.
      () => workspace.kill(execution, 'Ask'),
      { trace, started: () => this.callStarted(call) },
    );
    if (signal.aborted) return { kind: 'Abandoned' };
    if (result.end.kind !== 'Exited' || result.end.code !== 0 || result.value.kind === 'None') {
      const ended = result.end.kind === 'Exited' ? `exit code ${result.end.code}` : result.end.kind;
      this.observe.forActor(call.agent).within(trace).warn(`the type checker ended without its answer: ${ended}`, [...correlation({ realmRun: execution }), ['fwa.process.end', result.end.kind]]);
    }
    return { kind: 'Ended', end: result.end, value: result.value, stderr: result.stderr };
  }

  private makeToolHost(): SessionToolHost {
    const { store, config } = this.deps;
    return {
      workspace: this.deps.workspace,
      config,
      improve: this.improve,
      facts: this.deps.facts,
      installPackages: (request, call) => this.deps.packages.install({ ...request, layer: call.layer, fetch: call.fetch }),
      git: {
        settings: { ...config.git, maxFileBytes: config.filesystem.maxFileBytes },
        realm: (request) => this.deps.workspace.git(request),
      },
      npm: {
        settings: config.npm.kind === 'Off' ? config.npm : { ...config.npm, maxFileBytes: config.filesystem.maxFileBytes },
        realm: (request) => this.deps.workspace.npm(request),
      },
      sandbox: {
        access: (agent) => programAccess(this.agent(agent).parameters),
        fs: (request) => this.deps.workspace.fs(request),
        index: (call, language, files) => this.runIndexer(call, language, files),
      },
      typecheck: (call, target) => this.runTypecheck(call, target),
      diffSettings: { bounds: config.diff, hidden: hiddenPatterns(config.project.protectedPaths) },
      ownChanges: (call, against, visit) => ownChanges({ project: this.project, events: () => this.read(call.agent, 0, call.seq), forkBase: () => this.agentBase(call.agent) }, call, against, visit),
      // G7: an agent reads only its own conversation.
      searchHistory: (agent, query, limit) =>
        store
          .search(query, limit, agent)
          .map((hit) => ({ conversation: hit.actor, seq: hit.seq, kind: hit.kind, excerpt: hit.excerpt })),
      selfManifest: () => this.deps.manifest,
      selfConfig: () => configShown(publicConfigJson(config)),
      // H1, L5: the hooks the user wrote or changed (27.7) are shown by name, as `self_config` shows the configuration's.
      selfState: (agent) => {
        const state = this.agent(agent).runner.state;
        return stateShown(wire.agentState.encode({ ...state, decisionSettings: hiddenDecisionSettings(state.decisionSettings) }));
      },
      selfEvents: (agent, fromSeq, limit, kind: Option<string>) => {
        const lines: string[] = [];
        // Read a page at a time, so that the first few lines of a long log do not load all of it.
        for (let from = fromSeq; lines.length < limit; from += EVENT_PAGE) {
          const page = store.readEvents(agent, from, from + EVENT_PAGE - 1);
          for (const stored of page) {
            if (kind.kind === 'Some' && stored.kind !== kind.value) continue;
            // A checkpoint repeats the whole state; it is named, not shown.
            // D4.3: nor the numbers a decision was made by.
            lines.push(stored.kind === 'checkpoint' ? `{"kind":"checkpoint","seq":${stored.seq}}` : eventShown(stored.kind === 'decision_settings' ? hiddenSettingsEvent(stored) : wire.upgradedEventText(stored.body, stored.version)));
            if (lines.length >= limit) break;
          }
          if (page.length < EVENT_PAGE) break;
        }
        return lines.join('\n');
      },
      selfMetrics: async () => {
        const totals = [...this.agents.entries()].map(([id, { runner }]) => {
          const c = runner.state.counters;
          // Decisions are in the totals, since they count against the same bounds, and are also shown apart (DM9).
          return `{"agent":${JSON.stringify(id)},"modelTurns":${c.modelTurnsSession},"tokens":${c.tokens},"spendMicroUsd":${c.spend},"userTurns":${c.userTurns},"spawns":${c.spawns},"decisions":${c.decisions},"decisionTokens":${c.decisionTokens},"decisionSpendMicroUsd":${c.decisionSpend}}`;
        });
        const usage = this.deps.egress.usage().session;
        // The metrics are those `fwa metrics` reads, summed (design 31).
        return `{"agents":[${totals.join(',')}],"egress":{"requests":${usage.requests},"bytes":${usage.bytes},"spendMicroUsd":${usage.spend}},"metrics":${await this.observe.metrics(METRIC_READ)}}`;
      },
      selfTraces: (limit) => this.observe.traces(limit),
    };
  }
}

/** How many events `self_events` reads from the store at a time. */
const EVENT_PAGE = 256;

/** A `decision_settings` event as `self_events` shows it: its hooks by name (H1, L5). */
function hiddenSettingsEvent(stored: { readonly seq: number; readonly body: string; readonly version: number }): string {
  const parsed = parseJson(wire.agentEvent, wire.upgradedEventText(stored.body, stored.version));
  if (!parsed.ok) throw new Error(`event ${stored.seq} does not parse at ${parsed.error.path}`);
  const event = parsed.value;
  return wire.agentEvent.encode(event.kind === 'decision_settings' ? { ...event, settings: hiddenDecisionSettings(event.settings) } : event);
}

function microUsd(value: number): MicroUsd {
  if (MicroUsd.is(value)) return value;
  throw new Error(`not an amount: ${value}`);
}

/** The sequence number of the event that recorded an effect: effect ids are derived from it. */
function seqOfEffect(id: EffectId): EventSeq {
  const match = /#(\d+):/.exec(id);
  const value = match === null ? Number.NaN : Number(match[1]);
  if (EventSeq.is(value)) return value;
  throw new Error(`effect id "${id}" carries no sequence number`);
}
