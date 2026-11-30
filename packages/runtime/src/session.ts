// A session: its actors and the performing of their effects through the ports
// (8.3 step 5). Everything here is mechanical. No tool is chosen, no result
// interpreted, and nothing is retried by a different route.

import { ActorId, ExecutionId, absurd, assembleRequest, childParameters, directoryActor, makeWorkflow, utf8Decode, haltEvents, invocationHash, makeAgent, none, programAccess, some, textPayload, usageCost } from '@fwa/core';
import type {
  MailBody,
  TaskResult,
  WorkflowEvent,
  WorkflowMessage,
  WorkflowParameters,
  WorkflowState,
  AgentEvent,
  AgentMessage,
  AgentParameters,
  AgentState,
  AssistantMessage,
  DirectoryEvent,
  DirectoryMessage,
  DirectoryState,
  Effect,
  EffectId,
  EgressRecord,
  Identity,
  IndexedLanguage,
  LayerId,
  Millis,
  ModelFailure,
  Option,
  Priority,
  Result,
  SessionId,
  StopReason,
  WorkspacePath,
} from '@fwa/core';
import { conformsTo, parseJson, wire } from '@fwa/codec';
import type { EgressProxy } from '@fwa/egress';
import { bugRecordCodec, coreFaultRecord } from '@fwa/self';
import { renderFsReplyForCode, renderFsReplyForModel, renderProcessForModel, renderResponseForCode, renderResponseForModel } from '@fwa/tools';
import type { CallContext, FactsPort, IndexHost, IndexerRun, ToolHost, ToolRegistry } from '@fwa/tools';
import { actorSpec } from './actor-spec.ts';
import { agentParameters, publicConfigJson } from './config.ts';
import type { Config } from './config.ts';
import type { ActorRecord, Hooks, ModelProvider, Store, Telemetry, TelemetryValue, Timers, Workspace } from './ports.ts';
import { ActorRunner } from './runner.ts';
import type { ActorBinding } from './runner.ts';

export type SessionNotice =
  | { readonly kind: 'Event'; readonly actor: ActorId; readonly event: AgentEvent }
  | { readonly kind: 'DirectoryEvent'; readonly event: DirectoryEvent }
  | { readonly kind: 'WorkflowEvent'; readonly actor: ActorId; readonly event: WorkflowEvent }
  /** Streamed model text. Shown to clients, never persisted (8.1). */
  | { readonly kind: 'Delta'; readonly actor: ActorId; readonly text: string }
  | { readonly kind: 'Fault'; readonly actor: ActorId; readonly detail: string };

export interface SessionDeps {
  readonly config: Config;
  readonly identity: Identity;
  readonly session: SessionId;
  readonly store: Store;
  readonly timers: Timers;
  readonly telemetry: Telemetry;
  readonly workspace: Workspace;
  readonly hooks: Hooks;
  readonly egress: EgressProxy;
  readonly providers: readonly ModelProvider[];
  readonly tools: ToolRegistry<ToolHost & IndexHost>;
  /** The project memory (D31): on the agent side, never in the sandbox. */
  readonly facts: FactsPort;
  /** The self-manifest in brief, as JSON text; the whole of it is in `/self/manifest.json` (X1, X4). */
  readonly manifest: string;
  /** The writable layer a new session's main agent starts in. */
  readonly initialLayer: LayerId;
  readonly notify: (notice: SessionNotice) => void;
}

interface Span {
  readonly name: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly attributes: readonly (readonly [string, TelemetryValue])[];
}

function actorId(text: string): ActorId {
  if (ActorId.is(text)) return text;
  throw new Error(`not an actor id: ${text}`);
}

export const MAIN_AGENT = actorId('main');
export const DIRECTORY = actorId('directory');

const TRACE_BUFFER = 200;

function priorityOfAgentMessage(message: AgentMessage): Priority {
  switch (message.kind) {
    case 'UserMessage':
      return message.priority;
    case 'StopRequested':
    case 'CancelRequested':
    case 'DeletionRequested':
    case 'Resumed':
      return 'Interrupt';
    case 'ModelChanged':
      return 'Later';
    case 'ModelResult':
    case 'ToolResult':
    case 'HookVerdict':
    case 'EgressResult':
    case 'WorkspaceResult':
    case 'Mail':
    case 'TimerFired':
    case 'EffectFailed':
      return 'Next';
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
  private readonly spans: Span[] = [];
  private readonly aborts = new Map<string, AbortController>();
  private readonly toolHost: ToolHost & IndexHost;

  constructor(deps: SessionDeps) {
    this.deps = deps;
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
  }

  /** Starts every actor of the session. Starting is recovering (K2). */
  start(): void {
    const { store } = this.deps;
    this.directory.start();
    if (store.getActor(MAIN_AGENT).kind === 'None') {
      store.putActor({ id: MAIN_AGENT, kind: 'Agent', spec: actorSpec.encode({ kind: 'Root', layer: this.deps.initialLayer }), createdAt: this.deps.timers.now() });
    }
    // Parents are created before their children, so every child finds its parent's parameters.
    const created: { start(): void }[] = [];
    for (const record of store.listActors()) {
      if (record.kind === 'Agent') created.push(this.adopt(record));
      else if (record.kind === 'Workflow') created.push(this.adoptWorkflow(record));
    }
    for (const runner of created) runner.start();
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
      });
    } else {
      // L4: a child's parameters are the intersection of its parent's and its brief's.
      if (spec.value.kind !== 'Child') throw new Error(`actor "${record.id}" is stored as an agent but its spec is a ${spec.value.kind}`);
      // A workflow holds no grants of its own: its nodes are narrowed from the agent that spawned it (20.2).
      const workflow = this.workflows.get(spec.value.parent);
      const granting = workflow === undefined ? spec.value.parent : workflow.parameters.spawner;
      const narrowed = childParameters(this.agent(granting).parameters, record.id, spec.value.brief, spec.value.layer, spec.value.depth, spec.value.parent, spec.value.inputs);
      if (!narrowed.ok) throw new Error(`actor "${record.id}": role "${narrowed.error.role}" is not in the role catalogue`);
      parameters = narrowed.value;
    }
    const runner = new ActorRunner(this.agentBinding(parameters), {
      store,
      timers: this.deps.timers,
      perform: (actor, effect) => this.perform(actor, effect),
      committed: (actor, events) => {
        for (const event of events) {
          this.deps.notify({ kind: 'Event', actor, event });
          if (event.kind === 'stopped') this.afterStop(actor, event.reason);
        }
      },
      expired: (_actor, effect) => this.abandon(effect),
      faulted: (actor, detail, _from, message) => this.recordFault(actor, detail, message),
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
        halt: () => [],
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
      case 'RunTool':
      case 'RunHook':
      case 'Egress':
      case 'SetTimer':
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
        spec: actorSpec.encode({ kind: 'Workflow', spawner: parent, workflow: body.what.workflow, start: body.layer, depth: body.depth }),
        createdAt,
      };
      this.deps.store.putActor(record);
      this.adoptWorkflow(record).start();
      return;
    }
    const record: ActorRecord = {
      id: body.child,
      kind: 'Agent',
      spec: actorSpec.encode({ kind: 'Child', parent, brief: body.what.brief, layer: body.layer, depth: body.depth, inputs: body.what.inputs }),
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
    if (workflow !== undefined) {
      let message: WorkflowMessage;
      if (mail.kind === 'Cancel') message = { kind: 'CancelRequested', at, by: from };
      else if (mail.kind === 'TaskResult') message = { kind: 'NodeReported', at, from, result: this.checked(from, mail.result) };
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
    const controller = this.aborts.get(effect);
    if (controller === undefined) return;
    this.aborts.delete(effect);
    controller.abort();
  }

  /** A stopped agent's in-flight requests are abandoned. One the shell halted is also reported for, since it cannot report itself. */
  private afterStop(actor: ActorId, reason: StopReason): void {
    for (const [effect, controller] of [...this.aborts]) {
      if (!effect.startsWith(`${actor}#`)) continue;
      this.aborts.delete(effect);
      controller.abort();
    }
    if (reason.kind !== 'CoreFault' && reason.kind !== 'RecoveryFailed') return;
    const halted = this.agents.get(actor);
    if (halted === undefined) return;
    const state = halted.runner.state;
    // Its children would otherwise run on with nobody to report to.
    for (const child of state.children) {
      if (child.status.kind === 'Running' || child.status.kind === 'Cancelling') this.route(actor, child.id, { kind: 'Cancel' }, none);
    }
    // Its parent is told on its behalf, so nothing waits on it forever. What it had set aside for children counts as used.
    if (halted.parameters.task.kind === 'Delegated') {
      const c = state.counters;
      this.route(
        actor,
        halted.parameters.task.parent,
        {
          kind: 'TaskResult',
          result: { child: actor, outcome: { kind: 'Failed', reason: `the agent was halted: ${reason.detail}` }, layer: state.layer, base: halted.parameters.layer, tokens: c.tokens + c.reservedTokens, spend: c.spend + c.reservedSpend },
        },
        none,
      );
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
    const known = store.getValue('bugs');
    store.setValue('bugs', `${known.kind === 'Some' ? `${known.value}\n` : ''}${bugRecordCodec.encode(record)}`);
    this.deps.notify({ kind: 'Fault', actor, detail });
  }

  /** The bug records this session holds (18.1). */
  bugs(): readonly string[] {
    const index = this.deps.store.getValue('bugs');
    return index.kind === 'Some' ? index.value.split('\n').filter((line) => line !== '') : [];
  }

  // --- the client side (A2, G4) ---------------------------------------------------

  send(text: string, priority: Priority): void {
    this.agent(MAIN_AGENT).runner.deliver({ kind: 'UserMessage', at: this.deps.timers.now(), text, priority });
  }

  stop(): void {
    this.agent(MAIN_AGENT).runner.deliver({ kind: 'StopRequested', at: this.deps.timers.now() });
  }

  stateOf(actor: ActorId): AgentState {
    return this.agent(actor).runner.state;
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
      const parsed = parseJson(wire.agentEvent, stored.body);
      if (!parsed.ok) throw new Error(`log of ${actor}: event ${stored.seq} does not parse at ${parsed.error.path}`);
      return parsed.value;
    });
  }

  // --- bindings ---------------------------------------------------------------------

  private agent(actor: ActorId): { readonly runner: ActorRunner<AgentState, AgentMessage, AgentEvent>; readonly parameters: AgentParameters } {
    const found = this.agents.get(actor);
    if (found === undefined) throw new Error(`there is no agent "${actor}" in this session`);
    return found;
  }

  private agentBinding(parameters: AgentParameters): ActorBinding<AgentState, AgentMessage, AgentEvent> {
    const zero = this.deps.timers.now();
    return {
      id: parameters.self,
      actor: makeAgent(parameters, zeroMillis(zero)),
      messages: wire.agentMessage,
      events: wire.agentEvent,
      eventVersion: wire.EVENT_SCHEMA_VERSION,
      eventUpgrades: wire.EVENT_UPGRADES,
      describe: (event) => ({ seq: event.seq, at: event.at, kind: event.kind }),
      checkpointKind: some('checkpoint'),
      priorityOf: priorityOfAgentMessage,
      resumed: (at, unanswered) => ({ kind: 'Resumed', at, unanswered }),
      effectFailed: (at, effect, failure) => ({ kind: 'EffectFailed', at, effect, failure }),
      halt: (state, at, reason) => haltEvents(state, at, reason),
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
      halt: () => [],
    };
  }

  // --- performing effects ---------------------------------------------------------------

  private span(name: string, startMs: number, attributes: readonly (readonly [string, TelemetryValue])[]): void {
    const endMs = this.deps.timers.now();
    this.deps.telemetry.span(name, startMs, endMs, attributes);
    this.spans.push({ name, startMs, endMs, attributes });
    if (this.spans.length > TRACE_BUFFER) this.spans.shift();
  }

  /** The signal that ends the request behind an effect when its deadline passes or its agent stops. */
  private signalFor(effect: EffectId): AbortSignal {
    const controller = new AbortController();
    this.aborts.set(effect, controller);
    return controller.signal;
  }

  private async perform(actor: ActorId, effect: Effect): Promise<void> {
    const { runner, parameters } = this.agent(actor);
    const { timers, workspace, tools } = this.deps;
    const body = effect.body;
    const started = timers.now();
    const parseContext = { workingDirectory: parameters.workingDirectory };

    switch (body.kind) {
      case 'CallModel': {
        const records: EgressRecord[] = [];
        const result = await this.callModel(actor, effect.id, body, parameters, runner.state, records);
        runner.answer(effect.id, { kind: 'ModelResult', at: timers.now(), effect: effect.id, result: result.ok ? { kind: 'Completed', message: result.value } : { kind: 'Failed', failure: result.error }, egress: records }, true);
        return;
      }

      case 'RunTool': {
        const tool = tools.find(body.tool);
        const call: CallContext = { agent: actor, role: parameters.role.name, caller: body.caller, layer: body.layer, at: timers.now(), seq: seqOfEffect(effect.id), effect: effect.id };
        const outcome =
          tool === undefined || tool.kind !== 'Agent'
            ? ({ kind: 'Failed', message: `"${body.tool}" is not a tool this host can run` } as const)
            : await tool.run(body.args, this.toolHost, call);
        this.span('execute_tool', started, [['gen_ai.tool.name', body.tool], ['gen_ai.operation.name', 'execute_tool'], ['fwa.outcome', outcome.kind]]);
        runner.answer(effect.id, { kind: 'ToolResult', at: timers.now(), effect: effect.id, outcome, egress: [] }, true);
        return;
      }

      case 'RunHook': {
        const answer = await this.deps.hooks.run(body.hook, body.event, effect.deadlineMs);
        this.span('hook', started, [['fwa.hook.name', body.hook], ['fwa.hook.point', body.event.point], ['fwa.outcome', answer.kind]]);
        runner.answer(effect.id, { kind: 'HookVerdict', at: timers.now(), effect: effect.id, answer }, true);
        return;
      }

      case 'Egress': {
        const outcome = await this.deps.egress.request(body.request, this.signalFor(effect.id));
        this.aborts.delete(effect.id);
        const forCode = body.request.caller.kind === 'Sandbox';
        const content =
          outcome.kind === 'Responded'
            ? forCode
              ? renderResponseForCode(outcome.response)
              : renderResponseForModel(outcome.response)
            : textPayload('');
        this.span('egress', started, [['http.request.method', body.request.method], ['server.address', body.request.url.host], ['fwa.outcome', outcome.kind]]);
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
            const content = op.render === 'ForCode' ? renderFsReplyForCode(reply) : renderFsReplyForModel(reply);
            runner.answer(effect.id, { kind: 'WorkspaceResult', at: timers.now(), effect: effect.id, body: { kind: 'Fs', reply, content } }, true);
            return;
          }
          case 'Exec': {
            const result = await workspace.exec(op.request, (call) => {
              // The request comes from the untrusted realm and is parsed like any other input (19.2).
              const invocation = tools.parse(call.tool, call.args, parseContext);
              runner.answer(
                effect.id,
                { kind: 'WorkspaceResult', at: timers.now(), effect: effect.id, body: { kind: 'HostCall', index: call.index, invocation, argHash: invocationHash(invocation) } },
                false,
              );
            });
            const content = renderProcessForModel(result.end, result.stdout, result.stderr, result.value);
            this.span('execute_tool', started, [['gen_ai.tool.name', op.request.program.kind], ['fwa.process.end', result.end.kind]]);
            runner.answer(effect.id, { kind: 'WorkspaceResult', at: timers.now(), effect: effect.id, body: { kind: 'ProcessEnded', end: result.end, content, changes: result.changes } }, true);
            return;
          }
          case 'HostReturn':
            workspace.hostReturn(op.execution, op.index, op.order, op.result);
            return;
          case 'Kill':
            workspace.kill(op.execution);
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

      case 'SetTimer': {
        const delay = Math.max(0, body.at - timers.now());
        timers.after(delay, () => runner.answer(effect.id, { kind: 'TimerFired', at: timers.now(), effect: effect.id }, true));
        return;
      }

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
    state: AgentState,
    records: EgressRecord[],
  ): Promise<Result<AssistantMessage, ModelFailure>> {
    const { timers, egress, tools, config } = this.deps;
    const events = this.read(actor, body.fromSeq, body.throughSeq);
    const request = assembleRequest(parameters, { purpose: body.purpose, model: body.model, loadedTools: state.loadedTools, events });
    const provider = this.deps.providers.find((candidate) => candidate.name === body.model.provider);
    if (provider === undefined) return { ok: false, error: { kind: 'UnsupportedCapability', capability: `provider ${body.model.provider}` } };
    const proxied = egress.fetchFor(parameters.role.name, { kind: 'Model', effect }, (record) => records.push(record));
    const parseContext = { workingDirectory: parameters.workingDirectory };
    // One signal for the call and its repeats: once nobody waits for the answer, nothing more is sent.
    const signal = this.signalFor(effect);
    let retried = 0;
    for (;;) {
      const started = timers.now();
      const result = await provider.call(request, {
        idempotencyKey: effect,
        signal,
        fetch: proxied,
        parseToolCall: (name, args) => tools.parse(name, args, parseContext),
        onDelta: (text) => this.deps.notify({ kind: 'Delta', actor, text }),
      });
      const attributes: (readonly [string, TelemetryValue])[] = [
        ['gen_ai.operation.name', 'chat'],
        ['gen_ai.system', body.model.provider],
        ['gen_ai.request.model', body.model.model],
        ['fwa.retried', retried],
      ];
      if (result.ok) {
        attributes.push(['gen_ai.usage.input_tokens', result.value.usage.input], ['gen_ai.usage.output_tokens', result.value.usage.output]);
        this.span('chat', started, attributes);
        egress.recordSpend(parameters.role.name, microUsd(usageCost(result.value.usage, body.model.pricing)));
        this.aborts.delete(effect);
        return result;
      }
      attributes.push(['error.type', result.error.kind]);
      this.span('chat', started, attributes);
      // Principle 2: the identical request may be repeated a bounded number of
      // times under the same idempotency key. Nothing else is tried.
      if (signal.aborted || !retryable(result.error) || retried >= config.modelRetries) {
        this.aborts.delete(effect);
        return result.error.kind === 'ProviderError' ? { ok: false, error: { ...result.error, retried } } : result;
      }
      retried++;
      await new Promise<void>((resolve) => timers.after(500 * 2 ** (retried - 1), resolve));
    }
  }

  // --- what agent-side tools may ask of the session -----------------------------------------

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
    const signal = this.signalFor(call.effect);
    signal.addEventListener('abort', () => workspace.kill(execution), { once: true });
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
      () => workspace.kill(execution),
    );
    this.aborts.delete(call.effect);
    if (signal.aborted) return { kind: 'Abandoned' };
    return { kind: 'Ended', end: result.end, value: result.value, stderr: result.stderr };
  }

  private makeToolHost(): ToolHost & IndexHost {
    const { store, config } = this.deps;
    return {
      facts: this.deps.facts,
      sandbox: {
        access: (agent) => programAccess(this.agent(agent).parameters),
        fs: (request) => this.deps.workspace.fs(request),
        index: (call, language, files) => this.runIndexer(call, language, files),
      },
      searchHistory: (agent, query, limit) =>
        store
          .search(query, limit * 4)
          .filter((hit) => hit.actor === agent) // G7: an agent reads only its own conversation
          .slice(0, limit)
          .map((hit) => ({ conversation: hit.actor, seq: hit.seq, kind: hit.kind, excerpt: hit.excerpt })),
      selfManifest: () => this.deps.manifest,
      selfConfig: () => publicConfigJson(config),
      selfState: (agent) => wire.agentState.encode(this.agent(agent).runner.state),
      selfEvents: (agent, fromSeq, limit, kind: Option<string>) => {
        const lines: string[] = [];
        for (const stored of store.readEvents(agent, fromSeq, Number.MAX_SAFE_INTEGER)) {
          if (kind.kind === 'Some' && stored.kind !== kind.value) continue;
          // A checkpoint repeats the whole state; it is named, not shown.
          lines.push(stored.kind === 'checkpoint' ? `{"kind":"checkpoint","seq":${stored.seq}}` : stored.body);
          if (lines.length >= limit) break;
        }
        return lines.join('\n');
      },
      selfMetrics: () => {
        const totals = [...this.agents.entries()].map(([id, { runner }]) => {
          const c = runner.state.counters;
          return `{"agent":${JSON.stringify(id)},"modelTurns":${c.modelTurnsSession},"tokens":${c.tokens},"spendMicroUsd":${c.spend},"userTurns":${c.userTurns},"spawns":${c.spawns}}`;
        });
        const usage = this.deps.egress.usage().session;
        return `{"agents":[${totals.join(',')}],"egress":{"requests":${usage.requests},"bytes":${usage.bytes},"spendMicroUsd":${usage.spend}}}`;
      },
      selfTraces: (limit) =>
        `[${this.spans
          .slice(-limit)
          .map((span) => `{"name":${JSON.stringify(span.name)},"startMs":${span.startMs},"durationMs":${span.endMs - span.startMs},"attributes":{${span.attributes.map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`).join(',')}}}`)
          .join(',')}]`,
    };
  }
}

function zeroMillis(now: Millis): Millis {
  return now;
}

import { EventSeq, MicroUsd } from '@fwa/core';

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
